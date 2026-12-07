import { sessionCanKeep } from "../components/room/v2/table-authority-ui";
import { useContext, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { ArrowLeft, Download, Loader2, LockKeyhole, Plus, Save, Sparkles, Trash2, Upload, UserRound } from "lucide-react";
import {
  coc7CharacterSchema, createPublicChargenPreviewDto, extractModuleV2Blueprint, isRetiredCharacter,
  readChargenExtension, sessionSkillSuccessKey, writeChargenExtension, type Coc7Character, type RoomEventProposalV2, type RoomWorldStateV2, type TableSeatV2,
} from "@coc-room/protocol";
import { open, save } from "@tauri-apps/plugin-dialog";
import { readFile, writeFile } from "@tauri-apps/plugin-fs";
import { characterDraftStorageScope, characterDraftStorageKey, readRecoverableCharacterDraft, readCharacterDraftCheckpoint, writeRecoverableCharacterDraft as writeStoredCharacterDraft, discardCharacterDraftCheckpoint, clearSavedCharacterDraftCheckpoint, type CharacterDraftScope, type CharacterWizardSession, type RecoverableCharacterDraftV1, type RoomEditConditions } from "../data/character-draft-storage";
import { createWizardSession, discardTransientCharacterDraft, readTransientCharacterDraft, retainTransientCharacterDraft } from "../components/characters/wizard/wizard-session";
import { getRepository, type PersonalCharacterV2 } from "../data/repository";
import type { RoomSession } from "../network/RoomSession";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { useAppStore } from "../store/app-store";
import { deriveCoc7Stats } from "../lib/character-derivation";
import { describeCharacteristic } from "../lib/characteristic-bands";
import { isRoomHostAvailable } from "../lib/room-availability";
import { Button } from "../components/ui/Button";
import { Field, Input, Textarea } from "../components/ui/Field";
import { Panel } from "../components/ui/Panel";
import { CharacterCreationGuidance } from "../components/characters/CharacterCreationGuidance";
import { CharacterSkillAllocationFields, CharacterSkillBudgetEditor } from "../components/characters/CharacterSkillAllocation";
import { allocateExistingSkillValues, applyOccupationProfile, enableSkillAllocation, occupationProfiles, recalculateAllocatedSkills, updateLinkedSkillBases } from "../lib/character-skill-allocation";
import { auditCharacterCreation, characterPromptWithBriefing, currentCharacterBriefing, evaluateCharacterReadiness } from "../lib/character-creation-guidance";
import { archivePersonalSessionEntry, assertTableSeatUnchanged, characterAssignmentConditions, libraryCardForTable, prepareGeneratedCharacter } from "../lib/table-seating";
import { captureChargenBaseline, cloneAsFreshInvestigator } from "../lib/rules/chargen-rules-engine";
import { convertModuleV2PregenToCharacter } from "../lib/rules/template-characters";
import { resolveModuleSourceTier } from "../lib/rules/official-modules";
import { finalizeCharacterWeapons } from "../components/characters/weapons/CarriedWeaponsList";
import { extractRoomPublicScenarioContext } from "../ai/scoped-character-completion";
import { GuidedCharacterWizard, type WizardPreviewState } from "../components/characters/wizard/GuidedCharacterWizard";
import { ScopedAiCompletionPanel } from "../components/characters/wizard/ScopedAiCompletionPanel";
import { ApplicableRulesBanner } from "../components/characters/wizard/ApplicableRulesBanner";
import { recordManualCharacteristicChanges } from "../components/characters/wizard/ClassicDiceRollerPanel";
import { TitleBadgesBar } from "../components/characters/badges/TitleBadgesBar";
import { createCoccharPackage, parseCoccharPackage } from "../lib/cocchar-package";
import { downloadBytesInBrowser } from "../lib/browser-download";
import {
  addManagedAssetReference,
  hasManagedAssetStore,
  importManagedAssetBytes,
  readManagedAssetChunk,
  resolveManagedAssetUrl,
  verifyManagedAsset,
} from "../lib/asset-store";
import { codexImageExecutor, CodexImageExecutorError } from "../lib/codex-image-executor";
import {
  DEFAULT_PORTRAIT_STYLE_ID,
  PORTRAIT_STYLES,
  portraitStylePreviewSrc,
  resolvePortraitStyle,
} from "../lib/portrait-styles";

type CharacteristicKey = keyof Coc7Character["characteristics"];
type StatusKey = keyof Coc7Character["status"];
type BackgroundKey = keyof Coc7Character["background"];
type Skill = Coc7Character["skills"][number];
type InventoryItem = Coc7Character["inventory"][number];
type CurrentResourceKey = "hitPoints" | "magicPoints" | "sanity";

const characteristicLabels: Record<CharacteristicKey, string> = {
  str: "力量 STR",
  con: "体质 CON",
  siz: "体型 SIZ",
  dex: "敏捷 DEX",
  app: "外貌 APP",
  int: "智力 INT",
  pow: "意志 POW",
  edu: "教育 EDU",
  luck: "幸运 LUCK",
};

const statusLabels: Record<StatusKey, string> = {
  temporaryInsanity: "临时性疯狂",
  indefiniteInsanity: "不定性疯狂",
  majorWound: "重伤",
  dying: "濒死",
  unconscious: "昏迷",
};

const backgroundFields: ReadonlyArray<readonly [BackgroundKey, string]> = [
  ["personalDescription", "个人描述"],
  ["ideologyAndBeliefs", "思想与信念"],
  ["significantPeople", "重要之人"],
  ["meaningfulLocations", "意义非凡之地"],
  ["treasuredPossessions", "宝贵之物"],
  ["traits", "特质"],
  ["injuriesAndScars", "伤口与疤痕"],
  ["phobiasAndManias", "恐惧症与躁狂症"],
  ["arcaneTomesSpellsAndArtifacts", "奥秘典籍、法术与神秘物品"],
  ["encountersWithStrangeEntities", "遭遇的奇异实体"],
];

const currentResourceMaximum: Record<CurrentResourceKey, keyof Coc7Character["derived"]> = {
  hitPoints: "maxHitPoints",
  magicPoints: "maxMagicPoints",
  sanity: "maxSanity",
};

type CharacterRoomSession = RoomSession | RoomSessionV2;

type SeatAssignment = Extract<RoomEventProposalV2, { type: "table.seat.character.assigned" }>;
type PendingPlacement = { scope: string; sessionId: string; revisionKey: string; privateNotes: string; commandId: ReturnType<typeof crypto.randomUUID>; proposal: SeatAssignment };
type PlacementBaseline = { seat: TableSeatV2; conditions: ReturnType<typeof characterAssignmentConditions> };
const skillSuccessLabels = { regular: "常规", hard: "困难", extreme: "极难", critical: "大成功" };

function liveEditConditions(world: RoomWorldStateV2 | undefined, characterId: string | undefined): RoomEditConditions | undefined {
  if (!world || !characterId || !world.latestCharacters.has(characterId)) return undefined;
  const seat = [...world.tableSeats.values()].find(item => item.characterId === characterId);
  return {
    expectedCharacterRevision: world.characterRevisions.get(characterId) ?? 0,
    ...(seat ? { expectedSeatEpoch: world.seatEpochs.get(seat.tableSeatId) ?? 0 } : {}),
  };
}

function libraryCardId(character: Coc7Character, world?: RoomWorldStateV2): string {
  // The legacy editor saves the room copy locally. Settlement follows its source reference.
  if (world && !world.sharedTable) return character.id;
  return readChargenExtension(character)?.sourceCardRef?.libraryCardId ?? character.id;
}

export type { HostCharacterDraftRequest } from "../components/characters/HostCharacterRequests";
import { CharacterAiRequestsContext, HostCharacterRequests, type HostCharacterDraftRequest, type CharacterAiRequestOptions } from "../components/characters/HostCharacterRequests";

export function CharactersView({
  session,
  worldV2,
  requestCharacterDraft,
  aiDraftStage,
  lateApprovedDraft,
  onConsumeLateApprovedDraft,
  hostCharacterRequests = [],
  onApproveHostCharacterRequest,
  onRejectHostCharacterRequest,
}: {
  session?: CharacterRoomSession;
  worldV2?: RoomWorldStateV2;
  requestCharacterDraft?: (prompt: string, playerName: string, options?: CharacterAiRequestOptions) => Promise<Coc7Character>;
  aiDraftStage?: string;
  lateApprovedDraft?: Coc7Character;
  onConsumeLateApprovedDraft?: () => void;
  hostCharacterRequests?: readonly HostCharacterDraftRequest[];
  onApproveHostCharacterRequest?: (jobId: string) => void;
  onRejectHostCharacterRequest?: (jobId: string) => void;
}) {
  const events = useAppStore((state) => state.events);
  const currentRoom = useAppStore((state) => state.currentRoom);
  const lateApprovedScopedDraft = useAppStore(state => state.lateApprovedScopedDraft);
  const consumeLateApprovedScopedDraft = useAppStore(state => state.consumeLateApprovedScopedDraft);
  const lateApprovedCharacterAssist = useAppStore(state => state.lateApprovedCharacterAssist);
  const setLateApprovedCharacterAssist = useAppStore(state => state.setLateApprovedCharacterAssist);
  const characterTableTarget = useAppStore((state) => state.characterTableTarget);
  const targetTableId = characterTableTarget?.roomId === currentRoom?.id ? characterTableTarget?.tableSeatId : undefined;
  const targetTableSeat = targetTableId ? worldV2?.tableSeats?.get(targetTableId) : undefined;
  // Older rooms keep their full-sheet live calculations. Shared tables use explicit chargen adjustments.
  const legacyRoomEditor = Boolean(currentRoom && !targetTableId && !worldV2?.sharedTable);
  const characterAi = useContext(CharacterAiRequestsContext);
  const participants = useAppStore((state) => state.participants);
  const paths = useAppStore((state) => state.paths);
  const sessionV2 = session instanceof RoomSessionV2 ? session : undefined;
  const sessionV1 = session && !(session instanceof RoomSessionV2) ? session : undefined;
  const canKeep = sessionV2 ? sessionCanKeep(sessionV2) : Boolean(sessionV1?.isHost);
  const canManageTarget = Boolean(targetTableSeat && sessionV2
    && (!worldV2?.sharedTable || targetTableSeat.gameRole === "investigator")
    && (targetTableSeat.occupantSeatId === sessionV2.localSeat.seatId
      || ((sessionV2.isHost || canKeep) && (!worldV2?.sharedTable || targetTableSeat.occupantKind !== "human"))));
  const personalDraftOwnerRef = useRef(globalThis.crypto.randomUUID());
  const isV2 = (currentRoom?.protocolVersion ?? 1) === 2;
  const localOwnerId = isV2
    ? currentRoom?.localSeatId ?? sessionV2?.localSeat.seatId
    : currentRoom?.localPeerId;
  const effectiveLocalOwnerId = localOwnerId ?? personalDraftOwnerRef.current;
  const localTableSeatId = targetTableId ?? [...(worldV2?.tableSeats.values() ?? [])].find(seat => seat.occupantSeatId === localOwnerId)?.tableSeatId ?? "unbound";
  const wizardScope: CharacterDraftScope = currentRoom ? { kind: "room", roomId: currentRoom.id, seatId: localOwnerId ?? "unbound", tableSeatId: localTableSeatId, seatEpoch: worldV2?.seatEpochs?.get(localTableSeatId) ?? 0 } : { kind: "personal" };
  const draftStorageScope = characterDraftStorageScope(wizardScope);
  const draftStorageKey = characterDraftStorageKey(draftStorageScope);
  const displayName = sessionV2?.localSeat.displayName ?? sessionV1?.participant.displayName ?? "调查员";
  const roomCharacters = useMemo(() => {
    if (isV2) return [...(worldV2?.latestCharacters.values() ?? [])];
    const byId = new Map<string, Coc7Character>();
    for (const event of events) {
      if (event.type === "character.updated") byId.set(event.payload.character.id, event.payload.character);
    }
    return [...byId.values()];
  }, [events, isV2, worldV2]);
  const [personalCharacters, setPersonalCharacters] = useState<PersonalCharacterV2[]>([]);
  const [personalLibraryReady, setPersonalLibraryReady] = useState(false);
  const [personalLibraryReadError, setPersonalLibraryReadError] = useState<string>();
  const characters = useMemo(() => {
    const merged = new Map(personalCharacters.map((record) => [record.characterId, record.character]));
    for (const character of roomCharacters) merged.set(character.id, character);
    return [...merged.values()];
  }, [personalCharacters, roomCharacters]);
  const ownRoomCharacter = targetTableId
    ? roomCharacters.find((character) => character.id === targetTableSeat?.characterId)
    : roomCharacters.find((character) => character.ownerPeerId === localOwnerId && (!worldV2?.tableSeats?.size || [...worldV2.tableSeats.values()].some((seat) => seat.characterId === character.id)));
  const own = ownRoomCharacter
    ?? (targetTableId ? undefined : personalCharacters.find((record) => record.character.ownerPeerId === localOwnerId)?.character);
  const [draft, setDraft] = useState<Coc7Character>(() => own ?? createCharacter(
    effectiveLocalOwnerId,
    displayName,
  ));
  const [draftContextScope, setDraftContextScope] = useState(draftStorageScope);
  const [privateNotes, setPrivateNotesState] = useState("");
  const privateNotesInitializedRef = useRef(false);
  const setPrivateNotes = (value: string) => {
    privateNotesInitializedRef.current = true;
    setPrivateNotesState(value);
  };
  const [cleanSnapshot, setCleanSnapshot] = useState<string | undefined>(() => characterDraftSnapshot(draft, ""));
  const [pendingRoomSnapshot, setPendingRoomSnapshot] = useState<string>();
  const [error, setError] = useState<string>();
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [aiDraftNotice, setAiDraftNotice] = useState<string>();
  const [avatarUrl, setAvatarUrl] = useState<string>();
  const [portraitBusy, setPortraitBusy] = useState(false);
  const [portraitNotice, setPortraitNotice] = useState<string>();
  const [portraitStyleId, setPortraitStyleId] = useState(() => {
    try {
      return globalThis.localStorage?.getItem("coc-room:portrait-style") ?? DEFAULT_PORTRAIT_STYLE_ID;
    } catch {
      return DEFAULT_PORTRAIT_STYLE_ID;
    }
  });
  const selectPortraitStyle = (id: string) => {
    setPortraitStyleId(id);
    try {
      globalThis.localStorage?.setItem("coc-room:portrait-style", id);
    } catch {
      // Per-viewer convenience only; a blocked store just loses the memory.
    }
  };
  const [savingTarget, setSavingTarget] = useState<"personal" | "room">();
  const [roomEditBaseUpdatedAt, setRoomEditBaseUpdatedAt] = useState<string | null | "unknown">(
    ownRoomCharacter?.updatedAt ?? null,
  );
  const [roomEditBaseConditions, setRoomEditBaseConditions] = useState(() => liveEditConditions(worldV2, ownRoomCharacter?.id));
  const [creationEntry, setCreationEntry] = useState<"wizard" | "direct">(() => targetTableId && !targetTableSeat?.characterId ? "wizard" : "direct");
  const [wizardState, setWizardState] = useState<CharacterWizardSession>(() => ({ ...createWizardSession(wizardScope), entry: targetTableId && !targetTableSeat?.characterId ? "selector" : "full" }));
  const wizardRevision = useRef({ fingerprint: "", revision: 0 });
  const wizardFingerprint = characterDraftSnapshot(draft, privateNotes);
  const wizardCharacterChanged = wizardRevision.current.fingerprint !== wizardFingerprint;
  if (wizardCharacterChanged) wizardRevision.current = { fingerprint: wizardFingerprint, revision: Math.max(wizardState.editRevision, wizardRevision.current.revision) + 1 };
  const wizardSession = { ...wizardState, editRevision: Math.max(wizardState.editRevision, wizardRevision.current.revision),
    aiDraftState: wizardCharacterChanged ? { ...wizardState.aiDraftState, candidatePreview: null } : wizardState.aiDraftState };
  useEffect(() => { if (wizardCharacterChanged) setWizardState(current => current.aiDraftState.candidatePreview ? { ...current, aiDraftState: { ...current.aiDraftState, candidatePreview: null } } : current); }, [wizardFingerprint]);
  const wizardSessionRef = useRef(wizardSession); wizardSessionRef.current = wizardSession;
  const aiAbort = useRef<AbortController>();
  const checkpointRef = useRef<() => void>();
  const [aiPhase, setAiPhase] = useState<"awaiting_approval" | "queued" | "running">("awaiting_approval");
  const [previewStep, setPreviewStep] = useState<WizardPreviewState>();
  const [finishedCard, setFinishedCard] = useState<Coc7Character>();
  const [modulePregenSource, setModulePregenSource] = useState<{
    blueprint: NonNullable<ReturnType<typeof extractModuleV2Blueprint>>;
    originTier?: NonNullable<RoomWorldStateV2["activeModule"]>["originTier"];
  }>();
  const placementRef = useRef<PendingPlacement>();
  const reconciledPlacement = useRef<PlacementBaseline>();
  const targetAtEntry = useRef<PlacementBaseline | undefined>(targetTableSeat && worldV2 ? {
    seat: targetTableSeat, conditions: characterAssignmentConditions(worldV2, targetTableSeat),
  } : undefined);
  const [recoverableDraft, setRecoverableDraft] = useState<RecoverableCharacterDraftV1 | undefined>(() => (
    readViewCharacterDraft(wizardScope, targetTableId)
  ));
  const browserImportRef = useRef<HTMLInputElement>(null);
  const autoSelectedForRoomRef = useRef<string>();
  const draftStorageKeyRef = useRef(draftStorageKey);
  const recoveryReadScopeRef = useRef(draftStorageKey);
  const saveInFlightRef = useRef(false);
  const liveDraftRef = useRef(draft);
  const livePrivateNotesRef = useRef(privateNotes);
  liveDraftRef.current = draft;
  livePrivateNotesRef.current = privateNotes;
  const dirty = cleanSnapshot === undefined || cleanSnapshot !== characterDraftSnapshot(draft, privateNotes);
  const dirtyRef = useRef(dirty);
  const draftNameRef = useRef(draft.name);
  const personalRecordId = roomCharacters.some(character => character.id === draft.id) && draft.ownerPeerId === localOwnerId
    ? libraryCardId(draft, worldV2) : draft.id;
  const selectedPersonalRecord = personalCharacters.find((record) => record.characterId === personalRecordId);
  const portraitAuthorization = useMemo(() => (
    isV2 && currentRoom && canKeep && localOwnerId
      ? { roomId: currentRoom.id, seatId: localOwnerId }
      : undefined
  ), [currentRoom, isV2, canKeep, localOwnerId]);

  useEffect(() => () => { aiAbort.current?.abort(); }, []);

  useEffect(() => {
    let active = true;
    const assetId = selectedPersonalRecord?.avatarAssetId;
    if (!assetId || !hasManagedAssetStore()) {
      setAvatarUrl(undefined);
      return;
    }
    void resolveManagedAssetUrl(assetId)
      .then((url) => { if (active) setAvatarUrl(url); })
      .catch(() => { if (active) setAvatarUrl(undefined); });
    return () => { active = false; };
  }, [selectedPersonalRecord?.avatarAssetId]);

  const composePortraitDescription = (): string => {
    const moduleBackdrop = worldV2?.activeModule ? `时代与氛围参考模组《${worldV2.activeModule.title}》。` : "";
    const parts = [
      `${draft.name || "无名调查员"}，${draft.age} 岁，职业：${draft.occupation || "未定"}。`,
      draft.background.personalDescription,
      draft.background.traits ? `气质：${draft.background.traits}。` : "",
      moduleBackdrop,
    ];
    return parts.filter(Boolean).join(" ").slice(0, 4_000);
  };

  const generatePortrait = async () => {
    if (!portraitAuthorization || portraitBusy) return;
    setPortraitBusy(true);
    setPortraitNotice(undefined);
    try {
      const generated = await codexImageExecutor.generateDraft({
        kind: "character",
        description: composePortraitDescription(),
        style: resolvePortraitStyle(portraitStyleId).stylePrompt,
        aspectRatio: "portrait",
      }, portraitAuthorization);
      if (!isLocallyOwnedDraft) throw new Error("只能为自己的角色保存人设图");
      const repository = await getRepository();
      const existing = selectedPersonalRecord;
      const revision = (existing?.revision ?? 0) + 1;
      await addManagedAssetReference({
        assetId: generated.asset.assetId,
        ownerType: "character",
        ownerId: personalRecordId,
        ownerRevision: revision,
        slot: "avatar",
      });
      const now = new Date().toISOString();
      await repository.savePersonalCharacterV2({
        characterId: personalRecordId,
        revision,
        character: existing?.character ?? { ...draft, id: personalRecordId },
        privateNotes: existing?.privateNotes ?? privateNotes,
        avatarAssetId: generated.asset.assetId,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      await refreshPersonalLibrary();
      setPortraitNotice(generated.deduplicated ? "人设图与已有素材相同，已直接使用。" : "人设图已生成并保存为头像。");
    } catch (error) {
      setPortraitNotice(error instanceof CodexImageExecutorError || error instanceof Error
        ? `人设图生成失败：${error.message}`
        : "人设图生成失败");
    } finally {
      setPortraitBusy(false);
    }
  };
  const selectedRoomCharacter = roomCharacters.find((character) => character.id === draft.id);
  const [skillEditMode, setSkillEditMode] = useState<"creation" | "current">();
  useEffect(() => setSkillEditMode(undefined), [draft.id, targetTableId]);
  const roomCardStillUsesCreationValues = selectedRoomCharacter?.creation && selectedRoomCharacter.skills.every((skill) => {
    const points = selectedRoomCharacter.creation!.allocations[skill.id];
    return skill.value === skill.baseValue + (points?.occupation ?? 0) + (points?.interest ?? 0);
  });
  const editingCreation = !selectedRoomCharacter || (skillEditMode ?? (targetTableId && roomCardStillUsesCreationValues ? "creation" : "current")) === "creation";
  const needsTablePlacement = Boolean(worldV2?.tableSeats?.size && !targetTableSeat
    && ![...worldV2.tableSeats.values()].some((seat) => seat.characterId === draft.id));
  const isLocallyOwnedDraft = !currentRoom
    || canManageTarget
    || draft.ownerPeerId === effectiveLocalOwnerId
    || draft.ownerPeerId === localOwnerId
    || Boolean(selectedPersonalRecord);
  const roomSnapshot = selectedRoomCharacter ? roomCharacterSnapshot(selectedRoomCharacter) : undefined;
  const currentRoomEditConditions = liveEditConditions(worldV2, selectedRoomCharacter?.id);
  const liveSeatEdit = Boolean(targetTableSeat?.characterId || (draft.id
    && [...(worldV2?.tableSeats.values() ?? [])].some(seat => seat.characterId === draft.id)));
  const roomNeedsSync = Boolean(
    currentRoom
      && (roomCharacterSnapshot(draft) !== (pendingRoomSnapshot ?? roomSnapshot) || (targetTableSeat && targetTableSeat.characterId !== draft.id)),
  );
  const roomVersionConflict = Boolean(
    currentRoom
      && roomEditBaseUpdatedAt !== null
      && (
        roomEditBaseUpdatedAt === "unknown"
        || !selectedRoomCharacter
        || selectedRoomCharacter.updatedAt !== roomEditBaseUpdatedAt
        || (currentRoomEditConditions !== undefined
          && (roomEditBaseConditions?.expectedCharacterRevision !== currentRoomEditConditions.expectedCharacterRevision
            || roomEditBaseConditions.expectedSeatEpoch !== currentRoomEditConditions.expectedSeatEpoch))
      ),
  );
  const personalNeedsSave = isLocallyOwnedDraft && (
    !selectedPersonalRecord
      || characterDraftSnapshot({ ...selectedPersonalRecord.character, id: draft.id }, selectedPersonalRecord.privateNotes)
        !== characterDraftSnapshot(draft, privateNotes)
  );
  const identityReady = draft.name.trim().length > 0
    && draft.name.trim() !== "新调查员"
    && draft.playerName.trim().length > 0
    && draft.occupation.trim().length > 0;
  const attributesReady = Object.values(draft.characteristics).every((value) => value > 0);
  const skillsReady = draft.skills.some((skill) => (
    skill.name.trim().length > 0
    && skill.name.trim() !== "新技能"
    && skill.value > 0
  ));
  const characterBriefing = currentCharacterBriefing(worldV2);
  const characterAudit = auditCharacterCreation(draft, characterBriefing);
  const activeModule = targetTableId ? worldV2?.activeModule : undefined;
  const publicScenarioContext = useMemo(() => extractRoomPublicScenarioContext({
    activeModule, publishedBriefing: targetTableId ? characterBriefing : undefined,
    connected: Boolean(sessionV2?.isAuthenticated),
  }), [activeModule, characterBriefing, sessionV2?.isAuthenticated, targetTableId]);
  const startedEmpty = targetAtEntry.current ? !targetAtEntry.current.seat.characterId : !targetTableSeat?.characterId;
  const showWizard = creationEntry === "wizard" && !recoverableDraft && draftContextScope === draftStorageScope
    && (!targetTableId || startedEmpty)
    && (!targetTableId || canManageTarget || Boolean(targetAtEntry.current));
  const broadcastTableSeatId = !recoverableDraft && !finishedCard && draftContextScope === draftStorageScope
    && targetTableSeat?.occupantSeatId === sessionV2?.localSeat.seatId
    && targetTableSeat?.occupantKind === "human" && (!targetTableSeat.characterId || targetTableSeat.characterId === draft.id)
    && (!worldV2?.sharedTable || targetTableSeat.gameRole === "investigator")
    ? targetTableSeat.tableSeatId : undefined;
  const nextPreview = useRef<{ step: WizardPreviewState; character: Coc7Character }>();
  nextPreview.current = broadcastTableSeatId ? {
    character: draft,
    step: showWizard ? previewStep ?? { mode: "guided", stepIndex: 0, stepLabel: "选择车卡方式" }
      : { mode: "manual", stepIndex: 0, stepLabel: "编辑卡面" },
  } : undefined;
  const characterReady = identityReady && attributesReady && skillsReady && characterAudit.issues.length === 0;
  const backgroundStarted = Object.values(draft.background).some((value) => value.trim().length > 0);
  const hasActiveStatus = Object.values(draft.status).some(Boolean);
  const awaitingPersonalLibrary = Boolean(
    currentRoom
      && !selectedRoomCharacter
      && !selectedPersonalRecord
      && !personalLibraryReady
      && !dirty,
  );
  const nextCharacterStep: { href?: string; label: string; detail: string } = awaitingPersonalLibrary
    ? {
        label: "正在查找你保存过的调查员",
        detail: "如果这台电脑已有角色，会先选中最近使用的一位；不会自动发进房间。",
      }
    : selectedRoomCharacter
    ? roomNeedsSync
      ? { href: "#character-save-actions", label: "保存这次角色修改", detail: "同步成功后就回到现场，不必再从菜单绕一圈。" }
      : dirty
        ? { href: "#character-save-actions", label: "保存只留在本机的修改", detail: "房间角色卡没有变化；先保存私人笔记或本机资料，再回到现场。" }
        : { href: "#character-save-actions", label: "调查员已经在现场", detail: "这张卡已经可以用于行动与检定；现在可以直接回到跑团现场。" }
    : !identityReady
      ? { href: "#character-identity", label: "先写姓名与职业", detail: "让大家知道你将扮演谁。" }
    : !attributesReady
      ? { href: "#character-attributes", label: "检查九项属性", detail: "按本团采用的车卡方式填写数值。" }
      : !skillsReady
        ? { href: "#character-skills", label: "添加常用技能", detail: "至少添加一项你最常使用的技能。" }
        : characterAudit.issues.length > 0 ? { href: "#character-group-guidance", label: "先完成本团车卡要求", detail: characterAudit.issues[0]! }
        : {
            href: "#character-save-actions",
            label: currentRoom ? "可以带入房间" : "基本资料可以保存",
            detail: currentRoom ? "背景、装备和笔记都可以之后边玩边补。" : "这表示主要字段已填写，不代表完成了本团的点数规则校验。",
          };
  const canContinueToLiveRoom = Boolean(currentRoom && selectedRoomCharacter && !roomNeedsSync && !dirty);
  const roomPaused = Boolean(
    currentRoom && sessionV1 && !isRoomHostAvailable(currentRoom, participants, paths[currentRoom.hostPeerId]),
  );
  const hasEditPermission = targetTableId
    ? canManageTarget
    : !currentRoom || isLocallyOwnedDraft || Boolean(session && !roomPaused && canKeep);
  const canEdit = hasEditPermission && !recoverableDraft && savingTarget === undefined && !finishedCard;

  useEffect(() => {
    setModulePregenSource(undefined);
    if (!sessionV2 || !activeModule || activeModule.pregenDirectory || !showWizard) return;
    let active = true;
    void getRepository().then(repository => repository.getModule(activeModule.moduleId, activeModule.revision))
      .then(record => {
        if (!active || !record) return;
        const blueprint = extractModuleV2Blueprint(record.package);
        const originTier = record.package.extensions.originTier;
        if (blueprint) setModulePregenSource({ blueprint, originTier: originTier === "official" || originTier === "module" || originTier === "custom" ? originTier : undefined });
      }).catch(() => { /* The built-in templates remain available without a local module package. */ });
    return () => { active = false; };
  }, [activeModule?.moduleId, activeModule?.revision, activeModule?.pregenDirectory, sessionV2, showWizard]);

  useEffect(() => {
    if (!broadcastTableSeatId || !sessionV2) return;
    const draftId = crypto.randomUUID();
    let sequence = 0;
    let lastSnapshot = "";
    let lastSentAt = 0;
    let sent = false;
    const send = () => {
      const snapshot = nextPreview.current;
      if (!snapshot) return;
      const { character, step } = snapshot;
      const extension = readChargenExtension(character);
      const preview = createPublicChargenPreviewDto({
        ...step, draftId, seq: 0, seatId: sessionV2.localSeat.seatId,
        ...(character.name === "新调查员" ? {} : { name: character.name }),
        occupation: character.occupation, ...(character.age >= 15 && character.age <= 120 && Number.isInteger(character.age) ? { age: character.age } : {}),
        characteristics: character.characteristics,
        weapons: extension?.weapons,
        recentRoll: extension?.characteristicRolls?.at(-1),
        publicBackstory: character.background.personalDescription,
      });
      const encoded = JSON.stringify(preview);
      const now = Date.now();
      if (encoded === lastSnapshot && now - lastSentAt < 10_000) return;
      if (!sessionV2.sendChargenPreview(broadcastTableSeatId, { ...preview, seq: sequence + 1 })) return;
      lastSnapshot = encoded;
      lastSentAt = now;
      sequence++;
      sent = true;
    };
    send();
    const timer = window.setInterval(send, 250);
    return () => {
      window.clearInterval(timer);
      if (sent) sessionV2.clearChargenPreview(broadcastTableSeatId);
    };
  }, [broadcastTableSeatId, sessionV2, draft.id]);

  const refreshPersonalLibrary = async () => {
    const repository = await getRepository();
    const records = await repository.listPersonalCharactersV2();
    setPersonalCharacters(records);
    setPersonalLibraryReady(true);
    return records;
  };

  const loadInitialPersonalLibrary = async () => {
    setPersonalLibraryReadError(undefined);
    try {
      const records = await refreshPersonalLibrary();
      const record = records.find((item) => item.characterId === personalRecordId);
      if (!record || privateNotesInitializedRef.current || liveDraftRef.current.id !== draft.id || recoverableDraft) return;
      setPrivateNotes(record.privateNotes);
      setCleanSnapshot((current) => current === characterDraftSnapshot(draft, "")
        ? characterDraftSnapshot(draft, record.privateNotes)
        : current);
    } catch (cause) {
      setPersonalLibraryReadError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  useEffect(() => { void loadInitialPersonalLibrary(); }, []);

  useEffect(() => {
    if (targetTableId || !personalLibraryReady || !currentRoom || autoSelectedForRoomRef.current === currentRoom.id) return;
    autoSelectedForRoomRef.current = currentRoom.id;
    if (canKeep || selectedRoomCharacter || selectedPersonalRecord || dirty) return;
    const recent = personalCharacters[0];
    if (!recent) return;
    setDraft(recent.character);
    setPrivateNotes(recent.privateNotes);
    setCleanSnapshot(characterDraftSnapshot(recent.character, recent.privateNotes));
    setPendingRoomSnapshot(undefined);
    setRoomEditBaseUpdatedAt(roomCharacters.find((character) => character.id === recent.characterId)?.updatedAt ?? null);
    setRoomEditBaseConditions(liveEditConditions(worldV2, recent.characterId));
    setError(undefined);
  }, [currentRoom, dirty, personalCharacters, personalLibraryReady, roomCharacters, selectedPersonalRecord, selectedRoomCharacter, canKeep, targetTableId, worldV2]);

  useEffect(() => {
    draftStorageKeyRef.current = draftStorageKey;
    // Initial recovery was read by useState. StrictMode replays mount effects;
    // rereading here would mistake our own first checkpoint for an abandoned draft.
    if (recoveryReadScopeRef.current === draftStorageKey) return;
    recoveryReadScopeRef.current = draftStorageKey;
    setRecoverableDraft(readViewCharacterDraft(wizardScope, targetTableId));
  }, [draftStorageKey, draftStorageScope]);

  useEffect(() => {
    if (
      (!dirty && creationEntry !== "wizard" && !wizardState.aiDraftState.prompt && !wizardState.aiDraftState.candidatePreview)
      || !hasEditPermission
      || recoverableDraft
      || finishedCard
      || savingTarget
      || draftContextScope !== draftStorageScope
    ) return;
    writeRecoverableCharacterDraft(
      draftStorageScope,
      draft,
      privateNotes,
      roomEditBaseUpdatedAt,
      roomEditBaseConditions,
      draftStorageScope === characterDraftStorageScope(wizardSessionRef.current.scope) ? wizardSessionRef.current : undefined,
    );
  }, [dirty, draft, draftContextScope, draftStorageScope, hasEditPermission, privateNotes, recoverableDraft, roomEditBaseUpdatedAt, roomEditBaseConditions, savingTarget, wizardState, creationEntry, finishedCard]);

  useEffect(() => {
    dirtyRef.current = dirty;
    draftNameRef.current = draft.name;
  }, [dirty, draft.name]);

  useEffect(() => {
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (previous.activeView === "characters" && state.activeView !== "characters" && saveInFlightRef.current) {
        useAppStore.setState({ activeView: "characters", characterTableTarget: previous.characterTableTarget });
        return;
      }
      if (previous.activeView === "characters" && state.activeView !== "characters") { checkpointRef.current?.(); aiAbort.current?.abort(); }
    });
    const preventAccidentalClose = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventAccidentalClose);
    return () => {
      unsubscribe();
      window.removeEventListener("beforeunload", preventAccidentalClose);
    };
  }, []);

  useEffect(() => {
    if (draftContextScope === draftStorageScope) return;
    const preservedPreviousDraft = dirty;
    const next = own ?? createCharacter(effectiveLocalOwnerId, displayName);
    const nextPrivateNotes = personalCharacters.find((record) => record.characterId === (next.ownerPeerId === localOwnerId ? libraryCardId(next, worldV2) : next.id))?.privateNotes ?? "";
    setDraft(next);
    setDraftContextScope(draftStorageScope);
    setPrivateNotes(nextPrivateNotes);
    setCleanSnapshot(characterDraftSnapshot(next, nextPrivateNotes));
    setPendingRoomSnapshot(undefined);
    setRoomEditBaseUpdatedAt(roomCharacters.some((character) => character.id === next.id) ? next.updatedAt : null);
    setRoomEditBaseConditions(liveEditConditions(worldV2, next.id));
    targetAtEntry.current = targetTableSeat && worldV2
      ? { seat: targetTableSeat, conditions: characterAssignmentConditions(worldV2, targetTableSeat) } : undefined;
    placementRef.current = undefined;
    reconciledPlacement.current = undefined;
    setFinishedCard(undefined);
    setWizardState(createWizardSession(wizardScope));
    setPreviewStep(undefined);
    setCreationEntry(targetTableId && !targetTableSeat?.characterId ? "wizard" : "direct");
    setError(preservedPreviousDraft
      ? "调查环境或席位已经切换；上一处的未保存草稿仍留在它自己的恢复点，不会带入这里。"
      : undefined);
  }, [currentRoom, dirty, displayName, draftContextScope, draftStorageScope, effectiveLocalOwnerId, own, personalCharacters, roomCharacters, targetTableId, targetTableSeat, worldV2]);

  useEffect(() => {
    if (dirty || recoverableDraft || finishedCard || showWizard || draftContextScope !== draftStorageScope) return;
    if (pendingRoomSnapshot && pendingRoomSnapshot === roomSnapshot) {
      setPendingRoomSnapshot(undefined);
    }
    const personalRecordMatchesDraft = selectedPersonalRecord
      && characterDraftSnapshot(selectedPersonalRecord.character, selectedPersonalRecord.privateNotes)
        === characterDraftSnapshot(draft, privateNotes);
    // A deliberately saved personal copy may be ahead of the room copy. Keep it
    // selected so the user can decide whether to publish it instead of silently
    // replacing it with an older authoritative room event.
    if (personalRecordMatchesDraft && !liveSeatEdit) return;
    const synchronized = characters.find((character) => character.id === draft.id);
    const authoritative = targetTableId ? ownRoomCharacter : synchronized;
    const authoritativeConditions = liveEditConditions(worldV2, authoritative?.id);
    const baselineChanged = authoritativeConditions !== undefined
      && (authoritativeConditions.expectedCharacterRevision !== roomEditBaseConditions?.expectedCharacterRevision
        || authoritativeConditions.expectedSeatEpoch !== roomEditBaseConditions.expectedSeatEpoch);
    if (authoritative && (!pendingRoomSnapshot || pendingRoomSnapshot === roomSnapshot)
      && (authoritative.id !== draft.id || authoritative.updatedAt !== draft.updatedAt || baselineChanged
        || (liveSeatEdit && roomCharacterSnapshot(authoritative) !== roomCharacterSnapshot(draft)))) {
      const synchronized = authoritative;
      const nextPrivateNotes = personalCharacters.find((record) => record.characterId === (synchronized.ownerPeerId === localOwnerId ? libraryCardId(synchronized, worldV2) : synchronized.id))?.privateNotes ?? "";
      setDraft(synchronized);
      setPrivateNotes(nextPrivateNotes);
      setCleanSnapshot(characterDraftSnapshot(synchronized, nextPrivateNotes));
      setRoomEditBaseUpdatedAt(roomCharacters.some((roomCharacter) => roomCharacter.id === synchronized.id) ? synchronized.updatedAt : null);
      setRoomEditBaseConditions(authoritativeConditions);
      if (targetTableId) setCreationEntry("direct");
      return;
    }
    if (!synchronized && own && draft.ownerPeerId === localOwnerId && draft.id !== own.id) {
      const nextPrivateNotes = personalCharacters.find((record) => record.characterId === libraryCardId(own, worldV2))?.privateNotes ?? "";
      setDraft(own);
      setPrivateNotes(nextPrivateNotes);
      setCleanSnapshot(characterDraftSnapshot(own, nextPrivateNotes));
      setPendingRoomSnapshot(undefined);
      setRoomEditBaseUpdatedAt(roomCharacters.some((roomCharacter) => roomCharacter.id === own.id) ? own.updatedAt : null);
      setRoomEditBaseConditions(liveEditConditions(worldV2, own.id));
    }
  }, [characters, dirty, draft, draftContextScope, draftStorageScope, finishedCard, liveSeatEdit, localOwnerId, own, ownRoomCharacter,
    pendingRoomSnapshot, personalCharacters, privateNotes, recoverableDraft, roomCharacters, roomEditBaseConditions, roomSnapshot, selectedPersonalRecord, showWizard, targetTableId, worldV2]);

  useEffect(() => {
    if (targetTableSeat && worldV2 && !targetAtEntry.current) {
      targetAtEntry.current = { seat: targetTableSeat, conditions: characterAssignmentConditions(worldV2, targetTableSeat) };
    }
  }, [targetTableSeat, worldV2]);

  const confirmDiscardChanges = (action: string) => (
    !saveInFlightRef.current
      && ((!dirty && creationEntry !== "wizard" && !wizardSession.aiDraftState.prompt && !wizardSession.aiDraftState.candidatePreview) || window.confirm(`“${draft.name}”还有未保存的修改。确定放弃这些修改并${action}吗？`))
  );

  const clearCurrentRecovery = () => {
    aiAbort.current?.abort(); aiAbort.current = undefined; setAiBusy(false);
    const scope = recoverableDraft?.scope ?? draftStorageScope;
    const wasTransient = discardTransientCharacterDraft(scope);
    if (!wasTransient) discardCharacterDraftCheckpoint(scope);
    setRecoverableDraft(wasTransient && recoverableDraft ? readRecoverableCharacterDraft(scope) : undefined);
  };

  const clearSavedRecovery = (savedSession: CharacterWizardSession) => {
    const transient = readTransientCharacterDraft(draftStorageScope)?.wizardSession;
    if (transient?.draftId === savedSession.draftId && transient.editRevision === savedSession.editRevision) {
      discardTransientCharacterDraft(draftStorageScope);
    }
    const stored = readRecoverableCharacterDraft(draftStorageScope);
    if (stored?.wizardSession) clearSavedCharacterDraftCheckpoint(draftStorageScope, savedSession.editRevision, savedSession.draftId);
    else if (stored && characterDraftSnapshot(stored.character, stored.privateNotes) === characterDraftSnapshot(liveDraftRef.current, livePrivateNotesRef.current)) discardCharacterDraftCheckpoint(draftStorageScope);
    setRecoverableDraft(undefined);
  };

  const checkpointCurrentDraft = () => {
    if (recoverableDraft || finishedCard || !hasEditPermission || draftContextScope !== draftStorageScope
      || (!dirtyRef.current && creationEntry !== "wizard" && !wizardSessionRef.current.aiDraftState.prompt && !wizardSessionRef.current.aiDraftState.candidatePreview)) return;
    writeRecoverableCharacterDraft(
      draftStorageScope,
      draft,
      privateNotes,
      roomEditBaseUpdatedAt,
      roomEditBaseConditions,
      draftStorageScope === characterDraftStorageScope(wizardSessionRef.current.scope) ? wizardSessionRef.current : undefined,
    );
  };

  checkpointRef.current = checkpointCurrentDraft;

  const restoreRecoveredDraft = () => {
    if (!recoverableDraft) return;
    autoSelectedForRoomRef.current = currentRoom?.id;
    setDraft(recoverableDraft.character);
    setPrivateNotes(recoverableDraft.privateNotes);
    setCleanSnapshot(undefined);
    setPendingRoomSnapshot(undefined);
    setRoomEditBaseUpdatedAt(recoverableDraft.version === 2 ? recoverableDraft.baseRoomUpdatedAt ?? null : currentRoom ? "unknown" : null);
    setRoomEditBaseConditions(recoverableDraft.baseRoomRevision === undefined ? undefined : {
      expectedCharacterRevision: recoverableDraft.baseRoomRevision, expectedSeatEpoch: recoverableDraft.baseSeatEpoch,
    });
    if (!recoverableDraft.wizardSession) { setCreationEntry("direct"); setWizardState({ ...createWizardSession(wizardScope), entry: "full" }); }
    if (recoverableDraft.wizardSession) {
      setWizardState(recoverableDraft.wizardSession);
      wizardRevision.current = { fingerprint: characterDraftSnapshot(recoverableDraft.character, recoverableDraft.privateNotes), revision: recoverableDraft.wizardSession.editRevision };
      setCreationEntry(recoverableDraft.wizardSession.entry === "full" ? "direct" : "wizard");
      setAiPrompt(recoverableDraft.wizardSession.aiDraftState.prompt);
    }
    setRecoverableDraft(undefined);
    setError(undefined);
  };

  const loadCleanDraft = (character: Coc7Character) => {
    const notes = personalCharacters.find((record) => record.characterId === (character.ownerPeerId === localOwnerId ? libraryCardId(character, worldV2) : character.id))?.privateNotes ?? "";
    setDraft(character);
    setPrivateNotes(notes);
    setCleanSnapshot(characterDraftSnapshot(character, notes));
    setPendingRoomSnapshot(undefined);
    setRoomEditBaseUpdatedAt(roomCharacters.some((roomCharacter) => roomCharacter.id === character.id) ? character.updatedAt : null);
    setRoomEditBaseConditions(liveEditConditions(worldV2, character.id));
    setFinishedCard(undefined);
    setCreationEntry("direct");
    setWizardState({ ...createWizardSession(wizardScope), entry: "full" });
    setError(undefined);
  };

  const editDraft = (updater: (current: Coc7Character) => Coc7Character, recalculateLegacyStats = false) => {
    setDraft(current => {
      const next = updater(current);
      return legacyRoomEditor && recalculateLegacyStats ? { ...next, derived: deriveCoc7Stats({ ...next, current: next.derived }) } : next;
    });
    setError(undefined);
  };

  const selectCharacter = (character: Coc7Character) => {
    if (character.id === draft.id || !confirmDiscardChanges(`打开“${character.name}”`)) return;
    clearCurrentRecovery();
    loadCleanDraft(roomCharacters.find(item => item.id === character.id) ?? character);
  };

  const updateCharacteristic = (key: CharacteristicKey, value: number) => {
    editDraft(current => {
      const next = readChargenExtension(current)
        ? recordManualCharacteristicChanges(current, { [key]: value }, { effectiveValues: Boolean(selectedRoomCharacter) })
        : { ...current, characteristics: { ...current.characteristics, [key]: value } };
      return legacyRoomEditor && editingCreation ? updateLinkedSkillBases(next) : next;
    }, true);
  };

  const updateCurrentResource = (key: CurrentResourceKey, value: number) => {
    editDraft((current) => {
      const maximum = Number(current.derived[currentResourceMaximum[key]]);
      return {
        ...current,
        derived: {
          ...current.derived,
          [key]: clampInteger(value, 0, maximum),
        },
      };
    });
  };

  const addSkill = () => {
    editDraft((current) => ({
      ...current,
      skills: [...current.skills, createSkill()],
    }), true);
  };

  const addCommonInvestigationSkills = () => {
    editDraft((current) => {
      const existing = new Set(current.skills.map((skill) => skill.name.trim()));
      const additions = commonInvestigationSkills(current.characteristics.dex)
        .filter((skill) => !existing.has(skill.name));
      return additions.length === 0
        ? current
        : { ...current, skills: [...current.skills, ...additions].slice(0, 200) };
    }, true);
  };

  const updateSkill = (id: string, update: (skill: Skill) => Skill) => {
    editDraft((current) => {
      const next = { ...current, skills: current.skills.map((skill) => skill.id === id ? update(skill) : skill) };
      return editingCreation && next.skills.find((skill) => skill.id === id)?.baseValue !== current.skills.find((skill) => skill.id === id)?.baseValue ? recalculateAllocatedSkills(next, id) : next;
    }, true);
  };

  const removeSkill = (id: string) => {
    editDraft((current) => ({
      ...current,
      skills: current.skills.filter((skill) => skill.id !== id),
      ...(current.creation ? { creation: { ...current.creation, occupationSkillIds: current.creation.occupationSkillIds.filter((skillId) => skillId !== id), allocations: Object.fromEntries(Object.entries(current.creation.allocations).filter(([skillId]) => skillId !== id)) } } : {}),
    }), true);
  };

  const addInventoryItem = () => {
    editDraft((current) => ({
      ...current,
      inventory: [...current.inventory, createInventoryItem()],
    }));
  };

  const updateInventoryItem = (id: string, update: (item: InventoryItem) => InventoryItem) => {
    editDraft((current) => ({
      ...current,
      inventory: current.inventory.map((item) => item.id === id ? update(item) : item),
    }));
  };

  const removeInventoryItem = (id: string) => {
    editDraft((current) => ({
      ...current,
      inventory: current.inventory.filter((item) => item.id !== id),
    }));
  };

  const prepareCharacterForSave = (bindToCurrentSeat = false) => coc7CharacterSchema.parse({
    ...(!selectedRoomCharacter && !selectedPersonalRecord && readChargenExtension(draft) ? finalizeCharacterWeapons(draft) : draft),
    ...(bindToCurrentSeat && selectedPersonalRecord && localOwnerId ? { ownerPeerId: localOwnerId } : {}),
    updatedAt: new Date().toISOString(),
  });

  const persistPersonalCharacter = async (character: Coc7Character, notes: string) => {
    const repository = await getRepository();
    const characterId = character.id === draft.id ? personalRecordId : character.id;
    const existing = personalCharacters.find((record) => record.characterId === characterId);
    const avatarAssetId = existing?.avatarAssetId ?? (targetTableSeat?.characterId === character.id ? targetTableSeat?.portrait?.assetId : undefined);
    const now = new Date().toISOString();
    const record = {
      characterId,
      revision: (existing?.revision ?? 0) + 1,
      character: { ...character, id: characterId },
      privateNotes: notes,
      ...(avatarAssetId ? { avatarAssetId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await repository.savePersonalCharacterV2(record);
    setPersonalCharacters(records => [record, ...records.filter(item => item.characterId !== record.characterId)]);
  };

  const completeChargen = async (candidate: Coc7Character) => {
    if (saveInFlightRef.current) throw new Error("正在保存，请稍候。");
    if (!personalLibraryReady) throw new Error("个人角色库尚未就绪，请稍后重试。");
    const readiness = evaluateCharacterReadiness(candidate, targetTableId ? characterBriefing : undefined);
    if (!readiness.ready) throw new Error(readiness.errors[0]);
    checkpointCurrentDraft();
    const savedSession = wizardSessionRef.current;
    saveInFlightRef.current = true;
    setSavingTarget("personal");
    try {
      const prepared = finalizeCharacterWeapons(candidate);
      const character = captureChargenBaseline(coc7CharacterSchema.parse({
        ...prepared, ownerPeerId: effectiveLocalOwnerId, updatedAt: new Date().toISOString(),
      }), { replace: true });
      await persistPersonalCharacter(character, privateNotes);
      clearSavedRecovery(savedSession);
      setDraft(character);
      setCleanSnapshot(characterDraftSnapshot(character, privateNotes));
      setFinishedCard(character);
      setPreviewStep(undefined);
      dirtyRef.current = false;
      setError(undefined);
      return character;
    } finally {
      saveInFlightRef.current = false;
      setSavingTarget(undefined);
    }
  };

  const placeCompletedCharacter = async (candidate: Coc7Character) => {
    if (saveInFlightRef.current) throw new Error("正在等待席位确认，请稍候。");
    if (!sessionV2 || !worldV2 || !targetTableId) throw new Error("房间连接不可用。角色已保存在个人库。");
    if (finishedCard?.id !== candidate.id) throw new Error("请先完成车卡并保存到个人角色库。");
    if (isRetiredCharacter(candidate)) throw new Error("退场角色须以模板新建后才能入座。");
    const finishedRecord = personalCharacters.find(record => record.characterId === finishedCard.id);
    if (!finishedRecord) throw new Error("个人角色库中尚未找到这张成品卡。");
    let libraryRecord = finishedRecord;
    const revisionKey = JSON.stringify(finishedCard);
    saveInFlightRef.current = true;
    setSavingTarget("room");
    try {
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
        setPersonalCharacters(records => records.map(record => record.characterId === saved.characterId ? saved : record));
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
            throw new Error("上一版入座后已在房间发生变化。请读取最新卡面，个人角色库已保存新版。");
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
        if (!canManageTarget || !baseline) throw new Error("席位已变动。角色已保存在个人库。");
        const liveWorld = sessionV2.isAuthenticated ? project().world : worldV2;
        const seat = assertTableSeatUnchanged(baseline.seat, liveWorld, baseline.conditions);
        const sourceCardRef = seat.characterId && readChargenExtension(liveWorld.latestCharacters.get(seat.characterId) ?? finishedCard)?.sourceCardRef;
        const character = reconciledPlacement.current && seat.characterId
          ? coc7CharacterSchema.parse(writeChargenExtension({ ...finishedCard, id: seat.characterId, ownerPeerId: seat.occupantSeatId ?? seat.keeperSeatId }, extension => ({ ...extension, sourceCardRef: sourceCardRef || undefined })))
          : libraryCardForTable(libraryRecord, seat, liveWorld);
        placement = { scope: draftStorageScope, sessionId: liveWorld.sessionId ?? liveWorld.roomId ?? sessionV2.room.id, revisionKey,
          privateNotes: libraryRecord.privateNotes, commandId: crypto.randomUUID(), proposal: {
          type: "table.seat.character.assigned", audience: { kind: "room" },
          payload: { tableSeatId: targetTableId, character, ...characterAssignmentConditions(liveWorld, seat, character.id) },
        } };
        placementRef.current = placement;
      }
      await submitPlacement(placement);
      if (placement.proposal.payload.character) await archiveEntry(placement.proposal.payload.character, placement);
      placementRef.current = undefined;
      saveInFlightRef.current = false;
      setSavingTarget(undefined);
      useAppStore.getState().setActiveView("room");
    } finally {
      saveInFlightRef.current = false;
      setSavingTarget(undefined);
    }
  };

  const rollOnTable = async (key: CharacteristicKey) => {
    if (!sessionV2 || !targetTableId || !targetAtEntry.current) throw new Error("房间尚未确认当前席位。");
    const { seat, conditions } = targetAtEntry.current;
    assertTableSeatUnchanged(seat, sessionV2.world, conditions);
    const commandId: ReturnType<typeof crypto.randomUUID> = crypto.randomUUID();
    await sessionV2.rollDiceConfirmed({
      expression: ["siz", "int", "edu"].includes(key) ? "2d6+6" : "3d6",
      reason: `车卡 · ${characteristicLabels[key]}`, bonusDice: 0, penaltyDice: 0,
    }, { kind: "room" }, commandId);
    // The ACK may arrive before the corresponding event through a different channel.
    for (let attempt = 0; attempt < 30; attempt++) {
      const { views, world } = sessionV2.projectForSeat(sessionV2.localSeat.seatId);
      assertTableSeatUnchanged(seat, world, conditions);
      for (const view of views) {
        if (view.view !== "full" || view.event.type !== "dice.result" || view.event.causedByCommandId !== commandId) continue;
        if (view.event.payload.result.kind === "standard") return { dice: view.event.payload.result.rolls, eventId: view.event.eventId };
        throw new Error("房间返回了意外的骰型。");
      }
      await new Promise(resolve => window.setTimeout(resolve, 100));
    }
    throw new Error("房间尚未收到这次投骰结果。请先查看房间骰子记录。");
  };

  const saveToPersonalLibrary = async () => {
    if (saveInFlightRef.current || !personalLibraryReady) return;
    const submittedSnapshot = characterDraftSnapshot(draft, privateNotes);
    checkpointCurrentDraft();
    const savedSession = wizardSessionRef.current;
    saveInFlightRef.current = true;
    setSavingTarget("personal");
    try {
      if (!isLocallyOwnedDraft) throw new Error("只能把自己的角色保存到个人角色库");
      const character = prepareCharacterForSave();
      await persistPersonalCharacter(character, privateNotes);
      if (characterDraftSnapshot(liveDraftRef.current, livePrivateNotesRef.current) !== submittedSnapshot) {
        setError("较早的版本已保存，但保存期间出现了新修改；新修改仍保留在表单和恢复草稿中，请再次保存。");
        return;
      }
      clearSavedRecovery(savedSession);
      setDraft(character);
      setCleanSnapshot(characterDraftSnapshot(character, privateNotes));
      dirtyRef.current = false;
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      saveInFlightRef.current = false;
      setSavingTarget(undefined);
    }
  };

  const saveToCurrentRoom = async () => {
    if (saveInFlightRef.current || !personalLibraryReady) return;
    const submittedSnapshot = characterDraftSnapshot(draft, privateNotes);
    checkpointCurrentDraft();
    const savedSession = wizardSessionRef.current;
    saveInFlightRef.current = true;
    setSavingTarget("room");
    try {
      if (!currentRoom || !session) throw new Error("当前没有可加入的房间");
      if (needsTablePlacement) throw new Error("请先保存到我的角色库，再回到现场选择座位放卡。");
      if (targetTableId && (!targetTableSeat || !canManageTarget)) throw new Error("这个座位已不属于你，请回到现场重新选择座位。");
      if (roomPaused) throw new Error("房主当前离线，房间已暂停");
      if (!canManageTarget && !canKeep && !isLocallyOwnedDraft) throw new Error("玩家只能把自己的角色带入房间");
      if (roomVersionConflict) throw new Error("房间里的角色卡已经更新，不能用旧编辑稿直接覆盖。请先备份草稿，再改用房间最新版。");
      if (!selectedRoomCharacter && isRetiredCharacter(draft)) throw new Error("退场角色须以模板新建后才能入座。");
      if (!selectedRoomCharacter && !characterReady) throw new Error(characterAudit.issues[0] ?? "请先填写姓名、职业、属性和至少一项常用技能");
      if (targetTableSeat && targetTableSeat.characterId !== draft.id) throw new Error("请先完成车卡，再单独确认放入座位。");
      if (liveSeatEdit && !selectedRoomCharacter) throw new Error("请先读取席位的最新角色卡。");
      const character = prepareCharacterForSave(!selectedRoomCharacter);
      if (sessionV2) {
        await sessionV2.submitConfirmed({
          type: "character.updated",
          audience: { kind: "room" },
          payload: { character, ...roomEditBaseConditions },
        });
      } else if (sessionV1) {
        await sessionV1.submitConfirmed("character.update", { character });
      }
      if (isLocallyOwnedDraft && (!sessionV2 || character.ownerPeerId === localOwnerId || Boolean(selectedPersonalRecord))) {
        await persistPersonalCharacter(character, privateNotes);
      }
      if (characterDraftSnapshot(liveDraftRef.current, livePrivateNotesRef.current) !== submittedSnapshot) {
        setPendingRoomSnapshot(roomCharacterSnapshot(character));
        setError("房间已经接受较早的版本，但保存期间出现了新修改；新修改仍保留在表单和恢复草稿中，请再次保存。");
        return;
      }
      clearSavedRecovery(savedSession);
      setDraft(character);
      setCleanSnapshot(characterDraftSnapshot(character, privateNotes));
      setPendingRoomSnapshot(roomCharacterSnapshot(character));
      setRoomEditBaseUpdatedAt(character.updatedAt);
      dirtyRef.current = false;
      setError(undefined);
      if (!canKeep || targetTableSeat) {
        saveInFlightRef.current = false;
        setSavingTarget(undefined);
        useAppStore.getState().setActiveView("room");
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      saveInFlightRef.current = false;
      setSavingTarget(undefined);
    }
  };

  const createPersonalCharacter = (entry: "wizard" | "direct" = "direct") => {
    if (!confirmDiscardChanges("新建角色")) return;
    clearCurrentRecovery();
    autoSelectedForRoomRef.current = currentRoom?.id;
    const character = createCharacter(effectiveLocalOwnerId, displayName);
    setDraft(character);
    setPrivateNotes("");
    setCleanSnapshot(undefined);
    setPendingRoomSnapshot(undefined);
    setRoomEditBaseUpdatedAt(null);
    setRoomEditBaseConditions(undefined);
    setWizardState({ ...createWizardSession(wizardScope), entry: entry === "wizard" ? "selector" : "full" });
    setCreationEntry(entry);
    setFinishedCard(undefined);
    setPreviewStep(undefined);
    placementRef.current = undefined;
    reconciledPlacement.current = undefined;
    setError(undefined);
  };

  const cloneCharacter = (source: Coc7Character) => {
    if (!confirmDiscardChanges(`以“${source.name}”为模板新建`)) return;
    try {
      const character = cloneAsFreshInvestigator(source);
      clearCurrentRecovery();
      autoSelectedForRoomRef.current = currentRoom?.id;
      setDraft({ ...character, ownerPeerId: effectiveLocalOwnerId, playerName: displayName });
      setPrivateNotes("");
      setCleanSnapshot(undefined);
      setPendingRoomSnapshot(undefined);
      setRoomEditBaseUpdatedAt(null);
      setRoomEditBaseConditions(undefined);
      setFinishedCard(undefined);
      setPreviewStep(undefined);
      setCreationEntry("direct");
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const generateCharacterDraft = async () => {
    if (!requestCharacterDraft || aiAbort.current) return;
    const controller = new AbortController(); aiAbort.current = controller;
    const baseline = { scope: draftStorageScope, draftId: wizardSession.draftId, revision: wizardSession.editRevision, fingerprint: wizardFingerprint };
    try {
      checkpointCurrentDraft();
      setAiBusy(true); setAiPhase("awaiting_approval"); setError(undefined); setAiDraftNotice(undefined);
      const generated = prepareGeneratedCharacter(await requestCharacterDraft(characterPromptWithBriefing(aiPrompt, characterBriefing), displayName, {
        signal: controller.signal, onPhase: phase => { if (!controller.signal.aborted && aiAbort.current === controller) setAiPhase(phase); }, draftId: baseline.draftId, baselineRevision: baseline.revision,
      }), characterBriefing);
      if (controller.signal.aborted || wizardSessionRef.current.draftId !== baseline.draftId
        || wizardSessionRef.current.editRevision !== baseline.revision || characterDraftSnapshot(liveDraftRef.current, livePrivateNotesRef.current) !== baseline.fingerprint
        || draftStorageKeyRef.current !== characterDraftStorageKey(baseline.scope)) return;
      if (!confirmDiscardChanges("采用这份 AI 草稿")) return;
      setDraft(generated); setCleanSnapshot(undefined); setPendingRoomSnapshot(undefined);
      setRoomEditBaseUpdatedAt(null); setRoomEditBaseConditions(undefined);
      setAiDraftNotice("这仍是未保存草稿。确认无误后，再保存或带入当前房间。");
    } catch (cause) { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (aiAbort.current === controller) { aiAbort.current = undefined; setAiBusy(false); } }
  };

  const importCoccharBytes = async (bytes: Uint8Array) => {
    const imported = await parseCoccharPackage(bytes);
    const character = coc7CharacterSchema.parse({
      ...imported.character,
      ownerPeerId: localOwnerId ?? imported.character.ownerPeerId,
      updatedAt: new Date().toISOString(),
    });
    const repository = await getRepository();
    const existing = personalCharacters.find((record) => record.characterId === character.id);
    let avatarAssetId = existing?.avatarAssetId;
    if (imported.avatar && hasManagedAssetStore()) {
      const managed = await importManagedAssetBytes("image", imported.avatar.bytes, imported.avatar.descriptor.mediaType);
      avatarAssetId = managed.asset.assetId;
      await addManagedAssetReference({
        assetId: managed.asset.assetId,
        ownerType: "character",
        ownerId: character.id,
        ownerRevision: (existing?.revision ?? 0) + 1,
        slot: "avatar",
      });
    }
    const now = new Date().toISOString();
    await repository.savePersonalCharacterV2({
      characterId: character.id,
      revision: (existing?.revision ?? 0) + 1,
      character,
      privateNotes: imported.privateNotes,
      ...(avatarAssetId ? { avatarAssetId } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    await refreshPersonalLibrary();
    clearCurrentRecovery();
    setDraft(character);
    setPrivateNotes(imported.privateNotes);
    setCleanSnapshot(characterDraftSnapshot(character, imported.privateNotes));
    setPendingRoomSnapshot(undefined);
    setRoomEditBaseUpdatedAt(null);
    setRoomEditBaseConditions(undefined);
    setFinishedCard(undefined);
    setError(undefined);
  };

  const importCocchar = async () => {
    try {
      if (!window.__TAURI_INTERNALS__) return browserImportRef.current?.click();
      const path = await open({ multiple: false, filters: [{ name: "CoC character", extensions: ["cocchar"] }] });
      if (typeof path === "string" && confirmDiscardChanges("导入另一张角色卡")) {
        await importCoccharBytes(await readFile(path));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const importBrowserCocchar = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      if (!confirmDiscardChanges("导入另一张角色卡")) return;
      if (file.size > 32 * 1024 * 1024) throw new Error(".cocchar 超过 32 MiB，已拒绝导入");
      await importCoccharBytes(new Uint8Array(await file.arrayBuffer()));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const exportCocchar = async () => {
    try {
      const avatarAssetId = selectedPersonalRecord?.avatarAssetId;
      const avatar = avatarAssetId && hasManagedAssetStore()
        ? await readCoccharAvatar(avatarAssetId)
        : undefined;
      const bytes = await createCoccharPackage({ character: draft, privateNotes, ...(avatar ? { avatar } : {}) });
      const fileName = `${safeCharacterFileName(draft.name)}.cocchar`;
      if (window.__TAURI_INTERNALS__) {
        const path = await save({ defaultPath: fileName, filters: [{ name: "CoC character", extensions: ["cocchar"] }] });
        if (path) await writeFile(path, bytes);
      } else {
        downloadBytesInBrowser(fileName, bytes, "application/vnd.coc-room.character+zip");
      }
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const personalCharacterChoices = targetTableId ? [] : personalCharacters.map(({ character }) => character);
  const personalCharacterIds = new Set(personalCharacters.map(({ characterId }) => characterId));
  const roomOnlyCharacterChoices = targetTableId ? [] : roomCharacters.filter(({ id }) => !personalCharacterIds.has(id));
  const renderCharacterChoice = (character: Coc7Character) => {
    const inPersonalLibrary = personalCharacterIds.has(character.id);
    const inCurrentRoom = roomCharacters.some((roomCharacter) => roomCharacter.id === character.id);
    return <article key={character.id} className="grid gap-1">
    <button
      type="button"
      disabled={Boolean(recoverableDraft) || Boolean(savingTarget)}
      onClick={() => selectCharacter(character)}
      className={`rounded-md border p-3 text-left transition disabled:cursor-not-allowed disabled:opacity-45 ${draft.id === character.id ? "border-brass/60 bg-amber-950/20" : "border-transparent bg-zinc-900 hover:bg-zinc-800"}`}
    >
      <div className="font-medium">{character.name}</div>
      <div className="mt-1 text-xs text-zinc-500">{character.occupation || "无职业"} · 玩家 {character.playerName}</div>
      <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
        {inPersonalLibrary && <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-400">我的本机角色</span>}
        {inCurrentRoom && <span className="rounded bg-amber-950/40 px-1.5 py-0.5 text-amber-300">本房间</span>}
        {isRetiredCharacter(character) && <span className="rounded border border-zinc-500 px-1.5 py-0.5 text-zinc-200">已退场 RetiredPC</span>}
      </div>
    </button>
    <TitleBadgesBar character={character} equippedOnly />
    {inPersonalLibrary && !targetTableId && <Button type="button" variant="ghost" disabled={Boolean(recoverableDraft) || Boolean(savingTarget)}
      className="h-auto justify-start px-2 py-1 text-xs" onClick={() => cloneCharacter(character)}>以此卡为模板新建角色</Button>}
    </article>;
  };

  const activePregenModule = modulePregenSource?.blueprint.moduleId === activeModule?.moduleId
    && modulePregenSource?.blueprint.revision === activeModule?.revision ? modulePregenSource : undefined;
  const publicPregens = activeModule?.pregenDirectory;
  const pregens = publicPregens ?? activePregenModule?.blueprint.pregenCharacters;
  const pregenOrigin = activeModule && resolveModuleSourceTier(activeModule.title, activeModule.originTier ?? activePregenModule?.originTier);
  const canClaimPublishedPregen = Boolean(sessionV2 && targetTableSeat?.occupantSeatId === sessionV2.localSeat.seatId);
  const claimTemplate = async (id: string) => {
    const template = pregens?.find(item => item.id === id);
    if (!activeModule || !template) throw new Error("该模组版本的预设卡已不可用。");
    if (publicPregens && sessionV2) {
      await sessionV2.claimModulePregen({ moduleId: activeModule.moduleId, moduleRevision: activeModule.revision, pregenId: id });
      const selected = sessionV2.world.activeModule;
      if (!selected || selected.moduleId !== activeModule.moduleId || selected.revision !== activeModule.revision) throw new Error("本桌模组已更换，请从新的目录选择预设卡。");
    }
    const blueprint = { anchors: [], ...template };
    const { character, secretHook } = convertModuleV2PregenToCharacter(blueprint, {
      moduleId: activeModule.moduleId, revision: activeModule.revision, title: activeModule.title, sourceTier: pregenOrigin,
      items: publicPregens ? undefined : activePregenModule?.blueprint.items, ownerPeerId: effectiveLocalOwnerId, playerName: displayName,
    });
    return { character, privateNotes: secretHook };
  };
  const directChargen = Boolean(targetTableId && targetAtEntry.current && !targetAtEntry.current.seat.characterId);
  const skillSuccesses = selectedRoomCharacter && readChargenExtension(selectedRoomCharacter)?.sessionSkillSuccesses;
  const roomSessionId = worldV2?.sessionId ?? worldV2?.roomId;
  const directReadiness = evaluateCharacterReadiness(draft, characterBriefing);
  const completeDirectChargen = () => void completeChargen(draft).catch(cause => setError(cause instanceof Error ? cause.message : String(cause)));
  const placeDirectChargen = () => {
    if (finishedCard) void placeCompletedCharacter(finishedCard).catch(cause => setError(cause instanceof Error ? cause.message : String(cause)));
  };

  const lateApprovalNotices = <>
    <ScopedAiCompletionPanel candidateOnly character={draft} onChange={character => editDraft(() => character)}
      draftId={wizardSession.draftId} baselineRevision={wizardSession.editRevision}
      draftState={{ ...wizardSession.aiDraftState, candidatePreview: null }}
      briefing={targetTableId ? characterBriefing : undefined} publicScenarioContext={publicScenarioContext}
      disabled={!canEdit} lateApprovedCompletion={lateApprovedScopedDraft}
      onConsumeLateApprovedCompletion={consumeLateApprovedScopedDraft} />
    {lateApprovedCharacterAssist && <aside aria-label="刚审批完成的角色辅助候选" className="grid gap-2 rounded-lg border border-emerald-900/60 bg-emerald-950/15 p-3">
      <p className="text-sm text-emerald-200">收到房主刚审批完成的角色辅助候选</p>
      <details key={lateApprovedCharacterAssist.jobId}>
        <summary className="cursor-pointer text-sm text-brass">查看候选</summary>
        {"candidate" in lateApprovedCharacterAssist.result
          ? <p className="mt-2 whitespace-pre-wrap text-sm">{lateApprovedCharacterAssist.result.candidate}</p>
          : <ul className="mt-2 list-inside list-disc text-sm">{lateApprovedCharacterAssist.result.titles.map(title => <li key={title}>{title}</li>)}</ul>}
      </details>
      <Button type="button" variant="ghost" className="justify-self-start" onClick={() => setLateApprovedCharacterAssist(undefined)}>忽略</Button>
    </aside>}
  </>;

  if (showWizard) return <main className="h-full overflow-y-auto p-4 md:p-7">
    <div className="mx-auto grid max-w-5xl gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-serif text-3xl">{targetTableId ? "现场车卡" : "新建调查员"}</h1>
        <Button variant="ghost" disabled={Boolean(savingTarget)} onClick={() => {
          checkpointCurrentDraft();
          if (targetTableId) useAppStore.getState().setActiveView("room");
          else { setRecoverableDraft(readViewCharacterDraft(wizardScope, targetTableId)); setCreationEntry("direct"); }
        }}>{targetTableId ? "暂回现场" : "返回角色库"}</Button>
      </header>
      {lateApprovalNotices}
      <GuidedCharacterWizard
        key={draftStorageScope}
        character={draft}
        wizardSession={wizardSession}
        onSessionChange={next => { wizardSessionRef.current = next; setWizardState(next); }}
        onChange={character => {
          const scopedSession = characterDraftStorageScope(wizardSessionRef.current.scope) === draftStorageScope ? wizardSessionRef.current : wizardSession;
          const appliedRollEventIds = [...new Set([...(scopedSession.appliedRollEventIds ?? []), ...(readChargenExtension(character)?.characteristicRolls ?? []).flatMap(record => record.roomDiceEventId ? [record.roomDiceEventId] : [])])];
          const nextSession = { ...scopedSession, appliedRollEventIds, editRevision: scopedSession.editRevision + 1 };
          if (draftStorageKeyRef.current !== characterDraftStorageKey(draftStorageScope)) { writeRecoverableCharacterDraft(draftStorageScope, character, privateNotes, roomEditBaseUpdatedAt, roomEditBaseConditions, nextSession); return; }
          wizardSessionRef.current = nextSession;
          setWizardState(nextSession);
          liveDraftRef.current = character;
          writeRecoverableCharacterDraft(draftStorageScope, character, livePrivateNotesRef.current, roomEditBaseUpdatedAt, roomEditBaseConditions, nextSession);
          if (finishedCard) setFinishedCard(undefined);
          setDraft(character);
          setError(undefined);
        }}
        onComplete={completeChargen}
        onAssign={targetTableId ? placeCompletedCharacter : undefined}
        onDirectEdit={() => { setWizardState(current => ({ ...current, entry: "full" })); setCreationEntry("direct"); }}
        briefing={targetTableId ? characterBriefing : undefined}
        inRoom={Boolean(targetTableId)}
        partyOccupations={targetTableId ? [...(worldV2?.tableSeats.values() ?? [])].flatMap(seat => {
          const occupation = seat.tableSeatId !== targetTableId && seat.characterId
            ? worldV2?.latestCharacters.get(seat.characterId)?.occupation : undefined;
          return occupation ? [occupation] : [];
        }) : undefined}
        publicTemplates={activeModule && pregens?.map(template => ({
          id: template.id, name: template.name, occupation: template.occupation, publicBackstory: template.publicBackstory,
          sourceTitle: activeModule.title, originTier: pregenOrigin,
          unavailableReason: publicPregens && !canClaimPublishedPregen ? "请从自己的调查员席位认领。" : undefined,
        }))}
        onClaimTemplate={pregens && (!publicPregens || canClaimPublishedPregen) ? claimTemplate : undefined}
        onTemplatePrivateNotes={setPrivateNotes}
        roomRollCharacteristic={targetTableId && sessionV2 && targetTableSeat?.occupantSeatId === sessionV2.localSeat.seatId ? rollOnTable : undefined}
        onPreviewChange={(step, status) => setPreviewStep(status === "finished" ? undefined : step)}
        aiCompletionProps={{ publicScenarioContext, requestCompletion: characterAi?.complete }}
      />
      {!personalLibraryReady && (personalLibraryReadError
        ? <p role="alert">读取个人角色库失败。<Button variant="secondary" onClick={() => void loadInitialPersonalLibrary()}>重试读取角色库</Button></p>
        : <p role="status" className="text-sm text-zinc-400">正在读取个人角色库…</p>)}
    </div>
  </main>;

  return (
    <div className="h-full overflow-y-auto p-4 md:p-7">
      <div className="mx-auto grid max-w-7xl gap-6">
        <header>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-xs uppercase tracking-[.3em] text-brass">调查员档案</p>
              <h1 className="mt-2 font-serif text-3xl">{targetTableSeat ? `${targetTableSeat.name} · 调查员` : "我的调查员"}</h1>
              {targetTableSeat && <p className="mt-2 text-sm text-zinc-400">{targetTableSeat.characterId
                ? "正在编辑房间里的实时角色卡。" : "完成车卡后存入个人角色库，再选择是否放入这个座位。"}</p>}
              {targetTableId && !hasEditPermission && <p role="alert" className="mt-2 text-sm text-amber-300">这个座位已不属于你，请回到现场选择座位。未保存的编辑稿仍保留在本机。</p>}
              <p className="mt-1 text-sm text-zinc-400">
                先填姓名、属性和常用技能，再按本团规则与 KP 核对；背景与装备可以边玩边补。
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {currentRoom && <Button disabled={Boolean(savingTarget)} variant="ghost" onClick={() => useAppStore.getState().setActiveView("room")}><ArrowLeft className="mr-2 h-4 w-4" />回到现场</Button>}
              {canEdit && !selectedRoomCharacter && !selectedPersonalRecord && (!targetTableId || directChargen)
                && <Button variant="secondary" onClick={() => { setWizardState(current => ({ ...current, entry: "guided" })); setCreationEntry("wizard"); }}>切换车卡方式</Button>}
              <input ref={browserImportRef} type="file" accept=".cocchar,application/zip" className="hidden" onChange={(event) => void importBrowserCocchar(event)} />
              <Button disabled={Boolean(recoverableDraft) || Boolean(savingTarget)} variant="secondary" onClick={() => void importCocchar()}><Upload className="mr-2 h-4 w-4" />从文件导入</Button>
              <Button disabled={Boolean(recoverableDraft) || Boolean(savingTarget)} variant="secondary" onClick={() => void exportCocchar()}><Download className="mr-2 h-4 w-4" />备份到文件</Button>
            </div>
          </div>
        </header>

        {lateApprovalNotices}
        {recoverableDraft && <section aria-label="发现未保存的角色草稿" className="rounded-xl border border-amber-700/60 bg-amber-950/25 p-4">
          <p className="text-xs font-semibold uppercase tracking-[.18em] text-amber-300">发现这次编辑留下的草稿</p>
          <h2 className="mt-2 font-semibold text-zinc-100">要继续编辑“{recoverableDraft.character.name}”吗？</h2>
          <p className="mt-1 text-sm leading-6 text-zinc-400">{readTransientCharacterDraft(draftStorageScope) === recoverableDraft
            ? "这份编辑暂存在当前页面的内存中，回到这里可以继续，但刷新后只能恢复上次成功写入的版本。"
            : "草稿只保存在这台电脑的当前浏览器标签页中，尚未进入个人角色库，也没有发布给房间。恢复后仍需由你明确保存或带入。"}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button onClick={restoreRecoveredDraft}>{recoverableDraft.wizardSession && recoverableDraft.wizardSession.entry !== "full" ? `继续车卡（第 ${Math.min(8, recoverableDraft.wizardSession.step + 1)} 步）` : "继续编辑草稿"}</Button>
            <Button variant="ghost" className="text-red-300" onClick={() => { if (window.confirm("确定放弃这份草稿？此操作会删除本机恢复点。")) clearCurrentRecovery(); }}>放弃草稿</Button>
          </div>
        </section>}

        <div className="grid gap-5 lg:grid-cols-[250px_minmax(0,1fr)]">
          <Panel className="content-start lg:sticky lg:top-0">
            <h2 className="mb-1 font-semibold">角色</h2>
            <p className="mb-3 text-xs leading-5 text-zinc-500">个人库只属于这台电脑；本房间调查员是团友正在使用的角色。</p>
            <div className="grid gap-2">
              <section aria-label="我的角色库" className="grid gap-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-[.16em] text-zinc-500">我的角色库 · {personalCharacterChoices.length}</h3>
                {personalCharacterChoices.length > 0 ? personalCharacterChoices.map(renderCharacterChoice) : <p className="rounded border border-dashed border-zinc-800 p-3 text-xs leading-5 text-zinc-600">还没有保存到这台电脑的角色。</p>}
              </section>
              {currentRoom && !targetTableId && <section aria-label="本房间调查员" className="mt-2 grid gap-2 border-t border-zinc-800 pt-3">
                <h3 className="text-[11px] font-semibold uppercase tracking-[.16em] text-zinc-500">本房间调查员 · {roomCharacters.length}</h3>
                {roomOnlyCharacterChoices.length > 0 ? roomOnlyCharacterChoices.map(renderCharacterChoice) : <p className="rounded border border-dashed border-zinc-800 p-3 text-xs leading-5 text-zinc-600">其他调查员还没有带入角色。</p>}
              </section>}
              {!targetTableId && <>
                <Button disabled={Boolean(recoverableDraft) || Boolean(savingTarget)} onClick={() => createPersonalCharacter("wizard")}>
                  <UserRound className="mr-2 h-4 w-4" />新建调查员
                </Button>
                <Button disabled={Boolean(recoverableDraft) || Boolean(savingTarget)} aria-label="新建我的角色" variant="secondary" onClick={() => createPersonalCharacter()}>
                  直接新建完整卡面
                </Button>
              </>}
            </div>
          </Panel>

          <Panel className="grid gap-8">
            {!recoverableDraft && !directChargen && <section aria-label="角色创建进度" className="rounded-xl border border-amber-900/50 bg-amber-950/15 p-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-[.2em] text-brass">现在该做什么</p>
                  <h2 className="mt-2 text-lg font-semibold text-ink">{nextCharacterStep.label}</h2>
                  <p className="mt-1 text-sm text-zinc-400">{nextCharacterStep.detail}</p>
                </div>
                {canContinueToLiveRoom
                  ? <Button onClick={() => useAppStore.getState().setActiveView("room")}>继续跑团</Button>
                  : nextCharacterStep.href ? <a
                      href={nextCharacterStep.href}
                      className="inline-flex h-10 items-center justify-center rounded-md bg-amber-600 px-4 text-sm font-semibold text-zinc-950 transition hover:bg-amber-500 focus:outline-none focus:ring-2 focus:ring-amber-300"
                    >
                      {selectedRoomCharacter
                        ? roomNeedsSync ? "去保存修改" : "去保存本机修改"
                        : !characterReady ? "继续填写" : currentRoom ? "去带入房间" : "去保存"}
                    </a>
                  : <span role="status" className="inline-flex h-10 items-center text-sm text-zinc-400"><Loader2 className="mr-2 h-4 w-4 animate-spin" />读取角色库</span>}
              </div>
              <ol className={`mt-4 grid gap-2 text-sm ${currentRoom && !selectedRoomCharacter ? "sm:grid-cols-4" : "sm:grid-cols-3"}`}>
                <ReadinessStep ready={identityReady} label="1. 身份" pending="填写姓名与职业" />
                <ReadinessStep ready={attributesReady} label="2. 属性已填" pending="填写属性数值" />
                <ReadinessStep ready={skillsReady} label="3. 技能已填" pending="至少添加一项" />
              </ol>
              <p className="mt-3 text-xs leading-5 text-zinc-500">这里检查的是跑团所需的基本字段，不会假定所有团都采用同一种属性生成或技能点规则。</p>
            </section>}

            {!canEdit && !recoverableDraft && !finishedCard && (
              <div className="flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-3 text-sm text-zinc-400">
                <LockKeyhole className="h-4 w-4 shrink-0" />
                {roomPaused
                  ? "房主已离线，房间暂停；房主回来后才能新建、修改或同步角色卡。"
                  : savingTarget
                    ? savingTarget === "room" ? "正在等待房间确认角色卡；完成前暂时锁定编辑，避免吞掉新的修改。" : "正在保存到个人角色库；完成前暂时锁定编辑，避免吞掉新的修改。"
                  : session
                  ? "只有角色所有者与主持人可以修改这张角色卡。"
                  : currentRoom
                    ? "本地记录为只读；重新连接房间后才能新建或修改角色卡。"
                    : "请选择自己的个人角色进行编辑。"}
              </div>
            )}
            {canEdit && currentRoom && (!session || roomPaused) && (
              <div className="flex items-center gap-2 rounded-lg border border-amber-900/60 bg-amber-950/15 px-4 py-3 text-sm text-amber-100">
                <LockKeyhole className="h-4 w-4 shrink-0" />
                现在仍可编辑并保存到个人角色库；重新连接房间后，才能把角色卡带入或更新到当前房间。
              </div>
            )}

            {roomVersionConflict && (
              <div aria-label="角色草稿版本冲突" className="rounded-lg border border-amber-700/60 bg-amber-950/20 p-4 text-sm text-amber-100">
                <p className="font-medium">房间里的这张角色卡已经在草稿保存后更新。</p>
                <p className="mt-1 leading-6 text-amber-100/75">为避免回滚 KP 或另一端的新修改，恢复草稿不能直接发回房间。你可以先保存到个人角色库留作备份，再改用房间最新版继续编辑。</p>
                {selectedRoomCharacter && <Button className="mt-3" variant="secondary" onClick={() => {
                  if (!confirmDiscardChanges("改用房间最新版")) return;
                  clearCurrentRecovery();
                  loadCleanDraft(selectedRoomCharacter);
                }}>改用房间最新版</Button>}
              </div>
            )}

            {isV2 && currentRoom && sessionV2 && requestCharacterDraft && draft.ownerPeerId === localOwnerId && !targetTableId && (
              <details className="rounded-xl border border-zinc-800 bg-zinc-950/35 px-4 py-3">
                <summary className="cursor-pointer font-medium text-zinc-200">想快速起步？用一句话生成草稿（可选）</summary>
                <p className="mt-2 text-sm leading-6 text-zinc-400">描述年代、职业、性格和擅长的事。生成结果只会填入当前表单，确认前不会进入房间。</p>
                <div className="grid gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
                  <Textarea disabled={aiBusy || roomPaused} maxLength={100_000} className="min-h-28" value={aiPrompt} onChange={(event) => { setAiPrompt(event.target.value); setWizardState(current => ({ ...current, aiDraftState: { ...current.aiDraftState, prompt: event.target.value } })); }} placeholder="例如：1920 年代东京的谨慎女记者，擅长图书馆使用、心理学与摄影，害怕深海。" />
                  <Button className="justify-self-start" disabled={aiBusy || roomPaused || !aiPrompt.trim()} onClick={() => void generateCharacterDraft()}>
                    {aiBusy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}用 AI 生成草稿
                  </Button>
                  {aiBusy && <p role="status" className="text-xs leading-5 text-zinc-400">{aiPhase === "running" ? "正在生成角色草稿…" : aiPhase === "queued" ? "已获同意，排队等待生成…" : aiDraftStage ?? "等待房主同意…"}</p>}
                  {aiBusy && <Button variant="ghost" onClick={() => { aiAbort.current?.abort(); aiAbort.current = undefined; setAiBusy(false); }}>停止生成，保留草稿</Button>}
                  {!aiBusy && lateApprovedDraft && <div className="flex flex-wrap items-center gap-2 rounded-lg border border-emerald-900/60 bg-emerald-950/15 p-3">
                    <p className="text-xs leading-5 text-emerald-200">你此前申请的 AI 车卡已生成完毕：“{lateApprovedDraft.name}”。</p>
                    <Button variant="secondary" onClick={() => {
                      if (!confirmDiscardChanges(`载入“${lateApprovedDraft.name}”`)) return;
                      setDraft(coc7CharacterSchema.parse(lateApprovedDraft));
                      setPrivateNotes("");
                      onConsumeLateApprovedDraft?.();
                    }}>载入这份草稿</Button>
                    <Button variant="ghost" onClick={() => onConsumeLateApprovedDraft?.()}>忽略</Button>
                  </div>}
                  {aiDraftNotice && <p className="text-xs leading-5 text-amber-200">{aiDraftNotice}</p>}
                  <details className="text-xs text-zinc-500">
                    <summary className="cursor-pointer">这段描述会发到哪里？</summary>
                    <p className="mt-2 leading-5">请求由房主本机的受限 AI 通道处理，只能生成角色草稿，不能读取房间记录、模组或本机文件。房主决定使用哪项服务。</p>
                  </details>
                </div>
              </details>
            )}

            {isV2 && canKeep && hostCharacterRequests.length > 0 && <>
              <p className="text-xs text-zinc-400">结果直接交给玩家审阅，玩家确认后才会应用到草稿。</p>
              <HostCharacterRequests requests={hostCharacterRequests} onApprove={onApproveHostCharacterRequest} onReject={onRejectHostCharacterRequest} />
            </>}

            {!editingCreation ? <details className="rounded border border-zinc-800 p-3"><summary className="cursor-pointer text-xs text-zinc-400">查看车卡时的点数参考</summary><p className="my-2 text-xs text-zinc-400">当前值可能包含成长或剧情变化。以下按当前属性核算，不限制本次修改。</p><CharacterCreationGuidance character={draft} briefing={characterBriefing} /></details> : <CharacterCreationGuidance character={draft} briefing={characterBriefing} />}
            <Section id="character-identity" title="1. 我是谁">
              <TitleBadgesBar character={draft} editable={canEdit} onEquipTitle={titleId => editDraft(current =>
                writeChargenExtension(current, extension => ({ ...extension,
                  titles: extension.titles?.map(title => ({ ...title, equipped: title.id === titleId })),
                })))} />
              {(avatarUrl || portraitAuthorization) && <div className="mb-4 flex flex-wrap items-start gap-4 rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
                {avatarUrl
                  ? <img src={avatarUrl} alt={`${draft.name || "调查员"}的人设图`} className="h-36 w-28 rounded object-cover" />
                  : <div className="grid h-36 w-28 place-items-center rounded border border-dashed border-zinc-700 text-xs text-zinc-600">暂无人设图</div>}
                <div className="grid min-w-48 flex-1 gap-2">
                  <p className="text-xs leading-5 text-zinc-500">人设图保存在本机角色库，会随 .cocchar 一起导出。</p>
                  {portraitAuthorization && <div role="radiogroup" aria-label="人设图画风" className="flex flex-wrap gap-2">
                    {PORTRAIT_STYLES.map((style) => <button
                      key={style.id}
                      type="button"
                      role="radio"
                      aria-checked={portraitStyleId === style.id}
                      title={style.hint}
                      disabled={portraitBusy}
                      onClick={() => selectPortraitStyle(style.id)}
                      className={`grid w-20 gap-1 rounded-lg border p-1.5 text-center transition-colors ${portraitStyleId === style.id ? "border-brass bg-brass/10" : "border-zinc-800 bg-zinc-950/40 hover:border-zinc-600"}`}
                    >
                      <img src={portraitStylePreviewSrc(style.id)} alt={`${style.label}画风预览`} loading="lazy" className="h-24 w-full rounded object-cover" />
                      <span className={`text-[11px] leading-4 ${portraitStyleId === style.id ? "text-brass" : "text-zinc-400"}`}>{style.label}</span>
                    </button>)}
                  </div>}
                  {portraitAuthorization && <div aria-label="画风概念集" className="flex flex-wrap gap-1">
                    {resolvePortraitStyle(portraitStyleId).concepts.map((concept) => <span key={concept} className="rounded-full bg-zinc-900 px-2 py-0.5 text-[10px] leading-4 text-zinc-500">{concept}</span>)}
                  </div>}
                  {portraitAuthorization && <div className="flex flex-wrap gap-2">
                    <Button variant="secondary" disabled={portraitBusy || !isLocallyOwnedDraft} onClick={() => void generatePortrait()}>
                      {portraitBusy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}按人设与当前模组生成人设图
                    </Button>
                    {portraitBusy && <Button variant="ghost" onClick={() => void codexImageExecutor.cancel(portraitAuthorization)}>停止</Button>}
                  </div>}
                  {portraitNotice && <p className="text-xs leading-5 text-zinc-400">{portraitNotice}</p>}
                </div>
              </div>}
              <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                <Field label="姓名">
                  <Input disabled={!canEdit} maxLength={160} value={draft.name} onChange={(event) => editDraft((current) => ({ ...current, name: event.target.value }))} />
                </Field>
                <Field label="玩家">
                  <Input disabled={!canEdit} maxLength={160} value={draft.playerName} onChange={(event) => editDraft((current) => ({ ...current, playerName: event.target.value }))} />
                </Field>
                <Field label="职业">
                  <Input disabled={!canEdit} maxLength={160} value={draft.occupation} onChange={(event) => editDraft((current) => ({ ...current, occupation: event.target.value }))} />
                </Field>
                <Field label="年龄" hint="40 岁起会降低移动力">
                  <Input
                    disabled={!canEdit}
                    type="number"
                    min={15}
                    max={120}
                    value={draft.age}
                    onChange={(event) => editDraft((current) => ({ ...current, age: Number(event.target.value) }), true)}
                  />
                </Field>
                <Field label="居住地">
                  <Input disabled={!canEdit} maxLength={240} value={draft.residence} onChange={(event) => editDraft((current) => ({ ...current, residence: event.target.value }))} />
                </Field>
                <Field label="出生地">
                  <Input disabled={!canEdit} maxLength={240} value={draft.birthplace} onChange={(event) => editDraft((current) => ({ ...current, birthplace: event.target.value }))} />
                </Field>
              </div>
            </Section>

            <Section id="character-attributes" title="2. 九项属性" description={legacyRoomEditor ? "生命、魔法、移动力等会自动计算。" : "按本团采用的车卡方式填写。确认后可应用联动技能值和派生属性。"}>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
                {(Object.entries(characteristicLabels) as Array<[CharacteristicKey, string]>).map(([key, label]) => (
                  <Field key={key} label={label} hint={describeCharacteristic(key, draft.characteristics[key])}>
                    <Input
                      disabled={!canEdit}
                      type="number"
                      min={0}
                      max={100}
                      value={draft.characteristics[key]}
                      onChange={(event) => updateCharacteristic(key, clampInteger(Number(event.target.value), 0, 100))}
                    />
                  </Field>
                ))}
              </div>
            </Section>

            {!legacyRoomEditor && !recoverableDraft && Number.isInteger(draft.age) && draft.age >= 15 && draft.age <= 120
              && readChargenExtension(draft) && (dirty || directChargen || readChargenExtension(draft)?.characteristicMethod) && <ApplicableRulesBanner
                character={draft} resourceMode={!selectedRoomCharacter && !selectedPersonalRecord && !finishedCard ? "initialize" : "preserve"}
                disabled={!canEdit || Boolean(finishedCard)} onChange={character => editDraft(() => character)} />}

            <Section title="游戏中的数值" description="游戏中通常只需修改当前生命、魔法与理智；其他数值由属性自动计算。">
              <div className="grid gap-4 sm:grid-cols-3">
                <Field label="当前生命 HP" hint={`上限 ${draft.derived.maxHitPoints}`}>
                  <Input disabled={!canEdit} type="number" min={0} max={draft.derived.maxHitPoints} value={draft.derived.hitPoints} onChange={(event) => updateCurrentResource("hitPoints", Number(event.target.value))} />
                </Field>
                <Field label="当前魔法 MP" hint={`上限 ${draft.derived.maxMagicPoints}`}>
                  <Input disabled={!canEdit} type="number" min={0} max={draft.derived.maxMagicPoints} value={draft.derived.magicPoints} onChange={(event) => updateCurrentResource("magicPoints", Number(event.target.value))} />
                </Field>
                <Field label="当前理智 SAN" hint={`上限 ${draft.derived.maxSanity}`}>
                  <Input disabled={!canEdit} type="number" min={0} max={draft.derived.maxSanity} value={draft.derived.sanity} onChange={(event) => updateCurrentResource("sanity", Number(event.target.value))} />
                </Field>
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
                <DerivedValue label="最大 HP" value={draft.derived.maxHitPoints} />
                <DerivedValue label="最大 MP" value={draft.derived.maxMagicPoints} />
                <DerivedValue label="最大 SAN" value={draft.derived.maxSanity} />
                <DerivedValue label="移动力 MOV" value={draft.derived.movementRate} />
                <DerivedValue label="体格" value={draft.derived.build} />
                <DerivedValue label="伤害加值" value={draft.derived.damageBonus} />
              </div>
            </Section>

            <Section id="character-skills" title="3. 常用技能" description={legacyRoomEditor ? "克苏鲁神话技能会自动降低最大理智。" : "克苏鲁神话技能变化后，可应用规则调整以更新最大理智。"}>
              {selectedRoomCharacter && <div className="mb-4 grid gap-2 rounded border border-zinc-700 p-3 text-sm"><label>技能编辑方式<select aria-label="技能编辑方式" className="ml-2 rounded bg-zinc-900 p-2" disabled={!canEdit} value={editingCreation ? "creation" : "current"} onChange={(event) => setSkillEditMode(event.target.value as "creation" | "current")}><option value="creation">车卡分配 · 调整职业点与兴趣点</option><option value="current">跑团当前值 · 记录成长与剧情变化</option></select></label><p className="text-xs text-zinc-400">切换不会改变现有数值。调整车卡投入会重算对应技能；有成长记录时，请保留当前值或核对后再调整。</p></div>}
              {editingCreation && <CharacterSkillBudgetEditor character={draft} briefing={characterBriefing} disabled={!canEdit} onChange={(character) => editDraft(() => character, true)} />}
              <div className="grid gap-3">
                {draft.skills.map((skill) => {
                  const success = skillSuccesses && roomSessionId && (skillSuccesses[sessionSkillSuccessKey(roomSessionId, skill.id)]
                    ?? Object.values(skillSuccesses).find(record => record.sessionId === roomSessionId && record.skillId === skill.id));
                  return (
                  <div key={skill.id} className="grid gap-3 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 md:grid-cols-2 xl:grid-cols-[minmax(9rem,1.5fr)_minmax(8rem,1fr)_7rem_7rem_auto_auto] xl:items-end">
                    <Field label="技能名">
                      <Input disabled={!canEdit} maxLength={120} value={skill.name} onChange={(event) => updateSkill(skill.id, (current) => ({ ...current, name: event.target.value }))} />
                    </Field>
                    <Field label="专攻（可选）">
                      <Input
                        disabled={!canEdit}
                        maxLength={120}
                        value={skill.specialization ?? ""}
                        onChange={(event) => updateSkill(skill.id, (current) => {
                          const specialization = event.target.value;
                          if (!specialization) {
                            const { specialization: _removed, ...withoutSpecialization } = current;
                            return withoutSpecialization;
                          }
                          return { ...current, specialization };
                        })}
                      />
                    </Field>
                    <Field label="基础值" hint={skill.baseSource ? `随${skill.baseSource === "edu" ? "教育" : "敏捷的一半"}更新；手动填写后按房规保留` : undefined}>
                      <Input disabled={!canEdit} type="number" min={0} max={100} value={skill.baseValue} onChange={(event) => updateSkill(skill.id, (current) => { const { baseSource: _linked, ...manual } = current; return { ...manual, baseValue: clampInteger(Number(event.target.value), 0, 100) }; })} />
                    </Field>
                    <Field label="当前值">
                      <Input disabled={!canEdit || (Boolean(draft.creation) && editingCreation)} type="number" min={0} max={100} value={skill.value} onChange={(event) => updateSkill(skill.id, (current) => ({ ...current, value: clampInteger(Number(event.target.value), 0, 100) }))} />
                    </Field>
                    <label className="flex h-10 items-center gap-2 text-sm text-zinc-300">
                      <input disabled={!canEdit} type="checkbox" checked={skill.checked} onChange={(event) => updateSkill(skill.id, (current) => ({ ...current, checked: event.target.checked }))} />
                      成长标记
                    </label>
                    <Button disabled={!canEdit} type="button" variant="ghost" className="px-3 text-red-300" aria-label={`删除技能 ${skill.name}`} onClick={() => removeSkill(skill.id)}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                    {success && <span className="text-xs font-medium text-brass">本局最高：{skillSuccessLabels[success.highestDegree]}</span>}
                    {editingCreation && <CharacterSkillAllocationFields character={draft} skillId={skill.id} disabled={!canEdit} onChange={(character) => editDraft(() => character, true)} />}
                  </div>
                ); })}
                {draft.skills.length === 0 && (
                  <EmptyState>
                    <p>还没有技能。可以一键加入常见调查技能，再按职业和人物特点修改；也可以只添加自己需要的技能。</p>
                    <Button disabled={!canEdit} type="button" variant="secondary" className="mt-3" onClick={addCommonInvestigationSkills}>
                      加入常见调查技能
                    </Button>
                  </EmptyState>
                )}
                <Button disabled={!canEdit || draft.skills.length >= 200} type="button" variant="secondary" className="justify-self-start" onClick={addSkill}>
                  <Plus className="mr-2 h-4 w-4" />添加其他技能
                </Button>
              </div>
            </Section>

            <Section title="伤势与精神状态" description="平时保持收起；受伤或陷入疯狂时再来调整。" collapsible defaultOpen={hasActiveStatus}>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
                {(Object.entries(statusLabels) as Array<[StatusKey, string]>).map(([key, label]) => (
                  <label key={key} className="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-3 text-sm text-zinc-300">
                    <input
                      disabled={!canEdit}
                      type="checkbox"
                      checked={draft.status[key]}
                      onChange={(event) => editDraft((current) => ({ ...current, status: { ...current.status, [key]: event.target.checked } }))}
                    />
                    {label}
                  </label>
                ))}
              </div>
            </Section>

            <Section title="物品与装备" description="可以开团后边调查边记录。" collapsible defaultOpen={draft.inventory.length > 0}>
              <div className="grid gap-3">
                {draft.inventory.map((item) => (
                  <div key={item.id} className="grid gap-3 rounded-lg border border-zinc-800 bg-zinc-950/50 p-3 md:grid-cols-[minmax(10rem,1fr)_7rem_auto_auto] md:items-end">
                    <Field label="物品名">
                      <Input disabled={!canEdit} maxLength={160} value={item.name} onChange={(event) => updateInventoryItem(item.id, (current) => ({ ...current, name: event.target.value }))} />
                    </Field>
                    <Field label="数量">
                      <Input disabled={!canEdit} type="number" min={0} value={item.quantity} onChange={(event) => updateInventoryItem(item.id, (current) => ({ ...current, quantity: Math.max(0, Math.trunc(Number(event.target.value))) }))} />
                    </Field>
                    <label className="flex h-10 items-center gap-2 text-sm text-zinc-300">
                      <input disabled={!canEdit} type="checkbox" checked={item.equipped} onChange={(event) => updateInventoryItem(item.id, (current) => ({ ...current, equipped: event.target.checked }))} />
                      已装备
                    </label>
                    <Button disabled={!canEdit} type="button" variant="ghost" className="px-3 text-red-300" aria-label={`删除物品 ${item.name}`} onClick={() => removeInventoryItem(item.id)}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                    <div className="md:col-span-4">
                      <Field label="描述">
                        <Textarea disabled={!canEdit} maxLength={4_000} className="min-h-20 w-full" value={item.description} onChange={(event) => updateInventoryItem(item.id, (current) => ({ ...current, description: event.target.value }))} />
                      </Field>
                    </div>
                  </div>
                ))}
                {draft.inventory.length === 0 && <EmptyState>尚未添加物品。</EmptyState>}
                <Button disabled={!canEdit || draft.inventory.length >= 500} type="button" variant="secondary" className="justify-self-start" onClick={addInventoryItem}>
                  <Plus className="mr-2 h-4 w-4" />添加物品
                </Button>
              </div>
            </Section>

            <Section title="人物背景（可稍后补）" description="只写能帮助你扮演的内容，不必为了填满表格而编造。" collapsible defaultOpen={backgroundStarted}>
              <div className="grid gap-4 xl:grid-cols-2">
                {backgroundFields.map(([key, label]) => (
                  <Field key={key} label={label}>
                    <Textarea disabled={!canEdit} maxLength={4_000} value={draft.background[key]} onChange={(event) => editDraft((current) => ({ ...current, background: { ...current.background, [key]: event.target.value } }))} />
                  </Field>
                ))}
              </div>
            </Section>

            <Section title={isV2 ? "团友可见的调查笔记" : "调查笔记"} collapsible defaultOpen={draft.notes.trim().length > 0}>
              <Field label={isV2 ? "会随角色卡同步" : "自由记录"}>
                <Textarea disabled={!canEdit} maxLength={20_000} className="min-h-40" value={draft.notes} onChange={(event) => editDraft((current) => ({ ...current, notes: event.target.value }))} />
              </Field>
            </Section>

            <Section title="只给自己看的笔记" description="不会发给房主或其他玩家；备份角色时会一起保存。" collapsible defaultOpen={privateNotes.trim().length > 0}>
              <Field label="仅自己可见">
                <Textarea
                  disabled={!canEdit || !isLocallyOwnedDraft || !personalLibraryReady}
                  maxLength={100_000}
                  className="min-h-40"
                  value={privateNotes}
                  onChange={(event) => { setPrivateNotes(event.target.value); setError(undefined); }}
                />
              </Field>
            </Section>

            <div id="character-save-actions" className="sticky bottom-0 grid scroll-mt-6 gap-2 border-t border-zinc-800 bg-panel/95 py-4 backdrop-blur">
              <div className="flex flex-wrap items-center gap-3">
                {directChargen && !finishedCard && <Button disabled={Boolean(recoverableDraft) || Boolean(savingTarget) || !personalLibraryReady || !directReadiness.ready}
                  onClick={completeDirectChargen}>完成车卡</Button>}
                {directChargen && finishedCard && <><span role="status" className="text-sm text-emerald-200">已存入个人角色库</span>
                  <Button disabled={Boolean(savingTarget)} onClick={placeDirectChargen}>放入当前座位</Button></>}
                {!directChargen && isLocallyOwnedDraft && (
                  <Button
                    variant={currentRoom ? "secondary" : "primary"}
                    onClick={() => void saveToPersonalLibrary()}
                    disabled={!canEdit || !personalNeedsSave || !personalLibraryReady}
                  >
                    {savingTarget === "personal" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}{savingTarget === "personal" ? "正在保存到角色库…" : "保存到我的角色库"}
                  </Button>
                )}
                {!directChargen && currentRoom && (
                  <Button
                    onClick={() => void saveToCurrentRoom()}
                    disabled={!canEdit || !session || roomPaused || roomVersionConflict || needsTablePlacement || !roomNeedsSync || !personalLibraryReady || (!selectedRoomCharacter && (!characterReady || isRetiredCharacter(draft)))}
                  >
                    {savingTarget === "room" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}
                    {savingTarget === "room" ? "正在等待房间确认…" : targetTableSeat ? "保存到座位并回到现场" : selectedRoomCharacter
                      ? session && !session.isHost && isLocallyOwnedDraft ? "更新并回到现场" : "更新当前房间角色卡"
                      : session && !session.isHost ? "带入并回到现场" : "带入当前房间"}
                  </Button>
                )}
                {dirty && canEdit && <span className="text-sm text-amber-200">有尚未保存的修改</span>}
                {error && <span className="max-w-2xl text-sm text-red-400">{error}</span>}
              </div>
              {!personalLibraryReady && (personalLibraryReadError
                ? <div role="alert" className="text-sm text-amber-200">本机角色库读取失败，当前修改仍保留：{personalLibraryReadError}<Button variant="secondary" onClick={() => void loadInitialPersonalLibrary()}>重试读取角色库</Button></div>
                : <p role="status" className="text-sm text-zinc-400">正在读取本机角色库；读取完成后即可保存。</p>)}
              {directChargen && !finishedCard && directReadiness.errors.length > 0 && <p className="text-xs text-zinc-400">{directReadiness.errors.join(" ")}</p>}
              {!directChargen && currentRoom && isLocallyOwnedDraft && (
                <p className="text-xs text-zinc-500">
                  “保存到我的角色库”只存本机；“{selectedRoomCharacter ? "更新房间角色卡" : "带入房间"}”会让团友看到角色卡，但私密笔记始终只留给你。
                </p>
              )}
              {needsTablePlacement && <p className="text-sm text-brass">这张卡尚未选择座位。先保存到我的角色库，再回到现场，在座位上选择这张卡即可。</p>}
            </div>
          </Panel>
        </div>
      </div>
    </div>
  );
}

async function readCoccharAvatar(assetId: string) {
  const descriptor = await verifyManagedAsset(assetId);
  if (!descriptor.mediaType.startsWith("image/")) throw new Error("角色头像资源不是图片");
  const bytes = new Uint8Array(descriptor.byteLength);
  let offset = 0;
  while (offset < bytes.byteLength) {
    const result = await readManagedAssetChunk(assetId, offset, Math.min(24 * 1024, bytes.byteLength - offset));
    if (result.bytes.byteLength === 0) throw new Error("读取角色头像时资源库提前结束");
    bytes.set(result.bytes, offset);
    offset += result.bytes.byteLength;
    if (result.eof && offset !== bytes.byteLength) throw new Error("角色头像长度与描述符不一致");
  }
  return { descriptor, bytes };
}

function Section({
  id,
  title,
  description,
  children,
  collapsible = false,
  defaultOpen = false,
}: {
  id?: string;
  title: string;
  description?: string;
  children: ReactNode;
  collapsible?: boolean;
  defaultOpen?: boolean;
}) {
  if (collapsible) {
    return (
      <details id={id} open={defaultOpen || undefined} className="group scroll-mt-6 rounded-xl border border-zinc-800 bg-zinc-950/25 px-4 py-3">
        <summary className="cursor-pointer list-none">
          <span className="flex items-start justify-between gap-3">
            <span>
              <span className="block font-semibold text-zinc-200">{title}</span>
              {description && <span className="mt-1 block text-xs leading-5 text-zinc-500">{description}</span>}
            </span>
            <span className="shrink-0 rounded border border-zinc-700 px-2 py-1 text-[11px] text-zinc-400">
              <span className="group-open:hidden">展开填写</span>
              <span className="hidden group-open:inline">收起</span>
            </span>
          </span>
        </summary>
        <div className="mt-4 border-t border-zinc-800 pt-4">{children}</div>
      </details>
    );
  }
  return (
    <section id={id} className="scroll-mt-6">
      <div className="mb-3">
        <h2 className="font-semibold">{title}</h2>
        {description && <p className="mt-1 text-xs text-zinc-500">{description}</p>}
      </div>
      {children}
    </section>
  );
}

function ReadinessStep({ ready, label, pending }: { ready: boolean; label: string; pending: string }) {
  return (
    <li className={`rounded-lg border px-3 py-2 ${
      ready
        ? "border-emerald-900/60 bg-emerald-950/20 text-emerald-200"
        : "border-zinc-800 bg-zinc-950/45 text-zinc-300"
    }`}>
      <div className="font-medium">{label}</div>
      <div className="mt-0.5 text-xs opacity-75">{ready ? "可以使用" : pending}</div>
    </li>
  );
}

function DerivedValue({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-950/50 px-3 py-3">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className="mt-1 font-mono text-xl text-zinc-100">{value}</div>
    </div>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-5 text-sm text-zinc-500">{children}</div>;
}

function createSkill(): Skill {
  return {
    id: `skill-${crypto.randomUUID()}`,
    name: "新技能",
    baseValue: 0,
    value: 0,
    checked: false,
  };
}

function commonInvestigationSkills(dexterity: number): Skill[] {
  const values: Array<[name: string, value: number]> = [
    ["侦查", 25],
    ["聆听", 20],
    ["图书馆使用", 20],
    ["心理学", 10],
    ["说服", 10],
    ["潜行", 20],
    ["闪避", Math.floor(dexterity / 2)],
    ["斗殴", 25],
    ["急救", 30],
  ];
  return values.map(([name, value]) => ({
    id: `skill-${crypto.randomUUID()}`,
    name,
    baseValue: value,
    ...(name === "闪避" ? { baseSource: "half-dex" as const } : {}),
    value,
    checked: false,
  }));
}

function createInventoryItem(): InventoryItem {
  return {
    id: `item-${crypto.randomUUID()}`,
    name: "新物品",
    quantity: 1,
    description: "",
    equipped: false,
  };
}

function createCharacter(ownerPeerId: string, playerName: string): Coc7Character {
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

function clampInteger(value: number, minimum: number, maximum: number): number {
  const finite = Number.isFinite(value) ? Math.trunc(value) : minimum;
  return Math.min(maximum, Math.max(minimum, finite));
}

function safeCharacterFileName(value: string): string {
  const safe = value.trim().replace(/[<>:"/\\|?*]/g, "_");
  return safe || "investigator";
}

function characterDraftSnapshot(character: Coc7Character, privateNotes: string): string {
  return JSON.stringify({ character, privateNotes });
}

function roomCharacterSnapshot(character: Coc7Character): string {
  return JSON.stringify({ ...character, updatedAt: "" });
}



/** An unreadable checkpoint remains available to a newer app or manual recovery. */
function writeRecoverableCharacterDraft(...args: Parameters<typeof writeStoredCharacterDraft>) {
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

function readViewCharacterDraft(scope: CharacterDraftScope, targetTableId?: string): RecoverableCharacterDraftV1 | undefined {
  const transient = readTransientCharacterDraft(scope);
  if (transient) return transient;
  const current = readCharacterDraftCheckpoint(scope);
  if (current.status === "ok" || current.status === "legacy_candidate") return current.draft;
  if (readCharacterDraftCheckpoint(characterDraftStorageScope(scope)).status !== "empty" || scope.kind !== "room") return;
  const legacyScope = characterDraftStorageScope(scope.roomId, scope.seatId);
  const legacy = readRecoverableCharacterDraft(targetTableId ? `${legacyScope}:table:${targetTableId}` : legacyScope);
  if (legacy && (legacy.baseSeatEpoch === undefined || legacy.baseSeatEpoch === scope.seatEpoch)) return legacy;
}
