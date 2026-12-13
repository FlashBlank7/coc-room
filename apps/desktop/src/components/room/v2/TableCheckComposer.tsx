import { sessionCanKeep } from "./table-authority-ui";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { entityIdSchema, tableCheckTarget, validateCharacterCheckBinding, type CheckDifficulty, type CheckRequestV2, type CheckTableAction, type Coc7Character, type RoomEventProposalV2, type RoomWorldStateV2, type TableCheckParticipant } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { createPortal } from "react-dom";
import { Button } from "../../ui/Button";
import { Input } from "../../ui/Field";
import { tableCharacters } from "../../../lib/table-seating";
import { CarriedWeaponsList } from "../../characters/weapons/CarriedWeaponsList";
import { weaponSkillLabel } from "../../characters/weapons/WeaponCatalogPanel";

export interface TableCheckComposerHandle { submitAttached(): Promise<boolean>; attach(): void }
export interface WeaponAttackCheckPreset {
  skill: string; difficulty: CheckDifficulty; characterId: string;
  skillId: string; weaponInstanceId: string; weaponName: string; malfunctionThreshold: number | null;
}
export type TableCheckPreset = { skill: string; difficulty: CheckDifficulty; targetItemId?: string; targetItemName?: string }
  & (WeaponAttackCheckPreset | { weaponInstanceId?: undefined; characterId?: string; skillId?: string });
type CheckDraft = TableCheckPreset & { message: string };
type CheckProposal = Extract<RoomEventProposalV2, { type: "check.requested" }>;

export function currentWeaponCheck(character: Coc7Character, attack: WeaponAttackCheckPreset) {
  if (character.id !== attack.characterId) throw new Error("本次攻击的调查员已变更");
  const { skill, weapon } = validateCharacterCheckBinding(character, { ...attack, skillName: attack.skill });
  if (!skill || !weapon) throw new Error("本次攻击的武器或技能已变更");
  return { skill, weapon, binding: { weaponInstanceId: weapon.instanceId, skillId: skill.id } };
}

export function weaponCheckReason(weaponName: string, message: string): string {
  return [`${weaponName} · 攻击`, message.trim()].filter(Boolean).join("\n");
}

export function hasConcreteSkill(skillName?: string): boolean {
  const name = skillName?.trim();
  return Boolean(name && name !== "由 KP 决定");
}

export function pendingPlayerCheck(world: RoomWorldStateV2, characterId: string, seatId: string) {
  return [...world.checkRequests.values()].reverse().find(request => request.characterId === characterId
    && request.requesterSeatId === seatId && !world.checkAuthorizations.has(request.requestId)
    && !world.checkClosures.has(request.requestId));
}

export async function submitReplacingCheck(session: RoomSessionV2, proposal: CheckProposal, previous?: CheckRequestV2) {
  await session.submitConfirmed(proposal);
  if (!previous) return;
  // 先确认新申请，再由房主原子检查旧申请是否还在等待。不能撤销已批准的检定。
  const isSettled = () => session.world.checkAuthorizations.has(previous.requestId) || session.world.checkClosures.has(previous.requestId);
  try {
    if (isSettled()) return;
    await session.submitConfirmed({ type: "check.closed", audience: previous.audience, payload: {
      requestId: previous.requestId, outcome: "cancelled", note: "调查员已发出新申请，撤回上一项。", onlyIfPending: true,
    } });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if (isSettled() || message === "该检定申请已被 KP 批准，无法作为待批替换撤回"
      || message === `check ${previous.requestId} was already closed`) return;
    return "新申请已发出。上一项可能仍在等待裁定，请在「当前行动」中确认。";
  }
}

