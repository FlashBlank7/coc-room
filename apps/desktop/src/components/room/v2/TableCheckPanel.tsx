import { sessionCanKeep } from "./table-authority-ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { currentTableCheckParticipant, tableCheckTarget, type AudienceV2, type CheckDifficulty, type CheckTableAction, type RoomEventViewV2, type RoomWorldStateV2, type TableCheck, type TableCheckRoll } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { hasManagedAssetStore, resolveManagedAssetUrl } from "../../../lib/asset-store";
import type { ResolveRoomAssetV2 } from "./ArtifactAttachmentViewerV2";
import { TableCheckStage } from "./TableCheckStage";
import { RoomTaskDialog } from "./RoomTaskDialog";

interface CheckProps { session: RoomSessionV2; world: RoomWorldStateV2; disabled?: boolean; onError?(message?: string): void; onReturnToChat?(checkId: string): void }
const autoRolls = new WeakMap<RoomSessionV2, Set<string>>();
const pendingRolls = new WeakMap<RoomSessionV2, Map<string, Promise<string>>>();
const rollListeners = new Set<() => void>();
function confirmedCheckRoll(session: RoomSessionV2, id: string, payload: Parameters<RoomSessionV2["rollDice"]>[0], audience: AudienceV2 = { kind: "room" }): Promise<string> {
  const pending = pendingRolls.get(session) ?? new Map<string, Promise<string>>(); pendingRolls.set(session, pending);
  const existing = pending.get(id); if (existing) return existing;
  const promise = session.rollDiceConfirmed(payload, audience).finally(() => { pending.delete(id); rollListeners.forEach((listener) => listener()); });
  pending.set(id, promise); rollListeners.forEach((listener) => listener()); return promise;
}
function useRollPending(session: RoomSessionV2, id: string): boolean {
  const [, update] = useState(0);
  useEffect(() => { const listener = () => update((value) => value + 1); rollListeners.add(listener); return () => { rollListeners.delete(listener); }; }, []);
  return pendingRolls.get(session)?.has(id) ?? false;
}
export function TableCheckCard({ session, world, checkId, disabled, onError, onReturnToChat }: CheckProps & { checkId: string }) {
  const check = world.tableChecks.checks.get(checkId);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [now, setNow] = useState(Date.now());
  const [stageOpen, setStageOpen] = useState(false);
  const rollPending = useRollPending(session, checkId);
  useEffect(() => {
    if (!check?.deadline || !["ready", "choosing"].includes(check.phase)) return;
    setNow(Date.now()); const timer = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(timer);
  }, [check?.deadline, check?.phase]);
  useEffect(() => { if (check && ["rolling", "complete", "cancelled"].includes(check.phase)) setStageOpen(false); }, [check?.phase]);
  if (!check) return null;
  const participant = check.participants.find((entry) => entry.seatId === session.localSeat.seatId);
  const current = currentTableCheckParticipant(check);
  const expired = check.deadline !== undefined && now >= Date.parse(check.deadline);
  const run = async (work: () => Promise<unknown>) => {
    if (disabled || inFlight.current) return;
    inFlight.current = true; setBusy(true);
    try { await work(); } catch (error) { onError?.(error instanceof Error ? error.message : String(error)); }
    finally { inFlight.current = false; setBusy(false); }
  };
  const action = (value: CheckTableAction) => run(() => session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: value } }));
  const label = { queued: "排队中", ready: "等待全员就绪", choosing: "选择掷骰顺序", rolling: "依次掷骰", complete: "检定完成", cancelled: "检定停止" }[check.phase];
  const canOpenStage = check.participants.length > 1 && ["queued", "ready", "choosing"].includes(check.phase);
  return <><article className="rounded-xl border border-brass/30 bg-zinc-950/70 p-3" aria-label={`桌上检定：${check.skill}`}>
    <header className="flex items-center justify-between"><b className="text-sm text-brass">{check.skill} · {label}</b>{check.deadline && <span className="text-xs text-zinc-400">剩余 {Math.max(0, Math.ceil((Date.parse(check.deadline) - now) / 1000))} 秒</span>}</header>
    {check.reason && <p className="mt-2 whitespace-pre-wrap text-sm text-zinc-300">{check.reason}</p>}
    {canOpenStage && <button type="button" className="mt-3 rounded-lg border border-brass/40 bg-brass/10 px-3 py-2 text-xs text-brass hover:border-brass" onClick={() => setStageOpen(true)}>打开多人检定台 · 准备与选位</button>}
    <div className="mt-2 flex flex-wrap gap-2 text-xs">{check.participants.map((entry) => <span key={entry.seatId} className="rounded bg-zinc-900 px-2 py-1">{entry.characterName} · {entry.target} · {{ regular: "常规", hard: "困难", extreme: "极难" }[entry.difficulty]}{check.phase === "ready" && (check.readySeatIds.includes(entry.seatId) ? " ✓" : " · 未就绪")}</span>)}</div>
    {check.phase === "ready" && <div className="mt-3"><p className="mb-2 text-xs text-zinc-400">须在 15 秒内全员点击就绪，否则整次检定停止。</p>{participant && <Button disabled={disabled || busy || expired || check.readySeatIds.includes(participant.seatId)} onClick={() => void action({ kind: "checkTable.ready", id: check.id })}>{check.readySeatIds.includes(participant.seatId) ? "已就绪" : "我已就绪"}</Button>}</div>}
    {check.phase === "choosing" && <div className="mt-3"><p className="mb-2 text-xs text-zinc-400">选择希望的掷骰位置。撞位等概率抽签，未选和落选者分配剩余位置。</p>{participant && check.readySeatIds.includes(participant.seatId) && <div className="flex flex-wrap gap-2">{check.readySeatIds.map((_, index) => <Button key={index} variant="secondary" aria-pressed={check.choices[participant.seatId] === index + 1} disabled={disabled || busy || expired || check.choices[participant.seatId] !== undefined} onClick={() => void action({ kind: "checkTable.choose", id: check.id, position: index + 1 })}>{index + 1}</Button>)}</div>}</div>}
    {check.order.length > 1 && <p className="mt-2 text-xs text-zinc-500">顺序：{check.order.map((seatId) => check.participants.find((entry) => entry.seatId === seatId)?.characterName).join(" → ")}</p>}
    {current && <div className="mt-3 flex flex-wrap items-center gap-2"><span className="text-sm text-zinc-200">轮到 {current.characterName}{rollPending ? " · 正在掷骰" : ""}</span>{current.seatId === session.localSeat.seatId && <Button disabled={disabled || busy || rollPending} onClick={() => void run(async () => {
      await confirmedCheckRoll(session, check.id, { expression: "1d100", reason: check.reason.slice(0, 500), target: current.target, requiredDifficulty: current.difficulty, bonusDice: current.bonusDice, penaltyDice: current.penaltyDice, tableCheckId: check.id });
      onReturnToChat?.(check.id);
    })}>掷骰并回到聊天</Button>}{sessionCanKeep(session) && <Button variant="secondary" disabled={disabled || busy} onClick={() => void action({ kind: "checkTable.skip", id: check.id, note: "KP 跳过此位：断线或不再参与" })}>跳过此位</Button>}</div>}
    {check.rolls.map((roll) => <p key={roll.eventId} className={`mt-2 text-xs ${roll.success ? "text-emerald-300" : "text-amber-200"}`}>{check.participants.find((entry) => entry.seatId === roll.seatId)?.characterName}：{roll.skipped ? roll.outcome : `${roll.total} · ${roll.success ? "成功" : "失败"}（${roll.outcome}）`}</p>)}
    {check.phase === "cancelled" && <p className="mt-2 text-xs text-zinc-500">本次检定已停止，可由 KP 重新发起。</p>}
    {sessionCanKeep(session) && !["complete", "cancelled"].includes(check.phase) && <button className="mt-3 text-xs text-zinc-500 underline" disabled={disabled || busy} onClick={() => void action({ kind: "checkTable.cancel", id: check.id })}>停止本次检定</button>}
  </article>{stageOpen && canOpenStage && <TableCheckStage check={check} world={world} localSeatId={session.localSeat.seatId} remainingSeconds={check.deadline ? Math.max(0, Math.ceil((Date.parse(check.deadline) - now) / 1000)) : undefined} disabled={disabled || busy} onClose={() => setStageOpen(false)} onReady={() => void action({kind:"checkTable.ready",id:check.id})} onChoose={position => void action({kind:"checkTable.choose",id:check.id,position})}/>}</>;
}
/** Mount once to submit each local investigator's authorized roll. Phase
 * deadlines are progressed by RoomSessionV2's authoritative scheduler. */
