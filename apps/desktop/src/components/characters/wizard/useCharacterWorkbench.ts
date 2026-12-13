import { deriveCoc7Stats } from "../../../lib/character-derivation";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  characterBriefingSchema, coc7CharacterSchema, readChargenExtension, writeChargenExtension, sanitizePublicChargenPreview,
  type Coc7Character, type RoomEventProposalV2, type RoomWorldStateV2, type TableSeatV2,
} from "@coc-room/protocol";
import { extractRoomPublicScenarioContext, type PublicScenarioContext } from "../../../ai/scoped-character-completion";
import { currentCharacterBriefing } from "../../../lib/character-creation-guidance";
import { captureChargenBaseline, readClassicRollSetNumber } from "../../../lib/rules/chargen-rules-engine";
import { archivePersonalSessionEntry, assertTableSeatUnchanged, characterAssignmentConditions, libraryCardForTable } from "../../../lib/table-seating";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { getRepository, type PersonalCharacterV2 } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";
import { finalizeCharacterWeapons } from "../weapons/CarriedWeaponsList";
import { characteristicLabels, type RoomCharacteristicRoller } from "./ClassicDiceRollerPanel";
import type { WizardPreviewState } from "./GuidedCharacterWizard";
import { createWizardSession, type WorkbenchWizardSession } from "./wizard-session";
import { characterDraftStorageScope, readCharacterDraftCheckpoint, readRecoverableCharacterDraft,
  writeRecoverableCharacterDraft as writeStoredCharacterDraft, type CharacterDraftScope,
  type RecoverableCharacterDraftV1 } from "../../../data/character-draft-storage";
import { discardTransientCharacterDraft, readTransientCharacterDraft, retainTransientCharacterDraft } from "./wizard-session";

export type WorkbenchSeatBaseline = { seat: TableSeatV2; conditions: ReturnType<typeof characterAssignmentConditions> };

export function roomScenarioForWorkbench(world?: RoomWorldStateV2) {
  const source = currentCharacterBriefing(world);
  const briefing = source && !("published" in source && source.published === false)
    ? characterBriefingSchema.innerType().strip().safeParse(source).data : undefined;
  return { briefing, context: extractRoomPublicScenarioContext({ activeModule: world?.activeModule, publishedBriefing: briefing }) };
}

export function workbenchScenarioLines(context?: PublicScenarioContext): string[] {
  if (!context) return [];
  return [[context.moduleTitle && `《${context.moduleTitle}》`, context.era].filter(Boolean).join(" · "),
    context.publicIntro, context.briefingText].filter((line): line is string => Boolean(line));
}

export function prepareWorkbenchCharacter(candidate: Coc7Character, ownerPeerId: string): Coc7Character {
  return captureChargenBaseline(coc7CharacterSchema.parse({
    ...finalizeCharacterWeapons(candidate), ownerPeerId, updatedAt: new Date().toISOString(),
  }), { replace: true });
}

export function characterDraftSnapshot(character: Coc7Character, privateNotes: string): string {
  return JSON.stringify({ character, privateNotes });
}

export function useWorkbenchDraftSession(scope: CharacterDraftScope, startInWizard: boolean, draft: Coc7Character, privateNotes: string) {
  const [wizardState, setWizardState] = useState<WorkbenchWizardSession>(() => ({
    ...createWizardSession(scope), entry: startInWizard ? "selector" : "full",
  }));
  const wizardRevision = useRef({ fingerprint: "", revision: 0 });
  const fingerprint = characterDraftSnapshot(draft, privateNotes);
  const changed = wizardRevision.current.fingerprint !== fingerprint;
  if (changed) wizardRevision.current = { fingerprint, revision: Math.max(wizardState.editRevision, wizardRevision.current.revision) + 1 };
  const wizardSession = { ...wizardState,
    editRevision: Math.max(wizardState.editRevision, wizardRevision.current.revision),
    rollSetNumber: readClassicRollSetNumber(draft),
    aiDraftState: changed ? { ...wizardState.aiDraftState, candidatePreview: null } : wizardState.aiDraftState,
  };
  useEffect(() => {
    if (changed) setWizardState(current => current.aiDraftState.candidatePreview
      ? { ...current, aiDraftState: { ...current.aiDraftState, candidatePreview: null } } : current);
  }, [fingerprint]);
  const wizardSessionRef = useRef<WorkbenchWizardSession>(wizardSession);
  wizardSessionRef.current = wizardSession;
  return { wizardSession, wizardState, setWizardState, wizardSessionRef, wizardRevision, wizardFingerprint: fingerprint };
}