export function ReplaceCheckPrompt({ request, proposed, disabled, onConfirm, onCancel }: {
  request: CheckRequestV2; proposed?: string; disabled?: boolean; onConfirm(): void; onCancel(): void;
}) {
  return <div aria-label="确认新申请和撤回" className="grid gap-2 rounded border border-brass/50 bg-zinc-950 p-2">
    <p className="text-xs text-amber-200">还有一项「{request.skillName || "行动"}」等待 KP 裁定。要发出这次申请，并尝试撤回上一项吗？</p>
    <p className="line-clamp-2 break-words text-xs text-zinc-300">{request.goal ?? request.reason}</p>
    {proposed && <p className="break-words text-xs text-zinc-200">这次发出「{proposed}」</p>}
    <div className="flex gap-2">
      <Button type="button" className="h-7 px-2 text-xs" disabled={disabled} onClick={onConfirm}>发出新申请并尝试撤回上一项</Button>
      <Button type="button" variant="ghost" className="h-7 px-2 text-xs" disabled={disabled} onClick={onCancel}>取消</Button>
    </div>
  </div>;
}

export function BubbleDurationSetting({ seconds, disabled, onSave }: { seconds: number; disabled?: boolean; onSave(seconds: number): void }) {
  const [draft, setDraft] = useState(String(seconds));
  useEffect(() => setDraft(String(seconds)), [seconds]);
  const value = Number(draft);
  return <>
    <label className="text-xs">座位上方的检定提醒显示时间（5–60 秒）
      <Input type="number" min={5} max={60} step={1} value={draft} disabled={disabled} onChange={event => setDraft(event.target.value)} />
    </label>
    <Button type="button" variant="secondary" disabled={disabled || !Number.isInteger(value) || value < 5 || value > 60 || value === seconds} onClick={() => onSave(value)}>保存提醒时间</Button>
  </>;
}
export const TABLE_SKILL_DRAG_MIME = "application/x-coc-room-table-check";
export function parseTableCheckDrop(transfer: Pick<DataTransfer, "getData">): TableCheckPreset | undefined {
  try {
    const value: unknown = JSON.parse(transfer.getData(TABLE_SKILL_DRAG_MIME));
    if (!value || typeof value !== "object" || !("skill" in value) || typeof value.skill !== "string"
      || !value.skill.trim() || value.skill.length > 160 || !("difficulty" in value)) return;
    const { skill, difficulty } = value;
    if (difficulty !== "regular" && difficulty !== "hard" && difficulty !== "extreme") return;
    const targetItemId = "targetItemId" in value ? entityIdSchema.safeParse(value.targetItemId) : undefined;
    const targetItemName = "targetItemName" in value && typeof value.targetItemName === "string" ? value.targetItemName.trim() : undefined;
    if ((targetItemId && !targetItemId.success) || ("targetItemName" in value && (!targetItemName || targetItemName.length > 240))) return;
    const base = { skill, difficulty, ...(targetItemId?.success ? { targetItemId: targetItemId.data } : {}), ...(targetItemName ? { targetItemName } : {}) } as const;
    if (!("weaponInstanceId" in value)) {
      const skillId = "skillId" in value ? entityIdSchema.safeParse(value.skillId) : undefined;
      const characterId = "characterId" in value ? entityIdSchema.safeParse(value.characterId) : undefined;
      if (skillId?.success === false || characterId?.success === false || (characterId && !skillId)) return;
      return { ...base, ...(skillId?.success ? { skillId: skillId.data } : {}), ...(characterId?.success ? { characterId: characterId.data } : {}) };
    }
    if (!("characterId" in value) || !("skillId" in value) || !("weaponName" in value) || !("malfunctionThreshold" in value)) return;
    const { characterId, skillId, weaponInstanceId, weaponName, malfunctionThreshold } = value;
    if (typeof characterId !== "string" || typeof skillId !== "string" || typeof weaponInstanceId !== "string"
      || ![characterId, skillId, weaponInstanceId].every(id => entityIdSchema.safeParse(id).success)
      || typeof weaponName !== "string" || !weaponName.trim() || weaponName.length > 160
      || (malfunctionThreshold !== null && (typeof malfunctionThreshold !== "number"
        || !Number.isInteger(malfunctionThreshold) || malfunctionThreshold < 1 || malfunctionThreshold > 100))) return;
    return { ...base, characterId, skillId, weaponInstanceId, weaponName, malfunctionThreshold };
  } catch { /* Not a check drag. */ }
}
export interface TableCheckComposerProps {
  session: RoomSessionV2; world: RoomWorldStateV2; disabled?: boolean; preset?: TableCheckPreset;
  compact?: boolean;
  message: string; setMessage?(text: string): void; onConsumed?(message: string): void; onOpenAction?(): void; onAttachmentChange?(attached: boolean): void; onSendLabelChange?(label: string | undefined): void; onDetach?(): void; onError?(message?: string): void;
}
export const TableCheckComposer = forwardRef<TableCheckComposerHandle, TableCheckComposerProps>(function TableCheckComposer({ session, world, disabled, preset, compact, message, onConsumed, onOpenAction, onAttachmentChange, onSendLabelChange, onDetach, onError }, ref) {
  const [attached, setAttached] = useState(false);
  const [skill, setSkill] = useState("");
  const [difficulty, setDifficulty] = useState<CheckDifficulty>("regular");
  const [attack, setAttack] = useState<WeaponAttackCheckPreset>();
  const [skillBinding, setSkillBinding] = useState<{ skillId: string; characterId?: string }>();
  const [weaponListOpen, setWeaponListOpen] = useState(false);
  const [itemTarget, setItemTarget] = useState<Pick<TableCheckPreset, "targetItemId" | "targetItemName">>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [overrides, setOverrides] = useState<Record<string, { target?: number; difficulty?: CheckDifficulty }>>({});
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<CheckDraft>();
  const [replacement, setReplacement] = useState<{ draft: CheckDraft; request: CheckRequestV2 }>();
  const [replacementNotice, setReplacementNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const dialogRef = useRef<HTMLDivElement>(null);
  const skillInputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const inFlight = useRef(false);
  const allowed = true;
  const characters = tableCharacters(world).filter((character) => sessionCanKeep(session) || character.ownerPeerId === session.localSeat.seatId);
  const skillOptions = [...new Set(characters.flatMap(character => character.skills.map(entry => {
    const label = weaponSkillLabel(entry);
    return label.length <= 160 ? label : entry.id;
  })))];
  useEffect(() => { onAttachmentChange?.(attached); }, [attached, onAttachmentChange]);
  useEffect(() => { if (compact && attached) skillInputRef.current?.focus({ preventScroll: true }); }, [compact, attached]);
  useEffect(() => {
    if (!preset) return;
    setReplacement(undefined);
    setAttached(true);
    setSkill(preset.skill);
    setDifficulty(preset.difficulty);
    setAttack(preset.weaponInstanceId === undefined ? undefined : preset);
    setSkillBinding(preset.weaponInstanceId === undefined && preset.skillId ? { skillId: preset.skillId, characterId: preset.characterId } : undefined);
    setItemTarget({ targetItemId: preset.targetItemId, targetItemName: preset.targetItemName });
    setOverrides({});
  }, [preset]);
  const participantsFor = (draft: TableCheckPreset): TableCheckParticipant[] => characters.filter(character => draft.weaponInstanceId !== undefined
    ? character.id === draft.characterId
    : selected.includes(character.id) || (!sessionCanKeep(session) && characters.length === 1 && selected.length === 0)).map((character) => {
    const seat = [...world.tableSeats.values()].find((entry) => entry.characterId === character.id);
    const explicitSkillId = !draft.characterId || draft.characterId === character.id ? draft.skillId : undefined;
    const skillId = explicitSkillId ?? validateCharacterCheckBinding(character, { characterId: character.id, skillName: draft.skill }).skill?.id;
    const binding = { ...(skillId ? { skillId } : {}), ...(draft.weaponInstanceId ? { weaponInstanceId: draft.weaponInstanceId } : {}) };
    return { seatId: seat ? seat.occupantSeatId ?? seat.keeperSeatId : character.ownerPeerId, characterId: character.id, characterName: character.name,
      ...binding,
      target: (draft.weaponInstanceId === undefined ? overrides[character.id]?.target : undefined) ?? tableCheckTarget(world, character.id, draft.skill.trim(), skillId) ?? 0,
      difficulty: (draft.weaponInstanceId === undefined ? overrides[character.id]?.difficulty : undefined) ?? draft.difficulty, bonusDice: 0, penaltyDice: 0 };
  });
  const activeDraft: TableCheckPreset = attack ? { ...attack, skill, difficulty, ...itemTarget } : { skill, difficulty, ...itemTarget, ...skillBinding };
  const participants = participantsFor(activeDraft);
  const needsRuling = (draft: TableCheckPreset) => !sessionCanKeep(session)
    && (!world.tableChecks.autonomousChecks || Boolean(draft.targetItemId || draft.targetItemName));
  const sendLabel = attached ? (needsRuling(activeDraft) ? "提交检定申请" : "发起检定") : undefined;
  useEffect(() => { onSendLabelChange?.(sendLabel); }, [sendLabel, onSendLabelChange]);
  useEffect(() => { if (pending) dialogRef.current?.querySelector<HTMLInputElement>("input[type=checkbox]")?.focus(); }, [Boolean(pending)]);
  const reportError = (cause: unknown) => { const value = cause instanceof Error ? cause.message : String(cause); setError(value); onError?.(value); };
  const closeSelection = () => { if (inFlight.current) return; setPending(undefined); setSelected([]); setError(undefined); returnFocus.current?.focus(); };
  const commit = async (draft: CheckDraft, confirmed?: CheckRequestV2): Promise<boolean> => {
    if (disabled || busy || inFlight.current || !allowed) throw new Error("当前不能发送检定");
    try {
      const entries = participantsFor(draft);
      const requestOnly = needsRuling(draft);
      if (!draft.skill.trim() || draft.skill.trim().length > 160 || !entries.length) throw new Error("请选择调查员与检定项目");
      if (draft.skillId && draft.characterId && !entries.some(entry => entry.characterId === draft.characterId)) throw new Error("请选择检定技能所属的调查员");
      const participant = entries[0]!;
      let attackCheck: ReturnType<typeof currentWeaponCheck> | undefined;
      const latestWorld = session.world ?? world;
      if (draft.weaponInstanceId !== undefined) {
        const latest = latestWorld.latestCharacters.get(participant.characterId);
        if (!latest) throw new Error("本次攻击的调查员已离桌");
        attackCheck = currentWeaponCheck(latest, draft);
        participant.target = attackCheck.skill.value;
        participant.characterName = latest.name;
        if (participant.target < 1) throw new Error("武器技能值必须至少为 1");
      } else {
        for (const entry of entries) {
          const latest = latestWorld.latestCharacters.get(entry.characterId);
          if (!latest) throw new Error("本次检定的调查员已离桌");
          const { skill: bound } = validateCharacterCheckBinding(latest, { ...entry, skillName: draft.skill });
          if (!bound && latest.skills.filter(skill => skill.name.normalize("NFKC").trim() === draft.skill.normalize("NFKC").trim()).length > 1) {
            throw new Error("此技能有多个专攻，请选择完整的技能名称。");
          }
          if (bound) entry.skillId = bound.id;
          if (overrides[entry.characterId]?.target === undefined) entry.target = tableCheckTarget(latestWorld, entry.characterId, draft.skill.trim(), entry.skillId) ?? 0;
        }
      }
      const reason = attackCheck ? weaponCheckReason(attackCheck.weapon.snapshot.name, draft.message) : draft.message.trim();
      if (!requestOnly && entries.some(entry => !Number.isInteger(entry.target) || entry.target < 1 || entry.target > 100)) throw new Error("每人检定值必须是 1 至 100 的整数");
      if (entries.some(entry => !["regular", "hard", "extreme"].includes(entry.difficulty))) throw new Error("请选择有效的检定难度");
      if (new Set(entries.map(entry => entry.seatId)).size !== entries.length) throw new Error("每位参与者一次只能选择一名调查员");
      if (reason.length > 1000) throw new Error("检定说明最多 1000 字，请调整后发送");
      const previous = requestOnly ? pendingPlayerCheck(latestWorld, participant.characterId, session.localSeat.seatId) : undefined;
      if (previous && previous.requestId !== confirmed?.requestId) {
        setError(undefined); onError?.(undefined);
        setReplacementNotice(undefined);
        setReplacement({ draft, request: previous });
        return true;
      }
      inFlight.current = true; setBusy(true); setError(undefined); onError?.(undefined);
      if (requestOnly) {
        const skillName = draft.skill.trim();
        const warning = await submitReplacingCheck(session, {
          type: "check.requested", audience: { kind: "room" },
          payload: {
            requestId: crypto.randomUUID(), characterId: participant.characterId, characterName: participant.characterName,
            skillName, suggestedSkillName: skillName, suggestedDifficulty: draft.difficulty,
            ...(participant.skillId ? { skillId: participant.skillId } : {}), ...attackCheck?.binding,
            ...(participant.target ? { proposedTarget: participant.target } : {}),
            ...(draft.targetItemId ? { targetItemId: draft.targetItemId } : {}),
            ...(draft.targetItemName ? { targetItemName: draft.targetItemName } : {}),
            reason: reason || `申请${{ regular: "常规", hard: "困难", extreme: "极难" }[draft.difficulty]}${skillName}检定`,
          },
        }, previous);
        if (confirmed) {
          // 发出后会收起编辑框，仍要把旧申请的结果留在聊天栏旁边。
          const current = session.world ?? world;
          const closed = current.checkClosures.get(confirmed.requestId);
          setReplacementNotice(warning ?? (current.checkAuthorizations.has(confirmed.requestId)
            ? "新申请已发出。上一项已获批准，仍可在「当前行动」中查看。"
            : closed?.outcome === "cancelled" ? "新申请已发出，上一项已撤回。"
              : closed ? "新申请已发出。上一项已经裁定。"
                : "新申请已发出。请在「当前行动」中核对上一项。"));
        }
        if (warning) onError?.(warning);
      } else {
        const action: CheckTableAction = { kind: "checkTable.create", id: crypto.randomUUID(), skill: draft.skill.trim(), reason, participants: entries, orderSelection: "direct" };
        await session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action } });
      }
      onConsumed?.(draft.message); setPending(undefined); setReplacement(undefined); setSelected([]); setItemTarget({}); setAttack(undefined); setSkillBinding(undefined); setAttached(false); return true;
    } catch (cause) {
      const error = confirmed && inFlight.current ? new Error("新申请尚未确认，未尝试撤回上一项。请先查看「当前行动」。") : cause;
      reportError(error);
      throw error;
    }
    finally { inFlight.current = false; setBusy(false); }
  };
  const submit = async (): Promise<boolean> => {
    if (!attached) return false;
    if (pending || replacement) return true;
    if (disabled || busy || inFlight.current) throw new Error("当前不能发送检定");
    if (!skill.trim()) { const cause = new Error("请先选择检定项目"); reportError(cause); throw cause; }
    const draft: CheckDraft = { ...activeDraft, message };
    if (sessionCanKeep(session) && !draft.weaponInstanceId && !participants.length) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setError(undefined); onError?.(undefined); setPending(draft); return true;
    }
    return commit(draft);
  };
  const participantFields = (draft: TableCheckPreset) => {
    const entries = participantsFor(draft);
    if (draft.weaponInstanceId !== undefined) {
      const entry = entries[0];
      return <p className="text-xs text-zinc-300">{entry ? `${entry.characterName} · ${entry.target || "技能缺失"}` : "本次攻击的调查员不在桌上。"}</p>;
    }
    return <div className="space-y-2">{characters.length === 0 && <p className="text-xs text-amber-300">请先在桌上放置调查员角色卡。</p>}{characters.map(character => {
      const entry = entries.find(item => item.characterId === character.id);
      return <div key={character.id} className="flex flex-wrap items-center gap-2 text-xs">
        <label><input type="checkbox" checked={Boolean(entry)} disabled={disabled || busy || !sessionCanKeep(session) && characters.length === 1} onChange={event => setSelected(event.target.checked ? sessionCanKeep(session) ? [...new Set([...selected, character.id])] : [character.id] : selected.filter(value => value !== character.id))} /> {character.name}</label>
        {entry && <><label>检定值 <input aria-label={`${character.name}检定值`} className="w-16 rounded bg-zinc-900 p-1" type="number" min={1} max={100} disabled={disabled || busy || !sessionCanKeep(session)} value={Number.isFinite(entry.target) && entry.target !== 0 ? entry.target : ""} onChange={event => setOverrides({ ...overrides, [character.id]: { ...overrides[character.id], target: event.target.value === "" ? NaN : Number(event.target.value) } })} /></label>{sessionCanKeep(session) && <select aria-label={`${character.name}检定难度`} className="rounded bg-zinc-900 p-1" disabled={disabled || busy} value={entry.difficulty} onChange={event => setOverrides({ ...overrides, [character.id]: { ...overrides[character.id], difficulty: event.target.value as CheckDifficulty } })}><option value="regular">常规</option><option value="hard">困难</option><option value="extreme">极难</option></select>}</>}
      </div>;
    })}</div>;
  };
  useImperativeHandle(ref, () => ({ submitAttached: submit, attach: () => setAttached(true) }));
  const receipt = replacementNotice && <div role="status" className="flex flex-wrap items-center gap-2 rounded bg-zinc-950 p-2 text-xs text-amber-200">
    {replacementNotice}
    {onOpenAction && <button type="button" className="underline" onClick={onOpenAction}>查看当前行动</button>}
    <button type="button" onClick={() => setReplacementNotice(undefined)}>知道了</button>
  </div>;
  if (!allowed || compact && !attached) return receipt ?? null;
  return <section aria-label="聊天附加检定" className="rounded-lg border border-zinc-700 p-2">
    <div className="flex flex-wrap items-center gap-2"><Button type="button" variant="secondary" className={compact ? "h-7 px-2 text-xs" : undefined} disabled={disabled || busy} aria-label={attached ? "取消附加检定" : "加号展开检定栏目"} aria-expanded={attached} onClick={() => {setAttached(!attached);if(attached) { setItemTarget({}); setReplacement(undefined); setAttack(undefined); setSkillBinding(undefined); onDetach?.(); }}}>{attached ? "− 取消附加检定" : "+ 检定"}</Button>{!compact && <span className="text-xs text-zinc-400">{!attached && "选择技能，随这条发言一起发出。"}</span>}</div>
    {receipt}
    {attached && <p className="text-xs text-zinc-400">{needsRuling(activeDraft) ? "提交检定申请，等待 KP 裁定。" : "发起检定。"}行动说明全桌可见。</p>}
    {replacement && <div className="mt-2"><ReplaceCheckPrompt request={replacement.request} proposed={replacement.draft.message.trim() || replacement.draft.skill} disabled={disabled || busy}
      onConfirm={() => void commit(replacement.draft, replacement.request).catch(() => undefined)} onCancel={() => setReplacement(undefined)} /></div>}
    {attached && !pending && !replacement && <div className="mt-2 grid gap-2">
      {itemTarget.targetItemName && <p className="break-words text-xs text-zinc-300">目标物品 · {itemTarget.targetItemName}</p>}
      {attack && <p className="break-words text-xs text-brass">攻击 · {attack.weaponName}{attack.malfunctionThreshold !== null && ` · 故障值 ≥ ${attack.malfunctionThreshold}`}</p>}
      <Input ref={skillInputRef} aria-label="附加检定项目" list="table-check-skills" disabled={disabled || busy} readOnly={!!attack} value={skill} maxLength={160} onChange={(event) => { setSkill(event.target.value); setSkillBinding(undefined); setOverrides({}); }} placeholder="技能或属性" />
      <datalist id="table-check-skills">{skillOptions.map(name => <option key={name} value={name} />)}</datalist>
      <label className="text-xs">{sessionCanKeep(session) ? "统一难度" : "申请难度"} <select aria-label="附加检定难度" className="rounded bg-zinc-900 p-1" disabled={disabled || busy} value={difficulty} onChange={(event) => setDifficulty(event.target.value as CheckDifficulty)}><option value="regular">常规</option><option value="hard">困难</option><option value="extreme">极难</option></select></label>
      {!compact && !attack && <div aria-label="可拖动检定技能" className="flex flex-wrap gap-1">{skillOptions.map(name => <button type="button" draggable key={name} className="rounded border border-zinc-700 px-2 py-1 text-xs text-zinc-300" onDragStart={(event) => { event.dataTransfer.setData(TABLE_SKILL_DRAG_MIME, JSON.stringify({ skill: name, difficulty })); event.dataTransfer.effectAllowed = "copy"; }} onClick={() => { setSkill(name); setSkillBinding(undefined); setOverrides({}); }}>{name}</button>)}</div>}
      {participantFields(activeDraft)}
      {characters.length > 0 && <details className="text-xs" open={weaponListOpen} onToggle={event => setWeaponListOpen(event.currentTarget.open)}>
        <summary className="w-fit cursor-pointer rounded px-1 py-1 text-brass">从随身武器发起攻击</summary>
        {weaponListOpen && <div className="mt-1 grid gap-2">{characters.map(character => <div key={character.id} className="grid gap-1">
          {characters.length > 1 && <p className="text-zinc-300">{character.name}</p>}
          <CarriedWeaponsList character={character} mode="table" session={session} disabled={disabled || busy}
            onAttack={next => {
              setAttack(next); setSkill(next.skill); setDifficulty(next.difficulty); setItemTarget({}); setOverrides({});
              setSkillBinding(undefined);
              setWeaponListOpen(false);
              skillInputRef.current?.focus({ preventScroll: true });
            }} />
        </div>)}</div>}
      </details>}
    </div>}
    {error && !pending && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
    {pending && createPortal(<div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/75 p-4" onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeSelection(); }
      if (event.key === "Tab") {
        const fields = [...dialogRef.current?.querySelectorAll<HTMLElement>('input:not(:disabled),select:not(:disabled),button:not(:disabled)') ?? []];
        const first = fields[0]; const last = fields.at(-1);
        if (!first) event.preventDefault();
        else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="选择检定调查员" aria-describedby="pending-check-description" className="max-h-[85vh] w-full max-w-xl overflow-y-auto rounded-xl border border-brass/40 bg-zinc-950 p-5 shadow-2xl">
        <h3 className="font-display text-xl text-brass">选择本次检定的调查员</h3><p className="mt-2 text-sm text-zinc-300">{pending.skill} · {{ regular: "常规", hard: "困难", extreme: "极难" }[pending.difficulty]}</p>
        <p id="pending-check-description" className="my-3 whitespace-pre-wrap rounded border border-zinc-800 bg-zinc-900 p-3 text-sm">{pending.message.trim() || "本次没有附加说明。"}</p>
        {participantFields(pending)}
        {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
        <div className="mt-4 flex flex-wrap justify-end gap-2"><Button variant="ghost" disabled={busy} onClick={closeSelection}>取消，继续编辑</Button><Button disabled={disabled || busy || !participantsFor(pending).length} onClick={() => void commit(pending).catch(() => undefined)}>{busy ? "正在发送…" : needsRuling(pending) ? "提交检定申请" : "确认目标并发送检定"}</Button></div>
      </div>
    </div>, document.body)}
  </section>;
});