export function TableCheckPanel(props: CheckProps & { showQueue?: boolean }) {
  const { session, world, disabled, onError } = props;
  useEffect(() => {
    if (disabled || session.room?.relayUrl === "local://solo") return;
    const submitted = autoRolls.get(session) ?? new Set<string>(); autoRolls.set(session, submitted);
    const roll = async (key: string, work: () => Promise<unknown>) => {
      if (submitted.has(key)) return;
      submitted.add(key);
      try { await work(); props.onReturnToChat?.(key); }
      catch (error) { onError?.(`自动掷骰未完成，可在检定卡重试：${error instanceof Error ? error.message : String(error)}`); }
    };
    for (const authorization of world.checkAuthorizations.values()) {
      const request = world.checkRequests.get(authorization.requestId);
      if (!request || request.pushOfRequestId || authorization.resolvedByEventId || world.checkClosures.has(request.requestId) || authorization.requesterSeatId !== session.localSeat.seatId) continue;
      void roll(request.requestId, () => confirmedCheckRoll(session, request.requestId, { expression: "1d100", reason: request.reason.slice(0, 500), target: authorization.target, requiredDifficulty: authorization.requiredDifficulty, bonusDice: authorization.bonusDice, penaltyDice: authorization.penaltyDice, checkRequestId: request.requestId }, request.audience));
    }
    for (const check of world.tableChecks.checks.values()) {
      const participant = currentTableCheckParticipant(check);
      if (!participant || participant.seatId !== session.localSeat.seatId) continue;
      void roll(check.id, () => confirmedCheckRoll(session, check.id, { expression: "1d100", reason: check.reason.slice(0, 500), target: participant.target, requiredDifficulty: participant.difficulty, bonusDice: participant.bonusDice, penaltyDice: participant.penaltyDice, tableCheckId: check.id }));
    }
  }, [session, world, disabled, onError, props.onReturnToChat]);
  if (props.showQueue === false) return null;
  const active = [...world.tableChecks.checks.values()].filter((check) => check.phase !== "complete" && check.phase !== "cancelled");
  const legacy = [...world.checkRequests.values()].filter((request) => !world.checkClosures.has(request.requestId) && !world.checkAuthorizations.get(request.requestId)?.resolvedByEventId);
  return <section aria-label="检定队列" className="grid gap-2">{legacy.map((request) => <TableCheckRequestCard key={request.requestId} {...props} requestId={request.requestId} />)}{active.map((check) => <TableCheckCard key={check.id} {...props} checkId={check.id} />)}</section>;
}
export function TableCheckRequestCard({ session, world, requestId, disabled, onError, onReturnToChat, compactApproval = false }: CheckProps & { requestId: string; compactApproval?: boolean }) {
  const request = world.checkRequests.get(requestId);
  const [skill, setSkill] = useState(request?.suggestedSkillName ?? request?.skillName ?? "");
  const [target, setTarget] = useState(request?.proposedTarget ?? (request ? tableCheckTarget(world, request.characterId, skill) : undefined) ?? 0);
  const [difficulty, setDifficulty] = useState<CheckDifficulty>(request?.suggestedDifficulty ?? "regular");
  const [note, setNote] = useState("");
  const [bonus, setBonus] = useState(0); const [penalty, setPenalty] = useState(0);
  const [busy, setBusy] = useState(false); const flight = useRef(false);
  const rollPending = useRollPending(session, requestId);
  if (!request) return null;
  const authorization = world.checkAuthorizations.get(requestId); const closure = world.checkClosures.get(requestId);
  const own = request.requesterSeatId === session.localSeat.seatId;
  const run = async (work: () => Promise<unknown>) => { if (disabled || flight.current) return; flight.current = true; setBusy(true);
    try { await work(); } catch (error) { onError?.(error instanceof Error ? error.message : String(error)); } finally { flight.current = false; setBusy(false); } };
  const ApprovalSection = compactApproval ? "details" : "div";
  return <article aria-label={`检定申请：${request.skillName}`} className="rounded-xl border border-zinc-700 bg-zinc-950/70 p-3">
    <b className="text-sm text-brass">{request.characterName} · {authorization?.skillName ?? request.skillName} · {closure ? "已结束" : authorization?.resolvedByEventId ? "已掷骰" : authorization ? "已批准，等待本人掷骰" : "等待 KP 批准"}</b>
    {request.goal && request.goal !== (request.approach ?? request.reason) && <p className="mt-2 text-sm text-zinc-400">{request.goal}</p>}
    <p className="mt-2 whitespace-pre-wrap text-sm text-zinc-300">{request.approach ?? request.reason}</p>
    {authorization && <p className="mt-1 text-xs text-zinc-400">检定值 {authorization.target} · {{ regular: "常规", hard: "困难", extreme: "极难" }[authorization.requiredDifficulty]}{authorization.note && ` · ${authorization.note}`}</p>}
    {closure && <p className="mt-1 text-xs text-zinc-400">{closure.note}</p>}
    {!authorization && !closure && sessionCanKeep(session) && <ApprovalSection className="mt-2">
      {compactApproval && <summary className="cursor-pointer text-xs text-brass">处理检定</summary>}
      <div className="mt-2 grid gap-2">
      <label className="text-xs">检定项目<input aria-label="批准检定项目" className="ml-2 rounded bg-zinc-900 p-1" value={skill} maxLength={160} onChange={(event) => { setSkill(event.target.value); setTarget(tableCheckTarget(world, request.characterId, event.target.value) ?? 0); }} /></label>
      <div className="flex gap-2"><label className="text-xs">检定值 <input aria-label="批准检定值" className="w-16 rounded bg-zinc-900 p-1" type="number" min={1} max={100} value={target || ""} onChange={(event) => setTarget(Number(event.target.value))} /></label><select aria-label="批准检定难度" className="rounded bg-zinc-900 p-1 text-xs" value={difficulty} onChange={(event) => setDifficulty(event.target.value as CheckDifficulty)}><option value="regular">常规</option><option value="hard">困难</option><option value="extreme">极难</option></select></div>
      <div className="flex gap-2 text-xs"><label>奖励骰 <input aria-label="批准奖励骰" className="w-12 rounded bg-zinc-900" type="number" min={0} max={2} value={bonus} onChange={(event) => { setBonus(Math.min(2, Math.max(0, Number(event.target.value)))); setPenalty(0); }} /></label><label>惩罚骰 <input aria-label="批准惩罚骰" className="w-12 rounded bg-zinc-900" type="number" min={0} max={2} value={penalty} onChange={(event) => { setPenalty(Math.min(2, Math.max(0, Number(event.target.value)))); setBonus(0); }} /></label></div>
      <input aria-label="检定裁定说明" maxLength={1000} className="rounded bg-zinc-900 p-2 text-xs" placeholder={request.pushOfRequestId ? "强推再次失败的严重代价（必填）" : "裁定说明或无需检定的直接结果"} value={note} onChange={(event) => setNote(event.target.value)} />
      <div className="flex flex-wrap gap-2"><Button disabled={disabled || busy || target < 1 || target > 100 || !skill.trim() || !!request.pushOfRequestId && !note.trim()} onClick={() => void run(() => session.submitConfirmed({ type: "check.authorized", audience: request.audience, payload: { requestId, skillName: skill.trim(), target, requiredDifficulty: difficulty, bonusDice: bonus, penaltyDice: penalty, note: note.trim() || "KP 批准检定", ...(request.pushOfRequestId ? { failureConsequence: note.trim() } : {}) } }))}>批准检定</Button><Button variant="secondary" disabled={disabled || busy || !note.trim()} onClick={() => void run(() => session.submitConfirmed({ type: "check.closed", audience: request.audience, payload: { requestId, outcome: "no-roll", note: note.trim() } }))}>无需掷骰，直接裁定</Button><Button variant="secondary" disabled={disabled || busy} onClick={() => void run(() => session.submitConfirmed({ type: "check.closed", audience: request.audience, payload: { requestId, outcome: "declined", note: note.trim() || "KP 未批准此检定" } }))}>不批准</Button></div>
      </div>
    </ApprovalSection>}
    {own && !closure && !authorization?.resolvedByEventId && <div className="mt-2 flex flex-wrap gap-2">{authorization && <><p className="text-xs text-amber-200">{authorization.failureConsequence}</p><Button disabled={disabled || busy || rollPending} onClick={() => void run(async () => { await confirmedCheckRoll(session, requestId, { expression: "1d100", reason: request.reason.slice(0, 500), target: authorization.target, requiredDifficulty: authorization.requiredDifficulty, bonusDice: authorization.bonusDice, penaltyDice: authorization.penaltyDice, checkRequestId: requestId }, request.audience); onReturnToChat?.(requestId); })}>{request.pushOfRequestId ? "接受强推代价并掷骰" : session.room?.relayUrl === "local://solo" ? "准备好了，掷骰" : "重试本人掷骰"}</Button></>}<Button variant="secondary" disabled={disabled || busy} onClick={() => void run(() => session.submitConfirmed({ type: "check.closed", audience: request.audience, payload: { requestId, outcome: "cancelled", note: "调查员撤回检定申请" } }))}>撤回</Button></div>}
  </article>;
}
export interface TableCheckAnimationProps { check: TableCheck; roll: TableCheckRoll }
/** Replace renderAnimation to install a different animation module. Turning
 * animation off leaves the same timed result notices and permanent chat cards. */