const previewPublishers = new WeakMap<RoomSessionV2, Map<string, { stop(clear: boolean): void }>>();

export function buildWorkbenchPreview(session: RoomSessionV2, character: Coc7Character, step: WizardPreviewState, draftId: string, seq: number) {
  const { pendingRollSet, ...publicStep } = step;
  const pendingRecords = pendingRollSet?.records.filter(record => record.source === "table_witnessed") ?? [];
  const visiblePendingSet = pendingRecords.length ? pendingRollSet : undefined;
  const records = visiblePendingSet ? pendingRecords : (readChargenExtension(character)?.characteristicRolls ?? [])
    .filter(record => record.source === "table_witnessed");
  return sanitizePublicChargenPreview({
    ...publicStep, seatId: session.localSeat.seatId, draftId, seq,
    rollSetNumber: visiblePendingSet?.rollSetNumber ?? readClassicRollSetNumber(character),
    ...(records.length > 0 && {
      characteristics: Object.fromEntries(records.map(record => [record.characteristic, record.total])),
      recentRoll: records.at(-1),
    }),
  });
}

export function useCharacterWorkbench({
  session, world, connected, previewSeatId, draft, previewStep, seatBaseline, inRoomOverlay,
}: {
  session?: RoomSessionV2; world?: RoomWorldStateV2; connected: boolean; previewSeatId?: string;
  inRoomOverlay?: boolean;
  draft: Coc7Character; previewStep: WizardPreviewState; seatBaseline: { current: WorkbenchSeatBaseline | undefined };
}) {
  const activeModule = connected ? world?.activeModule : undefined;
  const characterBriefing = connected ? world?.characterBriefing : undefined;
  const scenario = useMemo(() => roomScenarioForWorkbench(connected ? world : undefined),
    [activeModule, characterBriefing]);
  const current = useRef({ previewSeatId, draft, previewStep, world });
  current.current = { previewSeatId, draft, previewStep, world };
  const stopPreview = useRef<() => void>();
  useEffect(() => {
    if (!previewSeatId || !session) return;
    const publishers = previewPublishers.get(session) ?? new Map();
    previewPublishers.set(session, publishers);
    publishers.get(previewSeatId)?.stop(false);
    const draftId = crypto.randomUUID();
    let sequence = 0;
    let lastSnapshot = "";
    let lastSentAt = 0;
    let sent = false;
    let stopped = false;
    let cleared = false;
    const clear = () => {
      if (!sent || cleared) return;
      cleared = true;
      session.clearChargenPreview(previewSeatId);
    };
    const send = () => {
      const snapshot = current.current;
      if (stopped || snapshot.previewSeatId !== previewSeatId) return;
      const preview = buildWorkbenchPreview(session, snapshot.draft, snapshot.previewStep, draftId, 0);
      const encoded = JSON.stringify(preview);
      const now = Date.now();
      if (encoded === lastSnapshot && now - lastSentAt < 10_000) return;
      if (!session.sendChargenPreview(previewSeatId, { ...preview, seq: sequence + 1 })) return;
      lastSnapshot = encoded;
      lastSentAt = now;
      sequence++;
      sent = true;
    };
    const timer = window.setInterval(send, 250);
    const publisher = { stop(shouldClear: boolean) {
      if (stopped) return;
      stopped = true;
      window.clearInterval(timer);
      if (publishers.get(previewSeatId) === publisher) publishers.delete(previewSeatId);
      if (shouldClear) clear();
    } };
    publishers.set(previewSeatId, publisher);
    stopPreview.current = () => publisher.stop(true);
    send();
    return () => {
      const world = session.world;
      const seat = world.tableSeats.get(previewSeatId);
      const leavesRoom = useAppStore.getState().currentRoom?.id !== session.room.id;
      publisher.stop(leavesRoom || current.current.previewSeatId !== previewSeatId
        || seat?.occupantSeatId !== session.localSeat.seatId || seat.gameRole === "keeper"
        || current.current.world?.seatEpochs?.get(previewSeatId) !== world.seatEpochs.get(previewSeatId));
      // A changed/null overlay target unmounts its editor while the room is
      // still open. Do not clear on Zoom Out, sidebar navigation or a Strict
      // Mode effect replay that already installed another publisher.
      if (inRoomOverlay) queueMicrotask(() => {
        if (!publishers.has(previewSeatId) && useAppStore.getState().activeView === "room") clear();
      });
      stopPreview.current = undefined;
    };
  }, [session, previewSeatId, draft.id, inRoomOverlay]);

  const rollOnTable: RoomCharacteristicRoller = async (key, rollSetNumber = 1) => {
    const baseline = seatBaseline.current;
    if (!session || !baseline) throw new Error("还没确认你的座位，请稍后再试。");
    const { seat, conditions } = baseline;
    assertTableSeatUnchanged(seat, session.world, conditions);
    const commandId = crypto.randomUUID();
    await session.rollDiceConfirmed({
      expression: ["siz", "int", "edu"].includes(key) ? "2d6+6" : "3d6",
      reason: `车卡 · ${characteristicLabels[key]}`, bonusDice: 0, penaltyDice: 0,
      chargenMeta: { rollSetNumber, characteristic: key },
    }, { kind: "room" }, commandId);
    // A command acknowledgement can arrive before its public dice event.
    for (let attempt = 0; attempt < 30; attempt++) {
      const { views, world } = session.projectForSeat(session.localSeat.seatId);
      assertTableSeatUnchanged(seat, world, conditions);
      for (const view of views) {
        if (view.view !== "full" || view.event.type !== "dice.result" || view.event.causedByCommandId !== commandId) continue;
        if (view.event.payload.result.kind === "standard") return { dice: view.event.payload.result.rolls, eventId: view.event.eventId };
        throw new Error("这次骰点无法用于属性，请核对桌上的掷骰记录。");
      }
      await new Promise(resolve => window.setTimeout(resolve, 100));
    }
    throw new Error("房间尚未收到这次投骰结果。请先查看房间骰子记录。");
  };

  return { ...scenario, rollOnTable, clearPreview: () => stopPreview.current?.() };
}

