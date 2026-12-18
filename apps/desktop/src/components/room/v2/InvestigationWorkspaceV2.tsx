import { sessionCanKeep } from "./table-authority-ui";
import { characteristicBandSuffix } from "../../../lib/characteristic-bands";
import { useEffect, useRef, useState } from "react";
import {
  createPublicTextResolver,
  isAudienceSubsetV2,
  isEntityOnStageV2,
  type BoardItemV1,
  type BoardPointV1,
  type BoardV1,
  type CheckDifficulty,
  type CheckRequestV2,
  type Coc7Character,
  type ModulePackageV1,
  type RoomArtifactV2,
  type RoomEntityV2,
  type RoomEventViewV2,
  type RoomWorldStateV2,
} from "@coc-room/protocol";
import { Check, Dices, Eye, PackagePlus, UserRound } from "lucide-react";

import { RoomCommandRejectedError, type RoomSessionV2 } from "../../../network/RoomSessionV2";
import { Button } from "../../ui/Button";
import { Field, Input, Textarea } from "../../ui/Field";
import { Panel } from "../../ui/Panel";
import { tableCharacters } from "../../../lib/table-seating";
import { hasConcreteSkill } from "./TableCheckComposer";
import {
  ArtifactAttachmentViewerV2,
  type ResolveRoomAssetV2,
} from "./ArtifactAttachmentViewerV2";
import { clampBoardPoint } from "./investigation-workspace-helpers";
import { useKeeperActionClues } from "./human-keeper/DirectorClues";

export {
  detectSceneEntriesV2,
  handleModuleSceneDropV2,
  pendingModuleSceneEntriesV2,
  presentModuleSceneV2,
} from "./investigation-workspace-helpers";
export type { PendingModuleSceneEntryV2, SceneEntryV2 } from "./investigation-workspace-helpers";

/**
 * How long a submitted roll keeps its button locked while waiting for the
 * host's dice.result to come back through the relay. After this window the
 * command is treated as lost and the player may try again — the reducer
 * rejects a duplicate roll, so retrying can never double-spend the check.
 */
const ROLL_SETTLE_GRACE_MS = 15_000;

export { SandboxDirectorDrawers as KeeperModuleWorkbenchV2 } from "./SandboxDirectorDrawers";