export function TableCheckOverlay({ world, views = [], renderAnimation, resolveAsset, settingsOpen, onCloseSettings }: { world: RoomWorldStateV2; views?: readonly RoomEventViewV2[]; resolveAsset?: ResolveRoomAssetV2; settingsOpen?: boolean; onCloseSettings?(): void; renderAnimation?(props: TableCheckAnimationProps): ReactNode }) {
  const [animations, setAnimations] = useState(() => globalThis.localStorage?.getItem("coc-room.check-animation") !== "off");
  const [media, setMedia] = useState<{ url: string; video: boolean; local?: boolean }>();
  const [selectedMedia, setSelectedMedia] = useState("");
  const [mediaError, setMediaError] = useState<string>();
  const localUrl = useRef<string>();
  const mediaOptions = [...world.artifacts.values()].filter((artifact) => !artifact.archived && artifact.audience.kind === "room").flatMap((artifact) => [...(artifact.asset ? [artifact.asset] : []), ...artifact.attachments].filter((asset) => asset.mediaType.startsWith("image/") || asset.mediaType.startsWith("video/")).map((asset) => ({ key: `${artifact.artifactId}:${asset.assetId}`, label: artifact.title, asset })));
  useEffect(() => () => { if (localUrl.current) URL.revokeObjectURL(localUrl.current); }, []);
  useEffect(() => {
    if (selectedMedia === "local") return;
    const option = mediaOptions.find((entry) => entry.key === selectedMedia);
    if (!option) { setMedia(undefined); return; }
    let cancelled = false; setMediaError(undefined);
    const resolver = resolveAsset ?? (hasManagedAssetStore() ? (asset: typeof option.asset) => resolveManagedAssetUrl(asset.assetId) : undefined);
    if (!resolver) { setMedia(undefined); setMediaError("素材不可用，使用默认动画。"); return; }
    void resolver(option.asset).then((url) => { if (!cancelled) setMedia({ url, video: option.asset.mediaType.startsWith("video/") }); }, () => { if (!cancelled) { setMedia(undefined); setMediaError("素材不可用，使用默认动画。"); } });
    return () => { cancelled = true; };
  }, [selectedMedia, resolveAsset, world.artifacts]);
  const [notices, setNotices] = useState<Array<TableCheckAnimationProps & { expiresAt: number }>>([]);
  const [animationQueue, setAnimationQueue] = useState<TableCheckAnimationProps[]>([]);
  const seen = useRef<Set<string>>();
  const appendNotices = (entries: TableCheckAnimationProps[]) => {
    const now = Date.now();
    const added = entries.map((entry) => ({ ...entry, expiresAt: now + Math.max(0, Math.min(5, entry.check.effects[0]?.durationSeconds ?? 2)) * 1000 })).filter((entry) => entry.expiresAt > now);
    if (added.length) setNotices((previous) => [...previous.filter((entry) => entry.expiresAt > now), ...added].slice(-5));
  };
  useEffect(() => {
    const tableRolls = [...world.tableChecks.checks.values()].flatMap((check) => check.rolls.filter((roll) => !roll.skipped).map((roll) => ({ check, roll })));
    const others: TableCheckAnimationProps[] = views.flatMap((view) => {
      if (view.view !== "full" || view.event.type !== "dice.result" || tableRolls.some(({ roll }) => roll.eventId === view.event.eventId)) return [];
      const event = view.event; const result = event.payload.result;
      const request = event.payload.checkRequestId ? world.checkRequests.get(event.payload.checkRequestId) : undefined;
      const seat = [...world.tableSeats.values()].find((entry) => entry.occupantSeatId === event.sender.seatId || !entry.occupantSeatId && entry.keeperSeatId === event.sender.seatId);
      const participant = { seatId: event.sender.seatId, characterId: request?.characterId ?? seat?.characterId ?? event.sender.seatId, characterName: request?.characterName ?? event.sender.displayName, target: result.kind === "percentile" ? result.check?.target ?? 100 : 100, difficulty: result.kind === "percentile" ? result.check?.requiredDifficulty ?? "regular" : "regular", bonusDice: 0, penaltyDice: 0 } as const;
      const roll: TableCheckRoll = { eventId: event.eventId, seatId: event.sender.seatId, total: result.total, success: result.kind === "percentile" ? result.check?.success ?? true : true, outcome: result.kind === "percentile" ? result.check?.outcome ?? "掷骰" : "掷骰" };
      const check: TableCheck = { id: event.eventId, skill: request?.skillName ?? "公开掷骰", reason: event.payload.reason, createdAt: event.occurredAt, participants: [participant], readySeatIds: [participant.seatId], choices: {}, order: [participant.seatId], phase: "complete", rolls: [roll], effects: world.tableChecks.effects };
      return [{ check, roll }];
    });
    const eventOrder = new Map(views.flatMap((view, index) => view.view === "full" ? [[view.event.eventId, index] as const] : []));
    const all = [...tableRolls, ...others].sort((a, b) => (eventOrder.get(a.roll.eventId) ?? 0) - (eventOrder.get(b.roll.eventId) ?? 0));
    if (!seen.current) { seen.current = new Set(all.map(({ roll }) => roll.eventId)); return; }
    const added = all.filter(({ roll }) => !seen.current!.has(roll.eventId));
    added.forEach(({ roll }) => seen.current!.add(roll.eventId));
    if (added.length) {
      if (animations) setAnimationQueue((previous) => [...previous, ...added]);
      else appendNotices(added);
    }
  }, [world.tableChecks, views, world.checkRequests, world.tableSeats]);
  const activeAnimation = animationQueue[0];
  useEffect(() => {
    if (!animations && animationQueue.length) { appendNotices(animationQueue); setAnimationQueue([]); return; }
    if (!activeAnimation) return;
    const timer = setTimeout(() => {
      appendNotices([activeAnimation]);
      setAnimationQueue((previous) => previous[0]?.roll.eventId === activeAnimation.roll.eventId ? previous.slice(1) : previous);
    }, 1100);
    return () => clearTimeout(timer);
  }, [activeAnimation?.roll.eventId, animations]);
  useEffect(() => {
    if (!notices.length) return;
    const nextExpiry = Math.min(...notices.map((entry) => entry.expiresAt));
    const timer = setTimeout(() => setNotices((previous) => previous.filter((entry) => entry.expiresAt > Date.now())), Math.max(0, nextExpiry - Date.now()));
    return () => clearTimeout(timer);
  }, [notices]);
  const describe = ({ check, roll }: TableCheckAnimationProps) => {
    const participant = check.participants.find((entry) => entry.seatId === roll.seatId);
    const seat = [...world.tableSeats.values()].find((entry) => entry.characterId === participant?.characterId);
    const difficulty = { regular: "常规", hard: "困难", extreme: "极难" }[participant?.difficulty ?? "regular"];
    const target = participant?.target ?? 100;
    const threshold = participant?.difficulty === "hard" ? Math.floor(target / 2) : participant?.difficulty === "extreme" ? Math.floor(target / 5) : target;
    const level = ({ critical: "大成功", extreme: "极难成功", hard: "困难成功", regular: "普通成功", failure: "失败", fumble: "大失败" } as Record<string, string>)[roll.outcome] ?? "掷骰结果";
    const isCheck = roll.outcome !== "掷骰";
    const person = `${seat?.name ? `${seat.name} · ` : ""}${participant?.characterName ?? "调查员"}`;
    const verdict = isCheck ? `${roll.success ? "通过" : "未通过"}${difficulty}要求` : "掷骰结果";
    const summary = `${person} · ${check.skill}${isCheck ? `（${difficulty} ≤${threshold}）` : ""}：${roll.total} · ${level}${isCheck ? ` · ${verdict}` : ""}${check.reason ? ` · ${check.reason}` : ""}`;
    return { person, difficulty, target, threshold, level, isCheck, verdict, summary };
  };
  const activeDescription = activeAnimation && describe(activeAnimation);
  const settings = <div className="my-2 grid max-w-md gap-2 rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-400">
        <label><input type="checkbox" checked={animations} onChange={(event) => { setAnimations(event.target.checked); globalThis.localStorage?.setItem("coc-room.check-animation", event.target.checked ? "on" : "off"); }} /> 掷骰动画</label>
        <select aria-label="选择掷骰演出素材" className="rounded bg-zinc-900 p-1" value={selectedMedia} onChange={(event) => { setSelectedMedia(event.target.value); setMediaError(undefined); }}><option value="">默认骰子动画</option>{selectedMedia === "local" && <option value="local">本机选择的图片或视频</option>}{mediaOptions.map((entry) => <option key={entry.key} value={entry.key}>{entry.label}</option>)}</select>
        <label>选择本机图片、GIF 或视频<input aria-label="本机掷骰动画文件" type="file" accept="image/*,video/*" onChange={(event) => { const file = event.target.files?.[0]; if (!file || !/^(image|video)\//.test(file.type)) { setMediaError("请选择图片或视频。"); return; } if (localUrl.current) URL.revokeObjectURL(localUrl.current); const url = URL.createObjectURL(file); localUrl.current = url; setMedia({ url, video: file.type.startsWith("video/"), local: true }); setSelectedMedia("local"); setMediaError(undefined); }} /></label>
        <p>动画按掷骰顺序播放，结束后保留顶部短提示。关闭动画仍显示短提示及聊天记录。本机素材仅本次打开生效，不可用时使用默认动画。</p>
        {mediaError && <p role="status">{mediaError}</p>}
      </div>;
  return <div className="w-full min-w-0">
    {onCloseSettings ? settingsOpen && <RoomTaskDialog title="检定演出设置" onClose={onCloseSettings}>{settings}</RoomTaskDialog> : <details className="text-xs text-zinc-500"><summary className="w-fit cursor-pointer rounded px-2 py-1 hover:bg-zinc-900">检定演出设置</summary>{settings}</details>}
    {notices.length > 0 && <aside aria-label="检定结果提示" aria-live="polite" className="mt-1 grid min-w-0 gap-1">{notices.map((entry) => {
      const info = describe(entry);
      return <p key={entry.roll.eventId} title={info.summary} className={`truncate rounded border px-3 py-1 text-xs ${entry.roll.success ? "border-emerald-800/40 bg-emerald-950/20 text-emerald-200" : "border-amber-800/40 bg-amber-950/20 text-amber-200"}`}>{info.summary}</p>;
    })}</aside>}
    {animations && activeAnimation && activeDescription && <aside aria-label="检定掷骰演出" className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-black/45 px-4 backdrop-blur-md">
      <div className={`absolute inset-0 ${activeAnimation.roll.success ? "bg-[radial-gradient(ellipse_at_center,rgba(16,185,129,0.15),transparent_65%)]" : "bg-[radial-gradient(ellipse_at_center,rgba(217,119,6,0.16),transparent_65%)]"}`} aria-hidden="true" />
      <div key={activeAnimation.roll.eventId} className="relative w-full max-w-md rounded-2xl border border-brass/60 bg-zinc-950/95 p-6 text-center shadow-[0_0_90px_rgba(214,183,123,0.18)]">
        {media ? media.video ? <video src={media.url} autoPlay loop muted playsInline className="mx-auto max-h-48 max-w-full" onError={() => { setMedia(undefined); setMediaError("素材不可用，使用默认动画。"); }} /> : <img src={media.url} alt="自定义掷骰演出" className="mx-auto max-h-48 max-w-full object-contain" onError={() => { setMedia(undefined); setMediaError("素材不可用，使用默认动画。"); }} /> : renderAnimation ? renderAnimation(activeAnimation) : <span className="mb-3 inline-block animate-bounce text-5xl text-brass" aria-hidden="true">⚄</span>}
        <p className="text-xs text-brass">{activeDescription.person}</p>
        <p className="mt-2 text-sm text-zinc-300">{activeAnimation.check.skill}{activeDescription.isCheck && ` · ${activeDescription.difficulty}检定 ≤${activeDescription.threshold}（技能 ${activeDescription.target}）`}</p>
        <p className="mt-3 text-4xl font-semibold text-ink">{activeAnimation.roll.total}</p>
        <p className="mt-2 text-sm text-zinc-300">骰面：{activeDescription.level}</p>
        <p className={`mt-1 text-lg font-semibold ${activeAnimation.roll.success ? "text-emerald-300" : "text-amber-300"}`}>{activeDescription.verdict}</p>
        {activeAnimation.check.reason && <p className="mt-3 whitespace-pre-wrap border-t border-zinc-800 pt-3 text-xs leading-5 text-zinc-400">{activeAnimation.check.reason}</p>}
        {animationQueue.length > 1 && <p className="mt-3 text-[10px] text-zinc-600">后续还有 {animationQueue.length - 1} 次演出</p>}
      </div>
    </aside>}
  </div>;
}