export function createWorkbenchCharacter(ownerPeerId: string, playerName: string): Coc7Character {
  const now = new Date().toISOString();
  const characteristics: Coc7Character["characteristics"] = {
    str: 50,
    con: 50,
    siz: 50,
    dex: 50,
    app: 50,
    int: 50,
    pow: 50,
    edu: 50,
    luck: 50,
  };
  const skills: Coc7Character["skills"] = [];
  return {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    ownerPeerId,
    name: "新调查员",
    playerName,
    occupation: "",
    age: 25,
    residence: "",
    birthplace: "",
    characteristics,
    derived: deriveCoc7Stats({ characteristics, age: 25, skills }),
    skills,
    status: {
      temporaryInsanity: false,
      indefiniteInsanity: false,
      majorWound: false,
      dying: false,
      unconscious: false,
    },
    inventory: [],
    background: {
      personalDescription: "",
      ideologyAndBeliefs: "",
      significantPeople: "",
      meaningfulLocations: "",
      treasuredPossessions: "",
      traits: "",
      injuriesAndScars: "",
      phobiasAndManias: "",
      arcaneTomesSpellsAndArtifacts: "",
      encountersWithStrangeEntities: "",
    },
    notes: "",
    updatedAt: now,
    extensions: {},
  };
}

/** An unreadable checkpoint remains available to a newer app or manual recovery. */
export function writeRecoverableCharacterDraft(...args: Parameters<typeof writeStoredCharacterDraft>) {
  const [binding, character, privateNotes, baseRoomUpdatedAt, conditions, wizardSession] = args;
  const scope = typeof binding === "string" ? binding : characterDraftStorageScope(binding);
  const status = readCharacterDraftCheckpoint(scope).status;
  const result = status === "invalid" || status === "unsupported_version" || status === "unavailable"
    ? undefined : writeStoredCharacterDraft(...args);
  if (result?.ok) {
    discardTransientCharacterDraft(scope);
  } else {
    retainTransientCharacterDraft({
      version: 2, scope, character, privateNotes, baseRoomUpdatedAt, savedAt: new Date().toISOString(), wizardSession,
      baseRoomRevision: conditions?.expectedCharacterRevision, baseSeatEpoch: conditions?.expectedSeatEpoch,
    });
  }
  return result;
}