export function CheckNegotiationV2({
  world,
  session,
  modulePackage,
  eventViews,
  readOnly = false,
  waitingForKeeperOutcome = false,
  onError,
}: {
  readonly world: RoomWorldStateV2;
  readonly session?: RoomSessionV2;
  readonly modulePackage?: ModulePackageV1;
  readonly eventViews?: readonly RoomEventViewV2[];
  readonly readOnly?: boolean;
  /** The player's latest completed roll still needs a narrated consequence from KP. */
  readonly waitingForKeeperOutcome?: boolean;
  readonly onError?: (message?: string) => void;
}) {
  const ownCharacters = session
    ? tableCharacters(world).filter(({ ownerPeerId }) => ownerPeerId === session.localSeat.seatId)
    : [];
  const [characterId, setCharacterId] = useState(ownCharacters[0]?.id ?? "");
  const character = ownCharacters.find(({ id }) => id === characterId) ?? ownCharacters[0];
  const checkOptions = character ? characterCheckOptions(character) : [];
  const [checkOptionId, setCheckOptionId] = useState("");
  const selectedCheck = checkOptions.find(({ id }) => id === checkOptionId);
  const [goal, setGoal] = useState("");
  const [approach, setApproach] = useState("");
  const [pushReason, setPushReason] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (character && character.id !== characterId) setCharacterId(character.id);
  }, [character, characterId]);

  useEffect(() => {
    if (checkOptionId && !selectedCheck) setCheckOptionId("");
  }, [checkOptionId, selectedCheck]);

  const run = async (operation: () => Promise<unknown>) => {
    if (!session || busy || readOnly) return;
    setBusy(true);
    onError?.(undefined);
    try { await operation(); }
    catch (error) { onError?.(friendlyInvestigationError(error)); }
    finally { setBusy(false); }
  };

  // For a non-host, session.rollDice resolves as soon as the command reaches
  // the transport — long before the host's dice.result comes back. A busy flag
  // cleared in `finally` would therefore re-enable the roll button within
  // microseconds, and a second click on a laggy relay produces a confusing
  // "someone just modified this" rejection. Instead the in-flight request ID
  // is held (via a ref, so a same-tick double click cannot slip past React's
  // batched state) until the world state shows the roll resolved or closed,
  // the submit fails locally, or a grace window elapses (a genuinely lost
  // command should become retryable).
  const [rollingRequestId, setRollingRequestId] = useState<string>();
  const rollingRef = useRef<string>();
  const clearRolling = (requestId: string) => {
    if (rollingRef.current !== requestId) return;
    rollingRef.current = undefined;
    setRollingRequestId((current) => (current === requestId ? undefined : current));
  };
  const beginAuthorizedRoll = (
    requestId: string,
    payload: Parameters<RoomSessionV2["rollDice"]>[0],
  ) => {
    if (!session || busy || readOnly || rollingRef.current !== undefined) return;
    rollingRef.current = requestId;
    setRollingRequestId(requestId);
    onError?.(undefined);
    void session.rollDice(payload).catch((error: unknown) => {
      onError?.(friendlyInvestigationError(error));
      clearRolling(requestId);
    });
  };
  useEffect(() => {
    if (rollingRequestId === undefined) return;
    const timer = globalThis.setTimeout(() => clearRolling(rollingRequestId), ROLL_SETTLE_GRACE_MS);
    return () => globalThis.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one grace window per in-flight roll
  }, [rollingRequestId]);
  useEffect(() => {
    if (rollingRequestId === undefined) return;
    if (
      world.checkAuthorizations.get(rollingRequestId)?.resolvedByEventId !== undefined
      || world.checkClosures.has(rollingRequestId)
    ) clearRolling(rollingRequestId);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reacts to world updates settling the roll
  }, [rollingRequestId, world]);

  const actionClues = useKeeperActionClues({ session, world, eventViews, modulePackage, readOnly, onError });
  const pending = [...world.checkRequests.values()].filter(({ requestId }) => !world.checkAuthorizations.has(requestId) && !world.checkClosures.has(requestId));
  const ownPending = pending.filter(({ requesterSeatId }) => requesterSeatId === session?.localSeat.seatId);
  const ready = [...world.checkAuthorizations.values()].filter(({ requestId, requesterSeatId, resolvedByEventId }) =>
    requesterSeatId === session?.localSeat.seatId
      && resolvedByEventId === undefined
      && !world.checkClosures.has(requestId),
  );
  const latestOwnCompletedAuthorization = [...world.checkAuthorizations.values()].filter(({ requestId, requesterSeatId, resolvedByEventId }) =>
    requesterSeatId === session?.localSeat.seatId
      && resolvedByEventId !== undefined
      && !world.checkClosures.has(requestId),
  ).at(-1);
  const latestOwnCompletedRequest = latestOwnCompletedAuthorization
    ? world.checkRequests.get(latestOwnCompletedAuthorization.requestId)
    : undefined;
  const pushCandidate = latestOwnCompletedAuthorization?.resolvedSuccess === false
    && latestOwnCompletedRequest !== undefined
    && latestOwnCompletedRequest.pushOfRequestId === undefined
    && world.checkOutcomes.has(latestOwnCompletedRequest.requestId)
    && !hasLiveOrConsumedPushV2(world, latestOwnCompletedRequest.requestId)
    ? latestOwnCompletedRequest
    : undefined;
  const readyPushCount = ready.filter(({ requestId }) => world.checkRequests.get(requestId)?.pushOfRequestId !== undefined).length;
  const pendingPushCount = pending.filter(({ pushOfRequestId }) => pushOfRequestId !== undefined).length;
  // Host view of every ruling still waiting for its dice. A mis-clicked
  // difficulty would otherwise be a dead end: the protocol forbids
  // re-authorizing, so the way out is an explicit cancellation.
  const authorizedAwaitingRoll = sessionCanKeep(session)
    ? [...world.checkAuthorizations.values()].filter(({ requestId, resolvedByEventId }) =>
        resolvedByEventId === undefined && !world.checkClosures.has(requestId))
    : [];

  useEffect(() => {
    setPushReason("");
  }, [pushCandidate?.requestId]);

  const isPlayerChoosingAction = Boolean(
    session
      && !sessionCanKeep(session)
      && ownPending.length === 0
      && ready.length === 0,
  );
  const heading = sessionCanKeep(session)
    ? pending.length > 0 ? pendingPushCount > 0 ? `需要说明强推代价 · ${pendingPushCount}` : `需要你裁定的行动 · ${pending.length}` : "等待调查员行动"
    : readyPushCount > 0 ? "先决定是否承担强推代价"
      : ready.length > 0 ? "KP 已允许你掷骰"
      : ownPending.length > 0 ? "行动已交给 KP"
        : waitingForKeeperOutcome ? "检定已完成，可以继续行动"
        : pushCandidate ? "第一次检定失败了"
        : "你想怎么做？";

  return <Panel className="mb-4 grid gap-3 border-brass/25 p-4" aria-label={sessionCanKeep(session) ? "KP 裁定行动" : "我的行动"}>
    <div className="flex items-center gap-2"><Dices className="h-4 w-4 text-brass" /><h2 className="text-sm font-semibold">{heading}</h2></div>
    <p className="text-xs leading-5 text-zinc-500">{sessionCanKeep(session)
      ? pending.length > 0 ? pendingPushCount > 0 ? "说明再次失败的后果，再让调查员决定是否强推。" : "你可以直接说明结果，也可以请调查员掷骰。" : "调查员提交需要裁定的行动后，会在这里出现。"
      : readyPushCount > 0 ? "确认再次失败的代价，再决定是否强推。"
        : ready.length > 0 ? "KP 已确认检定。掷骰后，结果将按这次行动的可见范围显示。"
        : ownPending.length > 0 ? "KP 会决定直接给出结果，还是让你掷骰。等待时仍可在现场继续交谈。"
          : waitingForKeeperOutcome ? "骰点已记录。结果明确后可以继续行动。想强推时，请先等 KP 记录失败的后果。"
          : pushCandidate ? "换一种做法可以申请强推。了解再次失败的代价后，你仍可放弃。"
          : "平常交流可以直接发言。需要 KP 裁定时，在这里说明你的行动。"}</p>

    {!readOnly && session && !sessionCanKeep(session) && (isPlayerChoosingAction || ownPending.length > 0) && <div className="grid gap-2 rounded border border-zinc-800 bg-zinc-950/50 p-3">
      {isPlayerChoosingAction && pushCandidate && <section aria-label="失败后可以申请强推" className="grid gap-2 rounded-lg border border-amber-800/60 bg-amber-950/15 p-3">
        <div>
          <h3 className="text-sm font-semibold text-amber-100">要换一种做法再试一次吗？</h3>
          <p className="mt-1 text-xs leading-5 text-zinc-400">刚才的 {latestOwnCompletedAuthorization?.skillName ?? pushCandidate.skillName} 检定没有成功。想再试一次？请说明这次准备怎样改变做法。</p>
        </div>
        <Textarea aria-label="强推的新做法" value={pushReason} maxLength={1_000} onChange={(event) => setPushReason(event.target.value)} placeholder="例如：不再撬锁；我卸下铰链销，从门背面拨开锁舌。" />
        <Button disabled={busy || !pushReason.trim()} onClick={() => void run(async () => {
          await session.submitConfirmed({
            type: "check.requested",
            audience: pushCandidate.audience,
            payload: {
              requestId: crypto.randomUUID(),
              characterId: pushCandidate.characterId,
              characterName: pushCandidate.characterName,
              skillName: latestOwnCompletedAuthorization?.skillName ?? pushCandidate.skillName,
              proposedTarget: latestOwnCompletedAuthorization?.target ?? pushCandidate.proposedTarget,
              goal: pushCandidate.goal ?? pushCandidate.reason,
              approach: pushReason.trim(),
              suggestedSkillName: latestOwnCompletedAuthorization?.skillName ?? pushCandidate.skillName,
              reason: pushReason.trim(),
              pushOfRequestId: pushCandidate.requestId,
            },
          });
          setPushReason("");
        })}>换一种做法申请强推</Button>
      </section>}
      {isPlayerChoosingAction && (character ? <>
        {pushCandidate && <p className="pt-1 text-xs text-zinc-500">不想强推也没关系，可以直接在下面开始另一项行动。</p>}
        <Field label="想达到什么？" hint="行动和裁定结果全桌可见。"><Input aria-label="行动目标" value={goal} maxLength={1_000} onChange={(event) => setGoal(event.target.value)} placeholder="例如：确认唱片机最近是否被人动过。" /></Field>
        <Field label="准备怎么做？"><Textarea aria-label="你想怎么做" value={approach} maxLength={1_000} onChange={(event) => setApproach(event.target.value)} placeholder="例如：我贴近唱片机，检查螺丝和外壳有没有新留下的拆卸痕迹。" /></Field>
        {ownCharacters.length > 1 && <Field label="由哪位调查员行动"><select aria-label="行动角色" className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={character.id} onChange={(event) => {
          const nextCharacter = ownCharacters.find(({ id }) => id === event.target.value);
          setCharacterId(event.target.value);
          setCheckOptionId("");
        }}>{ownCharacters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>}
        <Field label="建议技能（选填）"><select aria-label="使用技能或属性" className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={selectedCheck?.id ?? ""} onChange={(event) => setCheckOptionId(event.target.value)}><option value="">不确定，让 KP 决定</option>{checkOptions.map((option) => <option key={option.id} value={option.id}>{option.name} · {option.value}{characteristicBandSuffix(option.name, option.value)}</option>)}</select></Field>
        <p className="text-xs leading-5 text-zinc-500">不确定用什么技能时，交给 KP 判断即可。</p>
        <Button disabled={busy || !goal.trim() || !approach.trim()} onClick={() => void run(async () => {
          const skillName = selectedCheck?.name.trim() ?? "";
          await session.submitConfirmed({
            type: "check.requested",
            audience: { kind: "room" },
            payload: {
              requestId: crypto.randomUUID(),
              characterId: character.id,
              characterName: character.name,
              skillName,
              ...(skillName && selectedCheck ? { proposedTarget: selectedCheck.value, suggestedSkillName: skillName } : {}),
              goal: goal.trim(),
              approach: approach.trim(),
              reason: approach.trim(),
            },
          });
          setGoal("");
          setApproach("");
          setCheckOptionId("");
        })}>请 KP 裁定</Button>
      </> : <p className="text-xs text-amber-300">先点自己的座位，选择或创建调查员。</p>)}
      {ownPending.length > 0 && <section className="grid gap-2" aria-label="等待 KP 裁定的行动">{ownPending.map((request) => <article key={request.requestId} className="rounded bg-zinc-900/70 p-3">{request.pushOfRequestId && <span className="mb-2 inline-flex rounded bg-amber-950 px-2 py-1 text-[10px] font-semibold text-amber-200">强推申请</span>}<p className="text-[11px] font-semibold text-zinc-500">目标</p><p className="mt-1 text-xs leading-5 text-zinc-200">{request.goal ?? request.reason}</p><p className="mt-2 text-[11px] font-semibold text-zinc-500">做法</p><p className="mt-1 text-xs leading-5 text-zinc-300">{request.approach ?? request.reason}</p><p className="mt-2 text-[11px] text-zinc-500">{request.suggestedSkillName ? `你建议使用 ${request.suggestedSkillName}${request.proposedTarget ? `（${request.proposedTarget}）` : ""}` : "由 KP 决定是否检定及采用的技能"}{request.pushOfRequestId ? "；KP 正在确定再次失败的代价" : ""}</p><button type="button" disabled={busy} onClick={() => void run(() => session.submitConfirmed({ type: "check.closed", audience: request.audience, payload: { requestId: request.requestId, outcome: "cancelled", note: request.pushOfRequestId ? "调查员在得知失败代价前撤回了强推申请。" : "调查员撤回了行动申请。" } }))} className="mt-2 text-xs text-zinc-500 hover:text-zinc-200">{request.pushOfRequestId ? "撤回强推申请" : "撤回这个行动"}</button></article>)}</section>}
    </div>}

    {sessionCanKeep(session) && pending.length > 0 && <div className="grid gap-2">
      <h3 className="text-xs font-semibold text-amber-200">待 KP 处理</h3>
      {pending.map((request) => <div key={request.requestId} className="grid gap-2"><CheckRequestCard request={request} character={world.latestCharacters.get(request.characterId)} originalRequest={request.pushOfRequestId ? world.checkRequests.get(request.pushOfRequestId) : undefined} busy={busy || readOnly} onAuthorize={(decision) => void run(async () => {
        await session.submitConfirmed({
          type: "check.authorized",
          audience: request.audience,
          payload: { requestId: request.requestId, ...decision },
        });
      })} onClose={(outcome, note) => void run(() => session.submitConfirmed({
        type: "check.closed",
        audience: request.audience,
        payload: { requestId: request.requestId, outcome, note },
      }))} />{actionClues(request.requestId)}</div>)}
    </div>}

    {sessionCanKeep(session) && authorizedAwaitingRoll.length > 0 && <div className="grid gap-2">
      <h3 className="text-xs font-semibold text-zinc-400">已裁定，等待调查员掷骰</h3>
      {authorizedAwaitingRoll.map((authorization) => {
        const request = world.checkRequests.get(authorization.requestId);
        if (!request) return null;
        const modifierLabel = bonusPenaltyLabelV2(authorization);
        const isPush = request.pushOfRequestId !== undefined;
        return <div key={authorization.requestId} className="flex flex-wrap items-center justify-between gap-2 rounded border border-zinc-800 bg-zinc-950/50 p-3 text-xs" aria-label={`等待掷骰：${request.characterName}`}>
          <p className="text-zinc-300">
            {request.characterName} · {isPush ? "强推 " : ""}{authorization.skillName ?? request.skillName} {authorization.target} · {difficultyLabel(authorization.requiredDifficulty)}{modifierLabel ? ` · ${modifierLabel}` : ""}
          </p>
          <Button className="h-8 px-2 text-[11px]" variant="ghost" disabled={busy || readOnly} onClick={() => void run(() => session.submitConfirmed({
            type: "check.closed",
            audience: request.audience,
            payload: { requestId: request.requestId, outcome: "cancelled", note: "KP 撤回了这次裁定；请重新提交行动，再由 KP 重新裁定。" },
          }))}>撤回裁定</Button>
          <div className="w-full empty:hidden">{actionClues(request.requestId)}</div>
        </div>;
      })}
    </div>}

    {actionClues()}
    {ready.map((authorization) => {
      const request = world.checkRequests.get(authorization.requestId);
      if (!request) return null;
      const authorizedSkillName = authorization.skillName ?? request.skillName;
      const modifierLabel = bonusPenaltyLabelV2(authorization);
      const isRolling = rollingRequestId === request.requestId;
      const cardBusy = busy || readOnly || rollingRequestId !== undefined;
      if (request.pushOfRequestId !== undefined) {
        return <div key={authorization.requestId} className="grid gap-3 rounded border border-amber-700/60 bg-amber-950/20 p-3 text-xs" aria-label="决定是否进行强推">
          <div>
            <span className="inline-flex rounded bg-amber-900/60 px-2 py-1 text-[10px] font-semibold text-amber-100">是否强推？</span>
            <p className="mt-2 font-semibold text-zinc-200">你的新做法：{request.approach ?? request.reason}</p>
            <p className="mt-1 text-zinc-500">检定 {authorizedSkillName} {authorization.target} · {difficultyLabel(authorization.requiredDifficulty)}{modifierLabel ? ` · ${modifierLabel}` : ""}</p>
          </div>
          <div className="rounded-lg border border-red-800/60 bg-red-950/25 p-3">
            <p className="text-[10px] font-semibold uppercase tracking-wide text-red-300">如果再次失败</p>
            <p className="mt-1 whitespace-pre-wrap text-sm leading-6 text-red-100">{authorization.failureConsequence}</p>
          </div>
          {authorization.note && <p className="text-zinc-400">KP 补充：{authorization.note}</p>}
          <div className="flex flex-wrap gap-2">
            <Button disabled={cardBusy || !authorization.failureConsequence?.trim()} onClick={() => beginAuthorizedRoll(request.requestId, {
              expression: "1d100",
              reason: `强推 ${authorizedSkillName}：${request.approach ?? request.reason}`,
              bonusDice: authorization.bonusDice,
              penaltyDice: authorization.penaltyDice,
              target: authorization.target,
              requiredDifficulty: authorization.requiredDifficulty,
              checkRequestId: request.requestId,
            })}><Dices className="mr-2 h-4 w-4" />{isRolling ? "正在掷骰…" : "接受代价并强推"}</Button>
            <Button variant="secondary" disabled={cardBusy} onClick={() => void run(() => session!.submitConfirmed({
              type: "check.closed",
              audience: request.audience,
              payload: { requestId: request.requestId, outcome: "cancelled", note: "调查员知晓再次失败的代价后，决定不进行强推。" },
            }))}>不强推</Button>
          </div>
        </div>;
      }
      return <div key={authorization.requestId} className="grid gap-2 rounded border border-emerald-800/60 bg-emerald-950/15 p-3 text-xs" aria-label="KP 已允许的检定">
        <p className="font-semibold text-emerald-200">KP 已允许：{authorizedSkillName} {authorization.target} · {difficultyLabel(authorization.requiredDifficulty)}{modifierLabel ? ` · ${modifierLabel}` : ""}</p>
        <p className="text-zinc-400">目标：{request.goal ?? request.reason}</p>
        <p className="text-zinc-400">做法：{request.approach ?? request.reason}</p>
        {authorization.note && <p className="text-zinc-400">KP 补充：{authorization.note}</p>}
        <div className="flex flex-wrap gap-2">
          <Button disabled={cardBusy} onClick={() => beginAuthorizedRoll(request.requestId, {
            expression: "1d100",
            reason: `${authorizedSkillName}：${request.approach ?? request.reason}`,
            bonusDice: authorization.bonusDice,
            penaltyDice: authorization.penaltyDice,
            target: authorization.target,
            requiredDifficulty: authorization.requiredDifficulty,
            checkRequestId: request.requestId,
          })}><Dices className="mr-2 h-4 w-4" />{isRolling ? "正在掷骰…" : `掷骰：${authorizedSkillName}（${authorization.target}）`}</Button>
          <Button variant="secondary" disabled={cardBusy} onClick={() => void run(() => session!.submitConfirmed({
            type: "check.closed",
            audience: request.audience,
            payload: { requestId: request.requestId, outcome: "cancelled", note: "调查员放弃了这次检定。" },
          }))}>放弃这次检定</Button>
        </div>
      </div>;
    })}
  </Panel>;
}

// 历史公开卡片只能清除残留引用，不从当前 KP 模组补入未公开的名称。
const publicCardText = createPublicTextResolver();

export function PublicClueBoardV2({
  world,
  session,
  board,
  readOnly = false,
  onError,
  resolveAsset,
}: {
  readonly world: RoomWorldStateV2;
  readonly session?: RoomSessionV2;
  readonly board?: BoardV1;
  readonly readOnly?: boolean;
  readonly onError?: (message?: string) => void;
  readonly resolveAsset?: ResolveRoomAssetV2;
}) {
  const clues = [...world.artifacts.values()].filter((artifact) => artifact.kind === "clue" && !artifact.archived && artifact.audience.kind === "room");
  const ownCharacters = session
    ? tableCharacters(world).filter(({ ownerPeerId }) => ownerPeerId === session.localSeat.seatId)
    : [];
  const [characterId, setCharacterId] = useState(ownCharacters[0]?.id ?? "");
  const character = ownCharacters.find(({ id }) => id === characterId) ?? ownCharacters[0];
  const [caseFileView, setCaseFileView] = useState<"all" | "personal">("all");
  const [busy, setBusy] = useState(false);
  const personal = character
    ? clues.filter((artifact) => (world.clueClaims.get(artifact.artifactId) ?? []).some(({ seatId, characterId: claimedCharacterId }) =>
        seatId === session?.localSeat.seatId && claimedCharacterId === character.id,
      ))
    : [];
  const showingPersonal = caseFileView === "personal" && Boolean(session && !sessionCanKeep(session));
  const displayedClues = showingPersonal ? personal : clues;

  const run = async (operation: () => Promise<unknown>) => {
    if (!session || busy || readOnly) return;
    setBusy(true);
    onError?.(undefined);
    try { await operation(); }
    catch (error) { onError?.(friendlyInvestigationError(error)); }
    finally { setBusy(false); }
  };

  return <Panel className="grid gap-3 p-4" aria-label="调查案卷">
    <div className="flex items-start justify-between gap-2"><div><h2 className="font-serif text-lg">调查案卷</h2><p className="mt-1 max-w-2xl text-xs leading-5 text-zinc-500">这里的线索全桌可见。加入「我的重点」后，大家也能看到谁在追查它。</p></div><span aria-label={`共 ${clues.length} 条公开线索`} className="shrink-0 rounded bg-zinc-900 px-2 py-1 text-xs text-brass">{clues.length} 条</span></div>
    {session && !sessionCanKeep(session) && <div role="group" aria-label="调查案卷视图" className="grid grid-cols-2 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
      <button type="button" aria-pressed={!showingPersonal} onClick={() => setCaseFileView("all")} className={`rounded-md px-3 py-2 text-xs font-medium transition ${!showingPersonal ? "bg-brass/15 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}>全部线索 <span aria-hidden="true">· {clues.length}</span></button>
      <button type="button" aria-pressed={showingPersonal} onClick={() => setCaseFileView("personal")} className={`rounded-md px-3 py-2 text-xs font-medium transition ${showingPersonal ? "bg-brass/15 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}>我的重点 <span aria-hidden="true">· {personal.length}</span></button>
    </div>}
    {ownCharacters.length > 1 && <label className="grid max-w-sm gap-1 text-xs text-zinc-500">整理哪位调查员的重点？<select aria-label="整理哪位调查员的重点" className="h-9 rounded border border-zinc-700 bg-zinc-950 px-2 text-xs text-zinc-200" value={character?.id ?? ""} onChange={(event) => setCharacterId(event.target.value)}>{ownCharacters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
    {session && !sessionCanKeep(session) && ownCharacters.length === 0 && !showingPersonal && <div role="status" className="rounded-lg border border-amber-900/50 bg-amber-950/10 p-3 text-xs leading-5 text-amber-200">
      你仍然可以阅读共同案卷。想整理「我的重点」，先点自己的座位，选择或创建调查员。
    </div>}
    <div className="grid gap-2 md:grid-cols-2" aria-label={showingPersonal ? "我的重点列表" : "全部线索列表"}>
      {displayedClues.length === 0 && <div className="rounded-lg border border-dashed border-zinc-800 p-4 md:col-span-2">
        {showingPersonal ? <>
          <p className="text-sm text-zinc-400">{!character ? "还不能整理我的重点。" : clues.length === 0 ? "共同案卷还没有公开线索。" : "我的重点还是空的。"}</p>
          <p className="mt-1 text-xs leading-5 text-zinc-600">{!character
            ? "先点自己的座位，选择或创建调查员。也可以切回全部线索继续阅读。"
            : clues.length === 0
              ? "KP 公开新发现后，它会先出现在全部线索中。"
              : "切回全部线索，遇到值得追查的内容时点“加入我的重点”。"}</p>
          <Button className="mt-3 h-8 text-xs" variant="secondary" onClick={() => setCaseFileView("all")}>查看全部线索</Button>
        </> : <>
          <p className="text-sm text-zinc-400">共同案卷还是空的。</p>
          <p className="mt-1 text-xs leading-5 text-zinc-600">{sessionCanKeep(session)
            ? "有新发现时，可以从「线索与纸条」选一条公开给全桌。"
            : session
              ? "先从现场开始调查；KP 公开新发现后，线索会自动出现在这里。"
              : "这份记录中没有公开线索。"}</p>
        </>}
      </div>}
      {displayedClues.map((artifact, index) => {
        const claims = world.clueClaims.get(artifact.artifactId) ?? [];
        const claimed = claims.some(({ seatId, characterId: claimedCharacterId }) => seatId === session?.localSeat.seatId && claimedCharacterId === character?.id);
        const placed = board?.kind === "evidence" && board.items.some((item) => item.reference.kind === "artifact" && item.reference.artifactId === artifact.artifactId);
        const claimNames = [...new Set(claims.map(({ characterName }) => characterName))];
        return <article key={artifact.artifactId} className="rounded-lg border border-emerald-900/40 bg-emerald-950/10 p-3">
          <div className="flex items-center gap-2"><Eye className="h-3.5 w-3.5 text-emerald-300" /><h3 className="text-sm font-semibold text-emerald-100">{publicCardText(artifact.title) || "线索"}</h3></div>
          <p className="mt-2 whitespace-pre-wrap text-xs leading-5 text-zinc-300">{publicCardText(artifact.body)}</p>
          <ArtifactAttachmentViewerV2 artifact={artifact} resolveAsset={resolveAsset} />
          {claimNames.length > 0 && <p className="mt-2 text-xs text-zinc-500">正在重点追查：{claimNames.join("、")}</p>}
          {!readOnly && session && !sessionCanKeep(session) && <Button
            className="mt-2 h-8 text-xs"
            variant={claimed ? "ghost" : "secondary"}
            disabled={busy || !character}
            onClick={() => void run(() => session.submitConfirmed(claimed ? {
              type: "clue.unclaimed",
              audience: { kind: "room" },
              payload: { artifactId: artifact.artifactId, characterId: character!.id, characterName: character!.name },
            } : {
              type: "clue.claimed",
              audience: { kind: "room" },
              payload: { artifactId: artifact.artifactId, characterId: character!.id, characterName: character!.name },
            }))}
          >{claimed ? <Check className="mr-1.5 h-3.5 w-3.5" /> : <PackagePlus className="mr-1.5 h-3.5 w-3.5" />}{claimed ? "移出我的重点" : "加入我的重点"}</Button>}
          {!readOnly && session && board?.kind === "evidence" && <Button className="mt-2 h-8 text-xs" variant="ghost" disabled={busy || placed} onClick={() => void run(() => placeArtifactOnBoardV2(session, board.boardId, artifact, { x: 220 + (index % 3) * 360, y: 180 + Math.floor(index / 3) * 230 }))}>{placed ? "已放到大家的推理板" : "放到大家的推理板"}</Button>}
        </article>;
      })}
    </div>
  </Panel>;
}

export async function attachEntityPresentationV2(
  session: RoomSessionV2,
  entity: RoomEntityV2,
  sceneEntityId: string,
): Promise<RoomEntityV2> {
  const world = session.world;
  if (world.activeSceneEntityId !== sceneEntityId) {
    throw new Error("当前舞台已变更，请重新选择地点");
  }
  let current = world.entities.get(entity.entityId) ?? entity;
  if (isEntityOnStageV2(world, current.entityId, sceneEntityId)) return current;
  const currentIds = Array.isArray(current.data.presentedInSceneEntityIds)
    ? current.data.presentedInSceneEntityIds.filter((value): value is string => typeof value === "string")
    : [];
  // 旧式单次登场仍沿用普通名片更新，只有清场后的两次写入需要绑定舞台版本。
  const refresh = current.kind === "location" && currentIds.includes(sceneEntityId);
  const expectedStageRevision = world.stageRevision;
  if (refresh) {
    if (world.publicStageEntityId !== sceneEntityId) throw new Error("当前舞台已变更，请重新选择地点");
    // 清场后的旧标记只是历史；先更新名片移除标记，再显式添加，才能恢复当前在场集合。
    const cleared = { ...current, revision: current.revision + 1,
      data: { ...current.data, presentedInSceneEntityIds: currentIds.filter(id => id !== sceneEntityId) } };
    await session.submitConfirmed({ type: "entity.upserted", audience: cleared.audience,
      payload: { entity: cleared, presentation: "profile", expectedStageRevision } });
    const after = session.world;
    const latest = after.entities.get(current.entityId);
    // 等待确认期间换幕或名片被另一位 KP 修改时，停止续写，保留最新状态。
    if (after.publicStageEntityId !== sceneEntityId || after.activeSceneEntityId !== sceneEntityId
      || after.stageRevision !== expectedStageRevision || !latest || latest.revision !== cleared.revision) {
      throw new Error("舞台或地点已变更，请重新选择地点");
    }
    current = latest;
  }
  const next: RoomEntityV2 = {
    ...current,
    revision: current.revision + 1,
    data: {
      ...current.data,
      // This is a public presentation link, not ownership. An NPC/location
      // remains independent and may appear in several scenes or boards.
      presentedInSceneEntityIds: [...currentIds.filter(id => id !== sceneEntityId), sceneEntityId],
    },
  };
  await session.submitConfirmed({ type: "entity.upserted", audience: next.audience,
    payload: { entity: next, ...(refresh && { presentation: "profile", expectedStageRevision }) } });
  return session.world.entities.get(next.entityId) ?? next;
}

async function placeArtifactOnBoardV2(session: RoomSessionV2, boardId: string, artifact: RoomArtifactV2, point: BoardPointV1) {
  const board = session.world.boards.get(boardId);
  if (!board || board.kind !== "evidence" || board.archived) throw new Error("当前没有可用的推理板，请先打开一个线索画面");
  if (!isAudienceSubsetV2(board.audience, artifact.audience)) throw new Error("这条线索只给部分人看，不能放到所有人可见的推理板上");
  const item: BoardItemV1 = {
    schemaVersion: 1,
    itemId: crypto.randomUUID(),
    reference: { kind: "artifact", artifactId: artifact.artifactId },
    label: artifact.title,
    position: clampBoardPoint(point, board),
    size: { width: 310, height: 180 },
    rotationDegrees: 0,
    scale: 1,
    zIndex: board.items.length,
    locked: false,
    audience: board.audience,
    extensions: { roomRole: "clue-card" },
  };
  await session.submitConfirmed({ type: "board.item.upserted", audience: board.audience, payload: { boardId, boardRevision: board.revision + 1, item } });
}

function CheckRequestCard({ request, character, originalRequest, busy, onAuthorize, onClose }: {
  readonly request: CheckRequestV2;
  readonly character?: Coc7Character;
  readonly originalRequest?: CheckRequestV2;
  readonly busy: boolean;
  readonly onAuthorize: (decision: {
    skillName: string;
    target: number;
    requiredDifficulty: CheckDifficulty;
    bonusDice: number;
    penaltyDice: number;
    note: string;
    failureConsequence?: string;
  }) => void;
  readonly onClose: (outcome: "no-roll" | "declined", note: string) => void;
}) {
  const isPush = request.pushOfRequestId !== undefined;
  const availableChecks = character ? characterCheckOptions(character) : [];
  const suggestedSkillName = [request.suggestedSkillName, request.skillName].find(hasConcreteSkill);
  const suggestedCheck = availableChecks.find(({ name }) => name === suggestedSkillName);
  const [checkOptionId, setCheckOptionId] = useState(suggestedCheck?.id ?? availableChecks[0]?.id ?? "legacy");
  const selectedCheck = availableChecks.find(({ id }) => id === checkOptionId)
    ?? { id: "legacy", name: suggestedSkillName ?? "", value: request.proposedTarget ?? 50 };
  const [target, setTarget] = useState(suggestedCheck?.value ?? request.proposedTarget ?? selectedCheck.value);
  const [modifier, setModifier] = useState(0);
  const [decisionMode, setDecisionMode] = useState<"result" | "roll" | "declined">(isPush ? "roll" : "result");
  const [rulingText, setRulingText] = useState("");
  const [rollNote, setRollNote] = useState("");
  const [failureConsequence, setFailureConsequence] = useState("");
  const authorize = (requiredDifficulty: CheckDifficulty) => onAuthorize({
    skillName: selectedCheck.name,
    target,
    requiredDifficulty,
    bonusDice: Math.max(0, modifier),
    penaltyDice: Math.max(0, -modifier),
    note: rollNote.trim() || (isPush ? "KP 已说明强推再次失败的代价。" : "KP 已允许本次检定。"),
    ...(isPush ? { failureConsequence: failureConsequence.trim() } : {}),
  });
  const approvalDisabled = busy || !hasConcreteSkill(selectedCheck.name) || (isPush && !failureConsequence.trim());
  return <article className={`rounded border p-3 text-xs ${isPush ? "border-amber-700/60 bg-amber-950/25" : "border-amber-900/50 bg-amber-950/15"}`} aria-label={isPush ? `强推申请：${request.characterName}` : `检定申请：${request.characterName}`}>
    <div className="flex flex-wrap items-center gap-2"><UserRound className="h-3.5 w-3.5 text-brass" /><b>{request.characterName} 提交了一项行动</b>{isPush && <span className="rounded bg-amber-900/60 px-2 py-1 text-[10px] font-semibold text-amber-100">强推申请</span>}</div>
    <div className="mt-2 grid gap-2 rounded-lg bg-black/20 p-3">
      <div><span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-600">想达到</span><p className="mt-1 text-zinc-200">{request.goal ?? originalRequest?.goal ?? request.reason}</p></div>
      {isPush && originalRequest && <div><span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-600">第一次做法</span><p className="mt-1 text-zinc-500">{originalRequest.approach ?? originalRequest.reason}</p></div>}
      <div><span className="text-[10px] font-semibold uppercase tracking-wide text-zinc-600">{isPush ? "改用做法" : "准备这样做"}</span><p className="mt-1 text-zinc-300">{request.approach ?? request.reason}</p></div>
      <p className="text-[11px] text-zinc-500">{suggestedSkillName ? `玩家建议：${suggestedSkillName}${request.proposedTarget ? ` ${request.proposedTarget}` : ""}` : "玩家没有指定技能，由 KP 裁定。"}</p>
    </div>
    <div role="group" aria-label={`如何裁定 ${request.characterName} 的行动`} className="mt-3 grid grid-cols-3 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
      <button type="button" aria-pressed={decisionMode === "result"} disabled={busy} onClick={() => setDecisionMode("result")} className={`rounded px-2 py-2 text-[11px] font-medium ${decisionMode === "result" ? "bg-emerald-950 text-emerald-200" : "text-zinc-500 hover:text-zinc-200"}`}>直接给结果</button>
      <button type="button" aria-pressed={decisionMode === "roll"} disabled={busy} onClick={() => setDecisionMode("roll")} className={`rounded px-2 py-2 text-[11px] font-medium ${decisionMode === "roll" ? "bg-brass/15 text-brass" : "text-zinc-500 hover:text-zinc-200"}`}>需要检定</button>
      <button type="button" aria-pressed={decisionMode === "declined"} disabled={busy} onClick={() => setDecisionMode("declined")} className={`rounded px-2 py-2 text-[11px] font-medium ${decisionMode === "declined" ? "bg-zinc-800 text-zinc-200" : "text-zinc-500 hover:text-zinc-200"}`}>当前不可行</button>
    </div>
    {decisionMode === "result" && <div className="mt-3 grid gap-2 rounded-lg border border-emerald-900/50 bg-emerald-950/10 p-3">
      <Field label="玩家现在直接得到什么结果？" hint="这段结果会发给能看到本次行动的人。"><Textarea aria-label={`直接结果：${request.characterName}`} aria-required="true" value={rulingText} maxLength={4_000} onChange={(event) => setRulingText(event.target.value)} placeholder="例如：信件就摊在桌面上，你不用检定便看见了落款和日期。" /></Field>
      <Button className="justify-self-start" disabled={busy || !rulingText.trim()} onClick={() => onClose("no-roll", rulingText.trim())}>无需掷骰，直接给出结果</Button>
    </div>}
    {decisionMode === "declined" && <div className="mt-3 grid gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3">
      <Field label="为什么当前不可行？" hint="指出眼前限制，玩家便能换一种目标或做法。"><Textarea aria-label={`不可行原因：${request.characterName}`} aria-required="true" value={rulingText} maxLength={4_000} onChange={(event) => setRulingText(event.target.value)} placeholder="例如：门从里面焊死，撬锁无法解决；需要寻找另一条进入路线。" /></Field>
      <Button className="justify-self-start" variant="secondary" disabled={busy || !rulingText.trim()} onClick={() => onClose("declined", rulingText.trim())}>说明原因并退回行动</Button>
    </div>}
    {decisionMode === "roll" && <div className="mt-3 grid gap-3 rounded-lg border border-amber-900/40 bg-amber-950/10 p-3">
      <div className="grid gap-2 sm:grid-cols-3">
        <Field label="实际采用的技能"><select aria-label={`实际检定技能：${request.characterName}`} className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={selectedCheck.id} onChange={(event) => {
          const next = availableChecks.find(({ id }) => id === event.target.value);
          setCheckOptionId(event.target.value);
          if (next) setTarget(next.value);
        }}>{availableChecks.length > 0 ? availableChecks.map((option) => <option key={option.id} value={option.id}>{option.name} · {option.value}{characteristicBandSuffix(option.name, option.value)}</option>) : <option value="legacy">{selectedCheck.name} · {selectedCheck.value}</option>}</select></Field>
        <Field label="采用的角色卡数值"><Input aria-label={`检定目标：${request.characterName}`} type="number" min={1} max={100} value={target} onChange={(event) => setTarget(clampTarget(Number(event.target.value)))} /></Field>
        <Field label="奖惩骰"><select aria-label={`奖惩骰：${request.characterName}`} className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={modifier} onChange={(event) => setModifier(Number(event.target.value))}><option value={2}>2 个奖励骰</option><option value={1}>1 个奖励骰</option><option value={0}>无奖惩骰</option><option value={-1}>1 个惩罚骰</option><option value={-2}>2 个惩罚骰</option></select></Field>
      </div>
      <Input aria-label={`KP 裁定说明：${request.characterName}`} value={rollNote} maxLength={4_000} onChange={(event) => setRollNote(event.target.value)} placeholder={isPush ? "可选：补充难度或适用范围" : "可选：说明风险、范围或失败表现"} />
      {isPush && <div className="grid gap-1.5 rounded-lg border border-red-900/60 bg-red-950/20 p-3">
        <label htmlFor={`push-consequence-${request.requestId}`} className="text-xs font-semibold text-red-200">如果强推再次失败，会发生什么？</label>
        <Textarea id={`push-consequence-${request.requestId}`} aria-label={`强推失败代价：${request.characterName}`} aria-required="true" value={failureConsequence} maxLength={4_000} onChange={(event) => setFailureConsequence(event.target.value)} placeholder="写具体且更严重的后果，例如：工具会折断，巨响惊醒地下沉睡的东西。" />
        <p className="text-[11px] leading-4 text-zinc-500">这段话会先完整展示给调查员；对方接受后才掷骰，也可以选择不强推。</p>
      </div>}
      <div className="flex flex-wrap gap-1"><Button className="h-8 text-xs" disabled={approvalDisabled} onClick={() => authorize("regular")}>{isPush ? "允许强推（常规）" : "常规检定"}</Button><Button className="h-8 text-xs" variant="secondary" disabled={approvalDisabled} onClick={() => authorize("hard")}>{isPush ? "允许强推（困难）" : "需要困难检定"}</Button><Button className="h-8 text-xs" variant="secondary" disabled={approvalDisabled} onClick={() => authorize("extreme")}>{isPush ? "允许强推（极难）" : "需要极难检定"}</Button></div>
      {isPush && !failureConsequence.trim() && <p className="text-[11px] text-amber-300">先写明再次失败的严重代价，才能把强推交给调查员决定。</p>}
    </div>}
  </article>;
}

function clampTarget(value: number) { return Number.isFinite(value) ? Math.max(1, Math.min(100, Math.round(value))) : 1; }
function difficultyLabel(value: CheckDifficulty) { return value === "regular" ? "常规" : value === "hard" ? "困难" : "极难"; }

function friendlyInvestigationError(error: unknown): string {
  if (error instanceof RoomCommandRejectedError) {
    switch (error.code) {
      case "PAUSED": return "房主暂时离线，房间已经暂停。连接恢复后再试。";
      case "FORBIDDEN": return "你现在不能执行这个操作。内容可能只给部分人看，或已被 KP 设为只读。";
      case "CONFLICT": return "另一位成员刚刚更新了这里。等画面刷新后，再试一次。";
      case "INVALID": return "这次操作没有完成，请检查填写的内容后再试。";
      case "INTERNAL": return "这次操作没有完成，请先确认当前内容，再决定是否重试。";
    }
  }
  const message = error instanceof Error ? error.message : "";
  if (/audience|受众/i.test(message)) {
    return "这项内容只给部分人看，不能放到可见范围更大的画面上，以免泄露给其他玩家。";
  }
  if (/revision|conflict|版本冲突/i.test(message)) {
    return "另一位成员刚刚更新了这里。等画面刷新后，再试一次。";
  }
  const reducerExplanation = friendlyHostReducerError(message);
  if (reducerExplanation) return reducerExplanation;
  if (/^(请先|当前画面|当前没有|地点“|人物“|线索“|拖入的场景|房主当前离线|席位认证)/.test(message)) {
    return message;
  }
  // The host applies commands to its own authoritative reducer, so its
  // failures surface as raw errors instead of classified rejections. An
  // unrecognized reason must still be shown — hiding it behind a generic
  // apology leaves the Keeper unable to understand what happened.
  if (message.trim()) return `刚才的操作没有完成：${message.trim()}`;
  return "刚才的操作没有完成，请稍后再试。";
}

/**
 * The host commits commands to the local reducer directly, so protocol guard
 * failures reach it as raw English `Error`s (see packages/protocol
 * room-world-v2.ts / event-log-v2.ts) rather than the classified
 * RoomCommandRejectedError players receive. Translate the known guards into
 * the same friendly copy.
 */
function friendlyHostReducerError(message: string): string | undefined {
  if (/^check request .+ does not exist$/i.test(message) || /^check .+ was (already )?closed$/i.test(message)) {
    return "这项行动刚刚被撤回或已经结束，不需要再处理它。";
  }
  if (/^check .+ was already authorized$/i.test(message)) {
    return "这项行动刚刚已经有了裁定，不能重复裁定。";
  }
  if (/^check .+ was already rolled$/i.test(message)) {
    return "这次检定已经掷过骰了，以先掷出的结果为准。";
  }
  if (/^check .+ was not authorized$/i.test(message)) {
    return "这次检定还没有得到 KP 允许，等 KP 裁定后再掷骰。";
  }
  if (/^duplicate check request /i.test(message)) {
    return "这项行动已经提交过了，等待 KP 处理即可。";
  }
  if (/^a failed check may only be pushed once$/i.test(message)) {
    return "失败的检定只能强推一次，这次机会已经用掉了。";
  }
  if (/^check .+ outcome was already described$/i.test(message)) {
    return "这次检定的结果已经描述过了，不能再描述一次。";
  }
  if (/^check .+ outcome requires a completed roll$/i.test(message)) {
    return "调查员还没有掷骰，先等骰子落定再描述结果。";
  }
  if (/(does not match .* authorization|result does not match its authorization)/i.test(message)) {
    return "KP 刚调整了这次检定，请按最新要求重新确认。";
  }
  if (/^Board .+ is archived$/i.test(message)) {
    return "这个画面已经被收起了，先重新打开或换一个画面。";
  }
  if (/^Board .+ is not visible/i.test(message)) {
    return "这个画面只给部分人看，你现在不能改动它。";
  }
  if (/^character .+ is already referenced by an unowned token/i.test(message)) {
    return "请先让 KP 确认这枚棋子代表哪位调查员。";
  }
  if (/^(only the host may|players may|a player cannot)/i.test(message)) {
    return "你现在不能执行这个操作。内容可能只给部分人看，或已被 KP 设为只读。";
  }
  return undefined;
}

/** Human label for the authorized bonus/penalty dice, if any apply. */
function bonusPenaltyLabelV2({ bonusDice, penaltyDice }: {
  readonly bonusDice: number;
  readonly penaltyDice: number;
}): string | undefined {
  if (bonusDice > 0) return `${bonusDice} 个奖励骰`;
  if (penaltyDice > 0) return `${penaltyDice} 个惩罚骰`;
  return undefined;
}

function characterCheckOptions(character: Coc7Character): Array<{ id: string; name: string; value: number }> {
  const characteristics: Array<{ key: keyof Coc7Character["characteristics"]; name: string }> = [
    { key: "str", name: "力量" },
    { key: "con", name: "体质" },
    { key: "siz", name: "体型" },
    { key: "dex", name: "敏捷" },
    { key: "app", name: "外貌" },
    { key: "int", name: "智力" },
    { key: "pow", name: "意志" },
    { key: "edu", name: "教育" },
    { key: "luck", name: "幸运" },
  ];
  return [
    ...character.skills.map((skill) => ({ id: `skill:${skill.id}`, name: skill.name, value: skill.value })),
    ...characteristics.map(({ key, name }) => ({ id: `characteristic:${key}`, name, value: character.characteristics[key] })),
  ];
}

function hasLiveOrConsumedPushV2(world: RoomWorldStateV2, originalRequestId: string): boolean {
  return [...world.checkRequests.values()]
    .filter(({ pushOfRequestId }) => pushOfRequestId === originalRequestId)
    .some(({ requestId }) => {
      // Once KP has stated a consequence and authorized the push, the player
      // has received the one informed choice allowed by the rules. Declining
      // that authorized roll still consumes it. A pre-authorization rejection
      // or withdrawal only rejects that proposed method, so another genuinely
      // different approach remains possible.
      if (world.checkAuthorizations.has(requestId)) return true;
      const closure = world.checkClosures.get(requestId);
      return closure === undefined || closure.outcome === "no-roll";
    });
}