export function readViewCharacterDraft(scope: CharacterDraftScope, targetTableId?: string): RecoverableCharacterDraftV1 | undefined {
  const transient = readTransientCharacterDraft(scope);
  if (transient) return transient;
  const current = readCharacterDraftCheckpoint(scope);
  if (current.status === "ok" || current.status === "legacy_candidate") return current.draft;
  if (readCharacterDraftCheckpoint(characterDraftStorageScope(scope)).status !== "empty" || scope.kind !== "room") return;
  const legacyScope = characterDraftStorageScope(scope.roomId, scope.seatId);
  const legacy = readRecoverableCharacterDraft(targetTableId ? `${legacyScope}:table:${targetTableId}` : legacyScope);
  if (legacy && (legacy.baseSeatEpoch === undefined || legacy.baseSeatEpoch === scope.seatEpoch)) return legacy;
}

type SeatAssignment = Extract<RoomEventProposalV2, { type: "table.seat.character.assigned" }>;
export type PendingPlacement = { scope: string; sessionId: string; revisionKey: string; privateNotes: string; commandId: ReturnType<typeof crypto.randomUUID>; proposal: SeatAssignment };

/** Resolve/retry the original command before building a newer assignment revision. */
export async function placeWorkbenchCharacter({
  sessionV2, worldV2, targetTableId, draftStorageScope, finishedCard, finishedRecord, placementRef,
  reconciledPlacement, targetAtEntry, canManageTarget, onArchive,
}: {
  sessionV2: RoomSessionV2;
  worldV2: RoomWorldStateV2;
  targetTableId: string;
  draftStorageScope: string;
  finishedCard: Coc7Character;
  finishedRecord: PersonalCharacterV2;
  placementRef: { current: PendingPlacement | undefined };
  reconciledPlacement: { current: WorkbenchSeatBaseline | undefined };
  targetAtEntry: { current: WorkbenchSeatBaseline | undefined };
  canManageTarget: boolean;
  onArchive(saved: PersonalCharacterV2): void;
}): Promise<string> {
  let libraryRecord = finishedRecord;
  const revisionKey = JSON.stringify(finishedCard);
  const project = () => sessionV2.projectForSeat(sessionV2.localSeat.seatId);
  const findAssignment = (request: PendingPlacement, projection = project()) => projection.views.flatMap(view =>
    view.view === "full" && view.event.type === "table.seat.character.assigned" && view.event.causedByCommandId === request.commandId
      ? [view.event] : []).at(-1);
  const submitPlacement = async (request: PendingPlacement) => {
    if (!findAssignment(request)) {
      try { await sessionV2.submitConfirmed(request.proposal, request.commandId); }
      catch (cause) {
        const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
        const localValidationError = cause instanceof Error && (cause.name === "ZodError" || cause.message === "单个 V2 事件视图及同步封包超过 4 MiB 上限");
        if (code === "CONFLICT" || code === "FORBIDDEN" || code === "INVALID" || code === "INTERNAL" || localValidationError) placementRef.current = undefined;
        throw cause;
      }
    }
  };
  const archiveEntry = async (character: Coc7Character, request: PendingPlacement) => {
    const repository = await getRepository();
    const saved = await archivePersonalSessionEntry(repository, { ...libraryRecord, privateNotes: request.privateNotes }, character, request.sessionId);
    libraryRecord = saved;
    onArchive(saved);
  };
  let placement = placementRef.current?.scope === draftStorageScope ? placementRef.current : undefined;
  if (placement && placement.revisionKey !== revisionKey) {
    // Resolve the previous command against its original payload before preparing a new revision.
    try { await submitPlacement(placement); }
    catch (cause) { if (placementRef.current) throw cause; }
    if (placementRef.current) {
      let projection = project();
      let event = findAssignment(placement, projection);
      for (let attempt = 0; !event && attempt < 30; attempt++) {
        await new Promise(resolve => window.setTimeout(resolve, 100));
        projection = project();
        event = findAssignment(placement, projection);
      }
      if (!event) throw new Error("上一版入座已经确认，正在等待卡面同步。请稍后重试新版入座。");
      const previous = event.payload.character;
      const originalSeat = targetAtEntry.current?.seat;
      if (!previous || !originalSeat || projection.world.characterRevisions.get(previous.id) !== event.sequence) {
        throw new Error("上一版入座后已在房间发生变化。请读取最新卡面，新版已存入我的角色库。");
      }
      const seat = assertTableSeatUnchanged({ ...originalSeat, characterId: previous.id }, projection.world);
      await archiveEntry(previous, placement);
      reconciledPlacement.current = { seat, conditions: characterAssignmentConditions(projection.world, seat) };
    }
    placementRef.current = undefined;
    placement = undefined;
  }
  if (!placement) {
    const baseline = reconciledPlacement.current ?? targetAtEntry.current;
    if (!canManageTarget || !baseline) throw new Error("座位已变化。角色已存入我的角色库，请从座位重新选卡。");
    const liveWorld = sessionV2.isAuthenticated ? project().world : worldV2;
    const seat = assertTableSeatUnchanged(baseline.seat, liveWorld, baseline.conditions);
    const sourceCardRef = seat.characterId && readChargenExtension(liveWorld.latestCharacters.get(seat.characterId) ?? finishedCard)?.sourceCardRef;
    const character = reconciledPlacement.current && seat.characterId
      ? coc7CharacterSchema.parse(writeChargenExtension({ ...finishedCard, id: seat.characterId, ownerPeerId: seat.occupantSeatId ?? seat.keeperSeatId }, extension => ({ ...extension, sourceCardRef: sourceCardRef || undefined })))
      : libraryCardForTable(libraryRecord, seat, liveWorld);
    placement = { scope: draftStorageScope, sessionId: liveWorld.sessionId ?? liveWorld.roomId ?? sessionV2.room.id, revisionKey,
      privateNotes: libraryRecord.privateNotes, commandId: crypto.randomUUID(), proposal: {
      type: "table.seat.character.assigned", audience: { kind: "room" },
      payload: { tableSeatId: targetTableId, character, ...(seat.characterId && { expectedCharacterId: seat.characterId }), ...characterAssignmentConditions(liveWorld, seat, character.id) },
    } };
    placementRef.current = placement;
  }
  await submitPlacement(placement);
  if (placement.proposal.payload.character) await archiveEntry(placement.proposal.payload.character, placement);
  placementRef.current = undefined;
  return placement.proposal.payload.character?.id ?? finishedCard.id;
}
