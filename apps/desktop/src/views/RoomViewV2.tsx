import { isEntityOnStageV2, stagePresentationV2 } from "@coc-room/protocol";
import { ModuleRichText } from "../components/module/ModuleRichText";
import { KeeperSceneReconstructionV2 } from "../components/room/v2/KeeperSceneReconstructionV2";
import { sessionCanKeep, sessionCanUseHumanKeeperWorkbench } from "../components/room/v2/table-authority-ui";
import { InvestigationPartiesV2 } from "../components/room/v2/InvestigationPartiesV2";
import { TableActivityCard, TableActivityCanvas, TableActivityLauncher } from "../components/room/v2/TableActivities";
import { TableCheckComposer, TABLE_SKILL_DRAG_MIME, parseTableCheckDrop, type TableCheckComposerHandle, type TableCheckPreset, type WeaponAttackCheckPreset } from "../components/room/v2/TableCheckComposer";
import { TableCheckCard, TableCheckPanel, TableCheckOverlay, TableCheckRequestCard, useRegisteredCheckEffectPlugin, type CheckEffectPlugin } from "../components/room/v2/TableCheckPanel";
import { TableCheckFloatingDice } from "../components/room/v2/TableCheckFloatingDice";
import { PublicEventReferenceV2 } from "../components/room/v2/PublicEventReferenceV2";
import { publicReferenceForEvent, readPublicEventReferenceDrop, resolvePublicEventReference, ROOM_EVENT_REFERENCE_MIME } from "../lib/public-event-reference-v2";
import type { InventoryModuleItemV2 } from "../components/room/v2/SeatInventoryDrawerV2";
import { TableSageV2 } from "../components/room/v2/TableSageV2";
import { useSourceReader } from "../components/module/ModuleSourceReaderPane";
import { useModuleOriginalPdf } from "../components/modules/useModuleOriginalPdf";
import { StoryEventCard, TableClueSharing, TableStoryTools } from "../components/room/v2/TableStoryTools";
import { isActivityAction, isTableCheckAction, tableActionLabel } from "@coc-room/protocol";
import { characteristicBandSuffix } from "../lib/characteristic-bands";
import { useRoomReadingPosition } from "../lib/use-room-reading-position";
import { useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ComponentProps, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, Check, Clapperboard, Copy, Dices, Download, FileText, FolderKanban, ImagePlus, Loader2, LogOut, Map, MoreHorizontal, Music, Play, Plus, RefreshCw, Send, Sparkles, Square, UserRound, UsersRound, Volume2, VolumeX, Wrench, X } from "lucide-react";
import {
  createPublicTextResolver,
  publicEntityProfileKeyV2,
  extractModuleV2Blueprint,
  characterBriefingSchema,
  chatEventReferenceV2Schema,
  isKeeperV2,
  exportEventsV2ToHtml,
  exportEventsV2ToMarkdown,
  isAudienceSubsetV2,
  isRetiredCharacter,
  parseDiceExpression,
  readChargenExtension,
  type AssetDescriptorV1,
  type AudienceV2,
  type BoardEdgeV1,
  type BoardItemV1,
  type BoardPointV1,
  type BoardV1,
  type CheckAuthorizationV2,
  type CheckRequestV2,
  type ChatEventReferenceV2,
  type Coc7Character,
  type ModulePackageV1,
  type NpcInteractionSessionV1,
  type RelayIngress,
  type RoomArtifactV2,
  type RoomEntityV2,
  type RoomEventV2,
  type RoomEventViewV2,
  type RoomWorldStateV2,
  type SeatV2,
} from "@coc-room/protocol";
import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import { getRepository, listTeammateCommemorativeSnapshots, saveTeammateCommemorativeSnapshot, type RoomRecord, type TeammateCommemorativeSnapshot } from "../data/repository";
import { encodeInvitationV2 } from "../lib/invitation";
import { downloadTextInBrowser } from "../lib/browser-download";
import { storedCocmodContents } from "../lib/cocmod-package";
import {
  hasPublishedEntityImageV2,
  isImageBearingEntityV2,
  publishEntityImageV2,
  toWireAssetDescriptorV1,
} from "../lib/entity-image-publication-v2";
import { prepareTranscriptAssetsV2 } from "../lib/transcript-assets-v2";
import { archiveLocalRecord } from "../lib/local-record-archives";
import {
  addManagedAssetReference,
  hasManagedAssetStore,
  resolveManagedAssetUrl,
  selectAndImportAsset,
} from "../lib/asset-store";
import type { RoomSessionV2, V2AuthenticationState } from "../network/RoomSessionV2";
import { writeForceRelayPreference, type ConnectionPath } from "../network/RoomTransport";
import {
  ArtifactAttachmentViewerV2,
  ArtifactWorkspaceV2,
  attachEntityPresentationV2,
  BoardBackgroundPublisherV2,
  CheckNegotiationV2,
  CollaborativeBoardCanvas,
  EntityImagePublisherV2,
  handleModuleSceneDropV2,
  KeeperModuleWorkbenchV2,
  ManualScenePresenterV2,
  pendingModuleSceneEntriesV2,
  PublicClueBoardV2,
  VisibleEntityArtifactMediaV2,
} from "../components/room/v2";
import { Button } from "../components/ui/Button";
import { Field, Input, Textarea } from "../components/ui/Field";
import { Panel } from "../components/ui/Panel";
import type { AudioSyncStatus } from "../lib/audio-sync";
import {
  codexImageExecutor,
  type CodexImageCapabilities,
  type CodexImageDraft,
  type CodexImageJobKind,
} from "../lib/codex-image-executor";
import {
  dismissSceneNpcDraft,
  sceneNpcDraftError,
  sceneNpcDraftFor,
  sceneNpcDraftRunningEntityId,
  startSceneNpcDraftRun,
  stopSceneNpcDraftRun,
  subscribeSceneNpcDrafts,
  type SceneNpcDraft,
} from "../ai/npc-scene-reply";
import { KeeperGuideContentV2 } from "../components/modules/KeeperGuidePanelV2";
import { publicStageTitle } from "../components/room/v2/room-publication-copy";
import { presentModuleSceneV2 } from "../components/room/v2/investigation-workspace-helpers";
import { CanvasSceneEntryV2 } from "../components/room/v2/CanvasSceneEntryV2";
import { useAppStore } from "../store/app-store";
import {
  tauriNpcStatsDraftExecutor,
  type NpcStatsDraftV1,
} from "../ai/tauri-npc-stats-draft-executor";

import { CharacterAiRequestsContext, HostCharacterRequests, type HostCharacterDraftRequest } from "../components/characters/HostCharacterRequests";
import { CarriedWeaponsList } from "../components/characters/weapons/CarriedWeaponsList";
import { TitleBadgesBar } from "../components/characters/badges/TitleBadgesBar";
import { DirectCheckComposer, type DirectCheckPreset } from "../components/room/v2/DirectCheckComposer";
import { SharedTableSeatsReadOnlyV2, SharedTableSeatsV2, TableModulePicker, TableSeatingV2 } from "../components/room/v2/TableSeatingV2";
import { RoomTaskDialog } from "../components/room/v2/RoomTaskDialog";
import { PreGameSetupTable, RoomModuleUpgradeBanner } from "../components/room/v2/PreGameSetupTable";
import { RoomCharacterWorkbench } from "../components/characters/wizard/RoomCharacterWorkbench";
import { MessageContextActions } from "../components/room/v2/MessageContextActions";
import { archivePersonalSessionEntry, personalSessionSnapshot, sessionEntryCharacters, tableCharacters } from "../lib/table-seating";
import { CharacterBriefingEditor } from "../components/characters/CharacterBriefingEditor";
import { currentCharacterBriefing } from "../lib/character-creation-guidance";
import { RoomConnectionDetails } from "../components/room/v2/RoomConnectionDetails";
import { SessionSettlementModal } from "../components/room/v2/SessionSettlementModal";
import { moduleEndingSanRewardFormula, sessionSettlementId } from "../ai/keeper-settlement";
import { moduleSourceTierSchema } from "../lib/rules/official-modules";
import { classifyActionError, formatRoomBannerError } from "../lib/action-error";
import { isLoopbackRelayUrl } from "../lib/relay-url";

export interface RoomViewV2Props {
  requestCharacterDraft?: (prompt: string, playerName: string) => Promise<Coc7Character>;
  aiDraftStage?: string;
  hostCharacterRequests?: readonly HostCharacterDraftRequest[];
  onApproveHostCharacterRequest?(jobId: string): void;
  onRejectHostCharacterRequest?(jobId: string): void;
  room: RoomRecord;
  session?: RoomSessionV2;
  views: RoomEventViewV2[];
  world: RoomWorldStateV2;
  seats: SeatV2[];
  paths: Record<string, ConnectionPath>;
  relayConnected?: boolean;
  relayIngress?: RelayIngress;
  authenticationState: V2AuthenticationState;
  readOnly?: boolean;
  connectionError?: string;
  setConnectionError(message?: string): void;
  resolveAsset?(asset: AssetDescriptorV1): Promise<string>;
  checkEffectPlugin?: CheckEffectPlugin;
  audioStatus?: AudioSyncStatus;
  audioVolume?: number;
  audioMuted?: boolean;
  onAudioVolumeChange?(volume: number): void;
  onAudioMutedChange?(muted: boolean): void;
  onLeave(): void;
  networkControls?: React.ReactNode;
  aiControls?: React.ReactNode;
}

type ExportState =
  | { readonly status: "idle" }
  | { readonly status: "working"; readonly format: "md" | "html" }
  | { readonly status: "success"; readonly message: string }
  | { readonly status: "error"; readonly format: "md" | "html"; readonly detail: string };

type AudioOperation = "idle" | "selecting" | "waiting" | "starting" | "stopping";

const AUDIO_FADE_MS = 1_000;
const publicSceneText = createPublicTextResolver();
const sessionSuccessLabel = { regular: "常规", hard: "困难", extreme: "极难", critical: "大成功" };

function settlementSeatsForArchive(world: RoomWorldStateV2, events: readonly RoomEventV2[], sessionId: string) {
  type PlaqueSeat = {
    tableSeatId: string; name: string; gameRole: "investigator"; occupantKind: "human" | "ai"; character: Coc7Character;
  };
  const participants = new globalThis.Map<string, PlaqueSeat>();
  const add = (character: Coc7Character, seatId: string) => {
    const seat = world.tableSeats.get(seatId);
    participants.set(character.id, {
      tableSeatId: seatId, name: seat?.name ?? character.playerName, gameRole: "investigator",
      occupantKind: seat?.occupantKind === "ai" ? "ai" : "human", character,
    });
  };
  for (const event of events) {
    if (event.type !== "table.seat.character.assigned" || !event.payload.character) continue;
    const character = world.latestCharacters.get(event.payload.character.id);
    if (character) add(character, event.payload.tableSeatId);
  }
  for (const seat of world.tableSeats.values()) {
    if (seat.gameRole !== "investigator" || !seat.characterId || seat.occupantKind === "empty") continue;
    const character = world.latestCharacters.get(seat.characterId);
    if (character) add(character, seat.tableSeatId);
  }
  for (const character of world.latestCharacters.values()) {
    if (participants.has(character.id)) continue;
    const extension = readChargenExtension(character);
    if ((!world.sharedTable && !world.tableSeats.size) || extension?.settlementHistory?.some(record => record.sessionId === sessionId)) {
      add(character, character.ownerPeerId);
    }
  }
  return [...participants.values()];
}

type HumanRecordCategory = "all" | "dialogue" | "checks" | "discoveries" | "status";

const HUMAN_RECORD_CATEGORIES: ReadonlyArray<{ readonly id: HumanRecordCategory; readonly label: string }> = [
  { id: "all", label: "全部" },
  { id: "dialogue", label: "对话" },
  { id: "checks", label: "检定" },
  { id: "discoveries", label: "发现" },
  { id: "status", label: "角色与状态" },
];

const ALL_AI_GENTLE_BANNER_MESSAGES = {
  withoutHumanKeeper: "目前还没有真人担任 KP 或调查员。可以继续观察 AI 试团，也可以选一个角色加入。",
  withHumanKeeper: "目前调查员都由 AI 扮演。你可以按自己的节奏主持，也可以邀请朋友加入。",
};

type ChatDraft = { storageKey: string; message: string; references: ChatEventReferenceV2[] };
const CHAT_DRAFT_CHANGED = "coc-room:chat-draft-changed";

function readChatDraft(storageKey: string): ChatDraft {
  const empty: ChatDraft = { storageKey, message: "", references: [] };
  try {
    const raw = globalThis.sessionStorage?.getItem(storageKey);
    if (!raw) return empty;
    const value = JSON.parse(raw);
    if (value.version !== 1 || typeof value.message !== "string" || !Array.isArray(value.references)) return empty;
    const references = value.references.flatMap((reference: unknown) => {
      const parsed = chatEventReferenceV2Schema.safeParse(reference);
      return parsed.success ? [parsed.data] : [];
    }).slice(0, 8);
    return { storageKey, message: value.message, references };
  } catch {
    return empty;
  }
}

function useChatDraft(storageKey: string) {
  const [stored, setStored] = useState(() => readChatDraft(storageKey));
  const draft = stored.storageKey === storageKey ? stored : readChatDraft(storageKey);
  const latest = useRef(draft);
  const mounted = useRef(false);
  latest.current = draft;
  useEffect(() => {
    mounted.current = true;
    setStored(current => current.storageKey === storageKey ? current : readChatDraft(storageKey));
    const receiveDraft = (event: Event) => {
      const next = (event as CustomEvent<ChatDraft>).detail;
      if (next?.storageKey !== storageKey) return;
      latest.current = next;
      setStored(next);
    };
    window.addEventListener(CHAT_DRAFT_CHANGED, receiveDraft);
    return () => {
      mounted.current = false;
      window.removeEventListener(CHAT_DRAFT_CHANGED, receiveDraft);
    };
  }, [storageKey]);
  const update = (change: (current: ChatDraft) => ChatDraft) => {
    // A confirmation from a previous room/seat may finish after navigation.
    // A remounted composer may also have newer text for that same identity.
    const stillActive = mounted.current && latest.current.storageKey === storageKey;
    const current = stillActive ? latest.current : readChatDraft(storageKey);
    const next = change(current);
    try {
      if (!next.message && !next.references.length) globalThis.sessionStorage?.removeItem(storageKey);
      else globalThis.sessionStorage?.setItem(storageKey, JSON.stringify({ version: 1, message: next.message, references: next.references }));
    } catch {
      // Storage can be unavailable; keep the live composer usable.
    }
    if (stillActive) {
      latest.current = next;
      setStored(next);
    } else {
      window.dispatchEvent(new CustomEvent(CHAT_DRAFT_CHANGED, { detail: next }));
    }
  };
  const setMessage = (value: React.SetStateAction<string>) => update(current => ({
    ...current, message: typeof value === "function" ? value(current.message) : value,
  }));
  const setReferences = (value: React.SetStateAction<ChatEventReferenceV2[]>) => update(current => ({
    ...current, references: typeof value === "function" ? value(current.references) : value,
  }));
  return { message: draft.message, references: draft.references, setMessage, setReferences, update };
}

export function RoomViewV2({
  room,
  session,
  views,
  world,
  seats,
  paths,
  relayConnected = false,
  relayIngress,
  authenticationState,
  readOnly = false,
  connectionError,
  setConnectionError,
  resolveAsset,
  checkEffectPlugin,
  audioStatus,
  audioVolume: localAudioVolume = 1,
  audioMuted = false,
  onAudioVolumeChange,
  onAudioMutedChange,
  onLeave,
  hostCharacterRequests = [],
  onApproveHostCharacterRequest,
  networkControls,
  aiControls,
  onRejectHostCharacterRequest,
  requestCharacterDraft,
  aiDraftStage,
}: RoomViewV2Props) {
  const registeredCheckEffectPlugin = useRegisteredCheckEffectPlugin();
  const characterAi = useContext(CharacterAiRequestsContext);
  const [directCheckPreset, setDirectCheckPreset] = useState<DirectCheckPreset>();
  const setActiveView = useAppStore((state) => state.setActiveView);
  // 所有桌内备团入口都携带当前精确修订，不依赖资料库上次打开的模组。
  const openPreparation = () => useAppStore.getState().openKeeperPreparation(world.activeModule);
  // Keep the original storage key so existing players do not see old clues as
  // new again. It now covers every public case-file item, not just clues.
  const caseFileSeenStorageKey = `coc-room:v2:seen-public-clue:${room.id}:${session?.localSeat.seatId ?? room.localSeatId ?? room.localPeerId}`;
  const [seenPublicMaterialSequence, setSeenPublicMaterialSequence] = useState(() => readSeenPublicMaterialSequence(caseFileSeenStorageKey));
  const [recordCategory, setRecordCategory] = useState<HumanRecordCategory>("all");
  const [recordQuery, setRecordQuery] = useState("");
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const clampToolsWidth = (width: number) => Math.min(760, Math.max(300, width));
  const [toolsWidth, setToolsWidth] = useState(() => {
    try {
      const raw = globalThis.localStorage?.getItem("coc-room:tools-width");
      const stored = raw === null || raw === undefined ? Number.NaN : Number(raw);
      return Number.isFinite(stored) ? clampToolsWidth(stored) : 360;
    } catch {
      return 360;
    }
  });
  const toolsWidthRef = useRef(toolsWidth);
  const toolsDrag = useRef<{ pointerId: number; startX: number; startWidth: number }>();
  const updateToolsWidth = (width: number) => {
    toolsWidthRef.current = clampToolsWidth(width);
    setToolsWidth(toolsWidthRef.current);
  };
  const persistToolsWidth = () => {
    try {
      globalThis.localStorage?.setItem("coc-room:tools-width", String(toolsWidthRef.current));
    } catch {
      // Width memory is a per-device convenience only.
    }
  };
  const beginToolsResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || toolsDrag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    toolsDrag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: toolsWidthRef.current };
  };
  const moveToolsResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = toolsDrag.current;
    if (drag && drag.pointerId === event.pointerId) updateToolsWidth(drag.startWidth + drag.startX - event.clientX);
  };
  const finishToolsResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!toolsDrag.current || toolsDrag.current.pointerId !== event.pointerId) return;
    toolsDrag.current = undefined;
    persistToolsWidth();
  };
  const resetToolsWidth = () => {
    updateToolsWidth(360);
    persistToolsWidth();
  };
  const [exportState, setExportState] = useState<ExportState>({ status: "idle" });
  const [archiveState, setArchiveState] = useState<"idle" | "working" | "saved" | "error">("idle");
  const mobileToolsPanelRef = useRef<HTMLElement>(null);
  const toolsScrollRef = useRef<HTMLDivElement>(null);
  const mobileToolsCloseRef = useRef<HTMLButtonElement>(null);
  const messageInputRef = useRef<HTMLTextAreaElement>(null);
  const composerActionsRef = useRef<HTMLDetailsElement>(null);
  const closeComposerActions = () => {
    if (composerActionsRef.current) composerActionsRef.current.open = false;
  };
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !composerActionsRef.current?.contains(event.target)) closeComposerActions();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !composerActionsRef.current?.open) return;
      event.preventDefault();
      closeComposerActions();
      composerActionsRef.current?.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  const focusStoryOnOpen = useRef(false);
  const [sceneDockModeOverride, setSceneDockMode] = useState<"compact" | "expanded" | "large">();
  const [backgroundOpen, setBackgroundOpen] = useState(false);
  const [setupExpanded, setSetupExpanded] = useState(false);
  const [workbench, setWorkbench] = useState<{ tableSeatId: string; open: boolean }>();
  const setupManualOpening = useRef(false);
  const inlineBoardRef = useRef<HTMLDivElement>(null);
  const boardHeightBeforeDialog = useRef(0);
  const [dismissedCluePromptForEventId, setDismissedCluePromptForEventId] = useState<string>();
  const [acknowledgedPlayerClosureEventId, setAcknowledgedPlayerClosureEventId] = useState<string>();
  const [boardExpanded, setBoardExpanded] = useState(false);
  const [selectedBoardItemId, setSelectedBoardItemId] = useState<string>();
  const [caseFileBoardId, setCaseFileBoardId] = useState<string>();
  const chatDraftKey = `coc-room:v2:chat-draft:${encodeURIComponent(room.id)}:${encodeURIComponent(session?.localSeat.seatId ?? room.localSeatId ?? room.localPeerId)}`;
  const { message, references: messageReferences, setMessage, setReferences: setMessageReferences, update: updateChatDraft } = useChatDraft(chatDraftKey);
  useEffect(() => {
    const input = messageInputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(160, Math.max(44, input.scrollHeight))}px`;
  }, [message]);
  const tableComposerRef = useRef<TableCheckComposerHandle>(null);
  const [checkPreset, setCheckPreset] = useState<TableCheckPreset>();
  const [checkSendLabel, setCheckSendLabel] = useState<string>();
  const [openCheckQueue, setOpenCheckQueue] = useState(false);
  const [expandedBoardMessage, setExpandedBoardMessage] = useState<string>();
  const [focusCause, setFocusCause] = useState<{eventId: string; request: number}>();
  const messageFlight = useRef(false);
  const [openingTitle, setOpeningTitle] = useState("");
  const [openingPreview, setOpeningPreview] = useState<string>();
  const [checkOutcomeDrafts, setCheckOutcomeDrafts] = useState<Record<string, string>>({});
  const [dice, setDice] = useState("1d100");
  const [reason, setReason] = useState("");
  const [newSeatName, setNewSeatName] = useState("");
  const roomMenuRef = useRef<HTMLDetailsElement>(null);
  const [roomDialog, setRoomDialog] = useState<"invite" | "module" | "rollSettings" | "ai" | "parties" | "currentCheck" | "directCheck" | "board" | "settlement">();
  const [settlementEndingId, setSettlementEndingId] = useState<string>();
  const [librarySettlementRevision, setLibrarySettlementRevision] = useState<Promise<Map<string, number> | undefined>>();
  const sessionEntryArchive = useRef<Promise<void>>(Promise.resolve());
  const scheduledEntryArchives = useRef(new Set<string>());
  const [commemorativeCopies, setCommemorativeCopies] = useState<readonly TeammateCommemorativeSnapshot[]>([]);
  const closeSettlement = useCallback(() => setRoomDialog(undefined), []);
  const sharedRoom = world.sharedTable && !readOnly && Boolean(session);
  const tableSeats = [...world.tableSeats.values()];
  const showAllAiGentleBanner = tableSeats.some(seat => seat.occupantKind === "ai")
    && !tableSeats.some(seat => seat.occupantKind === "human" && seat.gameRole === "investigator");
  const hasHumanKeeper = tableSeats.some(seat => seat.occupantKind === "human" && seat.gameRole === "keeper");
  const moreToolsRef = useRef<HTMLDetailsElement>(null);
  const storyToolsRef = useRef<HTMLDetailsElement>(null);
  function openRoomTask(task: NonNullable<typeof roomDialog>) {
    if (roomMenuRef.current) {
      roomMenuRef.current.open = false;
      roomMenuRef.current.querySelector("summary")?.focus({ preventScroll: true });
    }
    setRoomDialog(task);
  }
  const [latestInvitation, setLatestInvitation] = useState<string>();
  const [latestInvitationMeta, setLatestInvitationMeta] = useState<{ seatId: string; displayName: string; credentialVersion: number }>();
  const [invitationCopied, setInvitationCopied] = useState(false);
  const [entityName, setEntityName] = useState("");
  const [entityCreating, setEntityCreating] = useState(false);
  const [entityDescription, setEntityDescription] = useState("");
  const [entityKind, setEntityKind] = useState<"location" | "npc" | "clue">("clue");
  const [presentNewEntityInActiveScene, setPresentNewEntityInActiveScene] = useState(true);
  const [newBoardKind, setNewBoardKind] = useState<"scene" | "map">("scene");
  const [newBoardName, setNewBoardName] = useState("");
  const [secretDraft, setSecretDraft] = useState(false);
  // "Speak as" replaces the old per-NPC conversation sessions: the keeper
  // voices NPCs directly in the shared story stream, like at a real table.
  // Draft runs live in a module-level manager so leaving the room view never
  // loses a reply the assistant already decided on.
  const [speakAsEntityId, setSpeakAsEntityId] = useState<string>();
  const [npcDraftTick, setNpcDraftTick] = useState(0);
  useEffect(() => subscribeSceneNpcDrafts(() => setNpcDraftTick((tick) => tick + 1)), []);
  void npcDraftTick;
  const npcDraft = sceneNpcDraftFor(room.id);
  const npcDraftBusyEntityId = sceneNpcDraftRunningEntityId(room.id);
  const npcDraftError = sceneNpcDraftError(room.id);
  const liveStorySectionRef = useRef<HTMLElement>(null);
  const [preparedAudio, setPreparedAudio] = useState<AssetDescriptorV1>();
  const [audioTitle, setAudioTitle] = useState("氛围音乐");
  const [audioOperation, setAudioOperation] = useState<AudioOperation>("idle");
  const audioCueAttemptRef = useRef(0);
  const [audioLoop, setAudioLoop] = useState(true);
  const [audioVolume, setAudioVolume] = useState(0.7);

  const [imageCapabilities, setImageCapabilities] = useState<CodexImageCapabilities>();
  const [imageKind, setImageKind] = useState<CodexImageJobKind>("location");
  const [imageDescription, setImageDescription] = useState("");
  // 生成要求可能含 KP 资料，发布时只用另行填写的图片说明。
  const [imageCaption, setImageCaption] = useState("");
  const [imageStyle, setImageStyle] = useState("");
  const [imageTarget, setImageTarget] = useState("");
  const [localImageEntityId, setLocalImageEntityId] = useState("");
  const [imageDraft, setImageDraft] = useState<CodexImageDraft>();
  const [imageBusy, setImageBusy] = useState(false);
  const [checkingImageCapabilities, setCheckingImageCapabilities] = useState(false);
  const imageCapabilityAttemptRef = useRef(0);
  const [npcStatsTargetId, setNpcStatsTargetId] = useState("");
  const [npcStatsGuidance, setNpcStatsGuidance] = useState("");
  const [npcStatsDraft, setNpcStatsDraft] = useState<{
    draft: NpcStatsDraftV1;
    sourceRevision: number;
  }>();
  const [npcStatsBusy, setNpcStatsBusy] = useState(false);
  const npcStatsAbortRef = useRef<AbortController>();
  const npcStatsTargetIdRef = useRef("");
  npcStatsTargetIdRef.current = npcStatsTargetId;
  const [keeperModule, setKeeperModule] = useState<{ session: RoomSessionV2; package: ModulePackageV1; sourceText: string; inventoryItems: InventoryModuleItemV2[] }>();
  const activeKeeperModule = !readOnly && sessionCanKeep(session) && keeperModule?.session === session
    && keeperModule.package.moduleId === world.activeModule?.moduleId
    && keeperModule.package.revision === world.activeModule.revision ? keeperModule : undefined;
  const activeModulePackage = activeKeeperModule?.package;
  // 只有当前桌、当前修订且有 KP 权限的本机原文可进入阅读器。
  const originalPdf = useModuleOriginalPdf(sessionCanUseHumanKeeperWorkbench(session, world) ? activeModulePackage : undefined);
  const keeperSourceReader = useSourceReader(activeModulePackage, { sourceText: activeKeeperModule?.sourceText, originalPdf });
  const openSource: typeof keeperSourceReader.jump = target => {
    // 原文在桌面旁独立展开，避免导演台弹窗继续拦截阅读栏的键盘操作。
    setMobileToolsOpen(false);
    keeperSourceReader.jump(target);
  };
  const keeperSourceOptions = { originalPdf, sourceTextBySourceId: keeperSourceReader.texts, onJumpToSource: openSource };
  const settlementOrigin = moduleSourceTierSchema.safeParse(world.activeModule?.originTier
    ?? activeModulePackage?.extensions.originTier ?? activeModulePackage?.extensions.sourceTier);
  const [focusCharacterRequest, setFocusCharacterRequest] = useState<{ characterId: string; nonce: number }>();
  const [activeModuleLoading, setActiveModuleLoading] = useState(false);
  const [activeModuleLoadError, setActiveModuleLoadError] = useState<string>();
  const [activeModuleLoadAttempt, setActiveModuleLoadAttempt] = useState(0);
  const activeModuleHasScenes = Boolean(activeModulePackage && activeModulePackage.scenes.length > 0);
  const activeModuleHasNoScenes = Boolean(activeModulePackage && activeModulePackage.scenes.length === 0);
  const activeModuleImageAssets = useMemo(() => moduleImageAssets(activeModulePackage), [activeModulePackage]);
  const moduleInventoryItems = activeKeeperModule?.inventoryItems;
  const activeBoardCandidate = world.activeBoardId
    ? world.boards.get(world.activeBoardId)
    : undefined;
  const board = activeBoardCandidate
    && !activeBoardCandidate.archived
    && activeBoardCandidate.kind !== "evidence"
      ? activeBoardCandidate
      : undefined;
  const liveBoards = [...world.boards.values()].filter((candidate) => candidate.kind !== "evidence" && !candidate.archived);
  const evidenceBoards = [...world.boards.values()].filter((candidate) => candidate.kind === "evidence" && !candidate.archived);
  const caseFileBoard = evidenceBoards.find(({ boardId }) => boardId === caseFileBoardId) ?? evidenceBoards[0];
  const selectedBoardItem = board?.items.find(({ itemId }) => itemId === selectedBoardItemId);
  const playerMovableMapItems = session && !sessionCanKeep(session) && board?.kind === "map"
    ? board.items.filter((item) => canSeatMoveBoardItem(world, board, item, session))
    : [];
  const activeSceneLocation = world.activeSceneEntityId ? world.tableActivities.locations[world.activeSceneEntityId] : undefined;
  const activeSceneCandidate = activeSceneLocation
    ? { kind: "location" as const, entityId: activeSceneLocation.locationId,
      name: activeSceneLocation.name, description: activeSceneLocation.text }
    : world.activeSceneEntityId ? stageEntity(world, world.entities.get(world.activeSceneEntityId)) : undefined;
  // 旧桌的公开场景不查 KP 模组。标题、提示和两种横幅共用同一个展示副本。
  const activeScene = activeSceneCandidate?.kind === "scene" || activeSceneCandidate?.kind === "location"
    ? { entityId: activeSceneCandidate.entityId, name: publicSceneText(activeSceneCandidate.name) || "当前场景",
      description: publicSceneText(activeSceneCandidate.description) }
    : undefined;
  const playStarted = Boolean(activeScene);
  const preGame = sharedRoom && !playStarted;
  const workbenchSeat = workbench ? world.tableSeats.get(workbench.tableSeatId) : undefined;
  const canUseWorkbench = Boolean(sharedRoom && session && workbenchSeat?.occupantSeatId === session.localSeat.seatId && workbenchSeat?.gameRole === "investigator");
  useEffect(() => { setSetupExpanded(false); }, [room.id, playStarted]);
  useEffect(() => {
    if (playStarted && setupManualOpening.current) {
      setupManualOpening.current = false;
      setMobileToolsOpen(false);
    }
  }, [playStarted]);
  useEffect(() => { setWorkbench(undefined); }, [room.id, session]);
  useEffect(() => { if (!canUseWorkbench) setWorkbench(undefined); }, [canUseWorkbench]);
  const sceneDockMode = sceneDockModeOverride ?? (activeScene ? "compact" : "expanded");
  const publishedBriefing = currentCharacterBriefing(world);
  const moduleKey = JSON.stringify([room.id, world.activeModule?.moduleId, world.activeModule?.revision]);
  const previousBriefing = useRef<{ roomId: string; moduleKey: string; text?: string }>();
  const [offerIntroReplacement, setOfferIntroReplacement] = useState(false);
  useEffect(() => {
    const previous = previousBriefing.current;
    const intro = world.activeModule?.publicIntro?.trim();
    if (previous?.moduleKey !== moduleKey) {
      const offer = Boolean(sessionCanKeep(session) && previous?.roomId === room.id && previous.text?.trim() && intro && previous.text.trim() !== intro);
      setOfferIntroReplacement(offer);
      if (offer) setBackgroundOpen(true);
    }
    previousBriefing.current = { roomId: room.id, moduleKey, text: publishedBriefing?.text };
  }, [room.id, moduleKey, publishedBriefing?.text, world.activeModule?.publicIntro, session]);
  const activeSceneNamesakes = activeSceneLocation
    ? Object.values(world.tableActivities.locations).filter(location => location.name === activeSceneLocation.name)
    : [];
  const activeSceneLabel = session && sessionCanKeep(session) && activeScene && activeSceneLocation && activeSceneNamesakes.length > 1
    ? `${activeScene.name} #${activeSceneNamesakes.findIndex(location => location.locationId === activeSceneLocation.locationId) + 1}`
    : activeScene?.name;
  const activeScenePresentations = activeScene
    ? [...world.entities.values()].flatMap(entity => {
      if (entity.entityId === activeScene.entityId || (entity.kind !== "location" && entity.kind !== "npc")
        || !isEntityOnStageV2(world, entity.entityId, activeScene.entityId)) return [];
      return [stageEntity(world, entity)];
    }) : [];
  const activeSceneLocations = activeScenePresentations.filter(({ kind }) => kind === "location");
  const activeSceneNpcs = activeScenePresentations.filter(({ kind }) => kind === "npc");
  const pendingModuleSceneEntries = useMemo(
    () => activeModulePackage
      ? pendingModuleSceneEntriesV2(world, activeModulePackage, board)
      : [],
    [activeModulePackage, board, world],
  );
  const backgroundArtifact = board?.backgroundArtifactId
    ? world.artifacts.get(board.backgroundArtifactId)
    : undefined;
  const backgroundAsset = backgroundArtifact?.asset ?? backgroundArtifact?.attachments[0];
  const backgroundResolution = useManagedAssetUrl(backgroundAsset, resolveAsset);
  const caseFileBackgroundArtifact = caseFileBoard?.backgroundArtifactId
    ? world.artifacts.get(caseFileBoard.backgroundArtifactId)
    : undefined;
  const caseFileBackgroundAsset = caseFileBackgroundArtifact?.asset ?? caseFileBackgroundArtifact?.attachments[0];
  const caseFileBackgroundResolution = useManagedAssetUrl(caseFileBackgroundAsset, resolveAsset);
  const { url: imageDraftUrl, state: imagePreviewState } = useManagedAssetUrl(imageDraft?.asset);
  const imageKeeperAuthorization = useMemo(() => {
    if (
      !sessionCanKeep(session)
      || room.protocolVersion !== 2
      || !room.localSeatId
          ) return undefined;
    return { roomId: room.id, seatId: room.localSeatId };
  }, [room.hostSeatId, room.id, room.localSeatId, room.protocolVersion, sessionCanKeep(session)]);
  const imageTargetOptions = useMemo(() => roomImageTargetOptions(imageKind, world), [imageKind, world]);
  const localImageEntities = useMemo(
    () => [...world.entities.values()].filter(isImageBearingEntityV2),
    [world.entities],
  );
  const localImageEntity = localImageEntityId
    ? world.entities.get(localImageEntityId)
    : undefined;
  const selectedImageTargetLabel = imageTargetOptions.find(({ value }) => value === imageTarget)?.label;
  const checkAuthors = useMemo(() => new Set(tableCharacters(world).map(card => card.ownerPeerId)), [world]);
  const commandsDisabled = readOnly || !session || (!session.isHost && authenticationState !== "authenticated");
  const visibleEvents = useMemo(
    () => views.filter((view): view is Extract<RoomEventViewV2, { view: "full" }> => view.view === "full"),
    [views],
  );
  const settlementSessionId = world.sessionId ?? world.roomId ?? room.id;
  const settlementId = sessionSettlementId(settlementSessionId);
  const entryCharacters = useMemo(() => {
    try { return sessionEntryCharacters(views, settlementSessionId); }
    catch { return undefined; } // A partial sync must not invent a later card as the entry snapshot.
  }, [views, settlementSessionId]);
  useEffect(() => {
    if (readOnly || !session || !entryCharacters) return;
    const ownEntries = [...entryCharacters.values()].filter(character => character.ownerPeerId === session.localSeat.seatId)
      .map(character => ({ character, key: JSON.stringify([room.id, settlementSessionId, character.ownerPeerId, character.id]) }))
      .filter(({ key }) => !scheduledEntryArchives.current.has(key));
    if (!ownEntries.length) return;
    for (const { key } of ownEntries) scheduledEntryArchives.current.add(key);
    const save = async () => {
      const repository = await getRepository();
      const records = new globalThis.Map((await repository.listPersonalCharactersV2()).map(record => [record.characterId, record]));
      for (const { character } of ownEntries) {
        const libraryCardId = readChargenExtension(character)?.sourceCardRef?.libraryCardId ?? character.id;
        const record = records.get(libraryCardId);
        if (record) records.set(record.characterId, await archivePersonalSessionEntry(repository, record, character, settlementSessionId));
      }
    };
    sessionEntryArchive.current = sessionEntryArchive.current.catch(() => undefined).then(save);
    void sessionEntryArchive.current.catch(() => {
      for (const { key } of ownEntries) scheduledEntryArchives.current.delete(key);
      setConnectionError("未能保存开团时的角色卡，请在结团时核对数值。");
    });
  }, [entryCharacters, readOnly, room.id, session, settlementSessionId]);
  const publicSessionEvents = useMemo(() => {
    const start = visibleEvents.find(({ event }) => event.eventId === settlementSessionId)?.event.sequence ?? 0;
    return visibleEvents.map(({ event }) => event).filter(event => event.sequence >= start && event.audience.kind === "room");
  }, [visibleEvents, settlementSessionId]);
  const publicEndings = publicSessionEvents.flatMap(event =>
    event.type === "table.action" && event.payload.action.kind === "story.ending"
      ? [{ id: event.eventId, action: event.payload.action }] : []);
  const latestPublicEnding = publicEndings.at(-1);
  const settlementEnding = publicEndings.find(ending => ending.id === settlementEndingId) ?? latestPublicEnding;
  const canOpenSettlement = !commandsDisabled && (sessionCanKeep(session) || Boolean(latestPublicEnding && session?.gameRole !== "unassigned"));
  const publicSettlementFacts = useMemo(() => publicSessionEvents.flatMap(event => {
    const fact = world.tableStory.facts.get(event.eventId)?.trim();
    return fact ? [fact.slice(0, 4_000)] : [];
  }).slice(-100), [publicSessionEvents, world.tableStory.facts]);
  const recordedSkillResults = useMemo(() => new globalThis.Map(
    [...world.latestCharacters.values()].flatMap(character =>
      Object.values(readChargenExtension(character)?.sessionSkillSuccesses ?? {}).filter(row => row.sessionId === settlementSessionId)
        .map(row => [row.eventId, row] as const)),
  ), [world.latestCharacters, settlementSessionId]);
  useEffect(() => {
    setRoomDialog(current => current === "settlement" ? undefined : current);
  }, [room.id, settlementSessionId]);
  const openSettlement = (endingId?: string) => {
    if (!canOpenSettlement) return;
    setSettlementEndingId(endingId);
    setLibrarySettlementRevision(sessionEntryArchive.current.then(() => getRepository()).then(async repository =>
      new globalThis.Map((await repository.listPersonalCharactersV2()).map(record => [record.characterId, record.revision])),
    ).catch(() => undefined));
    openRoomTask("settlement");
    setMobileToolsOpen(false);
  };
  const humanRecordEvents = useMemo(
    () => visibleEvents.map(({ event }) => event).filter(isHumanRecordEvent),
    [visibleEvents],
  );
  const filteredRecordEvents = useMemo(() => humanRecordEvents.filter((event) =>
    (recordCategory === "all" || humanRecordCategory(event) === recordCategory)
    && matchesHumanRecordQuery(event, recordQuery, world),
  ), [humanRecordEvents, recordCategory, recordQuery, world]);
  const recordFiltersActive = recordCategory !== "all" || recordQuery.trim().length > 0;
  const liveStoryEvents = useMemo(
    () => humanRecordEvents.filter(isLiveStoryEvent).sort((a, b) => a.sequence - b.sequence),
    [humanRecordEvents],
  );
  const [bio, setBio] = useState<string>();
  const selectedNpc = activeSceneNpcs.find(row => row.entityId === bio);
  useEffect(() => { if (!selectedNpc) setBio(undefined); }, [selectedNpc?.entityId]);
  const broadcast = useStageBroadcast(liveStoryEvents, activeScene?.entityId, readOnly || commandsDisabled);
  const {
    tab: activeRoomTab, selectTab: setActiveRoomTab, viewportRef: historyScroll,
    trackScroll, followLoadedMedia, goToLatest, jumpToEvent, highlightedEventId, readingHistory, unread,
  } = useRoomReadingPosition(caseFileSeenStorageKey, liveStoryEvents);
  useEffect(() => {
    setCommemorativeCopies([]);
    if (activeRoomTab !== "record") return;
    let cancelled = false;
    void getRepository().then(repository => listTeammateCommemorativeSnapshots(repository, { roomId: room.id }))
      .then(copies => { if (!cancelled) setCommemorativeCopies(copies); })
      .catch(() => { if (!cancelled) setCommemorativeCopies([]); });
    return () => { cancelled = true; };
  }, [activeRoomTab, room.id]);
  const selectingEntryMessage = useMemo(() => [...liveStoryEvents].reverse().find(event => {
    if (event.type !== "table.action" || event.payload.action.kind !== "activity.entry.open") return false;
    return world.tableActivities.entries[event.payload.action.activityId]?.status === "selecting";
  })?.eventId, [liveStoryEvents, world.tableActivities.entries]);
  useEffect(() => {
    if (selectingEntryMessage) setExpandedBoardMessage(selectingEntryMessage);
  }, [selectingEntryMessage]);
  const pendingCheckRequests = [...world.checkRequests.values()].filter(({ requestId }) =>
    !world.checkAuthorizations.has(requestId) && !world.checkClosures.has(requestId),
  );
  const ownReadyChecks = [...world.checkAuthorizations.values()].filter(({ requestId, requesterSeatId, resolvedByEventId }) =>
    requesterSeatId === session?.localSeat.seatId
      && resolvedByEventId === undefined
      && !world.checkClosures.has(requestId),
  );
  const primaryOwnReadyCheck = ownReadyChecks.find(({ requestId }) =>
    world.checkRequests.get(requestId)?.pushOfRequestId !== undefined,
  ) ?? ownReadyChecks[0];
  const primaryOwnReadyRequest = primaryOwnReadyCheck
    ? world.checkRequests.get(primaryOwnReadyCheck.requestId)
    : undefined;
  const latestOwnKeeperClosureEvent = [...humanRecordEvents].reverse().find(
    (event): event is Extract<RoomEventV2, { type: "check.closed" }> => {
      if (
        event.type !== "check.closed"
        || !isKeeperV2(event.sender)
        || (event.payload.outcome !== "no-roll" && event.payload.outcome !== "declined")
      ) return false;
      return world.checkRequests.get(event.payload.requestId)?.requesterSeatId === session?.localSeat.seatId;
    },
  );
  const hasOwnCheckActivityAfterClosure = latestOwnKeeperClosureEvent
    ? humanRecordEvents.some((event) => {
        if (event.sequence <= latestOwnKeeperClosureEvent.sequence) return false;
        if (event.type === "check.requested") return event.sender.seatId === session?.localSeat.seatId;
        if (event.type !== "dice.result" || !event.payload.checkRequestId) return false;
        return world.checkRequests.get(event.payload.checkRequestId)?.requesterSeatId === session?.localSeat.seatId;
      })
    : false;
  const playerClosureHandoff = latestOwnKeeperClosureEvent
    && !hasOwnCheckActivityAfterClosure
    && acknowledgedPlayerClosureEventId !== latestOwnKeeperClosureEvent.eventId
      ? latestOwnKeeperClosureEvent
      : undefined;
  const publicCaseFileEvents = useMemo(() => humanRecordEvents.flatMap(event => {
    const id = publishedCaseFileId(event);
    return id && world.artifacts.get(id)?.archived === false ? [{ event, id }] : [];
  }), [humanRecordEvents, world.artifacts]);
  const latestPublicCaseFileEvent = publicCaseFileEvents.at(-1)?.event;
  const unseenMaterials = publicCaseFileEvents.filter(({event}) => event.sequence > seenPublicMaterialSequence);
  const unseenPublicCaseFileEvents = unseenMaterials.map(({event}) => event);
  const unseenPublicMaterialCount = new Set(unseenMaterials.map(({id}) => id)).size;
  const unseenPublicMaterialIncludesSupportingMaterial = unseenPublicCaseFileEvents.some((event) =>
    event.type === "artifact.upserted" && event.payload.artifact.kind !== "clue",
  );
  // Every unresolved roll keeps its own narration slot: another player rolling
  // must never erase or retarget what the keeper is already writing.
  const unresolvedCheckRolls = humanRecordEvents.filter(
    (event): event is Extract<RoomEventV2, { type: "dice.result" }> =>
      event.type === "dice.result"
        && event.payload.checkRequestId !== undefined
        && !world.checkOutcomes.has(event.payload.checkRequestId)
        && world.checkRequests.has(event.payload.checkRequestId),
  );
  const latestUnresolvedCheckRoll = unresolvedCheckRolls.at(-1);
  const latestUnresolvedCheckRequest = latestUnresolvedCheckRoll?.payload.checkRequestId
    ? world.checkRequests.get(latestUnresolvedCheckRoll.payload.checkRequestId)
    : undefined;
  const latestOwnCheckRoll = !sessionCanKeep(session)
    ? [...humanRecordEvents].reverse().find((event) => {
        if (event.type !== "dice.result" || !event.payload.checkRequestId) return false;
        return world.checkRequests.get(event.payload.checkRequestId)?.requesterSeatId === session?.localSeat.seatId;
      })
    : undefined;
  const latestOwnCheckRequest = latestOwnCheckRoll?.type === "dice.result" && latestOwnCheckRoll.payload.checkRequestId
    ? world.checkRequests.get(latestOwnCheckRoll.payload.checkRequestId)
    : undefined;
  const playerWaitingForKeeperOutcome = Boolean(
    latestOwnCheckRoll
      && latestOwnCheckRequest
      && !world.checkOutcomes.has(latestOwnCheckRequest.requestId),
  );
  const latestCheckOutcomeEvent = [...humanRecordEvents].reverse().find(
    (event): event is Extract<RoomEventV2, { type: "check.outcome.described" }> => event.type === "check.outcome.described",
  );
  const eventsAfterLatestOutcome = latestCheckOutcomeEvent
    ? humanRecordEvents.filter((event) => event.sequence > latestCheckOutcomeEvent.sequence)
    : [];
  const cluePublishedAfterLatestOutcome = eventsAfterLatestOutcome.some((event) =>
    (event.type === "artifact.upserted" && event.payload.artifact.kind === "clue") ||
    (event.type === "table.action" && event.payload.action.kind === "story.clue.publish"),
  );
  const movedToAnotherSceneAfterLatestOutcome = eventsAfterLatestOutcome.some((event) => event.type === "scene.focused");
  const followupCheckAfterLatestOutcome = eventsAfterLatestOutcome.some((event) => event.type === "check.requested");
  const keeperNeedsToDescribeOutcome = Boolean(
    sessionCanKeep(session)
      && latestUnresolvedCheckRoll
      && latestUnresolvedCheckRequest,
  );
  const keeperNeedsToDecideClue = Boolean(
    sessionCanKeep(session)
    && latestCheckOutcomeEvent
    && !cluePublishedAfterLatestOutcome
    && !movedToAnotherSceneAfterLatestOutcome
    && !followupCheckAfterLatestOutcome
    && dismissedCluePromptForEventId !== latestCheckOutcomeEvent.eventId,
  );
  const roomActionCount = sessionCanKeep(session)
    ? pendingCheckRequests.length
      + unresolvedCheckRolls.length
      + pendingModuleSceneEntries.length
    : ownReadyChecks.length + (playerClosureHandoff ? 1 : 0);
  const ownRoomCharacters = session
    ? tableCharacters(world).filter(({ ownerPeerId }) => ownerPeerId === session.localSeat.seatId)
    : [];
  const canUseWeapon = (character: Coc7Character) => !commandsDisabled && !isRetiredCharacter(character)
    && (sessionCanKeep(session) || character.ownerPeerId === session?.localSeat.seatId);
  const beginWeaponAttack = (attack: WeaponAttackCheckPreset) => {
    setMobileToolsOpen(false);
    if (sessionCanKeep(session)) {
      setDirectCheckPreset(attack);
      openRoomTask("directCheck");
    } else {
      setActiveRoomTab("scene");
      setCheckPreset({ ...attack });
    }
  };
  const jumpToCheck = (checkId: string) => {
    const origin = liveStoryEvents.find(e => (e.type === "check.requested" && e.payload.requestId === checkId) || (e.type === "table.action" && e.payload.action.kind === "checkTable.create" && e.payload.action.id === checkId));
    if (!origin) return;
    jumpToEvent(origin.eventId);
  };
  const playerSeats = seats.filter(({ role }) => role === "player");
  const sageCharacter = ownRoomCharacters[0];
  const sageActor = useMemo(() => {
    if (!sageCharacter) return sessionCanKeep(session) ? { name: "KP", persona: "跑团主持人" } : undefined;
    const knownFacts = [...world.artifacts.values()].filter(a => !a.archived && world.tableStory.holders.get(a.artifactId)?.has(sageCharacter.id)).map(a => [a.title, a.body].filter(Boolean).join(" · "));
    return { name: sageCharacter.name, persona: [sageCharacter.occupation, sageCharacter.background.traits].filter(Boolean).join("，"), skills: Object.fromEntries(sageCharacter.skills.map(s => [s.name, s.value])), knownFacts };
  }, [sageCharacter, sessionCanKeep(session), world.artifacts, world.tableStory.holders]);
  const sageMessages = useMemo(() => liveStoryEvents.flatMap(event => {
    if (event.audience.kind !== "room") return [];
    let text: string;
    if (event.type === "chat.message" && event.sender.seatId === session?.localSeat.seatId && !event.payload.persona) {
      text = event.payload.message;
    } else if (event.type === "table.action" && event.payload.action.kind === "activity.investigation.reveal") {
      const action = event.payload.action;
      const investigation = world.tableActivities.investigations[action.activityId];
      if (!sageCharacter || !investigation?.participants.some(p => p.characterId === sageCharacter.id)) return [];
      text = action.text;
    } else {
      return [];
    }
    return [{ id: event.eventId, speaker: event.sender.displayName, text, knownToCharacter: true }];
  }).slice(-8), [liveStoryEvents, session?.localSeat.seatId, sageCharacter?.id, world.tableActivities.investigations]);
  const showFirstInvitationCard = Boolean(
      !world.sharedTable && room.relayUrl !== "local://table" &&
    !readOnly
      && session?.isHost
      && !invitationCopied
      && (playerSeats.length === 0 || (latestInvitation && playerSeats.length === 1)),
  );
  const roomRelayHost = (() => {
    try {
      return new URL(room.relayUrl).host;
    } catch {
      return undefined;
    }
  })();
  const roomRelayIsLoopback = isLoopbackRelayUrl(room.relayUrl);
  const speakAsEntity = speakAsEntityId ? world.entities.get(speakAsEntityId) : undefined;
  const speakAsNpc = speakAsEntity?.kind === "npc" ? speakAsEntity : undefined;

  useEffect(() => {
    setSeenPublicMaterialSequence(readSeenPublicMaterialSequence(caseFileSeenStorageKey));
  }, [caseFileSeenStorageKey]);

  useEffect(() => {
    setSceneDockMode(undefined);
    setBackgroundOpen(false);
  }, [caseFileSeenStorageKey]);

  useEffect(() => {
    setAcknowledgedPlayerClosureEventId(undefined);
  }, [room.id, session?.localSeat.seatId]);

  useEffect(() => {
    if (activeRoomTab !== "clues" || !latestPublicCaseFileEvent) return;
    const sequence = latestPublicCaseFileEvent.sequence;
    setSeenPublicMaterialSequence((current) => Math.max(current, sequence));
    writeSeenPublicMaterialSequence(caseFileSeenStorageKey, sequence);
  }, [activeRoomTab, caseFileSeenStorageKey, latestPublicCaseFileEvent]);

  useEffect(() => {
    if (!mobileToolsOpen) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const focusFrame = window.requestAnimationFrame(() => {
      const target = focusStoryOnOpen.current
        ? mobileToolsPanelRef.current?.querySelector<HTMLElement>('[aria-label="根据哪件事推进剧情？"]')
        : mobileToolsCloseRef.current;
      target?.focus({ preventScroll: true });
      focusStoryOnOpen.current = false;
    });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMobileToolsOpen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const panel = mobileToolsPanelRef.current;
      if (!panel) return;
      const focusable = [...panel.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
      )].filter((element) => {
        if (element.closest("[hidden]")) return false;
        // Nested summaries are hidden by any collapsed ancestor, except when
        // the control itself belongs to that ancestor's visible summary.
        for (let ancestor = element.parentElement; ancestor && ancestor !== panel; ancestor = ancestor.parentElement) {
          if (ancestor.matches("details:not([open])") && !ancestor.querySelector(":scope > summary")?.contains(element)) return false;
        }
        return true;
      });
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("keydown", handleKeyDown);
      previouslyFocused?.focus({ preventScroll: true });
    };
  }, [mobileToolsOpen]);
  const availableAudioAssets = [...world.artifacts.values()]
    .filter((artifact) => artifact.kind === "ambience-audio")
    .flatMap((artifact) => [...artifact.attachments, ...(artifact.asset ? [artifact.asset] : [])])
    .filter((asset) => asset.mediaType.startsWith("audio/"));
  const selectedAudio = preparedAudio ?? availableAudioAssets.at(-1);
  const selectedAudioArtifact = selectedAudio
    ? [...world.artifacts.values()].reverse().find((artifact) => [...artifact.attachments, ...(artifact.asset ? [artifact.asset] : [])].some(({ assetId }) => assetId === selectedAudio.assetId))
    : undefined;
  const selectedAudioTitle = preparedAudio
    ? audioTitle.trim() || "氛围音乐"
    : selectedAudioArtifact?.title ?? "氛围音乐";
  useEffect(() => {
    if (!resolveAsset) return;
    for (const artifact of world.artifacts.values()) {
      for (const asset of [...artifact.attachments, ...(artifact.asset ? [artifact.asset] : [])]) {
        if (asset.mediaType.startsWith("image/") || asset.mediaType.startsWith("audio/")) {
          void resolveAsset(asset).catch(() => undefined);
        }
      }
    }
  }, [authenticationState, resolveAsset, world.artifacts]);
  useEffect(() => {
    // Browsing/restoring a room is entirely local. Only the explicit image
    // capability action below may inspect Codex or contact the AI bridge.
    ++imageCapabilityAttemptRef.current;
    setImageCapabilities(undefined);
    setCheckingImageCapabilities(false);
    return () => { ++imageCapabilityAttemptRef.current; };
  }, [imageKeeperAuthorization, readOnly]);
  useEffect(() => {
    let cancelled = false;
    setKeeperModule(undefined);
    setActiveModuleLoadError(undefined);
    if (readOnly || !sessionCanKeep(session) || !world.activeModule) {
      setActiveModuleLoading(false);
      return () => { cancelled = true; };
    }
    setActiveModuleLoading(true);
    void session.getKeeperModule()
      .then(async (stored) => {
        if (cancelled) return;
        if (!stored || stored.package.moduleId !== world.activeModule?.moduleId || stored.package.revision !== world.activeModule.revision) {
          setActiveModuleLoadError(`本机找不到《${world.activeModule!.title}》正在使用的版本。`);
          return;
        }
        const inventoryItems = await prepareModuleInventory(stored.package);
        if (!cancelled) setKeeperModule({ session, package: stored.package, sourceText: stored.sourceText, inventoryItems });
      })
      .catch((error) => {
        if (!cancelled) setActiveModuleLoadError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) setActiveModuleLoading(false);
      });
    return () => { cancelled = true; };
  }, [activeModuleLoadAttempt, readOnly, session, sessionCanKeep(session), world.activeModule?.moduleId, world.activeModule?.revision]);

  const run = async (operation: () => Promise<unknown>) => {
    try {
      await operation();
      setConnectionError(undefined);
    } catch (error) {
      setConnectionError(classifyActionError(error).userMessage);
    }
  };

  // AI text tasks follow the CURRENT settings, not a value frozen earlier.
  const liveAiTextSettings = () => {
    const state = useAppStore.getState();
    return {
      provider: state.parserProvider,
      model: state.parserProvider === "codex" ? state.codexModel : state.deepseekModel,
    } as const;
  };

  const beginSpeakAsNpc = (entity: RoomEntityV2) => {
    setSpeakAsEntityId(entity.entityId);
    messageInputRef.current?.focus({ preventScroll: true });
  };

  const cancelNpcDraft = () => stopSceneNpcDraftRun(room.id);

  const requestNpcDraft = (entity: RoomEntityV2) => {
    if (!sessionCanKeep(session) || npcDraftBusyEntityId) return;
    void startSceneNpcDraftRun({
      roomId: room.id,
      npc: entity,
      events: humanRecordEvents,
      ...liveAiTextSettings(),
    });
  };

  const publishNpcDraft = (draft: SceneNpcDraft) => run(async () => {
    if (!sessionCanKeep(session)) return;
    await session.submit({
      type: "chat.message",
      audience: { kind: "room" },
      payload: {
        message: draft.reply.spokenText,
        format: "plain",
        persona: { name: draft.name, entityId: draft.entityId },
      },
    });
    dismissSceneNpcDraft(room.id);
  });

  const sendChat = () => run(async () => {
    const sentMessage = message;
    const draft = message.trim();
    const value = draft || (messageReferences.length ? `引用：${messageReferences.map(reference => resolvePublicEventReference(reference, views)?.title ?? "公开内容").join("、")}` : "");
    if (messageFlight.current || !session || commandsDisabled) return;
    messageFlight.current = true;
    try {
      if (await tableComposerRef.current?.submitAttached()) return;
      if (!value) return;
      await session.submitConfirmed({
        type: "chat.message",
        audience: { kind: "room" },
        payload: {
          message: value,
          format: "plain",
          ...(messageReferences.length ? { references: messageReferences } : {}),
          ...(sessionCanKeep(session) && speakAsNpc
            ? { persona: { name: speakAsNpc.name, entityId: speakAsNpc.entityId } }
            : {}),
        },
      });
      updateChatDraft(current => ({
        ...current,
        message: current.message === sentMessage ? "" : current.message,
        references: current.references.filter(reference => !messageReferences.some(sent => sent.eventId === reference.eventId)),
      }));
    } finally {
      messageFlight.current = false;
    }
  });

  const attachMessageReference = (reference: ChatEventReferenceV2) => {
    if (!resolvePublicEventReference(reference, views)) return;
    setMessageReferences(current => current.some(item => item.eventId === reference.eventId) ? current : [...current, reference].slice(0, 8));
    messageInputRef.current?.focus({ preventScroll: true });
  };

  const roll = () => run(async () => {
    if (!session) return;
    const parsed = parseDiceExpression(dice);
    await session.rollDice({
      expression: parsed.normalized,
      reason: reason.trim(),
      bonusDice: 0,
      penaltyDice: 0,
    });
  });

  const createBoard = () => run(async () => {
    if (!sessionCanKeep(session)) return;
    const boardId = globalThis.crypto.randomUUID();
    await session.submit({
      type: "board.created",
      audience: { kind: "room" },
      payload: {
        board: {
          schemaVersion: 1,
          boardId,
          revision: 1,
          kind: newBoardKind,
          name: newBoardName.trim() || defaultBoardName(newBoardKind),
          description: "",
          audience: { kind: "room" },
          logicalSize: { width: 1600, height: 900 },
          archived: false,
          items: [],
          edges: [],
          extensions: {},
        },
      },
    });
    await session.submit({
      type: "board.activated",
      audience: { kind: "room" },
      payload: { boardId },
    });
    setNewBoardName("");
    setBoardExpanded(true);
  });

  const createCaseFileBoard = () => run(async () => {
    if (!sessionCanKeep(session)) return;
    const boardId = globalThis.crypto.randomUUID();
    await session.submit({
      type: "board.created",
      audience: { kind: "room" },
      payload: {
        board: {
          schemaVersion: 1,
          boardId,
          revision: 1,
          kind: "evidence",
          name: "共同推理板",
          description: "把公开线索放在这里，并用关系线整理大家的推测。",
          audience: { kind: "room" },
          logicalSize: { width: 1600, height: 900 },
          archived: false,
          items: [],
          edges: [],
          extensions: {},
        },
      },
    });
    setCaseFileBoardId(boardId);
  });

  const activateBoard = (boardId: string) => run(async () => {
    if (!sessionCanKeep(session)) return;
    const target = world.boards.get(boardId);
    if (!target || target.archived || target.kind === "evidence") return;
    await session.submit({ type: "board.activated", audience: target.audience, payload: { boardId } });
  });

  const archiveBoard = (target: BoardV1) => run(async () => {
    if (!sessionCanKeep(session) || target.archived) return;
    await session.submit({
      type: "board.updated",
      audience: target.audience,
      payload: { board: { ...target, revision: target.revision + 1, archived: true } },
    });
  });

  const publishBoardBackground = async (asset: AssetDescriptorV1) => {
    if (!sessionCanKeep(session) || !board) throw new Error("当前画面已经不可编辑，请重新打开后再试。");
    const artifactId = globalThis.crypto.randomUUID();
    await addManagedAssetReference({
      assetId: asset.assetId,
      ownerType: "artifact",
      ownerId: artifactId,
      ownerRevision: 1,
      slot: "board.background",
    });
    await session.submit({
      type: "artifact.upserted",
      audience: board.audience,
      payload: {
        artifact: {
          schemaVersion: 2,
          artifactId,
          revision: 1,
          kind: board.kind === "map" ? "map-background" : "location-background",
          title: `${board.name}背景`,
          description: "由房主确认公开的场景背景",
          body: "",
          attachments: [],
          asset: toWireAssetDescriptorV1(asset),
          audience: board.audience,
          locked: true,
          archived: false,
          extensions: {},
        },
      },
    });
    // The artifact commit above may interleave with player commands (token
    // drags) that bump the board revision; always read the freshest board from
    // the host's authoritative world and retry once on a lost race.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const freshBoard = session.world.boards.get(board.boardId) ?? board;
      try {
        await session.submit({
          type: "board.updated",
          audience: freshBoard.audience,
          payload: { board: { ...freshBoard, revision: freshBoard.revision + 1, backgroundArtifactId: artifactId } },
        });
        return;
      } catch (error) {
        if (attempt === 2) throw error;
      }
    }
  };

  const enableFog = () => run(async () => {
    if (!sessionCanKeep(session) || !board || board.fogMask) return;
    await session.submit({
      type: "board.updated",
      audience: board.audience,
      payload: {
        board: {
          ...board,
          revision: board.revision + 1,
          fogMask: {
            schemaVersion: 1,
            maskId: globalThis.crypto.randomUUID(),
            revision: 1,
            mode: "cover-all",
            audience: board.audience,
            revealedRegions: [],
            extensions: {},
          },
        },
      },
    });
  });

  const createEntity = () => run(async () => {
    if (entityCreating) return;
    setEntityCreating(true);
    try {
      await createEntityInner();
    } finally {
      setEntityCreating(false);
    }
  });

  const createEntityInner = async () => {
    if (!session || !entityName.trim()) return;
    if (!sessionCanKeep(session) && entityKind !== "clue") {
      throw new Error("玩家可以新建线索；地点和人物由 KP 公开。");
    }
    const audience = draftAudience(secretDraft, session.localSeat, sessionCanKeep(session));
    const name = entityName.trim();
    const description = entityDescription.trim();
    if (entityKind === "clue") {
      if (!description) throw new Error("线索需要填写玩家可见正文。");
      const artifact: RoomArtifactV2 = {
        schemaVersion: 2,
        artifactId: globalThis.crypto.randomUUID(),
        revision: 1,
        kind: "clue",
        title: name,
        description: "",
        body: description,
        attachments: [],
        audience,
        locked: false,
        archived: false,
        extensions: {},
      };
      await session.submitConfirmed({
        type: "artifact.upserted",
        audience,
        payload: { artifact },
      });
      setActiveRoomTab("clues");
    } else {
      const presentedSceneId = !secretDraft && activeScene && presentNewEntityInActiveScene
        ? activeScene.entityId
        : undefined;
      const entity: RoomEntityV2 = {
        schemaVersion: 2,
        entityId: globalThis.crypto.randomUUID(),
        revision: 1,
        kind: entityKind,
        name,
        description,
        artifactIds: [],
        audience,
        data: presentedSceneId ? { presentedInSceneEntityIds: [presentedSceneId] } : {},
        extensions: {},
      };
      await session.submitConfirmed({
        type: "entity.upserted",
        audience,
        payload: { entity, ...(entity.kind === "npc" && audience.kind === "room" && presentedSceneId
          && world.visitedLocationIds.has(presentedSceneId) && { stagePresence: { sceneEntityId: presentedSceneId, inScene: true }, presentation: "banner", expectedStageRevision: world.stageRevision }) },
      });
      if (presentedSceneId) setActiveRoomTab("scene");
    }
    setEntityName("");
    setEntityDescription("");
    setMobileToolsOpen(false);
  };

  const presentEntityInActiveScene = (entity: RoomEntityV2) => run(async () => {
    if (!sessionCanKeep(session) || !activeScene || (entity.kind !== "location" && entity.kind !== "npc")) return;
    if (entity.kind === "npc" && entity.audience.kind === "room" && world.visitedLocationIds.has(activeScene.entityId)) {
      await session.setNpcStagePresence(entity.entityId, true);
    } else {
      await attachEntityPresentationV2(session, entity, activeScene.entityId);
    }
    setActiveRoomTab("scene");
    setMobileToolsOpen(false);
  });

  const placeEntity = (entity: RoomEntityV2) => run(async () => {
    if (!session || !board) return;
    if (!sessionCanKeep(session) && !(board.kind === "evidence" && entity.kind === "clue")) {
      throw new Error("调查员只能在共享推理板摆放线索；场景与地图内容由 KP 发布。");
    }
    if (!isAudienceSubsetV2(board.audience, entity.audience)) {
      throw new Error("这项内容只给部分人看，不能放进所有人都能看到的画面。请先由 KP 调整可见范围。");
    }
    const item: BoardItemV1 = {
      schemaVersion: 1,
      itemId: globalThis.crypto.randomUUID(),
      reference: { kind: "entity", entityId: entity.entityId },
      label: entity.name,
      position: {
        x: 250 + (board.items.length * 137) % Math.max(300, board.logicalSize.width - 500),
        y: 200 + (board.items.length * 97) % Math.max(250, board.logicalSize.height - 400),
      },
      rotationDegrees: 0,
      scale: 1,
      zIndex: board.items.length,
      locked: false,
      audience: board.audience,
      extensions: {},
    };
    await session.submit({
      type: "board.item.upserted",
      audience: board.audience,
      payload: { boardId: board.boardId, boardRevision: board.revision + 1, item },
    });
  });

  const commitItem = async (item: BoardItemV1) => {
    if (!session || !board) throw new Error("房间连接尚未准备好，棋子位置没有改变");
    if (!canSeatMoveBoardItem(world, board, item, session)) throw new Error("你没有权限移动这个画面项目");
    try {
      await session.submitConfirmed({
        type: "board.item.upserted",
        audience: item.audience,
        payload: { boardId: board.boardId, boardRevision: board.revision + 1, item },
      });
      setConnectionError(undefined);
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  const commitSelectedBoardItem = (item: BoardItemV1) => {
    void commitItem(item).catch(() => undefined);
  };

  const removeBoardItem = (item: BoardItemV1) => run(async () => {
    if (!sessionCanKeep(session) || !board) return;
    await session.submit({
      type: "board.item.removed",
      audience: item.audience,
      payload: { boardId: board.boardId, boardRevision: board.revision + 1, itemId: item.itemId },
    });
    setSelectedBoardItemId(undefined);
  });

  const completeEdge = (fromItemId: string, toItemId: string) => run(async () => {
    if (!session || !board) return;
    if (!sessionCanKeep(session) && board.kind !== "evidence") {
      throw new Error("场景与地图关系由 KP 编辑；调查员可以在线索关系板协作连线。");
    }
    const from = board.items.find((item) => item.itemId === fromItemId);
    const to = board.items.find((item) => item.itemId === toItemId);
    if (!from || !to) return;
    const audience = intersectionAudience(from.audience, to.audience);
    const edge: BoardEdgeV1 = {
      schemaVersion: 1,
      edgeId: globalThis.crypto.randomUUID(),
      fromItemId,
      toItemId,
      kind: "relation",
      label: "",
      audience,
      extensions: {},
    };
    await session.submit({
      type: "board.edge.upserted",
      audience,
      payload: { boardId: board.boardId, boardRevision: board.revision + 1, edge },
    });
  });

  const completeFog = (points: readonly BoardPointV1[]) => run(async () => {
    if (!sessionCanKeep(session) || !board?.fogMask) return;
    await session.submit({
      type: "board.fog.revealed",
      audience: board.fogMask.audience,
      payload: {
        boardId: board.boardId,
        boardRevision: board.revision + 1,
        maskId: board.fogMask.maskId,
        maskRevision: board.fogMask.revision + 1,
        region: { regionId: globalThis.crypto.randomUUID(), points: [...points] },
      },
    });
  });

  const commitCaseFileItem = async (item: BoardItemV1) => {
    if (!session || !caseFileBoard) throw new Error("房间连接尚未准备好，线索位置没有改变");
    if (!canSeatMoveBoardItem(world, caseFileBoard, item, session)) throw new Error("这个推理板项目已锁定，只有 KP 可以移动");
    try {
      await session.submitConfirmed({
        type: "board.item.upserted",
        audience: item.audience,
        payload: { boardId: caseFileBoard.boardId, boardRevision: caseFileBoard.revision + 1, item },
      });
      setConnectionError(undefined);
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  const completeCaseFileEdge = (fromItemId: string, toItemId: string) => run(async () => {
    if (!session || !caseFileBoard) return;
    const from = caseFileBoard.items.find((item) => item.itemId === fromItemId);
    const to = caseFileBoard.items.find((item) => item.itemId === toItemId);
    if (!from || !to) return;
    const audience = intersectionAudience(from.audience, to.audience);
    const edge: BoardEdgeV1 = {
      schemaVersion: 1,
      edgeId: globalThis.crypto.randomUUID(),
      fromItemId,
      toItemId,
      kind: "relation",
      label: "",
      audience,
      extensions: {},
    };
    await session.submit({
      type: "board.edge.upserted",
      audience,
      payload: { boardId: caseFileBoard.boardId, boardRevision: caseFileBoard.revision + 1, edge },
    });
  });

  const prepareRoomAudio = () => run(async () => {
    if (!sessionCanKeep(session) || audioOperation !== "idle") return;
    setAudioOperation("selecting");
    try {
      const imported = await selectAndImportAsset("audio");
      if (!imported) return;
      const artifactId = crypto.randomUUID();
      await addManagedAssetReference({
        assetId: imported.asset.assetId,
        ownerType: "artifact",
        ownerId: artifactId,
        ownerRevision: 1,
        slot: "audio.source",
      });
      await session.submit({
        type: "artifact.upserted",
        audience: { kind: "room" },
        payload: {
          artifact: {
            schemaVersion: 2,
            artifactId,
            revision: 1,
            kind: "ambience-audio",
            title: audioTitle.trim() || "氛围音乐",
            description: "由 KP 提供给房间成员的氛围音频",
            body: "",
            attachments: [toWireAssetDescriptorV1(imported.asset)],
            audience: { kind: "room" },
            locked: true,
            archived: false,
            extensions: {},
          },
        },
      });
      setPreparedAudio(imported.asset);
    } finally {
      setAudioOperation("idle");
    }
  });

  const cueRoomAudio = () => run(async () => {
    if (!sessionCanKeep(session) || !selectedAudio || audioOperation !== "idle") return;
    const attempt = ++audioCueAttemptRef.current;
    setAudioOperation("waiting");
    try {
      try {
        await session.waitForAssetReady(selectedAudio, { kind: "room" }, 30_000);
      } catch (cause) {
        if (attempt !== audioCueAttemptRef.current) return;
        throw cause;
      }
      if (attempt !== audioCueAttemptRef.current) return;
      setAudioOperation("starting");
      await session.submit({
        type: "audio.cued",
        audience: { kind: "room" },
        payload: {
          cueId: crypto.randomUUID(),
          asset: selectedAudio,
          loop: audioLoop,
          volume: audioVolume,
          fadeInMs: AUDIO_FADE_MS,
          startOffsetMs: 0,
        },
      });
    } finally {
      if (attempt === audioCueAttemptRef.current) setAudioOperation("idle");
    }
  });

  const cancelAudioWait = () => {
    audioCueAttemptRef.current += 1;
    setAudioOperation("idle");
  };

  const stopRoomAudio = () => run(async () => {
    if (!sessionCanKeep(session) || audioOperation !== "idle") return;
    setAudioOperation("stopping");
    try {
      for (const cueId of world.activeAudio.keys()) {
        await session.submit({
          type: "audio.stopped",
          audience: { kind: "room" },
          payload: { cueId, fadeOutMs: AUDIO_FADE_MS },
        });
      }
    } finally {
      setAudioOperation("idle");
    }
  });

  const issueInvitation = () => run(async () => {
    const trimmed = newSeatName.trim();
    if (!session?.isHost || !trimmed) return;
    const existing = seats.find((seat) => seat.role === "player" && seat.displayName.trim() === trimmed);
    if (existing) {
      if (!window.confirm(`已有名为「${existing.displayName}」的座位。是同一位朋友吗？换新邀请后，旧邀请会立即失效。`)) return;
      const rotated = await session.rotateSeatInvitation(existing.seatId);
      setLatestInvitation(encodeInvitationV2(rotated));
      setLatestInvitationMeta({ seatId: rotated.seatId, displayName: existing.displayName, credentialVersion: rotated.credentialVersion });
      setInvitationCopied(false);
      setNewSeatName("");
      return;
    }
    const invitation = await session.issueSeatInvitation(trimmed);
    setLatestInvitation(encodeInvitationV2(invitation));
    setLatestInvitationMeta({ seatId: invitation.seatId, displayName: trimmed, credentialVersion: invitation.credentialVersion });
    setInvitationCopied(false);
    setNewSeatName("");
  });

  const rotateInvitation = (seatId: string) => run(async () => {
    if (!session?.isHost) return;
    const seatName = seats.find((seat) => seat.seatId === seatId)?.displayName ?? "这位朋友";
    if (!window.confirm(`确定为${seatName}换一份新邀请吗？旧邀请会立即失效；如果对方在线，也会暂时断开，需要用新邀请重新加入。`)) return;
    const rotated = await session.rotateSeatInvitation(seatId);
    setLatestInvitation(encodeInvitationV2(rotated));
    setLatestInvitationMeta({ seatId: rotated.seatId, displayName: seatName, credentialVersion: rotated.credentialVersion });
    setInvitationCopied(false);
  });

  const revokeSeat = (seat: SeatV2) => run(async () => {
    if (!session?.isHost || seat.role !== "player") return;
    const online = Boolean(seat.peerId);
    const prompt = online
      ? `确定把「${seat.displayName}」踢出房间并作废其邀请吗？对方将立即断开连接，无法再使用旧邀请进入。`
      : `确定删除「${seat.displayName}」的邀请吗？删除后该邀请会立即作废。`;
    if (!window.confirm(prompt)) return;
    await session.disableSeat(seat.seatId);
    clearRoomInvitation(seat.seatId);
  });

  const clearRoomInvitation = (seatId: string) => {
    if (latestInvitationMeta?.seatId === seatId) {
      setLatestInvitation(undefined);
      setLatestInvitationMeta(undefined);
      setInvitationCopied(false);
    }
  };

  const copyLatestInvitation = async () => {
    if (!latestInvitation) return;
    try {
      await navigator.clipboard.writeText(latestInvitation);
      setInvitationCopied(true);
      setConnectionError(undefined);
    } catch {
      setInvitationCopied(false);
      setConnectionError("没有自动复制成功。请手动选中邀请文字并复制，再发给这位朋友。");
    }
  };

  const checkImageCapabilities = async () => {
    if (!imageKeeperAuthorization || readOnly || !hasManagedAssetStore() || checkingImageCapabilities || imageBusy) return;
    const attempt = ++imageCapabilityAttemptRef.current;
    setCheckingImageCapabilities(true);
    try {
      const capabilities = await codexImageExecutor.capabilities(imageKeeperAuthorization);
      if (attempt === imageCapabilityAttemptRef.current) setImageCapabilities(capabilities);
    } catch (error) {
      if (attempt !== imageCapabilityAttemptRef.current) return;
      setImageCapabilities({
        installed: false,
        compatible: false,
        authenticated: false,
        imageGeneration: false,
        message: imageCapabilityMessage(error),
      });
    } finally {
      if (attempt === imageCapabilityAttemptRef.current) setCheckingImageCapabilities(false);
    }
  };

  const generateImageDraft = () => run(async () => {
    if (!sessionCanKeep(session) || !imageKeeperAuthorization) return;
    setImageBusy(true);
    try {
      const draft = await codexImageExecutor.generateDraft({
        kind: imageKind,
        description: imageDescription,
        ...(imageStyle.trim() ? { style: imageStyle } : {}),
      }, imageKeeperAuthorization);
      setImageCaption("");
      setImageDraft(draft);
    } finally {
      setImageBusy(false);
    }
  });

  const cancelImageDraftGeneration = () => run(async () => {
    if (!imageKeeperAuthorization) return;
    await codexImageExecutor.cancel(imageKeeperAuthorization);
  });

  const bindImageDraft = () => run(async () => {
    if (!sessionCanKeep(session) || !imageDraft || !imageDraftUrl || imageBusy || !imageTarget) return;
    if (!roomImageTargetOptions(imageDraft.kind, world).some(({ value }) => value === imageTarget)) {
      throw new Error("这项内容已经不再适合使用这类图片。请重新选择用途后再确认。");
    }
    const targetKind = imageTarget.split(":", 1)[0];
    const targetId = imageTarget.slice(imageTarget.indexOf(":") + 1);
    const targetBoard = targetKind === "board" ? world.boards.get(targetId) : undefined;
    const targetEntity = targetKind === "entity" ? world.entities.get(targetId) : undefined;
    if (!targetBoard && !targetEntity) throw new Error("所选人物或地点已不存在，请重新选择图片用途。");
    const audience = targetBoard?.audience ?? targetEntity!.audience;
    const artifactId = globalThis.crypto.randomUUID();
    await addManagedAssetReference({
      assetId: imageDraft.asset.assetId,
      ownerType: "artifact",
      ownerId: artifactId,
      ownerRevision: 1,
      slot: targetBoard ? "board.background" : "entity.visual",
    });
    await session.submit({
      type: "artifact.upserted",
      audience,
      payload: {
        artifact: {
          schemaVersion: 2,
          artifactId,
          revision: 1,
          kind: targetBoard
            ? "map-background"
            : targetEntity?.kind === "npc"
              ? "npc-portrait"
              : targetEntity?.kind === "location"
                ? "location-background"
                : "image",
          title: targetBoard ? `${targetBoard.name} 背景` : `${targetEntity!.name} 图像`,
          description: imageCaption.trim(),
          body: "",
          attachments: [],
          asset: imageDraft.asset,
          ...(targetEntity ? { sourceEntityId: targetEntity.entityId } : {}),
          audience,
          locked: false,
          archived: false,
          extensions: { generatedBy: "codex-app-server", imageKind: imageDraft.kind },
        },
      },
    });
    if (targetBoard) {
      // Re-read the board per attempt: a token drag between the artifact and
      // board commits must not strand an orphaned background artifact.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const freshBoard = session.world.boards.get(targetBoard.boardId) ?? targetBoard;
        try {
          await session.submit({
            type: "board.updated",
            audience: freshBoard.audience,
            payload: {
              board: {
                ...freshBoard,
                revision: freshBoard.revision + 1,
                backgroundArtifactId: artifactId,
              },
            },
          });
          break;
        } catch (error) {
          if (attempt === 2) throw error;
        }
      }
    } else if (targetEntity) {
      await session.submit({
        type: "entity.upserted",
        audience: targetEntity.audience,
        payload: {
          entity: {
            ...targetEntity,
            revision: targetEntity.revision + 1,
            artifactIds: [...targetEntity.artifactIds, artifactId],
          },
        },
      });
    }
    setImageDraft(undefined);
    setImageDescription("");
  });

  const publishLocalEntityImage = async (asset: AssetDescriptorV1) => {
    if (!sessionCanKeep(session) || !localImageEntityId) {
      throw new Error("请重新选择要绑定图片的地点或人物。");
    }
    const entity = world.entities.get(localImageEntityId);
    if (!entity || !isImageBearingEntityV2(entity)) {
      throw new Error("这项房间内容已不存在或不支持图片，请重新选择。");
    }
    await publishEntityImageV2({
      entity,
      asset,
      artifactId: globalThis.crypto.randomUUID(),
      retainAssetReference: addManagedAssetReference,
      submit: (proposal) => session.submit(proposal),
    });
  };

  const generateNpcStatsDraft = () => run(async () => {
    if (!sessionCanKeep(session)) return;
    const npc = world.entities.get(npcStatsTargetId);
    if (!npc || npc.kind !== "npc") throw new Error("这位人物已经不在房间资料中，请重新选择。");
    const abort = new AbortController();
    npcStatsAbortRef.current = abort;
    setNpcStatsBusy(true);
    try {
      const draft = await tauriNpcStatsDraftExecutor.generateDraft({
        npcId: npc.entityId,
        name: npc.name,
        description: npc.description,
        guidance: npcStatsGuidance.trim(),
        ...liveAiTextSettings(),
      }, abort.signal);
      // A late result must not attach to a different NPC selected meanwhile.
      if (!abort.signal.aborted && npcStatsTargetIdRef.current === npc.entityId) {
        setNpcStatsDraft({ draft, sourceRevision: npc.revision });
      }
    } finally {
      if (npcStatsAbortRef.current === abort) npcStatsAbortRef.current = undefined;
      setNpcStatsBusy(false);
    }
  });

  const cancelNpcStatsDraftGeneration = () => {
    npcStatsAbortRef.current?.abort();
    npcStatsAbortRef.current = undefined;
    setNpcStatsBusy(false);
  };

  const confirmNpcStatsDraft = () => run(async () => {
    if (!sessionCanKeep(session) || !npcStatsDraft) return;
    const npc = world.entities.get(npcStatsDraft.draft.npcId);
    if (!npc || npc.kind !== "npc") throw new Error("这位人物已经不在房间资料中。");
    if (npc.revision !== npcStatsDraft.sourceRevision) {
      throw new Error("草稿生成后，这位人物的资料又被修改了。请重新生成，避免覆盖新内容。");
    }
    await session.submit({
      type: "entity.upserted",
      audience: npc.audience,
      payload: {
        entity: {
          ...npc,
          revision: npc.revision + 1,
          data: { ...npc.data, character: npcStatsDraft.draft.character },
          extensions: {
            ...npc.extensions,
            "org.coc-room.npc-stats.v1": {
              provider: npcStatsDraft.draft.provider,
              model: npcStatsDraft.draft.model,
              confirmedAt: new Date().toISOString(),
            },
          },
        },
      },
    });
    setNpcStatsDraft(undefined);
    setNpcStatsGuidance("");
  });

  const saveOwnSettlement = async (before: Coc7Character, after: Coc7Character) => {
    if (!session || !librarySettlementRevision) throw new Error("请重新打开清算面板以读取角色库。");
    const [repository, revisions] = await Promise.all([getRepository(), librarySettlementRevision]);
    if (!revisions) throw new Error("打开清算时未能读取角色库，请重新打开清算面板。");
    if (!repository.settlePersonalCharacterV2) throw new Error("当前角色库暂时不能保存结团结果，请保留房间记录。");
    const latest = session.world ?? world;
    const controlled = latest.latestCharacters.get(after.id);
    const assignedSeat = [...latest.tableSeats.values()].find(seat => seat.characterId === after.id);
    const lastAssignment = [...visibleEvents].reverse().find(({ event }) =>
      event.type === "table.seat.character.assigned" && event.payload.character?.id === after.id)?.event;
    const lastAssignedOwner = lastAssignment?.type === "table.seat.character.assigned" ? lastAssignment.payload.character?.ownerPeerId : undefined;
    const selfControlled = assignedSeat
      ? assignedSeat.occupantKind === "human" && assignedSeat.gameRole === "investigator"
        && assignedSeat.occupantSeatId === session.localSeat.seatId
      : lastAssignedOwner === session.localSeat.seatId || (!latest.sharedTable && !latest.tableSeats.size);
    if (!controlled || controlled.ownerPeerId !== session.localSeat.seatId
      || before.ownerPeerId !== session.localSeat.seatId || !selfControlled
      || (latest.sessionId ?? latest.roomId) !== settlementSessionId) {
      throw new Error("只有本局由你控制的调查员可以存回个人角色库。");
    }
    if (JSON.stringify(controlled) !== JSON.stringify(after)) throw new Error("角色卡刚有更新，请核对最新版后再保存。");
    const history = readChargenExtension(controlled)?.settlementHistory;
    const record = history?.find(item => item.id === settlementId) ?? history?.find(item => item.sessionId === settlementSessionId);
    if (!record) throw new Error("这张卡还没有本局清算记录。");
    await sessionEntryArchive.current;
    const source = readChargenExtension(controlled)?.sourceCardRef;
    const libraryCardId = source?.libraryCardId ?? controlled.id;
    const libraryRecord = (await repository.listPersonalCharactersV2()).find(item => item.characterId === libraryCardId);
    const snapshot = libraryRecord && personalSessionSnapshot(libraryRecord, controlled, settlementSessionId);
    const preSessionCard = snapshot?.character ?? entryCharacters?.get(controlled.id);
    if (!preSessionCard) throw new Error("暂时找不到开团时的角色卡。请等房间记录加载完成后再试。");
    const saved = await repository.settlePersonalCharacterV2({
      characterId: libraryCardId,
      expectedRevision: revisions.get(libraryCardId) ?? 0,
      before: { ...preSessionCard, id: libraryCardId },
      after: { ...controlled, id: libraryCardId },
      settlementId: record.id,
      preSessionCharacter: { ...preSessionCard, id: libraryCardId },
      ...(snapshot ? { preSessionSnapshotId: snapshot.snapshotId } : {}),
    });
    revisions.set(saved.characterId, saved.revision);
  };

  const archiveTranscript = async () => {
    if (archiveState === "working") return;
    setArchiveState("working");
    try {
      const seatId = session?.localSeat.seatId ?? room.localSeatId;
      if (!seatId) throw new Error("缺少本地席位");
      const plaqueSeats = settlementSeatsForArchive(world, publicSessionEvents, settlementSessionId);
      const hasSettlement = latestPublicEnding || plaqueSeats.some(({ character }) =>
        readChargenExtension(character)?.settlementHistory?.some(record => record.sessionId === settlementSessionId));
      await archiveLocalRecord({ room, views, seat: {
        seatId, role: session?.localSeat.role ?? room.localRole,
        displayName: session?.localSeat.displayName ?? seats.find(seat => seat.seatId === seatId)?.displayName ?? (sessionCanKeep(session) ? "KP" : "本机席位"),
      }, ...(hasSettlement ? { settlementPlaque: [room.name, world.activeModule?.title ?? room.name, plaqueSeats] } : {}) });
      setArchiveState("saved");
    } catch { setArchiveState("error"); }
  };

  const exportTranscript = async (format: "md" | "html") => {
    if (exportState.status === "working") return;
    setExportState({ status: "working", format });
    try {
      const embeddedAssets = format === "html" ? await prepareTranscriptAssetsV2(views) : undefined;
      const options = {
        roomName: room.name,
        roomId: room.id,
        seatName: session?.localSeat.displayName,
        seatId: room.localSeatId,
        ...(embeddedAssets === undefined ? {} : { embeddedAssets }),
      };
      const content = format === "md"
        ? exportEventsV2ToMarkdown(views, options)
        : exportEventsV2ToHtml(views, options);
      const filename = `${safeName(room.name)}-${new Date().toISOString().slice(0, 10)}.${format}`;
      if (window.__TAURI_INTERNALS__) {
        const path = await save({
          defaultPath: filename,
          filters: [{ name: format.toUpperCase(), extensions: [format] }],
        });
        if (!path) {
          setExportState({ status: "idle" });
          return;
        }
        await writeTextFile(path, content);
        setExportState({ status: "success", message: `已保存${exportFormatLabel(format)}。${offlineMediaExportNote(embeddedAssets)}` });
      } else {
        downloadTextInBrowser(
          filename,
          content,
          format === "html" ? "text/html;charset=utf-8" : "text/markdown;charset=utf-8",
        );
        setExportState({ status: "success", message: `${exportFormatLabel(format)}已开始下载。${offlineMediaExportNote(embeddedAssets)}` });
      }
    } catch (cause) {
      setExportState({
        status: "error",
        format,
        detail: cause instanceof Error ? cause.message : String(cause),
      });
    }
  };

  // 推荐开场只用于预览，KP 确认标题和玩家稿后再公开。
  const quickOpeningScene = (() => {
    if (!activeModulePackage || activeModulePackage.scenes.length === 0) return undefined;
    const guideSceneId = activeModulePackage.keeperGuide?.preparation?.scenes[0]?.sceneId
      ?? activeModulePackage.keeperGuide?.clueTrail.find((step) => step.sceneId)?.sceneId;
    const byGuide = guideSceneId
      ? activeModulePackage.scenes.find((scene) => scene.id === guideSceneId)
      : undefined;
    const chapterSceneId = activeModulePackage.chapters
      .flatMap((chapter) => chapter.sceneIds)
      .find((sceneId) => activeModulePackage.scenes.some((scene) => scene.id === sceneId));
    const byChapter = chapterSceneId
      ? activeModulePackage.scenes.find((scene) => scene.id === chapterSceneId)
      : undefined;
    const scene = byGuide ?? byChapter ?? activeModulePackage.scenes[0];
    return scene && { ...scene, name: publicStageTitle(activeModulePackage, scene.name) };
  })();

  useEffect(() => setOpeningPreview(undefined), [room.id, activeModulePackage?.moduleId, activeModulePackage?.revision]);

  const presentQuickOpening = () => run(async () => {
    if (!sessionCanKeep(session) || !activeModulePackage || !quickOpeningScene || !openingTitle.trim() || !openingPreview?.trim()) return;
    await presentModuleSceneV2(session, activeModulePackage, { ...quickOpeningScene, name: openingTitle.trim() }, openingPreview.trim());
    setOpeningPreview(undefined);
  });

  function openToolAt(id: string) {
    setRoomDialog(undefined);
    setMobileToolsOpen(true);
    requestAnimationFrame(() => {
      const scroll = toolsScrollRef.current;
      const target = document.getElementById(id);
      if (!scroll || !target || !scroll.contains(target)) return;
      scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    });
  }
  const openKeeperSceneWorkbench = () => openToolAt("keeper-scene-workbench");
  const openManualScenePresenter = () => openToolAt("manual-scene-presenter");
  const openSetupManualOpening = () => {
    setupManualOpening.current = true;
    openManualScenePresenter();
  };
  const openQuickOpening = () => {
    if (!quickOpeningScene) return;
    setOpeningTitle(quickOpeningScene.name);
    setOpeningPreview(quickOpeningScene.playerDescription ?? activeModulePackage?.keeperGuide?.preparation?.scenes.find(scene => scene.sceneId === quickOpeningScene.id)?.openingDraft ?? "");
  };

  const openActiveBoard = () => {
    boardHeightBeforeDialog.current = inlineBoardRef.current?.offsetHeight ?? 0;
    setRoomDialog("board");
  };

  const openPlayerCheckAction = () => {
    setMobileToolsOpen(false);
    setRoomDialog("currentCheck");
  };
  const openStoryConsequence = (eventId: string) => {
    focusStoryOnOpen.current = true;
    if (moreToolsRef.current) moreToolsRef.current.open = true;
    if (storyToolsRef.current) storyToolsRef.current.open = true;
    setFocusCause(current => ({ eventId, request: (current?.request ?? 0) + 1 }));
    setMobileToolsOpen(true);
  };

  const boardWorkspace = board && (boardExpanded || roomDialog === "board") && <>
    <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
      <nav aria-label="现场画面" className="flex flex-wrap gap-2">{liveBoards.map((candidate) => <div key={candidate.boardId} className="flex rounded-lg border border-zinc-800 bg-zinc-950"><button type="button" disabled={!sessionCanKeep(session) || readOnly || candidate.boardId === board.boardId} onClick={() => void activateBoard(candidate.boardId)} className="px-3 py-2 text-xs disabled:opacity-50">{candidate.name}</button>{sessionCanKeep(session) && !readOnly && <button type="button" aria-label={`归档画面 ${candidate.name}`} title="归档后不再作为现场画面显示" onClick={() => void archiveBoard(candidate)} className="border-l border-zinc-800 px-2 text-xs text-red-300">归档</button>}</div>)}</nav>
      {sessionCanKeep(session) && !readOnly && <details aria-label="新建现场画面" className="shrink-0 rounded-lg border border-zinc-800 bg-zinc-950/70 p-2 open:w-full open:lg:w-auto">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-1 text-xs font-medium text-zinc-300"><Plus className="h-3.5 w-3.5" />新建另一张画面</summary>
        <form className="mt-3 grid gap-2 border-t border-zinc-800 pt-3 sm:grid-cols-[minmax(11rem,1fr)_auto_auto]" onSubmit={(event) => { event.preventDefault(); void createBoard(); }}>
          <Input aria-label="新画面名称" value={newBoardName} maxLength={120} onChange={(event) => setNewBoardName(event.target.value)} placeholder={`名称（留空为“${defaultBoardName(newBoardKind)}”）`} />
          <select aria-label="画面类型" className="h-10 rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={newBoardKind} onChange={(event) => setNewBoardKind(event.target.value as "scene" | "map")}><option value="scene">氛围场景</option><option value="map">方位地图</option></select>
          <Button type="submit" variant="secondary">创建并切换</Button>
          <p className="text-[10px] leading-4 text-zinc-600 sm:col-span-3">当前画面会保留在列表中，不会被归档。</p>
        </form>
      </details>}
    </div>
    <div className="mb-3 flex flex-col justify-between gap-2 sm:flex-row sm:items-center">
      <p className="text-xs text-zinc-500">需要地图或场景图时，再打开画布。</p>
      {sessionCanKeep(session) && !readOnly && <div className="flex flex-wrap items-start justify-end gap-2">
        {hasManagedAssetStore() && <BoardBackgroundPublisherV2
          key={board.boardId}
          boardName={board.name}
          hasPublishedBackground={Boolean(backgroundAsset)}
          availableAssets={activeModuleImageAssets}
          onPublish={publishBoardBackground}
          onError={setConnectionError}
        />}
        {!board.fogMask && <Button variant="ghost" onClick={() => void enableFog()}>添加迷雾</Button>}
      </div>}
    </div>
    <CollaborativeBoardCanvas
      board={board}
      artifacts={world.artifacts}
      backgroundUrl={backgroundResolution.url}
      backgroundState={backgroundResolution.state === "loading" || backgroundResolution.state === "error" ? backgroundResolution.state : undefined}
      readOnly={commandsDisabled}
      isKeeper={sessionCanKeep(session)}
      canMoveItem={(item) => canSeatMoveBoardItem(world, board, item, session)}
      onSelectItem={(item) => setSelectedBoardItemId(item.itemId)}
      onPreview={(item) => session?.sendPreview({ boardId: board.boardId, itemId: item.itemId, x: item.position.x, y: item.position.y, action: "drag" })}
      onCommitItem={commitItem}
      onCompleteEdge={sessionCanKeep(session) || board.kind === "evidence" ? (from, to) => void completeEdge(from, to) : undefined}
      onCompleteFogRegion={(points) => void completeFog(points)}
      onExternalDrop={sessionCanKeep(session) && activeModulePackage && !readOnly
        ? (payload, point) => void run(() => handleModuleSceneDropV2(session, activeModulePackage, board.boardId, payload, point))
        : undefined}
    />
    {session && <CanvasSceneEntryV2 world={world} session={session} board={board} item={selectedBoardItem} readOnly={commandsDisabled} onError={setConnectionError} />}
    {sessionCanKeep(session) && !readOnly && selectedBoardItem && <div role="toolbar" aria-label={`画面项目操作：${selectedBoardItem.label || "未命名项目"}`} className="mt-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950/90 px-2 py-1.5 text-xs">
      <b className="max-w-40 truncate text-zinc-200">{selectedBoardItem.label || "未命名项目"}</b>
      <Button className="h-7 px-2 text-xs" variant="secondary" onClick={() => commitSelectedBoardItem({ ...selectedBoardItem, scale: clampBoardScale(selectedBoardItem.scale - 0.1) })}>缩小</Button>
      <Button className="h-7 px-2 text-xs" variant="secondary" onClick={() => commitSelectedBoardItem({ ...selectedBoardItem, scale: clampBoardScale(selectedBoardItem.scale + 0.1) })}>放大</Button>
      <Button className="h-7 px-2 text-xs" variant="secondary" onClick={() => commitSelectedBoardItem({ ...selectedBoardItem, rotationDegrees: normalizeRotation(selectedBoardItem.rotationDegrees + 15) })}>旋转</Button>
      <Button className="h-7 px-2 text-xs" variant="secondary" onClick={() => commitSelectedBoardItem({ ...selectedBoardItem, locked: !selectedBoardItem.locked })}>{selectedBoardItem.locked ? "解锁" : "锁定"}</Button>
      <Button className="h-7 px-2 text-xs text-red-300" variant="ghost" onClick={() => void removeBoardItem(selectedBoardItem)}>移除</Button>
      <button type="button" aria-label="取消选择画面项目" className="ml-auto rounded p-1 text-zinc-500 hover:bg-zinc-800" onClick={() => setSelectedBoardItemId(undefined)}><X className="h-3.5 w-3.5" /></button>
    </div>}

  </>;

  const invitationControls = session?.isHost && !readOnly && room.relayUrl !== "local://table" ? (
        <Panel className="grid gap-3 p-4">
          {!sharedRoom && <h2 className="text-sm font-semibold">邀请一位玩家</h2>}
          <div className="flex gap-2"><Input aria-label={sharedRoom ? "要邀请的朋友称呼" : "玩家称呼"} maxLength={80} value={newSeatName} onChange={(event) => setNewSeatName(event.target.value)} placeholder="例如：小林" /><Button disabled={commandsDisabled || !newSeatName.trim()} onClick={() => void issueInvitation()}>{sharedRoom ? "生成专属邀请" : "生成邀请"}</Button></div>
          {roomRelayIsLoopback && <p className="text-[11px] leading-4 text-amber-300">本机中继（{roomRelayHost}）：邀请只在这台电脑上有效，跨设备请换公网中继后重新建房。</p>}
          {latestInvitation && <>
            {latestInvitationMeta && <p className="text-xs font-medium text-brass">「{latestInvitationMeta.displayName}」的专属邀请</p>}
            <p aria-label={sharedRoom ? "朋友邀请内容" : undefined} className="select-all break-all rounded bg-zinc-950 p-2 font-mono text-[10px] leading-4 text-zinc-500">{latestInvitation}</p>
            <Button variant="secondary" onClick={() => void copyLatestInvitation()}>{invitationCopied ? <Check className="mr-2 h-4 w-4" /> : <Copy className="mr-2 h-4 w-4" />}{invitationCopied ? "已复制，请单独发给对方。" : "复制邀请"}</Button>
          </>}
          <p className="text-[11px] leading-4 text-zinc-600">每人使用自己的邀请。复制后请单独发给这位朋友。</p>
          <div className="border-t border-zinc-800 pt-3"><h3 className="mb-2 text-xs font-semibold text-zinc-400">{world.sharedTable ? "朋友在线状态" : "玩家状态"}</h3><div className="grid gap-2 text-sm">{seats.map((seat) => <div key={seat.seatId} className="flex items-center justify-between gap-2"><span className="truncate">{seat.displayName}{world.sharedTable ? world.members.get(seat.seatId)?.gameRole === "keeper" ? "（KP）" : world.members.get(seat.seatId)?.gameRole === "unassigned" ? "（未分工）" : "（调查员）" : isKeeperV2(seat) ? "（KP）" : ""}</span><div className="flex shrink-0 items-center gap-2"><span className="text-xs text-zinc-500">{seat.peerId ? pathLabel(paths[seat.peerId]) : "离线"}</span>{session?.isHost && seat.role === "player" && <><button type="button" aria-label={`为 ${seat.displayName} 换新邀请`} className="text-[11px] text-brass hover:underline" onClick={() => void rotateInvitation(seat.seatId)}>换新邀请</button><button type="button" aria-label={seat.peerId ? `踢出 ${seat.displayName}` : `删除 ${seat.displayName} 的邀请`} className="text-[11px] text-red-400 hover:underline" onClick={() => void revokeSeat(seat)}>{seat.peerId ? "踢出并撤销" : "删除邀请"}</button></>}</div></div>)}</div></div>
        </Panel>
  ) : null;
  const backgroundControl = <Button type="button" variant={publishedBriefing?.text ? "secondary" : "ghost"} className="h-8 gap-1 px-2 text-xs" aria-expanded={backgroundOpen} aria-controls="room-public-background"
    onClick={() => setBackgroundOpen(open => !open)}>
    {publishedBriefing?.text && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-brass" />}📖 本团背景
  </Button>;
  const backgroundPanel = <RoomBackgroundPanel
    key={moduleKey}
    open={backgroundOpen} world={world} session={readOnly ? undefined : session}
    modulePackage={activeModulePackage} disabled={commandsDisabled}
    onOpenCharacters={readOnly ? undefined : () => setActiveView("characters")}
    offerIntroReplacement={offerIntroReplacement}
    onDismissIntroReplacement={() => setOfferIntroReplacement(false)}
  />;
  const openingForm = openingPreview !== undefined && <section aria-label="开场公开预览" className="mt-3 grid gap-3 rounded-xl border border-emerald-900/60 bg-zinc-950 p-4">
    <Input aria-label="开场公开幕名" maxLength={240} value={openingTitle} onChange={event => setOpeningTitle(event.target.value)} />
    <p className="text-xs text-zinc-400">场景名称和下方描述将向全桌公开，请检查两处内容。</p>
    {!openingPreview.trim() && <p className="text-xs text-amber-200">这份资料还没有玩家开场文案。先写下眼前情境，或在备团中补全；不会用主持摘要代替。</p>}
    <Textarea aria-label="开场公开正文" maxLength={8_000} value={openingPreview} onChange={event => setOpeningPreview(event.target.value)} />
    <div className="flex flex-wrap gap-2"><Button disabled={commandsDisabled || !openingTitle.trim() || !openingPreview.trim()} onClick={() => void presentQuickOpening()}>确认开场，向所有玩家呈现</Button><Button variant="ghost" onClick={() => setOpeningPreview(undefined)}>收起预览</Button></div>
  </section>;
  const setupOpening = sessionCanKeep(session) ? <>
    <div className="flex flex-wrap items-center justify-end gap-2">
      {activeModulePackage && <Button type="button" variant="secondary" disabled={commandsDisabled} onClick={openKeeperSceneWorkbench}>{quickOpeningScene ? "选择开场场景" : "打开沙盒导演台"}</Button>}
      <Button type="button" disabled={commandsDisabled} onClick={quickOpeningScene ? openQuickOpening : openSetupManualOpening}>{quickOpeningScene ? "预览推荐开场" : "手写开场"}</Button>
      {quickOpeningScene && <Button type="button" variant="ghost" disabled={commandsDisabled} onClick={openSetupManualOpening}>手写开场</Button>}
    </div>
    {openingForm}
    {activeModuleHasNoScenes && <Button variant="ghost" onClick={openPreparation}>去备团页补充场景</Button>}
  </> : <p className="text-right text-xs text-zinc-400">等待 KP 呈现开场</p>;
  const roomMenuItem = "flex items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-zinc-300 hover:bg-zinc-800 focus-visible:outline-brass";
  return (
    <div style={{ "--room-tools-width": `${toolsWidth}px` } as CSSProperties} className="relative grid h-full min-h-0 grid-cols-1 grid-rows-1">
      {activeKeeperModule && keeperSourceReader.drawer}
      {!readOnly && <StageTransition key={room.id} stageId={activeScene?.entityId} name={activeSceneLabel} />}
      <section aria-hidden={mobileToolsOpen ? true : undefined} className="flex min-h-0 flex-col lg:border-r lg:border-zinc-800">
        {roomDialog === "settlement" && session && <SessionSettlementModal
          key={settlementSessionId} session={session} world={world} sessionId={settlementSessionId} settlementId={settlementId}
          roomTitle={room.name}
          formerParticipantIds={settlementSeatsForArchive(world, publicSessionEvents, settlementSessionId).map(({ character }) => character.id)}
          module={world.activeModule && {
            ...world.activeModule,
            sourceTier: settlementOrigin.success ? settlementOrigin.data : undefined,
          }}
          publicEnding={settlementEnding?.action.text ?? ""} publicFacts={publicSettlementFacts}
          sanRewardFormula={sessionCanKeep(session) ? moduleEndingSanRewardFormula(activeModulePackage, settlementEnding?.action.title) : undefined}
          disabled={commandsDisabled} onClose={closeSettlement} executeTitleAssist={characterAi?.assist}
          onArchiveOwn={saveOwnSettlement}
          onCollectTeammate={async snapshot => {
            const saved = await saveTeammateCommemorativeSnapshot(snapshot, await getRepository(),
              { roomId: room.id, sessionId: settlementSessionId });
            setCommemorativeCopies(current => [saved, ...current.filter(item => item.id !== saved.id)]);
          }}
          onCloneFresh={async character => {
            const repository = await getRepository();
            const now = new Date().toISOString();
            await repository.savePersonalCharacterV2({ characterId: character.id, revision: 1,
              character: { ...character, ownerPeerId: session.localSeat.seatId, playerName: session.localSeat.displayName },
              privateNotes: "", createdAt: now, updatedAt: now });
          }}
        />}
        {roomDialog === "board" && board && <RoomTaskDialog title={board.name} wide onClose={() => setRoomDialog(undefined)}>{boardWorkspace}</RoomTaskDialog>}
        {sharedRoom && session?.isHost && roomDialog === "invite" && <RoomTaskDialog title="邀请朋友" onClose={() => setRoomDialog(undefined)}>{networkControls ?? invitationControls}</RoomTaskDialog>}
        {sharedRoom && session && (session.isHost || sessionCanKeep(session)) && roomDialog === "module" && <RoomTaskDialog title="本桌模组" onClose={() => setRoomDialog(undefined)}><TableModulePicker session={session} world={world} disabled={commandsDisabled} onApplied={() => setRoomDialog(undefined)}/></RoomTaskDialog>}
        {aiControls && roomDialog === "ai" && <RoomTaskDialog title="AI 席位设置" onClose={() => setRoomDialog(undefined)}>{aiControls}</RoomTaskDialog>}
        {sharedRoom && session && (session.isHost || sessionCanKeep(session)) && roomDialog === "parties" && <RoomTaskDialog title="分头调查" onClose={() => setRoomDialog(undefined)}><InvestigationPartiesV2 session={session} world={world} disabled={commandsDisabled}/></RoomTaskDialog>}
        {!readOnly && session && roomDialog === "currentCheck" && <RoomTaskDialog title="当前行动" onClose={() => setRoomDialog(undefined)}>
          <CheckNegotiationV2 world={world} eventViews={views} modulePackage={activeModulePackage} session={session} readOnly={readOnly} waitingForKeeperOutcome={playerWaitingForKeeperOutcome} onError={setConnectionError}/>
          {keeperNeedsToDescribeOutcome && unresolvedCheckRolls.map((roll) => {
            const requestId = roll.payload.checkRequestId!;
            const request = world.checkRequests.get(requestId);
            if (!request) return null;
            const succeeded = roll.payload.result.kind === "percentile" ? roll.payload.result.check?.success : undefined;
            const wasPushed = request.pushOfRequestId !== undefined;
            const draftText = checkOutcomeDrafts[requestId] ?? "";
            const publishOutcome = (text: string) => run(async () => {
              if (!sessionCanKeep(session)) return;
              await session.submitConfirmed({
                type: "check.outcome.described",
                audience: request.audience,
                payload: { requestId, text },
              });
              setCheckOutcomeDrafts((current) => {
                const { [requestId]: _published, ...rest } = current;
                return rest;
              });
            });
            return <section key={requestId} aria-label={`KP 下一步：${request.characterName}`} className="mx-auto mb-5 max-w-4xl rounded-xl border border-emerald-800/50 bg-emerald-950/15 p-4">
              <h2 className="text-sm font-semibold text-emerald-100">{succeeded
                ? `描述 ${request.characterName} 这次成功带来的变化`
                : wasPushed
                  ? `${request.characterName} 强推失败，之前说好的代价是什么？`
                  : `说明 ${request.characterName} 这次失败目前如何表现`}</h2>
              <p className="mt-1 text-xs leading-5 text-zinc-400">{succeeded
                ? "说明行动取得了什么成果、现场有何变化。"
                : wasPushed
                  ? "按之前约定的代价，描述这次失败带来的变化。"
                  : "先说明为什么失败。玩家想强推时，需要换一种做法。"}</p>
              <p className="mt-2 rounded-lg bg-black/20 px-3 py-2 text-xs leading-5 text-zinc-300"><b>{request.characterName}</b> {request.goal && request.approach ? `想要“${request.goal}”，做法是“${request.approach}”。` : request.goal ?? request.approach ?? request.reason}</p>
              <Textarea className="mt-3" aria-label={`检定叙述结果：${request.characterName}`} aria-required="true" maxLength={4_000} value={draftText} onChange={(event) => setCheckOutcomeDrafts((current) => ({ ...current, [requestId]: event.target.value }))} placeholder={succeeded ? "例如：夹层发出轻响，一封折叠的信落进你手中。" : wasPushed ? "写下此前声明的严重代价，以及故事如何继续。" : "例如：锁芯没有转动，里面却传来一声金属碰撞；你可以换一种做法再试。"} />
              <div className="mt-3 flex flex-wrap gap-2">
                <Button disabled={commandsDisabled || !draftText.trim()} onClick={() => void publishOutcome(draftText.trim())}>发送检定结果</Button>
                <Button variant="secondary" disabled={commandsDisabled} onClick={() => void publishOutcome("（KP 已说明本次检定的结果。）")}>结果已说明</Button>
                {activeModulePackage && <Button variant="ghost" onClick={openKeeperSceneWorkbench}>查看关联线索</Button>}
              </div>
            </section>;
          })}
          {keeperNeedsToDecideClue && latestCheckOutcomeEvent && <section aria-label="KP 下一步" className="mx-auto mb-5 max-w-4xl rounded-xl border border-emerald-800/50 bg-emerald-950/15 p-4">
            <h2 className="text-sm font-semibold text-emerald-100">这次行动带来了线索吗？</h2>
            <p className="mt-1 text-xs leading-5 text-zinc-400">有新发现时，可以把线索加入调查案卷。</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button onClick={() => {
                if (activeModulePackage) openKeeperSceneWorkbench();
                else { setRoomDialog(undefined); setActiveRoomTab("clues"); }
              }}>{activeModulePackage ? "查看关联线索" : "写一条公开线索"}</Button>
              <Button variant="secondary" onClick={() => setDismissedCluePromptForEventId(latestCheckOutcomeEvent.eventId)}>这次没有线索，继续</Button>
            </div>
          </section>}

        </RoomTaskDialog>}
        {!readOnly && sessionCanKeep(session) && roomDialog === "directCheck" && <RoomTaskDialog title="KP 直接发起检定" onClose={() => setRoomDialog(undefined)}>
          <DirectCheckComposer presentation="embedded" session={session} world={world} preset={directCheckPreset} disabled={commandsDisabled} onError={setConnectionError} onSent={() => setRoomDialog(undefined)}/>
        </RoomTaskDialog>}
        <header className="sticky top-0 z-30 flex shrink-0 items-center justify-between gap-3 border-b border-zinc-800 bg-zinc-950 px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${sessionCanKeep(session) ? "bg-brass/15 text-brass" : "bg-sky-950 text-sky-300"}`}>{sessionCanKeep(session) ? "KP" : session?.gameRole === "unassigned" ? "未分工" : "调查员"}</span>
              <h1 className="truncate font-serif text-xl text-ink">{room.name}</h1>
              {!readOnly && world.activeModule && sessionCanUseHumanKeeperWorkbench(session, world) &&
                <Button type="button" variant="ghost" className="h-7 shrink-0 px-2 text-xs" onClick={openPreparation}>查看备团资料</Button>}
            </div>
            <p className="mt-1 text-xs text-zinc-500">{readOnly
              ? "正在查看本机保存的记录"
              : world.sharedTable && session?.isHost && room.relayUrl === "local://table"
                ? "本机开桌 · 启用联机后可邀请朋友"
                : session?.isHost || authenticationState === "authenticated"
                ? world.sharedTable ? `${seats.filter(({ peerId }) => peerId).length} 位真人在线` : sessionCanKeep(session) ? `${playerSeats.filter(({ peerId }) => peerId).length} 位调查员在线` : "已进入调查"
                : authenticationState === "failed"
                    ? "邀请验证失败，请让房主重新邀请你。"
                    : "正在确认你的邀请…"}</p>
            {activeScene && <p aria-label="当前场景状态" data-scene-instance-id={activeScene.entityId}
              title={activeSceneLabel} className="mt-1 w-fit max-w-full truncate rounded-full border border-brass/30 bg-brass/10 px-2 py-0.5 text-[11px] text-brass">当前场景：<b>{activeSceneLabel}</b></p>}
            {!readOnly && session && <RoomModuleUpgradeBanner session={session} disabled={commandsDisabled} />}
          </div>
          <div className="flex shrink-0 items-center gap-1">
          {!readOnly && session && <LiveRoomConnectionDetails
            session={session}
            room={room}
            seats={seats}
            paths={paths}
            relayConnected={relayConnected}
            relayIngress={relayIngress}
          />}
          <button type="button" aria-label={sessionCanKeep(session) ? "打开 KP 导演台" : "打开调查员工具"} onClick={() => setMobileToolsOpen(true)} className="grid h-9 w-9 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-ink"><Wrench className="h-4 w-4" /></button>
          <details ref={roomMenuRef} className="relative" onKeyDown={event => {
            if (event.key === "Escape") { event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus(); }
          }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false; }}>
            <summary aria-label="房间菜单" className="grid h-9 w-9 cursor-pointer list-none place-items-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-ink"><MoreHorizontal className="h-5 w-5" /></summary>
            <div className="absolute right-0 z-30 mt-2 grid w-52 gap-1 rounded-xl border border-zinc-800 bg-zinc-950 p-2 shadow-2xl">
              {sharedRoom && <>
                {session?.isHost && <button className={roomMenuItem} onClick={() => openRoomTask("invite")}><UsersRound size={16}/>邀请朋友</button>}
                {(session?.isHost || sessionCanKeep(session)) && <button className={roomMenuItem} onClick={() => openRoomTask("module")}><FolderKanban size={16}/>本桌模组</button>}
                <button className={roomMenuItem} onClick={() => openRoomTask("rollSettings")}><Dices size={16}/>检定演出设置</button>
                {(session?.isHost || sessionCanKeep(session)) && <button className={roomMenuItem} onClick={() => openRoomTask("parties")}><Map size={16}/>分头调查</button>}
                <hr className="border-zinc-800"/>
              </>}
              {aiControls && <button className={roomMenuItem} onClick={() => openRoomTask("ai")}><Sparkles size={16}/>AI 席位设置</button>}
              {canOpenSettlement && <button type="button" className={roomMenuItem} onClick={() => openSettlement()}>🏅 结团清算</button>}
              <button type="button" disabled={exportState.status === "working"} onClick={() => void exportTranscript("md")} className="flex items-center rounded-lg px-3 py-2 text-left text-sm text-zinc-300 hover:bg-zinc-800 disabled:cursor-wait disabled:opacity-60"><Download className="mr-2 h-4 w-4" />{exportState.status === "working" && exportState.format === "md" ? "正在准备…" : "导出文字记录"}</button>
              <button type="button" disabled={exportState.status === "working"} onClick={() => void exportTranscript("html")} className="flex items-center rounded-lg px-3 py-2 text-left text-sm text-zinc-300 hover:bg-zinc-800 disabled:cursor-wait disabled:opacity-60"><Download className="mr-2 h-4 w-4" />{exportState.status === "working" && exportState.format === "html" ? "正在准备…" : "导出网页记录"}</button>
              <button type="button" onClick={onLeave} className="flex items-center rounded-lg px-3 py-2 text-left text-sm text-red-300 hover:bg-red-950/40"><LogOut className="mr-2 h-4 w-4" />返回开始页</button>
            </div>
          </details>
          </div>
        </header>
        {sharedRoom && session ? <>
          <PreGameSetupTable session={session} activeModule={world.activeModule} activePlay={playStarted}
            expanded={setupExpanded} onToggle={() => setSetupExpanded(expanded => !expanded)}
            onPickModule={() => openRoomTask("module")} disabled={commandsDisabled}
            opening={setupOpening} backgroundControl={backgroundControl} background={backgroundPanel}
            notice={showAllAiGentleBanner ? <p role="status" aria-live="polite" data-testid="all-ai-gentle-banner" className="shrink-0 border-b border-amber-800/40 bg-amber-950/20 px-3 py-2 text-xs leading-5 text-amber-100/80 sm:px-5">
              {hasHumanKeeper ? ALL_AI_GENTLE_BANNER_MESSAGES.withHumanKeeper : ALL_AI_GENTLE_BANNER_MESSAGES.withoutHumanKeeper}
            </p> : undefined}
            seats={<SharedTableSeatsV2 session={session} world={world} participants={seats} resolveAsset={resolveAsset} disabled={commandsDisabled}
              setup={preGame} allowInvitations={room.relayUrl !== "local://table"} moduleItems={moduleInventoryItems}
              latestSeatInvitation={session.isHost && latestInvitation && latestInvitationMeta ? { ...latestInvitationMeta, code: latestInvitation } : undefined}
              onSeatInvitationIssued={({ code, ...meta }) => {
                setLatestInvitation(code);
                setLatestInvitationMeta(meta);
                setInvitationCopied(false);
              }}
              onSeatInvitationRevoked={clearRoomInvitation}
              onJumpToCheck={jumpToCheck} onInventoryDropError={setConnectionError}
              onOpenWorkbench={tableSeatId => setWorkbench({ tableSeatId, open: true })}
              onShowCharacterLocation={characterId => {
                setFocusCharacterRequest(previous => ({ characterId, nonce: Math.max(Date.now(), (previous?.nonce ?? 0) + 1) }));
                setActiveRoomTab("canvas");
              }} />}
          />
          {canUseWorkbench && workbench && <>
            {!workbench.open && <Button type="button" variant="secondary" className="mx-3 my-1 h-8 w-fit rounded-full text-xs" onClick={() => setWorkbench({ ...workbench, open: true })}>🎲 车卡台已暂收起 · 继续车卡</Button>}
            <RoomCharacterWorkbench open={workbench.open} roomSession={session} tableSeatId={workbench.tableSeatId}
              onZoomOut={() => setWorkbench(current => current ? { ...current, open: false } : current)}
              onCompleted={() => setWorkbench(undefined)} />
          </>}
        </> :
        world.sharedTable ? <SharedTableSeatsReadOnlyV2 world={world} participants={seats} resolveAsset={resolveAsset} localSeatId={session?.localSeat.seatId}/> :
        <div aria-label="在桌调查员" className="flex shrink-0 justify-center gap-2 overflow-x-auto border-b border-zinc-800 px-3 py-2">
          {[...world.tableSeats.values()].map(seat => {
            const character = seat.characterId ? world.latestCharacters.get(seat.characterId) : undefined;
            return <div key={seat.tableSeatId} className="flex shrink-0 items-center gap-2 rounded-lg border border-zinc-700 bg-panel px-3 py-1.5 text-sm text-ink">
              <UserRound className="h-4 w-4 text-brass"/>
              {character?.name ?? seats.find(s => s.seatId === seat.occupantSeatId)?.displayName ?? seat.name}
              {character && <TitleBadgesBar character={character} equippedOnly editable={false}/>}
            </div>;
          })}
          {!world.tableSeats.size && playerSeats.map(seat=><span key={seat.seatId} className="rounded-lg border border-zinc-700 px-3 py-1 text-sm">{seat.displayName}</span>)}
        </div>}
        <nav aria-label="现场视图" className="flex shrink-0 overflow-x-auto whitespace-nowrap border-b border-zinc-800 bg-zinc-950/40 px-1 sm:px-5">
          {([
            ["scene", "现场", Clapperboard, roomActionCount],
            ...(sharedRoom ? [["canvas", "画布", Map, 0] as const] : []),
            ["clues", "调查案卷", FolderKanban, unseenPublicMaterialCount],
            ["record", "记录", FileText, 0],
          ] as const).map(([id, label, Icon, count]) => <button key={id} type="button" aria-label={label} aria-current={activeRoomTab === id ? "page" : undefined} onClick={() => setActiveRoomTab(id)} className={`flex h-11 items-center gap-2 border-b-2 px-3 text-sm transition ${activeRoomTab === id ? "border-brass text-brass" : "border-transparent text-zinc-500 hover:text-zinc-200"}`}><Icon className="h-4 w-4" />{label}{count > 0 && <span aria-hidden="true" className="min-w-5 rounded-full bg-brass/15 px-1.5 py-0.5 text-center text-[10px] text-brass">{count}</span>}</button>)}
        </nav>
        {!readOnly && sessionCanKeep(session) && pendingModuleSceneEntries.length > 0 && <section role="status" aria-label="地图移动等待 KP 回应" className="flex flex-col gap-3 border-b border-amber-800/60 bg-amber-950/20 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-amber-100">有 {pendingModuleSceneEntries.length} 处地图移动需要你回应</p>
            <p className="mt-1 truncate text-xs text-zinc-400">{pendingModuleSceneEntries.map(({ entry }) => `${entry.characters.map(({ entity }) => entity.name).join("、")} → ${entry.scene.name}`).join("；")}</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            {board && <Button className="h-8 px-3 text-xs" variant="secondary" onClick={openActiveBoard}><Map className="mr-2 h-3.5 w-3.5" />打开地图</Button>}
            <Button className="h-8 px-3 text-xs" onClick={openKeeperSceneWorkbench}><Clapperboard className="mr-2 h-3.5 w-3.5" />准备呈现场景</Button>
          </div>
        </section>}
        {!readOnly && session && !sessionCanKeep(session) && (primaryOwnReadyCheck && primaryOwnReadyRequest || playerClosureHandoff) && <PlayerCheckHandoffBanner
          readyAuthorization={primaryOwnReadyCheck}
          readyRequest={primaryOwnReadyRequest}
          closure={playerClosureHandoff}
          onOpenAction={openPlayerCheckAction}
          onAcknowledgeClosure={(eventId) => setAcknowledgedPlayerClosureEventId(eventId)}
        />}
        {connectionError && <RoomErrorNoticeV2 error={connectionError} onDismiss={() => setConnectionError(undefined)} />}
        {exportState.status === "success" && <div role="status" className="flex items-center justify-between gap-3 border-b border-emerald-900 bg-emerald-950/25 px-5 py-2 text-xs text-emerald-200"><span>{exportState.message}</span><button type="button" className="rounded p-1 hover:bg-emerald-900/40" aria-label="关闭导出提示" onClick={() => setExportState({ status: "idle" })}><X className="h-3.5 w-3.5" /></button></div>}
        {exportState.status === "error" && <div role="alert" className="border-b border-red-900 bg-red-950/25 px-5 py-3 text-xs text-red-200"><div className="flex flex-wrap items-center justify-between gap-3"><div><b>导出没有完成，记录仍安全保存在本机。</b><p className="mt-1 text-red-200/80">请重试，或改用另一种格式。</p></div><Button variant="secondary" className="h-8 px-3 text-xs" onClick={() => void exportTranscript(exportState.format)}>重试导出</Button></div><details className="mt-2 text-red-200/70"><summary className="cursor-pointer">查看失败原因</summary><p className="mt-1 break-words">{exportState.detail}</p></details></div>}

        {session && !readOnly && <div className="mx-auto w-full max-w-4xl shrink-0 px-3 sm:px-5"><TableCheckOverlay world={world} views={views} resolveAsset={resolveAsset} effectPlugin={checkEffectPlugin ?? registeredCheckEffectPlugin} settingsOpen={roomDialog === "rollSettings"} onCloseSettings={sharedRoom ? () => setRoomDialog(undefined) : undefined}/></div>}
        {activeRoomTab === "scene" && !preGame && <section aria-label="当前情境" className="sticky top-0 z-20 flex max-h-[65%] shrink-0 flex-col border-b border-brass/30 bg-zinc-950">
          <div className="mx-auto flex w-full max-w-6xl shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 sm:px-5">
            <div className="min-w-0 flex-1 basis-40">
              <p className="flex min-w-0 items-center gap-2 text-xs font-semibold text-brass">
                <span aria-hidden="true">🎬</span>
                <span className="shrink-0">当前情境{sceneDockMode === "compact" ? "：" : ""}</span>
                {sceneDockMode === "compact" && <span className="truncate text-sm text-ink">{activeScene?.name ?? "尚未开场"}</span>}
              </p>
              {sceneDockMode === "compact" && activeScene && <p className="mt-0.5 flex min-w-0 gap-2 text-xs text-zinc-400">
                <span className="shrink-0">地点 {activeSceneLocations.length} · 人物 {activeSceneNpcs.length}</span>
                {activeScene.description && <span className="truncate">{activeScene.description}</span>}
              </p>}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1">
              <Button type="button" variant="ghost" className="h-8 px-2 text-xs" aria-expanded={sceneDockMode !== "compact"} aria-controls="room-scene-details"
                onClick={() => setSceneDockMode(sceneDockMode === "compact" ? "expanded" : "compact")}>{sceneDockMode === "compact" ? "展开详情" : "收起"}</Button>
              <Button type="button" variant="ghost" className="h-8 px-2 text-xs" aria-controls="room-scene-details"
                onClick={() => setSceneDockMode(sceneDockMode === "large" ? "expanded" : "large")}>{sceneDockMode === "large" ? "缩小" : "放大"}</Button>
              {originalPdf && activeModulePackage && <Button type="button" variant="ghost" className="h-8 px-2 text-xs text-brass"
                onClick={() => openSource({ sourceId: activeModulePackage.sourceDocuments[0]?.id ?? activeModulePackage.moduleId, start: 0, end: 0 })}>原版 PDF 伴读</Button>}
              {backgroundControl}
            </div>
          </div>
          {broadcast && <div key={broadcast} role="status" className="border-y border-brass/40 bg-brass/15 px-4 py-2 text-sm text-brass motion-safe:animate-[pulse_1s_ease-in-out_2]">
            ✦ 场景状态变化 · {activeSceneLabel}
          </div>}
          {!!activeSceneNpcs.length && <div className="mx-auto w-full max-w-6xl overflow-y-auto px-3 pb-2 sm:px-5">
            <div className="flex gap-1.5 overflow-x-auto" aria-label="在场人物">
              {activeSceneNpcs.map(npc => <button key={npc.entityId} type="button" aria-expanded={npc.entityId === bio}
                onClick={() => setBio(bio === npc.entityId ? undefined : npc.entityId)}
                className="flex max-w-full shrink-0 items-center gap-2 rounded-full border border-emerald-800/60 bg-emerald-950/40 px-3 py-1 text-xs text-emerald-100 hover:border-emerald-400 aria-expanded:border-brass">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" /><span className="truncate">{npc.name}</span>
              </button>)}
            </div>
            {selectedNpc && <ModuleRichText className="mt-2 max-h-32 overflow-y-auto rounded-lg bg-zinc-900 p-3 text-xs text-zinc-200"
              text={selectedNpc.description || "尚无公开介绍"} />}
          </div>}
          {backgroundPanel}
          <div id="room-scene-details" key={activeScene?.entityId} hidden={sceneDockMode === "compact"}
            className={`min-h-0 resize-y overflow-y-auto overscroll-contain border-t border-zinc-800 bg-gradient-to-br from-brass/10 to-zinc-950 ${sceneDockMode === "large" ? "max-h-[65vh]" : "max-h-[38vh]"}`}>
            {sceneDockMode !== "compact" && <div className="mx-auto max-w-6xl">
                {activeScene ? <div className="p-5 sm:p-7"><div className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[.2em] text-brass"><Clapperboard className="h-4 w-4" />当前情境</div><h2 className="mt-3 font-serif text-3xl text-ink">{activeScene.name}</h2>{activeScene.description ? <ModuleRichText className="mt-3 max-w-3xl text-sm leading-7 text-zinc-300" text={activeScene.description} /> : <p className="mt-3 text-sm text-zinc-500">KP 已推进到这里，正在描述现场。</p>}{activeScenePresentations.length > 0 && <div className="mt-5 grid gap-3 border-t border-white/10 pt-4 md:grid-cols-2">{activeSceneLocations.length > 0 && <section aria-label="当前情境中的地点"><h3 className="flex items-center gap-2 text-xs font-semibold text-zinc-400"><Map className="h-3.5 w-3.5 text-brass" />眼前的地点</h3><div className="mt-2 grid gap-2">{activeSceneLocations.map((entity) => <article key={entity.entityId} className="rounded-lg bg-black/20 p-3"><b className="text-sm text-zinc-100">{entity.name}</b>{entity.description && <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-zinc-400">{entity.description}</p>}<VisibleEntityArtifactMediaV2 entity={entity} artifacts={world.artifacts} resolveAsset={resolveAsset} /></article>)}</div></section>}{activeSceneNpcs.length > 0 && <section aria-label="当前情境中的人物"><h3 className="flex items-center gap-2 text-xs font-semibold text-zinc-400"><UserRound className="h-3.5 w-3.5 text-brass" />已经登场</h3><div className="mt-2 grid gap-2">{activeSceneNpcs.map((entity) => <SceneNpcCard key={entity.entityId} entity={entity} artifacts={world.artifacts} resolveAsset={resolveAsset} isHost={sessionCanKeep(session) === true} readOnly={readOnly} speaking={speakAsEntityId === entity.entityId} drafting={npcDraftBusyEntityId === entity.entityId} onSpeakAs={() => beginSpeakAsNpc(entity)} onDraftReply={() => requestNpcDraft(entity)} onStopDraft={cancelNpcDraft} />)}</div></section>}</div>}</div> : <div className="p-5 sm:p-7">
                  {readOnly ? <>
                    <h2 className="mt-2 font-serif text-2xl text-zinc-300">记录中没有公开开场</h2>
                    <p className="mt-2 text-sm leading-6 text-zinc-500">这份本地记录仍可查看和导出，但不能在只读房间中补写情境。</p>
                  </> : sessionCanKeep(session) ? world.activeModule ? <>
                    <h2 className="mt-2 font-serif text-2xl text-zinc-300">{activeModulePackage ? activeModuleHasScenes ? "为调查员呈现第一幕" : "这个模组还没有可用场景" : activeModuleLoadError ? "模组开场暂时不可用" : "正在准备模组开场"}</h2>
                    <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-500">{activeModulePackage
                      ? activeModuleHasScenes
                        ? "从本机模组中选择场景，再单独写下玩家此刻能感知到的开场。场景摘要和主持人笔记只留在你的导演台。"
                        : "这份模组还没有场景。可以手写开场，或回到备团页补充。"
                      : activeModuleLoadError
                        ? "本机模组资料暂时不可用。你可以先用不引用模组私密内容的临时开场继续跑团，之后再恢复备团资料。"
                        : `正在读取《${world.activeModule.title}》的本地备团资料。`}</p>
                    <div className="mt-4 flex flex-wrap gap-2">
                      {activeModuleHasScenes && quickOpeningScene && <Button onClick={openQuickOpening}><Play className="mr-2 h-4 w-4" />预览推荐开场 · {quickOpeningScene.name}</Button>}
                      {activeModuleHasScenes && <Button variant="secondary" onClick={openKeeperSceneWorkbench}><Clapperboard className="mr-2 h-4 w-4" />选择开场场景</Button>}
                      {activeModuleLoadError && <Button onClick={openManualScenePresenter}><Clapperboard className="mr-2 h-4 w-4" />先用临时开场继续</Button>}
                      {activeModuleLoadError && <Button variant="secondary" onClick={openPreparation}><FolderKanban className="mr-2 h-4 w-4" />去 KP 备团</Button>}
                    </div>
                    {openingForm}
                  </> : <>
                    <h2 className="mt-2 font-serif text-2xl text-zinc-300">先呈现第一幕</h2>
                    <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-500">没有模组也能直接开场。写下调查员此刻能感受到的内容，或先去备团，再选择模组中的场景。</p>
                    <div className="mt-4 flex flex-wrap gap-2">
                      <Button onClick={openManualScenePresenter}><Clapperboard className="mr-2 h-4 w-4" />临时开场（不使用模组）</Button>
                      <Button variant="secondary" onClick={openPreparation}><FolderKanban className="mr-2 h-4 w-4" />去 KP 备团</Button>
                    </div>
                  </> : <>
                    <h2 className="mt-2 font-serif text-2xl text-zinc-300">等待 KP 呈现开场</h2>
                    <p className="mt-2 text-sm leading-6 text-zinc-500">你仍然可以在下方聊天，角色和案卷也随时可用。</p>
                  </>}
                </div>}
                {!readOnly && sessionCanKeep(session) && activeModuleHasNoScenes && <ZeroSceneModuleRecoveryV2
                  moduleTitle={world.activeModule?.title ?? activeModulePackage?.metadata.title ?? "当前模组"}
                  onManual={openManualScenePresenter}
                  onRepair={openPreparation}
                />}
            </div>}
          </div>
        </section>}
        {session && !readOnly && <div className="relative z-30 h-0 shrink-0">
        <TableCheckFloatingDice session={session} world={world} views={views} onReference={attachMessageReference} disabled={commandsDisabled} onOpenChecks={()=>setOpenCheckQueue(open=>!open)} onReturnToChat={jumpToCheck} onError={setConnectionError}/>
        </div>}
        <div key={activeRoomTab} ref={historyScroll} onScroll={trackScroll} onLoadCapture={followLoadedMedia}
          aria-label={activeRoomTab === "scene" ? "现场聊天记录" : undefined}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 sm:p-5">
          {!sharedRoom && !readOnly && session && <TableSeatingV2 session={session} world={world} participants={seats} resolveAsset={resolveAsset} disabled={commandsDisabled} requestCharacterDraft={requestCharacterDraft} aiDraftStage={aiDraftStage} />}
          {sessionCanKeep(session) && activeRoomTab !== "scene" && unresolvedCheckRolls.length > 0 && <section aria-label="待叙述检定提醒" className="mx-auto mb-4 max-w-4xl rounded-xl border border-amber-800/60 bg-amber-950/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs leading-5 text-amber-200">有 {unresolvedCheckRolls.length} 次检定还没说明结果。若玩家想强推，请先交代失败的后果。</p>
              <Button variant="secondary" onClick={openPlayerCheckAction}>说明检定结果</Button>
            </div>
          </section>}
          {activeRoomTab === "scene" && <>
          <details className={sharedRoom ? "mx-auto mb-2 max-w-4xl" : "mx-auto mb-3 max-w-4xl rounded-xl border border-zinc-800 px-3 py-2"}>
          <summary className="w-fit cursor-pointer py-1 text-sm text-zinc-400">{sharedRoom ? "场景详情" : "场景、座位与房间管理"}</summary>
          <section aria-label="可选现场画面" className="mx-auto mt-6 max-w-6xl scroll-mt-4 rounded-xl border border-zinc-800 bg-zinc-950/40 p-4">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
              <div className="min-w-0">
                <p className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-[.18em] text-zinc-600"><Map className="h-3.5 w-3.5" />可选视觉辅助</p>
                <h2 className="mt-1 truncate font-serif text-lg text-zinc-200">{board?.name ?? "本场暂不使用画面"}</h2>
                <p className="mt-1 text-xs leading-5 text-zinc-500">{board ? `${board.items.length} 个项目 · 需要辨认方位或移动棋子时再展开` : "没有地图也可以继续调查。"}</p>
              </div>
              {board ? <Button
                type="button"
                variant="secondary"
                aria-expanded={boardExpanded}
                aria-controls="active-board-view"
                onClick={() => setBoardExpanded((expanded) => !expanded)}
              >{boardExpanded ? `收起画面：${board.name}` : `展开画面：${board.name}`}</Button> : null}
            </div>
            {board && boardExpanded && <div id="active-board-view" ref={inlineBoardRef} className="mt-4 border-t border-zinc-800 pt-4"
              style={roomDialog === "board" ? { height: boardHeightBeforeDialog.current } : undefined}>
              {roomDialog !== "board" && boardWorkspace}
            </div>}
          </section>

          {showFirstInvitationCard && <section aria-label="发送第一份玩家邀请" className="mx-auto mb-5 max-w-4xl rounded-2xl border border-brass/40 bg-gradient-to-br from-brass/15 via-amber-950/10 to-zinc-950 p-5 sm:p-6">
            <h2 className="mt-2 font-serif text-2xl text-ink">{latestInvitation ? "把这份专属邀请发给玩家" : "邀请朋友（可选）"}</h2>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-400">{latestInvitation
              ? "邀请已经生成。复制前它会一直留在这里；把完整内容发给刚才填写的玩家，对方粘贴后即可加入。"
              : "先输入这位朋友的称呼。每个人会得到一份只属于自己的邀请，对方只需完整粘贴，不必理解其中的连接信息。"}</p>
            {roomRelayIsLoopback && <p role="alert" className="mt-3 max-w-2xl rounded-lg border border-amber-800/60 bg-amber-950/20 p-3 text-xs leading-5 text-amber-200">这个房间建在你本机的中继（{roomRelayHost}）上，只有同一台电脑能加入。要邀请别的设备或朋友，请先到 设置 把中继地址换成公网地址，再新建一个房间。</p>}
            {!latestInvitation ? <div className="mt-4 flex flex-col gap-2 sm:flex-row">
              <Input aria-label="第一位玩家称呼" maxLength={80} value={newSeatName} onChange={(event) => setNewSeatName(event.target.value)} placeholder="例如：小林" />
              <Button className="sm:shrink-0" disabled={commandsDisabled || !newSeatName.trim()} onClick={() => void issueInvitation()}><UsersRound className="mr-2 h-4 w-4" />生成专属邀请</Button>
            </div> : <div className="mt-4 grid gap-3">
              <p aria-label="第一份玩家邀请内容" className="select-all break-all rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-[10px] leading-5 text-zinc-500">{latestInvitation}</p>
              <Button onClick={() => void copyLatestInvitation()}><Copy className="mr-2 h-4 w-4" />复制邀请</Button>
            </div>}
          </section>}
          {!readOnly && session && !sessionCanKeep(session) && !world.tableSeats?.size && ownRoomCharacters.length === 0 && <section aria-label="下一步" className="mx-auto mb-5 max-w-4xl rounded-xl border border-amber-800/50 bg-amber-950/15 p-4">
            <h2 className="text-sm font-semibold text-amber-100">先带入你的调查员</h2>
            <p className="mt-1 text-xs leading-5 text-zinc-400">可以先了解现场情况，准备行动时再选择调查员。</p>
            <Button className="mt-3" onClick={() => setActiveView("characters")}><UserRound className="mr-2 h-4 w-4" />去选择调查员</Button>
          </section>}
          {!readOnly && sessionCanKeep(session) && <div className="mx-auto max-w-4xl">
            <CharacterBriefingEditor key={`${room.id}:${world.activeModule?.moduleId ?? ""}`} session={session} world={world} modulePackage={activeModulePackage} disabled={commandsDisabled} onError={setConnectionError} />
            <Button variant="secondary" className="mb-4" onClick={() => { setDirectCheckPreset(undefined); setRoomDialog("directCheck"); }}>KP 直接发起检定</Button>
          </div>}
          </details>
          {!readOnly && sessionCanKeep(session) && (pendingCheckRequests.length > 0 || keeperNeedsToDescribeOutcome) && <div className="mx-auto mb-3 flex max-w-4xl items-center justify-between gap-2 text-xs text-zinc-400" aria-label="待处理行动提示"><span>有 {pendingCheckRequests.length + unresolvedCheckRolls.length} 项行动待处理</span><button type="button" className="rounded px-2 py-1 text-brass hover:bg-zinc-800" onClick={openPlayerCheckAction}>处理当前行动</button></div>}
          {!readOnly && session && !sessionCanKeep(session) && board?.kind === "map" && playerMovableMapItems.length > 0 && <section aria-label="地图行动提示" className="mx-auto mb-5 max-w-4xl rounded-xl border border-sky-800/50 bg-sky-950/15 p-4">
            <h2 className="text-sm font-semibold text-sky-100">你可以在当前地图上移动自己的棋子</h2>
            <p className="mt-1 text-xs leading-5 text-zinc-400">用移动表达你准备前往的位置；地图不会自动公开场景、人物或线索，KP 会根据行动继续描述。</p>
            <Button className="mt-3" variant="secondary" onClick={openActiveBoard}><Map className="mr-2 h-4 w-4" />{boardExpanded ? `回到地图：${board.name}` : `打开地图：${board.name}`}</Button>
          </section>}
          {sessionCanKeep(session) && <div className="mx-auto max-w-4xl"><HostCharacterRequests requests={hostCharacterRequests} disabled={commandsDisabled} onApprove={onApproveHostCharacterRequest} onReject={onRejectHostCharacterRequest} /></div>}
          <section ref={liveStorySectionRef} aria-labelledby="live-story" className="mx-auto max-w-4xl scroll-mt-12">
            <div className="mb-3 flex items-center justify-between"><h2 id="live-story" className="font-serif text-lg text-ink">{preGame ? "💬 桌边闲聊" : "房间聊天"}</h2></div>
            {!sharedRoom && !readOnly && session && <div className="mb-3 grid gap-2">
              {!sharedRoom && !Object.keys(world.tableActivities.entries).length && <details className="rounded-lg border border-zinc-800 px-3 py-2"><summary className="cursor-pointer text-sm text-brass">共享画布</summary><TableActivityCanvas session={session} world={world} modulePackage={activeModulePackage} sourceText={activeKeeperModule?.sourceText} disabled={commandsDisabled}/></details>}
              <TableActivityLauncher session={session} world={world} modulePackage={activeModulePackage} sourceText={activeKeeperModule?.sourceText} disabled={commandsDisabled}/>
            </div>}
            <div className="grid gap-2">{liveStoryEvents.length === 0 ? <p className="py-8 text-center text-sm text-zinc-500">还没有消息</p> : liveStoryEvents.map((event) => {
              // 只接收协议已索引的调查员公开行动。原发言和快捷申请共用房主的去重记录。
              const source = event.type === "chat.message" && event.audience.kind === "room" && !event.payload.persona
                && !event.payload.pregenClaim && !isKeeperV2(event.sender) && event.sender.gameRole !== "unassigned"
                && world.publicActionAuthors.get(event.eventId) === event.sender.seatId && checkAuthors.has(event.sender.seatId)
                && !world.checkRequestIdsByAction.has(event.eventId) && !commandsDisabled && sessionCanKeep(session)
                ? event : undefined;
              let card: React.ReactNode = <V2EventCard live animate={broadcast === event.eventId} event={event} views={views} resolveAsset={resolveAsset}
                onRequestCheck={source && (() => {
                  setDirectCheckPreset({ skill: "", difficulty: "regular", sourceAction: {
                    sourceMessageId: source.eventId, text: source.payload.message.slice(0, 1000),
                  } });
                  openRoomTask("directCheck");
                })} />;
              if (session && event.type === "table.action" && !event.payload.updateMode) {
                const action = event.payload.action;
                if (isActivityAction(action)) {
                  const activityProps = {session, world, modulePackage: activeModulePackage, sourceText: activeKeeperModule?.sourceText, disabled: commandsDisabled};
                  card = <><TableActivityCard {...activityProps} event={event}/>{action.kind === "activity.entry.open" && <div className="rounded-b-xl border border-t-0 border-zinc-700 px-3 py-2">
                    <button type="button" aria-expanded={expandedBoardMessage === event.eventId} className="text-sm text-brass" onClick={()=>setExpandedBoardMessage(expandedBoardMessage === event.eventId ? undefined : event.eventId)}>{expandedBoardMessage === event.eventId ? "收起入场画布" : "展开入场画布"}</button>
                    {expandedBoardMessage === event.eventId && <TableActivityCanvas {...activityProps}/>}
                  </div>}</>;
                }
                else if (action.kind === "checkTable.create") card = <TableCheckCard session={session} world={world} checkId={action.id} resolveAsset={resolveAsset} disabled={commandsDisabled} onError={setConnectionError}/>;
                else if (!isTableCheckAction(action)) card = <StoryEventCard session={session} world={world} event={event} disabled={commandsDisabled}
                  onOpenSettlement={canOpenSettlement && publicEndings.some(ending => ending.id === event.eventId) ? () => openSettlement(event.eventId) : undefined}/>;
              }
              if (session && event.type === "check.requested" && world.checkRequests.has(event.payload.requestId)) card = <TableCheckRequestCard compactApproval session={session} world={world} requestId={event.payload.requestId} disabled={commandsDisabled} onError={setConnectionError}/>;
              const skillSuccess = event.type === "dice.result" ? recordedSkillResults.get(event.eventId) : undefined;
              if (skillSuccess) card = <>{card}<p className="rounded-b-lg border border-t-0 border-brass/20 px-4 py-2 text-xs text-brass">
                已记录「{skillSuccess.skillName}」本局最高成功 · {sessionSuccessLabel[skillSuccess.highestDegree]}
              </p></>;
              return <div key={event.eventId} id={`table-event-${event.eventId}`} data-sequence={event.sequence}
                className={`group/message relative rounded-xl transition-colors motion-reduce:transition-none ${highlightedEventId === event.eventId ? "bg-brass/15 ring-2 ring-brass" : ""}`}>{card}{sessionCanKeep(session) && !commandsDisabled && world.tableStory.facts.has(event.eventId) && !world.tableStory.endings.has(event.eventId) && <MessageContextActions onAdjudicate={() => openStoryConsequence(event.eventId)}/>}{session && event.type === "artifact.upserted" && <TableClueSharing session={session} world={world} artifact={event.payload.artifact} disabled={commandsDisabled}/>}</div>;
            })}</div>
            {unseenPublicMaterialCount > 0 && <button
              type="button"
              aria-label={unseenPublicMaterialIncludesSupportingMaterial ? `查看 ${unseenPublicMaterialCount} 项新资料` : `查看 ${unseenPublicMaterialCount} 条新线索`}
              onClick={() => setActiveRoomTab("clues")}
              className="mt-3 flex w-full flex-col justify-between gap-1 rounded-xl border border-emerald-800/50 bg-emerald-950/15 px-4 py-3 text-left text-sm text-emerald-100 hover:bg-emerald-950/30 sm:flex-row sm:items-center"
            ><span>{unseenPublicMaterialCount} {unseenPublicMaterialIncludesSupportingMaterial ? "项新资料" : "条新线索"}已进入共同案卷</span><span className="text-xs text-emerald-300">{sessionCanKeep(session) ? "打开案卷确认公开结果 →" : unseenPublicMaterialIncludesSupportingMaterial ? "打开案卷查看正文与附件 →" : "查看新线索 →"}</span></button>}
          </section>
          </>}

          {activeRoomTab === "canvas" && sharedRoom && session && <section aria-label="共享画布" className="mx-auto max-w-5xl">
            <TableActivityCanvas session={session} world={world} modulePackage={activeModulePackage} sourceText={activeKeeperModule?.sourceText} disabled={commandsDisabled} focusCharacterRequest={focusCharacterRequest}/>
          </section>}
          {activeRoomTab === "clues" && <div className="mx-auto grid max-w-6xl gap-5">
            <PublicClueBoardV2
              world={world}
              session={session}
              board={caseFileBoard}
              readOnly={readOnly}
              onError={setConnectionError}
              resolveAsset={resolveAsset}
            />
            <Panel className="grid gap-3 p-4" aria-label="共享推理板">
              <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-start">
                <div><h2 className="font-serif text-lg">共享推理板</h2><p className="mt-1 max-w-2xl text-xs leading-5 text-zinc-500">把线索放到推理板上，和团友一起整理它们之间的联系。</p></div>
                {!readOnly && sessionCanKeep(session) && <Button className="shrink-0" variant="secondary" onClick={() => void createCaseFileBoard()}><Plus className="mr-2 h-4 w-4" />新建推理板</Button>}
              </div>
              {evidenceBoards.length > 1 && <Field label="正在查看"><select aria-label="选择共享推理板" className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={caseFileBoard?.boardId ?? ""} onChange={(event) => setCaseFileBoardId(event.target.value)}>{evidenceBoards.map((candidate) => <option key={candidate.boardId} value={candidate.boardId}>{candidate.name}</option>)}</select></Field>}
              {caseFileBoard ? <CollaborativeBoardCanvas
                board={caseFileBoard}
                artifacts={world.artifacts}
                backgroundUrl={caseFileBackgroundResolution.url}
                backgroundState={caseFileBackgroundResolution.state === "loading" || caseFileBackgroundResolution.state === "error" ? caseFileBackgroundResolution.state : undefined}
                readOnly={commandsDisabled}
                isKeeper={sessionCanKeep(session)}
                canMoveItem={(item) => canSeatMoveBoardItem(world, caseFileBoard, item, session)}
                onPreview={(item) => session?.sendPreview({ boardId: caseFileBoard.boardId, itemId: item.itemId, x: item.position.x, y: item.position.y, action: "drag" })}
                onCommitItem={commitCaseFileItem}
                onCompleteEdge={(from, to) => void completeCaseFileEdge(from, to)}
              /> : <div className="rounded-lg border border-dashed border-zinc-800 p-5 text-center">
                <p className="text-sm text-zinc-400">这局还没有共享推理板。</p>
                <p className="mt-1 text-xs leading-5 text-zinc-600">{sessionCanKeep(session) ? "需要整理人物、地点与线索关系时再创建；普通调查不依赖画板。" : "KP 创建后会出现在这里；在此之前，共同案卷仍可正常使用。"}</p>
              </div>}
            </Panel>
            <ArtifactWorkspaceV2
              world={world}
              session={session}
              readOnly={readOnly}
              onError={setConnectionError}
              listMode="supporting-materials"
              heading="手记与笔记"
              description="这里收纳大家共同补充的手记、笔记和私密线索。已经公开的线索统一显示在上方调查案卷，不再重复一遍。"
              emptyMessage="暂时没有手记、笔记或私密线索。"
              resolveAsset={resolveAsset}
            />
          </div>
          }

          {activeRoomTab === "record" && <section aria-labelledby="room-record" className="mx-auto max-w-4xl">
            <div className="mb-4"><h2 id="room-record" className="font-serif text-2xl">团务记录</h2><p className="mt-1 text-sm text-zinc-500">在这里回顾对话、检定和重要发现。</p></div>
            <div className="mb-4 grid gap-3 rounded-xl border border-brass/30 bg-brass/5 p-4">
              <div className="flex flex-wrap gap-2" role="group" aria-label="保存与导出记录">
                <Button variant="secondary" disabled={exportState.status === "working"} onClick={() => void exportTranscript("html")}><Download className="mr-2 h-4 w-4" />导出 HTML</Button>
                <Button variant="secondary" disabled={exportState.status === "working"} onClick={() => void exportTranscript("md")}><Download className="mr-2 h-4 w-4" />导出 Markdown</Button>
                <Button disabled={archiveState === "working"} onClick={() => void archiveTranscript()}>{archiveState === "working" ? "正在归档…" : "归档到本机"}</Button>
              </div>
              <p className="text-xs leading-5 text-zinc-500">导出包含你能查看的全部记录，不受筛选影响。分享前请检查私密内容。归档后可从大厅「已归档记录」阅读。</p>
              {archiveState === "saved" && <div role="status" className="flex flex-wrap items-center gap-3 text-sm text-emerald-200"><span>已归档到本机，可在大厅反复阅读和下载。</span><Button variant="ghost" onClick={() => setActiveView("lobby")}>去大厅查看归档</Button></div>}
              {archiveState === "error" && <p role="alert" className="text-sm text-red-200">归档没有完成，原记录仍在本机。请重试「归档到本机」，或先导出 HTML 备份。</p>}
            </div>
            {commemorativeCopies.length > 0 && <section aria-label="收藏的队友纪念卡" className="mb-4 grid gap-2 rounded-xl border border-zinc-800 p-4">
              <h3 className="text-sm font-medium text-brass">收藏的队友纪念卡</h3>
              {commemorativeCopies.map(({ id, character, savedAt }) => <details key={id} className="rounded border border-zinc-800 p-2 text-sm">
                <summary className="cursor-pointer">{character.name} · {savedAt.slice(0, 10)}</summary>
                <p className="my-2 text-zinc-300">{character.occupation} · {isRetiredCharacter(character) ? "已退场" : "继续调查"}</p>
                <TitleBadgesBar character={character} editable={false}/>
                <p className="mt-2 text-xs text-zinc-400">HP {character.derived.hitPoints} · SAN {character.derived.sanity} · MP {character.derived.magicPoints}</p>
                <ul className="mt-2 flex flex-wrap gap-2 text-xs text-zinc-300">
                  {character.skills.map(skill => <li key={skill.id}>{skill.name} {skill.value}%</li>)}
                </ul>
              </details>)}
            </section>}
            {humanRecordEvents.length > 0 && <div className="mb-4 grid gap-3 rounded-xl border border-zinc-800 bg-zinc-950/45 p-3">
              <Input
                aria-label="搜索团务记录"
                value={recordQuery}
                onChange={(event) => setRecordQuery(event.target.value)}
                placeholder="搜索人物、发言、线索或检定…"
              />
              <div role="group" aria-label="记录类别" className="flex flex-wrap gap-2">
                {HUMAN_RECORD_CATEGORIES.map(({ id, label }) => <button
                  key={id}
                  type="button"
                  aria-pressed={recordCategory === id}
                  onClick={() => setRecordCategory(id)}
                  className={`rounded-full border px-3 py-1.5 text-xs transition ${recordCategory === id ? "border-brass/60 bg-brass/10 text-brass" : "border-zinc-800 text-zinc-500 hover:border-zinc-700 hover:text-zinc-200"}`}
                >{label}</button>)}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <p role="status" className="text-zinc-500">显示 {filteredRecordEvents.length} / {humanRecordEvents.length} 条记录</p>
                {recordFiltersActive && <button type="button" onClick={() => { setRecordCategory("all"); setRecordQuery(""); }} className="text-brass hover:underline">清除筛选</button>}
              </div>
              <p className="text-[11px] leading-4 text-zinc-600">筛选只改变当前屏幕；导出仍会包含你有权查看的全部记录。</p>
            </div>}
            <div className="grid gap-2">{humanRecordEvents.length === 0
              ? <p className="rounded-xl border border-dashed border-zinc-800 py-10 text-center text-sm text-zinc-600">还没有跑团记录。</p>
              : filteredRecordEvents.length === 0
                ? <p className="rounded-xl border border-dashed border-zinc-800 py-10 text-center text-sm text-zinc-600">没有找到符合条件的记录。换个关键词，或清除筛选后再看。</p>
                : filteredRecordEvents.map((event) => <V2EventCard key={event.eventId} event={event} views={views} resolveAsset={resolveAsset} />)}</div>
          </section>}
        </div>

        {activeRoomTab === "scene" && readingHistory && <div className="relative z-10 h-0 shrink-0">
          <button type="button" aria-label="回到最新消息" onClick={goToLatest}
            className="absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-full border border-zinc-600 bg-zinc-900 px-3 py-1.5 text-xs text-ink shadow-lg hover:border-brass">
            <ArrowDown size={14}/>{unread ? `${unread} 条新消息` : "回到最新"}
          </button>
        </div>}
        {!readOnly && <div aria-label="发言输入区" className="shrink-0 border-t border-zinc-800 bg-zinc-950/95 px-3 py-2 sm:px-5 sm:py-3">
          {sessionCanKeep(session) && npcDraftError && <div role="alert" className="mx-auto mb-2 flex max-w-4xl items-start justify-between gap-3 rounded-lg border border-red-900/60 bg-red-950/20 px-3 py-2 text-xs text-red-300">
            <span className="leading-5">代答没有完成：{npcDraftError}</span>
            <button type="button" aria-label="关闭代答错误" className="rounded p-1 hover:bg-red-900/40" onClick={() => dismissSceneNpcDraft(room.id)}><X className="h-3.5 w-3.5" /></button>
          </div>}
          {sessionCanKeep(session) && npcDraftBusyEntityId && <div role="status" className="mx-auto mb-2 flex max-w-4xl items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs text-zinc-400">
            <span className="flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" />正在为「{world.entities.get(npcDraftBusyEntityId)?.name ?? "这位人物"}」起草回应…</span>
            <Button variant="ghost" className="h-7 px-2 text-xs" onClick={cancelNpcDraft}><Square className="mr-1 h-3 w-3" />停止</Button>
          </div>}
          {sessionCanKeep(session) && npcDraft && <div className="mx-auto mb-2 grid max-w-4xl gap-2 rounded-lg border border-amber-800/60 bg-amber-950/15 px-3 py-2 text-xs">
            <p className="font-semibold text-amber-200">「{npcDraft.name}」的代答草稿 · 只有你能看到</p>
            <p className="whitespace-pre-wrap leading-5 text-zinc-200">{npcDraft.reply.spokenText}</p>
            {npcDraft.reply.stageDirection && <p className="text-zinc-500">动作：{npcDraft.reply.stageDirection}</p>}
            <div className="flex flex-wrap gap-2">
              <Button className="h-8 text-xs" disabled={commandsDisabled} onClick={() => void publishNpcDraft(npcDraft)}>让 TA 说出</Button>
              <Button variant="secondary" className="h-8 text-xs" onClick={() => {
                setMessage(npcDraft.reply.spokenText);
                setSpeakAsEntityId(npcDraft.entityId);
                dismissSceneNpcDraft(room.id);
                messageInputRef.current?.focus({ preventScroll: true });
              }}>改一改再说</Button>
              <Button variant="ghost" className="h-8 text-xs" onClick={() => dismissSceneNpcDraft(room.id)}>丢弃</Button>
            </div>
          </div>}
          {sessionCanKeep(session) && speakAsNpc && <div className="mx-auto mb-2 flex max-w-4xl items-center gap-2 text-xs">
            <span className="flex items-center gap-1.5 rounded-full border border-brass/40 bg-brass/10 px-2.5 py-1 text-brass"><UserRound className="h-3.5 w-3.5" />正在以「{speakAsNpc.name}」的身份发言</span>
            <button type="button" aria-label="回到自己的身份" className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200" onClick={() => setSpeakAsEntityId(undefined)}><X className="h-3.5 w-3.5" /></button>
          </div>}
          {session && <div className={checkSendLabel ? "mx-auto mb-2 max-h-[35vh] max-w-4xl overflow-y-auto" : "mx-auto max-w-4xl"}>
            <TableCheckComposer key={chatDraftKey} compact ref={tableComposerRef} session={session} world={world} message={message} preset={checkPreset} onSendLabelChange={setCheckSendLabel} onDetach={()=>messageInputRef.current?.focus({ preventScroll: true })} disabled={commandsDisabled} onOpenAction={openPlayerCheckAction} onConsumed={sent => setMessage(current => current === sent ? "" : current)} onError={setConnectionError}/>
          </div>}
          {messageReferences.length > 0 && <section aria-label="发言引用" className="mx-auto mb-2 grid max-h-32 max-w-4xl gap-1 overflow-y-auto">{messageReferences.map(reference=><div key={reference.eventId} className="flex items-start gap-2"><div className="min-w-0 flex-1"><PublicEventReferenceV2 reference={reference} views={views}/></div><button type="button" aria-label={`移除引用：${resolvePublicEventReference(reference, views)?.title ?? "内容"}`} className="mt-2 p-1 text-zinc-500 hover:text-ink" onClick={()=>setMessageReferences(current=>current.filter(item=>item.eventId!==reference.eventId))}><X className="h-3.5 w-3.5"/></button></div>)}</section>}
          <div className="mx-auto flex max-w-4xl items-end gap-1.5 sm:gap-2">
            {session && <details ref={composerActionsRef} className="relative shrink-0">
              <summary role="button" aria-label="发言操作" title="发言操作" className={`grid h-11 w-9 cursor-pointer list-none place-items-center rounded-xl text-zinc-400 hover:bg-zinc-800 hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-brass sm:w-11 [&::-webkit-details-marker]:hidden ${commandsDisabled ? "pointer-events-none opacity-40" : ""}`} aria-disabled={commandsDisabled}><Plus className="h-5 w-5" /></summary>
              <div aria-label="发言操作选项" className="absolute bottom-full left-0 z-40 mb-2 grid max-h-[60vh] w-72 max-w-[calc(100vw-2rem)] gap-1 overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-950 p-2 shadow-2xl">
                <button type="button" disabled={commandsDisabled} className="flex items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-40" onClick={() => {tableComposerRef.current?.attach();closeComposerActions();}}><Dices className="h-4 w-4 text-brass" />附加检定</button>
                <button type="button" disabled={commandsDisabled} className="flex items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-40" onClick={() => {setOpenCheckQueue(true);closeComposerActions();}}><FileText className="h-4 w-4 text-brass" />查看检定请求</button>
                {sessionCanKeep(session) && activeSceneNpcs.length > 0 && <div className="mt-1 grid gap-1 border-t border-zinc-800 pt-2">
                  <p className="px-3 py-1 text-xs text-zinc-500">以在场人物发言</p>
                  {activeSceneNpcs.map(entity => <div key={entity.entityId} className="flex min-w-0 items-center gap-1">
                    <button type="button" disabled={commandsDisabled} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-40" onClick={() => {beginSpeakAsNpc(entity);closeComposerActions();}}><UserRound className="h-4 w-4 shrink-0 text-brass" /><span className="truncate">{entity.name}</span></button>
                    <button type="button" aria-label={`为${entity.name}起草回应`} title="AI 起草回应" disabled={commandsDisabled || Boolean(npcDraftBusyEntityId)} className="rounded-lg p-2.5 text-brass hover:bg-zinc-800 disabled:opacity-40" onClick={() => {requestNpcDraft(entity);closeComposerActions();}}><Sparkles className="h-4 w-4" /></button>
                  </div>)}
                </div>}
                {aiControls && <button type="button" className="flex items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm text-zinc-200 hover:bg-zinc-800" onClick={() => {closeComposerActions();openRoomTask("ai");}}><Sparkles className="h-4 w-4 text-brass" />AI 席位设置</button>}
              </div>
            </details>}
            <div className="min-w-0 flex-1">
            <Textarea
              ref={messageInputRef}
              onDragOver={event=>{if(event.dataTransfer.types.includes(TABLE_SKILL_DRAG_MIME) || event.dataTransfer.types.includes(ROOM_EVENT_REFERENCE_MIME)) event.preventDefault();}}
              onDrop={event=>{const reference=readPublicEventReferenceDrop(event.dataTransfer);if(reference){event.preventDefault();attachMessageReference(reference);return;}const preset=parseTableCheckDrop(event.dataTransfer);if(preset){event.preventDefault();setCheckPreset(preset);}}}
              rows={1}
              value={message}
              disabled={commandsDisabled}
              aria-label="现场发言"
              className="max-h-40 min-h-11 resize-none py-2.5"
              placeholder={authenticationState === "authenticated" || session?.isHost ? speakAsNpc && sessionCanKeep(session) ? `以「${speakAsNpc.name}」发言…` : "说点什么…" : "正在确认你的邀请…"}
              onChange={(event) => setMessage(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void sendChat();
                }
              }}
            />
            </div>
            {session && <TableSageV2 draft={message} actor={sageActor} visibleMessages={sageMessages} contextKey={room.id + ":" + session.localSeat.seatId} disabled={commandsDisabled} onSelectSkill={skill=>{setCheckPreset({skill,difficulty:"regular"});}} onInsertDraft={text=>{setMessage(text);messageInputRef.current?.focus({ preventScroll: true });}}/>}
            <Button className="h-11 w-9 shrink-0 px-0 sm:w-11" aria-label={checkSendLabel ?? "发送消息"} title={checkSendLabel ?? "发送消息"} disabled={commandsDisabled || (!message.trim() && !checkSendLabel && !messageReferences.length)} onClick={() => void sendChat()}><Send className="h-4 w-4" /></Button>
          </div>
        </div>}
      </section>

      {session && !readOnly && <>
        <div className={openCheckQueue ? "fixed right-4 top-24 z-40 max-h-[65vh] w-80 overflow-auto rounded-xl border border-brass/40 bg-panel p-3 shadow-2xl" : "hidden"}>
          {openCheckQueue && <button className="mb-2 text-xs text-brass" onClick={()=>setOpenCheckQueue(false)}>关闭检定请求列表</button>}
          <TableCheckPanel session={session} world={world} resolveAsset={resolveAsset} showQueue={openCheckQueue} disabled={commandsDisabled} onError={setConnectionError} onReturnToChat={id=>{setOpenCheckQueue(false);jumpToCheck(id);}}/>
        </div>
      </>}
      <aside
        ref={mobileToolsPanelRef}
        role={mobileToolsOpen ? "dialog" : undefined}
        aria-modal={mobileToolsOpen ? true : undefined}
        aria-labelledby={mobileToolsOpen ? "mobile-room-tools-title" : undefined}
        aria-label={mobileToolsOpen ? undefined : sessionCanKeep(session) ? "KP 导演台" : "调查员工具"}
        className={`${mobileToolsOpen ? "fixed inset-x-0 bottom-16 top-0 z-40 flex" : "hidden"} min-h-0 flex-col overflow-hidden border-zinc-800 bg-zinc-950 md:inset-y-0 md:left-auto md:right-0 md:w-[var(--room-tools-width)] md:border-l md:shadow-2xl`}
      >
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整工具栏宽度"
          title="拖动调整宽度，双击复位"
          onPointerDown={beginToolsResize}
          onPointerMove={moveToolsResize}
          onPointerUp={finishToolsResize}
          onPointerCancel={finishToolsResize}
          onLostPointerCapture={finishToolsResize}
          onDoubleClick={resetToolsWidth}
          className="absolute inset-y-0 left-0 z-20 hidden w-2.5 cursor-col-resize select-none touch-none items-center justify-center hover:bg-brass/30 active:bg-brass/50 md:flex"
        >
          <span aria-hidden="true" className="pointer-events-none h-10 w-1 rounded-full bg-brass/50" />
        </div>
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div><p className="text-[10px] font-semibold uppercase tracking-[.18em] text-brass">{sessionCanKeep(session) ? "KP" : "调查员"}</p><h2 id="mobile-room-tools-title" className="font-serif text-lg">{sessionCanKeep(session) ? "导演台" : "我的工具"}</h2></div>
          <button ref={mobileToolsCloseRef} type="button" aria-label="关闭工具" onClick={() => setMobileToolsOpen(false)} className="grid h-11 w-11 place-items-center rounded-lg text-zinc-400 hover:bg-zinc-800 hover:text-ink"><X className="h-5 w-5" /></button>
        </div>
        <div ref={toolsScrollRef} data-room-tools-scroll className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
        {!readOnly && sessionCanKeep(session) && activeModulePackage && <KeeperModuleWorkbenchV2
          {...keeperSourceOptions}
          modulePackage={activeModulePackage}
          world={world}
          eventViews={views}
          board={board}
          session={session}
          readOnly={readOnly}
          onError={setConnectionError}
          onSpeakAs={entity => { setMobileToolsOpen(false); beginSpeakAsNpc(entity); }}
          onPrepareCheck={(preset) => {
            setDirectCheckPreset(preset);
            setMobileToolsOpen(false);
            setRoomDialog("directCheck");
          }}
        />}
        {!readOnly && session && (sessionCanKeep(session) || ownRoomCharacters.length > 0) && <Button variant="secondary" className="mb-4 w-full" onClick={openPlayerCheckAction}>当前行动{roomActionCount > 0 ? `（${roomActionCount}）` : ""}</Button>}
        {!readOnly && session && (sessionCanKeep(session) ? tableCharacters(world) : ownRoomCharacters).map(character => {
          const extension = readChargenExtension(character);
          const successes = Object.values(extension?.sessionSkillSuccesses ?? {}).filter(row => row.sessionId === settlementSessionId);
          return <ToolDisclosure key={character.id} title={`${character.name} · 随身武器与战绩`} icon={UserRound}>
            <TitleBadgesBar character={character} equippedOnly editable={false}/>
            {successes.length > 0 && <ul aria-label={`${character.name}的本局最高成功`} className="my-2 flex flex-wrap gap-2 text-xs text-brass">
              {successes.map(row => <li key={row.skillId} className="rounded border border-brass/30 px-2 py-1">
                {row.skillName} · 本局成功 · {sessionSuccessLabel[row.highestDegree]}
              </li>)}
            </ul>}
            <CarriedWeaponsList character={character} mode="table" session={session}
              disabled={!canUseWeapon(character)} onAttack={beginWeaponAttack}/>
          </ToolDisclosure>;
        })}
        {sharedRoom && sessionCanKeep(session) && <>
          <ToolDisclosure title="入场与调查" icon={Clapperboard}><TableActivityLauncher session={session} world={world} modulePackage={activeModulePackage} sourceText={activeKeeperModule?.sourceText} disabled={commandsDisabled}/></ToolDisclosure>
        </>}
        {!readOnly && sessionCanKeep(session) && <>
          <Button variant="secondary" className="mb-4 w-full" onClick={() => { setDirectCheckPreset(undefined); setMobileToolsOpen(false); setRoomDialog("directCheck"); }}>KP 直接发起检定</Button>
        </>}
        {mobileToolsOpen && !readOnly && session && !sessionCanKeep(session) && (primaryOwnReadyCheck && primaryOwnReadyRequest || playerClosureHandoff) && <PlayerCheckHandoffBanner
          readyAuthorization={primaryOwnReadyCheck}
          readyRequest={primaryOwnReadyRequest}
          closure={playerClosureHandoff}
          compact
          onOpenAction={openPlayerCheckAction}
          onAcknowledgeClosure={(eventId) => setAcknowledgedPlayerClosureEventId(eventId)}
        />}
        {(!activeModulePackage || readOnly || !sessionCanKeep(session) || activeModuleHasNoScenes) && <Panel className="mb-4 grid gap-3 border-brass/20 p-4">
          <div className="flex items-center justify-between"><div><p className="text-[10px] font-semibold uppercase tracking-[.18em] text-brass">{sessionCanKeep(session) ? "导演台" : "我的桌面"}</p><h2 className="mt-1 font-serif text-xl">{sessionCanKeep(session) ? "下一步做什么" : "当前状态"}</h2></div><span className={`h-2.5 w-2.5 rounded-full ${readOnly ? "bg-zinc-600" : authenticationState === "authenticated" || session?.isHost ? "bg-emerald-400" : "bg-amber-400"}`} /></div>
          {readOnly ? <p className="text-sm leading-6 text-zinc-500">这是本机保存的只读记录。你仍可查看案卷并导出。</p> : sessionCanKeep(session) ? <>
            {(!world.activeModule || Boolean(activeModuleLoadError) || activeModuleHasNoScenes || sharedRoom && !playStarted) && <>
              {activeModuleHasNoScenes && <ZeroSceneModuleRecoveryV2
                moduleTitle={world.activeModule?.title ?? activeModulePackage?.metadata.title ?? "当前模组"}
                onManual={openManualScenePresenter}
                onRepair={openPreparation}
                compact
              />}
              <ManualScenePresenterV2 world={world} session={session} readOnly={readOnly} onError={setConnectionError} />
              {!world.activeModule && <div className="rounded-lg bg-zinc-950 p-3"><p className="text-xs leading-5 text-zinc-500">也可以先把模组整理成场景、人物与线索，再从导演台逐步公开。</p><Button className="mt-3 h-8 text-xs" variant="secondary" onClick={openPreparation}><FolderKanban className="mr-2 h-3.5 w-3.5" />去 KP 备团</Button></div>}
            </>}
            {world.activeModule && activeModuleLoading && <p role="status" className="rounded-lg bg-zinc-950 p-3 text-sm text-zinc-400"><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />正在打开《{world.activeModule.title}》的备团资料…</p>}
            {world.activeModule && !activeModuleLoading && activeModuleLoadError && <div role="alert" className="rounded-lg border border-amber-900/70 bg-amber-950/20 p-3"><p className="text-sm font-medium text-amber-100">这局引用了《{world.activeModule.title}》，但本机暂时打不开对应的备团资料。</p><p className="mt-1 text-xs leading-5 text-zinc-400">玩家已经收到的内容和记录不受影响。可以重新读取，或去模组库重新导入/换用正确版本。</p><div className="mt-3 flex flex-wrap gap-2"><Button className="h-8 text-xs" variant="secondary" onClick={() => setActiveModuleLoadAttempt((attempt) => attempt + 1)}><RefreshCw className="mr-2 h-3.5 w-3.5" />重新读取</Button><Button className="h-8 text-xs" variant="ghost" onClick={openPreparation}><FolderKanban className="mr-2 h-3.5 w-3.5" />去模组库处理</Button></div><details className="mt-2 text-[11px] text-zinc-600"><summary className="cursor-pointer">查看失败原因</summary><p className="mt-1 break-words">{activeModuleLoadError}</p></details></div>}
            {playerSeats.length === 0 && <p className="text-xs leading-5 text-amber-300">{sharedRoom ? "房主可从房间菜单邀请朋友。" : "需要邀请朋友时，房主可以生成专属邀请。"}</p>}
            {pendingCheckRequests.length > 0 && <p className="text-xs text-amber-200">有 {pendingCheckRequests.length} 个行动等你裁定，可打开「当前行动」处理。</p>}
            {playerSeats.length > 0 && <p className="text-xs text-zinc-500">{playerSeats.filter(({ peerId }) => peerId).length}/{playerSeats.length} 位{world.sharedTable ? "朋友" : "调查员"}在线 · {world.latestCharacters.size} 张房间角色卡</p>}
          </> : world.sharedTable && session?.gameRole === "unassigned" ? <div className="rounded-lg bg-brass/10 p-3"><p className="text-sm">先选择本团分工</p><p className="mt-1 text-xs text-zinc-400">你已经有自己的座位。点屏幕顶部自己的席位选择身份。</p><Button className="mt-3" variant="secondary" onClick={() => { setMobileToolsOpen(false); if (playStarted) setSetupExpanded(true); requestAnimationFrame(() => document.getElementById("room-own-table-seat")?.click()); }}>选择我的分工</Button></div> : ownRoomCharacters.length === 0 ? <div className="rounded-lg bg-amber-950/20 p-3"><p className="text-sm font-medium text-amber-200">你还没有带入调查员</p><p className="mt-1 text-xs leading-5 text-zinc-500">可以先看开场。需要检定或整理个人线索时，再带入调查员。</p><Button className="mt-3 h-8 text-xs" onClick={() => setActiveView("characters")}><UserRound className="mr-2 h-3.5 w-3.5" />创建或选择调查员</Button></div> : ownRoomCharacters.map((character) => <div key={character.id} className="rounded-lg bg-zinc-950 p-3"><div className="flex items-center justify-between"><b className="text-sm">{character.name}</b><button type="button" onClick={() => setActiveView("characters")} className="text-[11px] text-brass hover:underline">打开角色卡</button></div><div className="mt-2 grid grid-cols-3 gap-2 text-center text-[11px]"><span className="rounded bg-zinc-900 p-1.5 text-zinc-400">HP <b className="text-ink">{character.derived.hitPoints}</b></span><span className="rounded bg-zinc-900 p-1.5 text-zinc-400">SAN <b className="text-ink">{character.derived.sanity}</b></span><span className="rounded bg-zinc-900 p-1.5 text-zinc-400">幸运 <b className="text-ink">{character.characteristics.luck}</b></span></div></div>)}
        </Panel>}

        {!readOnly && sessionCanKeep(session) && activeModuleHasScenes && sharedRoom && !playStarted &&
          <ManualScenePresenterV2 world={world} session={session} readOnly={readOnly} onError={setConnectionError} />}

        {!sharedRoom && !showFirstInvitationCard && !readOnly && room.relayUrl !== "local://table" && session?.isHost &&
          <ToolDisclosure title="玩家与邀请" icon={UsersRound} hint={playerSeats.length ? `已邀请 ${playerSeats.length} 位调查员` : "邀请朋友（可选）"}>{invitationControls}</ToolDisclosure>}

        <MoreKeeperTools enabled={!readOnly && sessionCanKeep(session)} detailsRef={moreToolsRef} indicators={<>
          {world.activeAudio.size > 0 && <button type="button" className="text-emerald-300" disabled={audioOperation !== "idle"} onClick={() => void stopRoomAudio()}>♫ 播放中 · 停止</button>}
          {board && <button type="button" className="text-brass" onClick={openActiveBoard}>地图已打开{selectedBoardItem && " · 已选棋子"}</button>}
          {imagePreviewState === "error" && <span className="text-amber-300">图片预览失败</span>}
          {imageBusy && <button type="button" className="text-brass" onClick={() => void cancelImageDraftGeneration()}>生图中 · 停止</button>}
        </>}>
        {!readOnly && sessionCanKeep(session) && <>
          <ToolDisclosure title="线索与剧情裁定" icon={FileText} detailsRef={storyToolsRef}><TableStoryTools {...keeperSourceOptions} presentation="embedded" hideClues={!!activeModulePackage && sessionCanUseHumanKeeperWorkbench(session, world)} session={session} world={world} events={liveStoryEvents} focusCause={focusCause} modulePackage={activeModulePackage} disabled={commandsDisabled} onOpenSettlement={openSettlement}/></ToolDisclosure>
          {activeModulePackage && sessionCanUseHumanKeeperWorkbench(session, world) &&
            <KeeperSceneReconstructionV2 {...keeperSourceOptions} modulePackage={activeModulePackage} session={session} world={world} />}
        </>}
        {!readOnly && sessionCanKeep(session) && !board && <ToolDisclosure title="地图与画布" icon={Map}>
            <form className="grid min-w-0 gap-2" onSubmit={(event) => { event.preventDefault(); void createBoard(); }}>
                <Input aria-label="新画面名称" value={newBoardName} maxLength={120} onChange={(event) => setNewBoardName(event.target.value)} placeholder={`名称（留空为“${defaultBoardName(newBoardKind)}”）`} />
                <select aria-label="画面类型" className="h-10 rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={newBoardKind} onChange={(event) => setNewBoardKind(event.target.value as "scene" | "map")}><option value="scene">氛围场景</option><option value="map">方位地图</option></select>
                <Button type="submit" variant="secondary"><Plus className="mr-2 h-4 w-4" />创建可选画面</Button>
              </form>
            {liveBoards.length > 0 && <nav aria-label="可切换的现场画面" className="mt-3 flex flex-wrap gap-2">
              {liveBoards.map((candidate) => <Button key={candidate.boardId} variant="secondary" onClick={() => void activateBoard(candidate.boardId)}>启用画面：{candidate.name}</Button>)}
            </nav>}
        </ToolDisclosure>}
        {!readOnly && sessionCanKeep(session) && board && <ToolDisclosure title="画面与棋子" icon={Map} hint={selectedBoardItem ? `已选：${selectedBoardItem.label || "未命名项目"}` : `${board.items.length} 个项目`}>
          <Panel className="grid gap-3 p-4">
            <div><h2 className="text-sm font-semibold">{board.name}</h2><p className="mt-1 text-xs leading-5 text-zinc-500">点一下画面中的项目再调整。玩家在地图上默认只能移动自己的调查员棋子。</p></div>
            {board.items.length > 0 && <div className="flex flex-wrap gap-1">{board.items.map((item) => <button key={item.itemId} type="button" aria-pressed={selectedBoardItemId === item.itemId} onClick={() => setSelectedBoardItemId(item.itemId)} className={`rounded px-2 py-1.5 text-xs ${selectedBoardItemId === item.itemId ? "bg-brass/15 text-brass" : "bg-zinc-900 text-zinc-400"}`}>{item.label || "未命名项目"}</button>)}</div>}
            {!selectedBoardItem && <p className="rounded border border-dashed border-zinc-800 p-4 text-center text-xs text-zinc-600">当前没有选中项目。</p>}
            {selectedBoardItem && <div className="grid gap-2 rounded-lg border border-zinc-800 bg-zinc-950 p-3">
              <div className="flex items-center justify-between gap-2"><b className="text-sm">{selectedBoardItem.label || "未命名项目"}</b><span className="text-xs text-zinc-600">{selectedBoardItem.locked ? "已锁定" : "可移动"}</span></div>
              <div className="grid grid-cols-2 gap-2"><Button className="h-8 text-xs" variant="secondary" onClick={() => commitSelectedBoardItem({ ...selectedBoardItem, locked: !selectedBoardItem.locked })}>{selectedBoardItem.locked ? "解锁项目" : "锁定项目"}</Button><Button className="h-8 text-xs" variant="secondary" onClick={() => commitSelectedBoardItem({ ...selectedBoardItem, rotationDegrees: normalizeRotation(selectedBoardItem.rotationDegrees + 15) })}>顺时针旋转</Button><Button className="h-8 text-xs" variant="secondary" onClick={() => commitSelectedBoardItem({ ...selectedBoardItem, scale: clampBoardScale(selectedBoardItem.scale - 0.1) })}>缩小</Button><Button className="h-8 text-xs" variant="secondary" onClick={() => commitSelectedBoardItem({ ...selectedBoardItem, scale: clampBoardScale(selectedBoardItem.scale + 0.1) })}>放大</Button></div>
              <Button className="h-8 text-xs" variant="ghost" onClick={() => void removeBoardItem(selectedBoardItem)}>从当前画面移除</Button>
            </div>}
          </Panel>
        </ToolDisclosure>}

        {!readOnly && sessionCanKeep(session) && activeModulePackage?.keeperGuide && <ToolDisclosure title="主持参考" icon={FileText} hint="真相 · 人物 · 调查去向 · 原文依据">
          <Panel className="max-h-[70vh] overflow-y-auto p-4">
            <KeeperGuideContentV2 {...keeperSourceOptions} guide={activeModulePackage.keeperGuide} modulePackage={activeModulePackage} sourceText={activeKeeperModule?.sourceText} />
          </Panel>
        </ToolDisclosure>}

        {!readOnly && sessionCanKeep(session) && <ToolDisclosure title="帮人物补全属性" icon={UserRound} hint="需要检定数据时再使用">
        <Panel className="grid gap-3 p-4">
          <div className="flex items-center gap-2"><UserRound className="h-4 w-4 text-brass" /><h2 className="text-sm font-semibold">生成 NPC 属性草稿</h2></div>
          <p className="text-[11px] leading-4 text-zinc-500">助手只会读取这个人物的名称、公开描述和你的补充要求。结果先给 KP 检查，确认前不会改变房间里的资料。</p>
          <Field label="要补全哪位人物"><select aria-label="NPC 属性草稿目标" disabled={npcStatsBusy} className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={npcStatsTargetId} onChange={(event) => { setNpcStatsTargetId(event.target.value); setNpcStatsDraft(undefined); }}><option value="">选择人物</option>{[...world.entities.values()].filter((entity) => entity.kind === "npc").map((npc) => <option key={npc.entityId} value={npc.entityId}>{npc.name}</option>)}</select></Field>
          {[...world.entities.values()].every((entity) => entity.kind !== "npc") && <p className="rounded border border-dashed border-zinc-800 p-3 text-xs leading-5 text-zinc-500">还没有可选人物。先从模组导演台向房间介绍人物，或在“临时补充内容”中创建一位。</p>}
          <Textarea aria-label="NPC 属性补充要求" value={npcStatsGuidance} maxLength={50_000} onChange={(event) => { setNpcStatsGuidance(event.target.value); setNpcStatsDraft(undefined); }} placeholder="例如：年迈但观察敏锐，不擅长战斗" />
          <div className="flex gap-2">
            <Button disabled={!npcStatsTargetId || npcStatsBusy} onClick={() => void generateNpcStatsDraft()}>{npcStatsBusy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}生成属性草稿</Button>
            {npcStatsBusy && <Button variant="secondary" onClick={cancelNpcStatsDraftGeneration}><Square className="mr-2 h-4 w-4" />立即停止</Button>}
          </div>
          {npcStatsDraft && <div className="grid gap-2 rounded-md border border-amber-800/60 bg-amber-950/20 p-3 text-xs">
            <p className="font-semibold text-amber-200">只有你能看到 · 确认后才会更新「{world.entities.get(npcStatsDraft.draft.npcId)?.name ?? "已不存在的人物"}」</p>
            <p className="text-zinc-400">属性：{formatNpcStats(npcStatsDraft.draft.character.characteristics)}</p>
            <p className="text-zinc-400">技能：{formatNpcStats(npcStatsDraft.draft.character.skills) || "无"}</p>
            <p className="text-zinc-400">HP {npcStatsDraft.draft.character.hitPoints}{npcStatsDraft.draft.character.sanity === undefined ? "" : ` · SAN ${npcStatsDraft.draft.character.sanity}`}</p>
            <div className="flex gap-2"><Button onClick={() => void confirmNpcStatsDraft()}><Check className="mr-2 h-4 w-4" />确认并更新人物</Button><Button variant="secondary" onClick={() => setNpcStatsDraft(undefined)}>不要这份</Button></div>
          </div>}
        </Panel></ToolDisclosure>}

        {!readOnly && <ToolDisclosure title="自由掷骰" icon={Dices} hint="临时掷骰，不关联行动。">
        <Panel className="grid gap-3 p-4">
          <div className="flex items-center gap-2"><Dices className="h-4 w-4 text-brass" /><h2 className="text-sm font-semibold">临时掷骰</h2></div>
          <Field label="骰式"><Input value={dice} disabled={commandsDisabled} onChange={(event) => setDice(event.target.value)} /></Field>
          <Field label="为什么掷骰"><Input value={reason} disabled={commandsDisabled} onChange={(event) => setReason(event.target.value)} placeholder="例如：决定从高处跳下是否受伤" /></Field>
          <Button disabled={commandsDisabled} onClick={() => void roll()}>掷骰并记录</Button>
        </Panel></ToolDisclosure>}

        {!readOnly && sessionCanKeep(session) && <ToolDisclosure title="地点与人物图片" icon={ImagePlus} hint="本地上传 · 先预览再公开">
        <Panel className="grid gap-3 p-4">
          <div className="flex items-center gap-2"><ImagePlus className="h-4 w-4 text-brass" /><h2 className="text-sm font-semibold">为已发布内容添加图片</h2></div>
          <p className="text-[11px] leading-5 text-zinc-500">选择人物或地点，再上传图片。确认公开前只有你能预览。</p>
          <Field label="这张图片用于哪里？"><select
            aria-label="这张图片用于哪里？"
            className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm"
            value={localImageEntityId}
            onChange={(event) => setLocalImageEntityId(event.target.value)}
          >
            <option value="">选择已发布的地点或人物</option>
            {localImageEntities.map((entity) => <option key={entity.entityId} value={entity.entityId}>{roomEntityKindLabel(entity.kind)}“{entity.name}”</option>)}
          </select></Field>
          {localImageEntities.length === 0 && <p className="rounded border border-dashed border-zinc-800 p-3 text-xs leading-5 text-zinc-500">房间中还没有可绑定图片的地点、NPC 或调查员。先发布地点或人物，或让玩家带入角色。</p>}
          {localImageEntity && isImageBearingEntityV2(localImageEntity) && (hasManagedAssetStore()
            ? <EntityImagePublisherV2
                key={localImageEntity.entityId}
                entity={localImageEntity}
                hasPublishedImage={hasPublishedEntityImageV2(localImageEntity, world.artifacts)}
                availableAssets={activeModuleImageAssets}
                onPublish={publishLocalEntityImage}
                onError={setConnectionError}
              />
            : <p role="alert" className="rounded border border-amber-900/60 bg-amber-950/15 p-3 text-xs leading-5 text-amber-200">当前浏览器无法导入图片。可以换用桌面应用，或继续无图跑团。</p>)}
        </Panel></ToolDisclosure>}

        {!readOnly && sessionCanKeep(session) && <ToolDisclosure title="图片草稿" icon={Sparkles} hint="生成图片，确认后公开">
        <Panel className="grid gap-3 p-4">
          <div className="flex items-center gap-2"><Sparkles className="h-4 w-4 text-brass" /><h2 className="text-sm font-semibold">生成一张图片草稿</h2></div>
          <p className="text-[11px] leading-4 text-zinc-500">一次只生成一张。图片先留给 KP 检查，确认前不会出现在玩家画面或资料中。</p>
          <Button variant="secondary" className="justify-self-start" disabled={checkingImageCapabilities || imageBusy || !imageKeeperAuthorization || !hasManagedAssetStore()} onClick={() => void checkImageCapabilities()}>
            {checkingImageCapabilities ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}
            {checkingImageCapabilities ? "正在检测图片能力…" : imageCapabilities ? "重新检测图片能力" : "检测图片生成能力"}
          </Button>
          {imageCapabilities && <div className="flex flex-wrap items-center gap-2">
            <p className={`text-[11px] ${imageCapabilities.imageGeneration ? "text-emerald-400" : "text-amber-300"}`}>
              {imageCapabilities.imageGeneration ? "图片能力可用" : imageCapabilities.message ?? "当前 Codex 会话没有图片能力"}
            </p>
          </div>}
          <Field label="要生成什么"><select aria-label="图片类型" className="h-10 w-full rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={imageKind} onChange={(event) => { setImageKind(event.target.value as CodexImageJobKind); setImageTarget(""); setImageDraft(undefined); }}>
            <option value="location">地点背景</option><option value="npc">NPC 肖像</option><option value="character">调查员肖像</option><option value="textlessMap">无文字地图</option>
          </select></Field>
          <Field label="生成后准备用在哪里" hint="先选择图片用途，再开始生成。"><select aria-label="图片使用位置" className="h-10 rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={imageTarget} onChange={(event) => { setImageTarget(event.target.value); setImageCaption(""); }}><option value="">选择一个位置</option>{imageTargetOptions.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}</select></Field>
          {imageTargetOptions.length === 0 && <p className="rounded border border-dashed border-zinc-800 p-3 text-xs leading-5 text-zinc-500">{imageTargetEmptyMessage(imageKind)}</p>}
          <Textarea aria-label="图片生成要求" value={imageDescription} maxLength={4_000} onChange={(event) => setImageDescription(event.target.value)} placeholder="描述画面，例如：雨夜里的旧剧院后门，昏暗煤气灯。地图中不要要求生成文字，地名可在画面上另行标注。" />
          <Button variant="secondary" className="justify-self-start" disabled={!imageTarget} onClick={() => {
            const composed = composeImageDescription(imageKind, imageTarget, world);
            if (composed) setImageDescription(composed);
          }}><Sparkles className="mr-2 h-4 w-4" />按所选目标自动填写（含人设与模组背景）</Button>
          <Field label="画面风格（可留空）"><Input value={imageStyle} maxLength={500} onChange={(event) => setImageStyle(event.target.value)} placeholder="例如：旧纸蚀刻、昏暗写实" /></Field>
          <div className="flex gap-2">
            <Button className="flex-1" disabled={imageBusy || checkingImageCapabilities || !imageTarget || !imageDescription.trim() || imageCapabilities?.imageGeneration !== true} onClick={() => void generateImageDraft()}>
              {imageBusy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Sparkles className="mr-2 h-4 w-4" />}生成图片草稿
            </Button>
            {imageBusy && <Button variant="secondary" onClick={() => void cancelImageDraftGeneration()}><Square className="mr-2 h-4 w-4" />立即停止</Button>}
          </div>
          {imageDraft && <div className="grid gap-3 rounded-lg border border-amber-800/50 bg-amber-950/10 p-3">
            {imagePreviewState === "error" && <p role="alert">图片暂时无法预览，请重新生成或选择本机图片。</p>}
            {imageDraftUrl && <img src={imageDraftUrl} alt="待审核的 Codex 图片草稿" className="max-h-56 w-full rounded object-contain" />}
            <p className="text-[11px] text-amber-200">请核对图片和说明。确认后，两者都会发给能查看{selectedImageTargetLabel ?? "所选资料"}的人。生成要求不会随图发送。</p>
            <Textarea aria-label="图片说明（选填，随图发送）" value={imageCaption} maxLength={4000} onChange={event => setImageCaption(event.target.value)} placeholder="图片说明（选填，随图发送）" />
            <div className="flex gap-2"><Button disabled={!imageTarget || !imageDraftUrl || imageBusy} onClick={() => void bindImageDraft()}><Check className="mr-2 h-4 w-4" />确认发布图片和说明</Button><Button variant="secondary" onClick={() => setImageDraft(undefined)}>不要这张</Button></div>
          </div>}
        </Panel></ToolDisclosure>}

        <ToolDisclosure title="声音" icon={Music} hint={audioStatus ? audioStatusLabel(audioStatus) : "本地音量与氛围音频"}>
        <Panel className="grid gap-3 p-4">
          <div className="flex items-center gap-2"><Music className="h-4 w-4 text-brass" /><h2 className="text-sm font-semibold">同步氛围音频</h2></div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label={audioMuted ? "取消静音" : "静音"}
              className="rounded p-2 text-zinc-400 hover:bg-zinc-800"
              onClick={() => onAudioMutedChange?.(!audioMuted)}
            >
              {audioMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <input aria-label="本地音量" type="range" min="0" max="1" step="0.05" value={localAudioVolume} onChange={(event) => onAudioVolumeChange?.(Number(event.target.value))} className="min-w-0 flex-1" />
            <span className="w-9 text-right text-[11px] text-zinc-500">{Math.round(localAudioVolume * 100)}%</span>
          </div>
          {audioStatus && <p className="text-[11px] text-zinc-500">本机：{audioStatusLabel(audioStatus)}</p>}
          {!readOnly && sessionCanKeep(session) && <div className="grid gap-3 border-t border-zinc-800 pt-3">
            <Field label="这段声音叫什么" hint="玩家等待接收和播放时会看到这个名字。"><Input value={audioTitle} maxLength={160} disabled={audioOperation !== "idle"} onChange={(event) => setAudioTitle(event.target.value)} placeholder="例如：雨夜的剧院走廊" /></Field>
            <Button variant="secondary" disabled={!hasManagedAssetStore() || audioOperation !== "idle"} onClick={() => void prepareRoomAudio()}>{audioOperation === "selecting" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Music className="mr-2 h-4 w-4" />}{audioOperation === "selecting" ? "正在准备声音…" : "选择音频并发送给玩家"}</Button>
            <p className="text-[11px] leading-4 text-zinc-600">先让大家接收音频，准备好后再播放。网络较慢的玩家不会阻塞聊天和剧情推进。</p>
            {selectedAudio && <div role="status" className="rounded-lg border border-zinc-800 bg-zinc-950 p-3"><p className="text-xs font-medium text-zinc-200">已准备：{selectedAudioTitle}</p><p className="mt-1 text-[11px] text-zinc-600">{audioAssetSummary(selectedAudio)}</p></div>}
            {audioOperation === "waiting" && <div role="status" className="rounded-lg border border-amber-900/60 bg-amber-950/15 p-3"><p className="text-xs font-medium text-amber-100"><Loader2 className="mr-2 inline h-3.5 w-3.5 animate-spin" />正在等待在线玩家接收完成…</p><p className="mt-1 text-[11px] leading-5 text-zinc-500">最多等待 30 秒；聊天和剧情仍可继续。取消后不会开始这次播放。</p><Button className="mt-2 h-8 text-xs" variant="secondary" onClick={cancelAudioWait}>取消这次播放</Button></div>}
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex items-center gap-2 pb-2.5 text-xs text-zinc-400"><input type="checkbox" disabled={audioOperation !== "idle"} checked={audioLoop} onChange={(event) => setAudioLoop(event.target.checked)} />循环播放</label>
              <Field label="建议音量"><Input disabled={audioOperation !== "idle"} type="number" min={0} max={1} step={0.05} value={audioVolume} onChange={(event) => setAudioVolume(clampAudio(Number(event.target.value), 0, 1))} /></Field>
            </div>
            <div className="flex gap-2">
              <Button disabled={!selectedAudio || audioOperation !== "idle"} onClick={() => void cueRoomAudio()}>{audioOperation === "starting" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Music className="mr-2 h-4 w-4" />}{audioOperation === "starting" ? "正在开始…" : "播放"}</Button>
              <Button variant="secondary" disabled={world.activeAudio.size === 0 || audioOperation !== "idle"} onClick={() => void stopRoomAudio()}><Square className="mr-2 h-3.5 w-3.5" />{audioOperation === "stopping" ? "正在停止…" : "停止"}</Button>
            </div>
          </div>}
        </Panel></ToolDisclosure>

        {!readOnly && <ToolDisclosure title="临时补充内容" icon={Wrench} hint="模组里没有时再使用">
        <Panel className="grid gap-3 p-4">
          <h2 className="text-sm font-semibold">临时创建一项内容</h2>
          <select aria-label="内容类型" className="h-10 rounded-md border border-zinc-700 bg-zinc-950 px-3 text-sm" value={sessionCanKeep(session) ? entityKind : "clue"} onChange={(event) => setEntityKind(event.target.value as typeof entityKind)}>{sessionCanKeep(session) && <><option value="location">地点</option><option value="npc">人物</option></>}<option value="clue">线索</option></select>
          <Field label="名称"><Input value={entityName} onChange={(event) => setEntityName(event.target.value)} /></Field>
          <Field label={entityKind === "clue" ? "线索正文" : secretDraft ? "仅 KP 可见的描述" : "玩家会看到的描述"}><Textarea value={entityDescription} onChange={(event) => setEntityDescription(event.target.value)} placeholder="KP 私密资料不要放在这里" /></Field>
          <label className="flex items-center gap-2 text-xs text-zinc-400"><input type="checkbox" checked={secretDraft} onChange={(event) => setSecretDraft(event.target.checked)} />{sessionCanKeep(session) ? "仅 KP 可见" : "仅我和 KP 可见"}</label>
          {sessionCanKeep(session) && !secretDraft && entityKind !== "clue" && activeScene && <label className="flex items-start gap-2 rounded-md border border-brass/20 bg-brass/5 p-3 text-xs leading-5 text-zinc-300"><input className="mt-1" type="checkbox" checked={presentNewEntityInActiveScene} onChange={(event) => setPresentNewEntityInActiveScene(event.target.checked)} />创建后立即在当前情境“{activeScene.name}”登场</label>}
          {sessionCanKeep(session) && entityKind !== "clue" && !activeScene && <p className="rounded-md border border-zinc-800 bg-zinc-950 p-3 text-xs leading-5 text-zinc-500">当前还没有情境。内容会保留在下方；KP 开场后可点“让它在当前情境登场”。</p>}
          <Button disabled={commandsDisabled || entityCreating || !entityName.trim() || (entityKind === "clue" && !entityDescription.trim())} onClick={() => void createEntity()}>{entityCreating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}{entityKind === "clue" ? (secretDraft ? "保存私密线索" : "公开到调查案卷") : secretDraft ? "保存为 KP 私密资料" : activeScene && presentNewEntityInActiveScene ? "创建并在当前情境登场" : "向全桌公开"}</Button>
          <div className="grid gap-2">{[...world.entities.values()].map((entity) => {
            const canPresentHere = Boolean(sessionCanKeep(session) && entity.audience.kind === "room" && activeScene && (entity.kind === "location" || entity.kind === "npc"));
            const presentedHere = Boolean(activeScene && isEntityOnStageV2(world, entity.entityId, activeScene.entityId));
            return <div key={entity.entityId} className="rounded-md bg-zinc-950 p-3"><div className="flex items-center justify-between"><div><b className="text-sm">{entity.name}</b><span className="ml-2 text-[10px] text-zinc-600">{roomEntityKindLabel(entity.kind)}</span></div><div className="flex flex-wrap justify-end gap-2">{canPresentHere && (presentedHere ? <span className="text-[10px] text-emerald-400">已在当前情境</span> : <button className="text-xs text-brass hover:underline" onClick={() => void presentEntityInActiveScene(entity)}>让它在当前情境登场</button>)}{board && (sessionCanKeep(session) || (board.kind === "evidence" && entity.kind === "clue")) && isAudienceSubsetV2(board.audience, entity.audience) && <button className="text-xs text-brass hover:underline" onClick={() => void placeEntity(entity)}>放到当前画面</button>}{entity.kind === "npc" && sessionCanKeep(session) && !readOnly && <button className="text-xs text-brass hover:underline" onClick={() => beginSpeakAsNpc(entity)}>以TA的身份发言</button>}</div></div><p className="mt-1 line-clamp-3 text-xs leading-5 text-zinc-500">{entity.description}</p></div>;
          })}</div>
        </Panel></ToolDisclosure>}

        </MoreKeeperTools>
        <details className="mt-2 rounded-lg border border-zinc-800 px-3 py-2 text-xs text-zinc-600">
          <summary className="cursor-pointer hover:text-zinc-400">连接与隐私详情</summary>
          <p className="mt-2 leading-5">本机已保存 {visibleEvents.length} 条你可以查看的记录。重连后会继续更新。</p>
        </details>
        </div>
      </aside>
    </div>
  );
}

function readSeenPublicMaterialSequence(storageKey: string): number {
  try {
    const value = globalThis.sessionStorage?.getItem(storageKey);
    if (!value) return 0;
    const sequence = Number.parseInt(value, 10);
    return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : 0;
  } catch {
    return 0;
  }
}

function writeSeenPublicMaterialSequence(storageKey: string, sequence: number): void {
  try {
    globalThis.sessionStorage?.setItem(storageKey, String(sequence));
  } catch {
    // The notice remains useful for this render even when private browsing blocks storage.
  }
}

// 只为本次开桌后的实际换场提示，初次载入和同一地点改名不重播。
function StageTransition({ stageId, name }: { stageId?: string; name?: string }) {
  const previous = useRef(stageId);
  const [show, setShow] = useState(false);
  const banner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const changed = previous.current !== stageId;
    previous.current = stageId;
    if (!stageId || !changed) { setShow(false); return; }
    setShow(true);
    const timer = window.setTimeout(() => setShow(false), 3000);
    return () => window.clearTimeout(timer);
  }, [stageId]);
  useEffect(() => {
    if (!show || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const animation = banner.current?.animate?.([
      { opacity: 0, transform: "translateY(-10px)" },
      { opacity: 1, transform: "translateY(0)", offset: .18 },
      { opacity: 1, offset: .8 },
      { opacity: 0 },
    ], 3000);
    return () => animation?.cancel();
  }, [show, stageId]);
  return show && name ? <div role="status" aria-live="polite" className="pointer-events-none absolute inset-x-0 top-[18%] z-40 flex justify-center px-4">
    <div ref={banner} className="max-w-2xl break-words border-y border-brass/70 bg-gradient-to-r from-zinc-950/90 via-stone-900 to-zinc-950/90 px-8 py-4 text-center font-serif text-lg tracking-widest text-amber-100 shadow-2xl sm:text-2xl">
      📍 场景切换 · {name}
    </div>
  </div> : null;
}

function ZeroSceneModuleRecoveryV2({
  moduleTitle,
  onManual,
  onRepair,
  compact = false,
}: {
  readonly moduleTitle: string;
  readonly onManual: () => void;
  readonly onRepair: () => void;
  readonly compact?: boolean;
}) {
  return <section
    aria-label="模组还没有场景"
    className={`${compact ? "rounded-lg" : "border-t"} border-amber-900/60 bg-amber-950/15 p-4`}
  >
    <p className="text-sm font-medium text-amber-100">《{moduleTitle}》暂时没有可呈现的场景</p>
    <p className="mt-1 text-xs leading-5 text-zinc-500">临时开场只会公开你手动填写的标题和描述，不会自动读取或发布模组中的其他资料。</p>
    <div className="mt-3 flex flex-wrap gap-2">
      <Button className="h-8 text-xs" onClick={onManual}><Clapperboard className="mr-2 h-3.5 w-3.5" />临时开场</Button>
      <Button className="h-8 text-xs" variant="secondary" onClick={onRepair}><FolderKanban className="mr-2 h-3.5 w-3.5" />去备团页补充场景</Button>
    </div>
  </section>;
}

function MoreKeeperTools({ enabled, detailsRef, indicators, children }: {
  enabled: boolean; detailsRef: RefObject<HTMLDetailsElement>; indicators: React.ReactNode; children: React.ReactNode;
}) {
  if (!enabled) return <>{children}</>;
  return <details ref={detailsRef} className="min-w-0 rounded-xl border border-zinc-800 p-2">
    <summary className="cursor-pointer p-2 text-sm font-semibold text-brass">更多主持工具
      <span className="ml-2 inline-flex flex-wrap gap-2 text-xs font-normal">{indicators}</span>
    </summary>
    {children}
  </details>;
}

function ToolDisclosure({
  title,
  icon: Icon,
  hint,
  detailsRef,
  children,
}: {
  title: string;
  icon: typeof Wrench;
  hint?: string;
  detailsRef?: RefObject<HTMLDetailsElement>;
  children: React.ReactNode;
}) {
  return <details ref={detailsRef} className="group mb-3 overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/50">
    <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 hover:bg-zinc-900/70">
      <Icon className="h-4 w-4 shrink-0 text-zinc-500 group-open:text-brass" />
      <span className="min-w-0 flex-1 text-sm font-medium text-zinc-300">{title}</span>
      {hint && <span className="truncate text-[10px] text-zinc-600">{hint}</span>}
      <span aria-hidden="true" className="text-zinc-600 transition group-open:rotate-45">＋</span>
    </summary>
    <div className="border-t border-zinc-800 p-2">{children}</div>
  </details>;
}

function PlayerCheckHandoffBanner({
  readyAuthorization,
  readyRequest,
  closure,
  compact = false,
  onOpenAction,
  onAcknowledgeClosure,
}: {
  readyAuthorization?: CheckAuthorizationV2;
  readyRequest?: CheckRequestV2;
  closure?: Extract<RoomEventV2, { type: "check.closed" }>;
  compact?: boolean;
  onOpenAction(): void;
  onAcknowledgeClosure(eventId: string): void;
}) {
  const readyIsPush = readyRequest?.pushOfRequestId !== undefined;
  return <section
    role="status"
    aria-live="polite"
    aria-label={compact ? "工具中的行动结果" : "行动结果"}
    className={compact
      ? "mb-4 grid gap-3 rounded-xl border border-amber-800/60 bg-amber-950/20 p-3"
      : "grid gap-3 border-b border-amber-900/60 bg-amber-950/20 px-4 py-3 sm:px-5"}
  >
    <div className={compact ? "grid gap-3" : "mx-auto grid w-full max-w-4xl gap-3"}>
      {readyAuthorization && readyRequest && <article className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div>
          <h2 className="text-sm font-semibold text-amber-100">{readyIsPush ? "KP 已说明强推代价" : "KP 已允许这次检定"}</h2>
          <p className="mt-1 text-xs leading-5 text-zinc-400">{readyRequest.characterName} · {readyAuthorization.skillName ?? readyRequest.skillName} {readyAuthorization.target}{readyIsPush ? "。确认再次失败的代价，再决定是否强推。" : "。KP 已确认检定，可以掷骰了。"}</p>
        </div>
        <Button className="shrink-0" onClick={onOpenAction}>{readyIsPush ? "查看代价并决定" : "回到现场掷骰"}</Button>
      </article>}
      {closure && <article className={`flex flex-col justify-between gap-3 sm:flex-row sm:items-center ${readyAuthorization && readyRequest ? "border-t border-amber-900/50 pt-3" : ""}`}>
        <div>
          <h2 className="text-sm font-semibold text-amber-100">{closure.payload.outcome === "no-roll" ? "这项行动无需掷骰" : "KP 判断这项做法当前不可行"}</h2>
          <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-zinc-300">{closure.payload.note || (closure.payload.outcome === "no-roll" ? "不用掷骰，按 KP 的描述继续调查。" : "可以换一种做法继续调查。")}</p>
        </div>
        <Button className="shrink-0" variant="secondary" onClick={() => onAcknowledgeClosure(closure.eventId)}>知道了，继续</Button>
      </article>}
    </div>
  </section>;
}

function SceneNpcCard({
  entity,
  artifacts,
  resolveAsset,
  isHost,
  readOnly,
  speaking,
  drafting,
  onSpeakAs,
  onDraftReply,
  onStopDraft,
}: {
  entity: RoomEntityV2;
  artifacts: ReadonlyMap<string, RoomArtifactV2>;
  resolveAsset?: (asset: AssetDescriptorV1) => Promise<string>;
  isHost: boolean;
  readOnly: boolean;
  speaking: boolean;
  drafting: boolean;
  onSpeakAs(): void;
  onDraftReply(): void;
  onStopDraft(): void;
}) {
  return <article className="rounded-lg bg-black/20 p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <b className="text-sm text-zinc-100">{entity.name}</b>
      {!readOnly && isHost && <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={`text-xs font-medium hover:underline ${speaking ? "text-emerald-300" : "text-brass"}`} aria-label={`以${entity.name}的身份发言`} aria-pressed={speaking} onClick={onSpeakAs}>{speaking ? "正在以 TA 的身份发言" : "以 TA 的身份发言"}</button>
        {drafting
          ? <button type="button" className="text-xs font-medium text-zinc-400 hover:underline" onClick={onStopDraft}>停止代答</button>
          : <button type="button" className="text-xs font-medium text-brass hover:underline" aria-label={`让助手代答：${entity.name}`} onClick={onDraftReply}>让助手代答</button>}
      </div>}
    </div>
    {entity.description && <p className="mt-1 whitespace-pre-wrap text-xs leading-5 text-zinc-400">{entity.description}</p>}
    <VisibleEntityArtifactMediaV2 entity={entity} artifacts={artifacts} resolveAsset={resolveAsset} />
  </article>;
}

function RoomBackgroundPanel({ open, world, session, modulePackage, disabled, onOpenCharacters, offerIntroReplacement, onDismissIntroReplacement }: {
  open: boolean;
  world: RoomWorldStateV2;
  session?: RoomSessionV2;
  modulePackage?: ModulePackageV1;
  disabled: boolean;
  onOpenCharacters?(): void;
  offerIntroReplacement?: boolean;
  onDismissIntroReplacement?(): void;
}) {
  const briefing = currentCharacterBriefing(world);
  const canEdit = sessionCanKeep(session);
  const [draft, setDraft] = useState<string>();
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState<string>();
  // Prefer the explicitly player-facing note. Generic package copy is only a
  // private draft candidate: it may need editing before the KP publishes it.
  const moduleIntro = canEdit && [
    world.activeModule?.publicIntro,
    modulePackage?.keeperGuide?.preparation?.playerBriefing.text,
    modulePackage?.metadata.summary,
    modulePackage?.overview,
  ].find((text) => text?.trim())?.trim().slice(0, 8000);

  const publish = async (text: string) => {
    if (!canEdit || disabled || publishing || !text.trim()) return;
    setPublishing(true);
    setError(undefined);
    try {
      const characterBriefing = characterBriefingSchema.parse({
        ...(briefing ?? { recommendedSkills: [] }),
        moduleId: world.activeModule?.moduleId,
        moduleRevision: world.activeModule?.revision,
        text: text.trim(),
      });
      await session.submit({
        type: "room.settings.updated",
        audience: { kind: "room" },
        payload: { defaultVisibility: world.defaultVisibility, characterBriefing },
      });
      setDraft(undefined);
      onDismissIntroReplacement?.();
    } catch (error) {
      setError(classifyActionError(error).userMessage);
    } finally {
      setPublishing(false);
    }
  };

  return <section id="room-public-background" aria-label="本团公开背景与说明" hidden={!open}
    className="min-h-0 max-h-[38vh] overflow-y-auto overscroll-contain border-t border-brass/20 bg-zinc-900">
    {open && <div className="mx-auto max-w-6xl space-y-2 px-3 py-3 sm:px-5">
      <h2 className="text-sm font-semibold text-brass">本团公开背景与说明</h2>
      {briefing?.text ? <p className="whitespace-pre-wrap break-words text-sm leading-6 text-zinc-200">{briefing.text}</p>
        : <p className="text-xs text-zinc-400">KP 尚未公开本团背景。</p>}
      {canEdit && offerIntroReplacement && world.activeModule?.publicIntro && <div className="grid gap-2 rounded-lg border border-brass/25 p-2 text-xs text-zinc-300">
        <p>本桌已换用另一份模组导语。要把它公开为新的本团背景吗？</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" className="h-8 text-xs" disabled={disabled || publishing} onClick={() => void publish(world.activeModule!.publicIntro!)}>采用新模组的公开导语</Button>
          <Button type="button" variant="ghost" className="h-8 text-xs" onClick={onDismissIntroReplacement}>暂不替换</Button>
        </div>
        {error && draft === undefined && <p role="alert" className="text-red-300">{error}</p>}
      </div>}
      {canEdit ? draft === undefined ? <Button type="button" variant="secondary" className="h-8 text-xs" disabled={disabled}
        onClick={() => setDraft(briefing?.text ?? "")}>编辑 / 公开本团背景</Button>
        : <form className="grid gap-2 border-t border-zinc-700 pt-2" onSubmit={(event) => { event.preventDefault(); void publish(draft); }}>
          <p className="text-xs text-zinc-400">草稿只有你可见。请检查并移除剧透、真相和主持人笔记，再公开给全桌。</p>
          {moduleIntro && <Button type="button" variant="secondary" className="h-8 justify-self-start text-xs" disabled={disabled || publishing}
            onClick={() => { setDraft(moduleIntro); setError(undefined); }}>填入模组公开简介</Button>}
          <Textarea aria-label="本团背景草稿" value={draft} maxLength={8000} rows={4} disabled={disabled || publishing}
            onChange={(event) => { setDraft(event.target.value); setError(undefined); }} />
          {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className="h-8 text-xs" disabled={disabled || publishing || !draft.trim()}>公开并置顶给全桌</Button>
            <Button type="button" variant="ghost" className="h-8 text-xs" disabled={publishing}
              onClick={() => { setDraft(undefined); setError(undefined); }}>取消编辑</Button>
          </div>
        </form>
      : briefing?.text && onOpenCharacters && <Button type="button" variant="ghost" onClick={onOpenCharacters}>按本团要求检查调查员</Button>}
    </div>}
  </section>;
}

function isHumanRecordEvent(event: RoomEventV2): boolean {
  switch (event.type) {
    case "table.action": return !event.payload.action.kind.startsWith("activity.canvas.") && !event.payload.action.kind.endsWith(".move");
    case "board.created":
    case "board.updated":
    case "board.activated":
    case "board.item.upserted":
    case "board.item.removed":
    case "board.edge.upserted":
    case "board.edge.removed":
    case "board.fog.revealed":
    case "audience.expanded":
    case "table.seat.updated":
    case "table.seat.claimed":
    case "table.seat.released":
    case "table.seat.character.assigned":
    case "table.seat.image.updated":
      return false;
    case "room.settings.updated":
      return event.payload.characterBriefing !== undefined;
    default:
      return true;
  }
}

function humanRecordCategory(event: RoomEventV2): Exclude<HumanRecordCategory, "all"> {
  switch (event.type) {
    case "table.action": {
      const action = event.payload.action;
      if (isTableCheckAction(action)) return "checks";
      if (action.kind.startsWith("story.") || action.kind === "activity.location.publish" || action.kind === "activity.investigation.reveal") return "discoveries";
      return "status";
    }
    case "chat.message":
    case "npc.session.message":
      return "dialogue";
    case "dice.result":
    case "check.requested":
    case "check.authorized":
    case "check.closed":
    case "check.outcome.described":
      return "checks";
    case "scene.focused":
    case "artifact.upserted":
    case "clue.claimed":
    case "clue.unclaimed":
      return "discoveries";
    case "entity.upserted":
      return event.payload.entity.kind === "character" ? "status" : "discoveries";
    default:
      return "status";
  }
}

function matchesHumanRecordQuery(event: RoomEventV2, query: string, world: RoomWorldStateV2): boolean {
  const terms = normalizeRecordSearch(query).split(/\s+/u).filter(Boolean);
  if (terms.length === 0) return true;
  const searchable = normalizeRecordSearch(humanRecordSearchText(event, world));
  return terms.every((term) => searchable.includes(term));
}

function humanRecordSearchText(event: RoomEventV2, world: RoomWorldStateV2): string {
  const parts: string[] = [event.sender.displayName];
  const appendCheckRequest = (requestId: string | undefined) => {
    if (!requestId) return;
    const request = world.checkRequests.get(requestId);
    if (request) parts.push(request.characterName, request.goal ?? "", request.approach ?? request.reason, request.suggestedSkillName ?? request.skillName);
  };
  switch (event.type) {
    case "table.action": {
      const action = event.payload.action;
      parts.push(tableActionLabel(action));
      if ("text" in action) parts.push(action.text);
      if ("body" in action) parts.push(action.body);
      if ("reason" in action) parts.push(action.reason);
      break;
    }
    case "chat.message":
      parts.push(event.payload.message);
      if (event.payload.persona) parts.push(event.payload.persona.name, "NPC");
      break;
    case "system.notice":
      parts.push(event.payload.message);
      break;
    case "dice.result":
      parts.push("检定", event.payload.reason, event.payload.result.expression, String(event.payload.result.total));
      appendCheckRequest(event.payload.checkRequestId);
      break;
    case "character.updated":
      parts.push("角色 状态 调查员", event.payload.character.name, event.payload.character.playerName, event.payload.character.occupation);
      break;
    case "check.requested":
      parts.push("检定 行动 目标 做法", event.payload.characterName, event.payload.goal ?? "", event.payload.approach ?? event.payload.reason, event.payload.suggestedSkillName ?? event.payload.skillName, String(event.payload.proposedTarget ?? ""));
      break;
    case "check.authorized":
      parts.push("检定", event.payload.skillName ?? "", difficultyLabel(event.payload.requiredDifficulty), String(event.payload.target), event.payload.note);
      appendCheckRequest(event.payload.requestId);
      break;
    case "check.closed":
      parts.push("检定", event.payload.outcome, event.payload.note);
      appendCheckRequest(event.payload.requestId);
      break;
    case "check.outcome.described":
      parts.push("检定 结果 后果 叙述", event.payload.text);
      appendCheckRequest(event.payload.requestId);
      break;
    case "clue.claimed":
    case "clue.unclaimed": {
      parts.push("发现 线索 重点", event.payload.characterName);
      const artifact = world.artifacts.get(event.payload.artifactId);
      if (artifact) parts.push(artifact.title, artifact.body);
      break;
    }
    case "module.switched":
      parts.push("模组 状态", event.payload.title);
      break;
    case "scene.focused": {
      parts.push("发现 场景");
      const scene = world.entities.get(event.payload.sceneEntityId);
      if (scene) parts.push(scene.name, scene.description);
      break;
    }
    case "entity.upserted":
      parts.push("发现", roomEntityKindLabel(event.payload.entity.kind), event.payload.entity.name, event.payload.entity.description);
      break;
    case "artifact.upserted":
      parts.push("发现", artifactKindSearchLabel(event.payload.artifact.kind), event.payload.artifact.title, event.payload.artifact.description, event.payload.artifact.body);
      break;
    case "npc.session.upserted": {
      parts.push("人物 状态 交谈", event.payload.session.title, event.payload.session.description);
      const npc = world.entities.get(event.payload.session.npcEntityId);
      if (npc) parts.push(npc.name, npc.description);
      break;
    }
    case "npc.session.message": {
      parts.push("对话 发言", event.payload.spokenText);
      const conversation = world.npcSessions.get(event.payload.sessionId);
      if (conversation) {
        parts.push(conversation.title);
        const npc = world.entities.get(conversation.npcEntityId);
        if (npc) parts.push(npc.name);
      }
      break;
    }
    case "audio.cued":
      parts.push("音频 状态 播放", event.payload.loop ? "循环" : "");
      break;
    case "audio.stopped":
      parts.push("音频 状态 停止");
      break;
    default:
      break;
  }
  return parts.filter(Boolean).join(" ");
}

function normalizeRecordSearch(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase();
}

function artifactKindSearchLabel(kind: RoomArtifactV2["kind"]): string {
  switch (kind) {
    case "document": return "文档";
    case "clue": return "线索";
    case "handout": return "手记";
    case "note": return "笔记";
    case "image": return "图片";
    case "file": return "文件";
    case "map-background": return "地图 背景";
    case "location-background": return "地点 背景";
    case "npc-portrait": return "人物 肖像";
    case "handout-image": return "手记 图片";
    case "ambience-audio": return "氛围 音频";
    case "other": return "其他";
  }
}

function isLiveStoryEvent(event: RoomEventV2): boolean {
  if (stagePresentationV2(event) === "silent") return false;
  switch (event.type) {
    case "dice.result": return !/^车卡(?:$|\s|[·：:])/u.test(event.payload.reason ?? "");
    case "table.action": return event.audience.kind === "room" && !["activity.entry.ready","activity.entry.choose","activity.investigation.ready","checkTable.ready","checkTable.choose","checkTable.advance","checkTable.configure"].includes(event.payload.action.kind);
    case "chat.message":
    case "system.notice":
    case "check.requested":
    case "check.authorized":
    case "check.closed":
    case "check.outcome.described":
    case "scene.focused":
    case "entity.upserted":
    case "artifact.upserted":
    case "npc.session.message":
      return true;
    default:
      return false;
  }
}

function publishedCaseFileId(event: RoomEventV2): string | undefined {
  if (event.type === "table.action" && event.payload.action.kind === "story.clue.publish") return event.payload.action.artifactId;
  if (event.type === "artifact.upserted" && event.payload.artifact.audience.kind === "room" && isCaseFileArtifactKind(event.payload.artifact.kind)) return event.payload.artifact.artifactId;
  return undefined;
}

function isCaseFileArtifactKind(kind: RoomArtifactV2["kind"]): boolean {
  return kind === "clue" || kind === "handout" || kind === "note";
}

/**
 * One accent per event family so the story stream can be scanned by color:
 * 情境推进 brass, 地点 emerald, 人物 violet, 公布的线索/资料 sky, 检定 amber.
 */
function eventAccentClass(event: RoomEventV2): string {
  switch (event.type) {
    case "scene.focused":
      return "border-brass/50";
    case "entity.upserted":
      return event.payload.entity.kind === "location"
        ? "border-emerald-700/60"
        : event.payload.entity.kind === "npc"
          ? "border-violet-700/60"
          : event.payload.entity.kind === "scene"
            ? "border-brass/50"
            : "border-zinc-800/80";
    case "artifact.upserted":
    case "clue.claimed":
    case "clue.unclaimed":
      return "border-sky-800/60";
    case "dice.result":
    case "check.requested":
    case "check.authorized":
    case "check.closed":
    case "check.outcome.described":
      return "border-amber-800/50";
    case "npc.session.message":
      return "border-violet-700/60";
    case "chat.message":
      return event.payload.persona ? "border-violet-700/60" : "border-zinc-800/80";
    default:
      return "border-zinc-800/80";
  }
}

function stageUpdate(event: RoomEventV2) {
  if (event.type === "entity.upserted" && event.payload.updateMode) {
    return { mode: event.payload.updateMode, id: event.payload.entity.entityId, text: event.payload.entity.description };
  }
  if (event.type === "table.action" && event.payload.updateMode && event.payload.action.kind === "activity.location.publish") {
    return { mode: event.payload.updateMode, id: event.payload.action.locationId, text: event.payload.action.text };
  }
}

function useStageBroadcast(events: readonly RoomEventV2[], stageId: string | undefined, paused: boolean) {
  const latest = events.at(-1)?.sequence ?? 0;
  const previous = useRef(latest);
  const [flash, setFlash] = useState<string>();
  useEffect(() => {
    const from = previous.current;
    previous.current = latest;
    if (!stageId || paused || !from || latest <= from) return;
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event.sequence <= from || event.type === "scene.focused") break;
      const update = stageUpdate(event);
      if (!update || update.id !== stageId) continue;
      if (update.mode === "state_change" && Math.abs(Date.now() - Date.parse(event.occurredAt)) < 15000) setFlash(event.eventId);
      else setFlash(undefined);
      break;
    }
  }, [events, latest, stageId, paused]);
  useEffect(() => { setFlash(undefined); }, [stageId, paused]);
  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(undefined), 3200);
    return () => window.clearTimeout(timer);
  }, [flash]);
  return flash;
}

function V2EventCard({
  event,
  live = false,
  animate,
  onRequestCheck,
  views = [],
  resolveAsset,
}: {
  event: RoomEventV2;
  live?: boolean;
  animate?: boolean;
  onRequestCheck?(): void;
  views?: readonly RoomEventViewV2[];
  resolveAsset?: (asset: AssetDescriptorV1) => Promise<string>;
}) {
  const persona = event.type === "chat.message" ? event.payload.persona : undefined;
  if (event.type === "entity.upserted" && stagePresentationV2(event) === "banner") {
    const { name, description } = event.payload.entity;
    const label = <span className="text-brass">✦ {publicSceneText(name)} 出现在现场</span>;
    return <div className="mx-auto w-full max-w-lg border-y border-brass/20 bg-gradient-to-r from-transparent via-brass/10 to-transparent py-2 text-center text-xs">
      {description ? <details><summary className="cursor-pointer">{label}</summary>
        <ModuleRichText className="px-4 pt-2 text-left leading-5 text-zinc-300" text={publicSceneText(description)} /></details> : label}
    </div>;
  }
  const update = stageUpdate(event);
  if (update) return <div className={update.mode === "description" ? "px-3 py-1 text-xs text-zinc-400"
    : "rounded-md border-l-2 border-brass bg-brass/10 p-3 text-sm text-brass " + (animate ? "motion-safe:animate-[pulse_1s_ease-in-out_2]" : "")}>
    <b>{update.mode === "description" ? "场景描述已更新" : "✦ 场景状态变化"}</b>
    <ModuleRichText text={publicSceneText(update.text ?? "")} />
  </div>;
  if (live && event.type === "chat.message") {
    const name = persona?.name ?? event.sender.displayName;
    const role = persona ? "NPC" : isKeeperV2(event.sender) ? "KP" : undefined;
    return <article className="min-w-0 py-1 px-1 sm:px-2">
      <header className="mb-0.5 flex items-baseline gap-2 text-xs">
        <span className={role ? "font-semibold text-brass" : "font-semibold text-zinc-300"}>{name}</span>
        {role && <span className="text-[10px] text-zinc-400">{role}</span>}
        {event.perceivedAt && <span className="min-w-0 truncate text-zinc-400" title={event.perceivedAt}>{event.perceivedAt}</span>}
        {event.audience.kind !== "room" && <span className="text-[10px] text-zinc-400">限定可见</span>}
        <time dateTime={event.occurredAt} className="text-[10px] text-zinc-500">
          {new Date(event.occurredAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </time>
        {onRequestCheck && <button type="button" className="shrink-0 rounded px-2 py-1 text-brass hover:bg-brass/10 focus-visible:underline"
          onClick={onRequestCheck}>🎲 要求检定</button>}
      </header>
      {event.payload.references?.map(reference => <PublicEventReferenceV2 key={reference.eventId} reference={reference} views={views}/>)}
      <p className="whitespace-pre-wrap break-words text-sm leading-6 text-ink">{event.payload.message}</p>
    </article>;
  }
  return <article className={`rounded-xl border border-l-4 bg-zinc-900/55 px-4 py-3 ${eventAccentClass(event)}`}><header className="mb-1.5 flex items-center gap-2 text-xs text-zinc-500"><span className={`font-medium ${persona ? "text-brass" : "text-zinc-300"}`}>{persona ? persona.name : event.sender.displayName}</span>{!persona && <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[9px]">{isKeeperV2(event.sender) ? "KP" : event.sender.gameRole === "unassigned" ? "未分工" : "调查员"}</span>}{persona && <span className="rounded bg-brass/15 px-1.5 py-0.5 text-[9px] font-semibold text-brass">NPC</span>}<time>{new Date(event.occurredAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></header><div className="text-sm leading-6 text-ink">{event.type === "chat.message" && event.payload.references?.map(reference=><PublicEventReferenceV2 key={reference.eventId} reference={reference} views={views}/>)}{eventBody(event, views, resolveAsset)}</div></article>;
}

function RoomErrorNoticeV2({ error, onDismiss }: { error: string; onDismiss(): void }) {
  const readable = formatRoomBannerError(error);
  return <div role="alert" className="flex items-start justify-between gap-3 border-b border-amber-900 bg-amber-950/30 px-5 py-3 text-xs text-amber-200">
    <div>
      <p>{readable}</p>
      {readable !== error && <details className="mt-2 text-amber-200/70"><summary className="cursor-pointer">查看失败原因</summary><p className="mt-1 break-words">{error}</p></details>}
    </div>
    <button type="button" className="shrink-0 rounded p-1 hover:bg-amber-900/40" aria-label="关闭错误提示" onClick={onDismiss}><X className="h-3.5 w-3.5" /></button>
  </div>;
}

function eventBody(
  event: RoomEventV2,
  views: readonly RoomEventViewV2[],
  resolveAsset?: (asset: AssetDescriptorV1) => Promise<string>,
): React.ReactNode {
  switch (event.type) {
    case "table.action": {
      const action = event.payload.action;
      if (action.kind === "activity.location.edge.add" || action.kind === "activity.location.edge.remove") {
        const reference = publicReferenceForEvent(event);
        const presentation = reference && resolvePublicEventReference(reference, views);
        if (presentation) return <p>{presentation.title}</p>;
      }
      return <p>{tableActionLabel(action)}</p>;
    }
    case "chat.message": return <p className="whitespace-pre-wrap">{event.payload.message}</p>;
    case "system.notice": return <p>{event.payload.message}</p>;
    case "dice.result": return <p><b className="text-brass">{event.payload.result.total}</b><span className="ml-2 text-zinc-400">{event.payload.reason || event.payload.result.expression}</span>{event.payload.result.kind === "percentile" && event.payload.result.check && <span className={event.payload.result.check.success ? "ml-2 text-emerald-300" : "ml-2 text-red-300"}>{checkOutcomeLabel(event.payload.result.check.outcome)} · {event.payload.result.check.success ? "通过" : "未通过"}</span>}</p>;
    case "character.updated": return <p>更新角色卡：<b>{event.payload.character.name}</b></p>;
    case "table.opened": return <p>大家围桌，选择各自的分工</p>;
    case "table.member.joined": return <p>{event.payload.displayName} 已入座，等待选择分工</p>;
    case "table.member.updated": return <p>调整桌上分工：{event.payload.gameRole === "keeper" ? "KP" : event.payload.gameRole === "investigator" ? "调查员" : "未分工"}</p>;
    case "table.seat.ai.assigned": return <p>安排 AI：{event.payload.displayName} · {event.payload.gameRole === "keeper" ? "KP" : "调查员"}</p>;
    case "table.seat.updated": return <p>设置座位：{event.payload.name}</p>;
    case "table.seat.claimed": return <p>选择了调查员座位</p>;
    case "table.seat.released": return <p>腾出了调查员座位</p>;
    case "table.seat.image.updated": return <p>{event.payload.asset ? "更新" : "移除"}席位{event.payload.slot === "avatar" ? "头像" : "封面"}</p>;
    case "table.seat.character.assigned": return <p>{event.payload.character ? `放置角色卡：${event.payload.character.name}` : "取下座位上的角色卡"}</p>;
    case "check.requested": return <div><p>{isKeeperV2(event.sender) ? "KP 为" : ""}<b>{event.payload.characterName}</b>{isKeeperV2(event.sender) ? "发起检定" : "提交行动"}：{event.payload.goal ?? event.payload.reason}</p><p className="mt-1 text-zinc-400">做法：{event.payload.approach ?? event.payload.reason}{event.payload.suggestedSkillName ? ` · 建议 ${event.payload.suggestedSkillName}${event.payload.proposedTarget ? ` ${event.payload.proposedTarget}` : ""}` : ""}</p></div>;
    case "check.authorized": return <p>KP 允许检定：{event.payload.skillName ? <><b>{event.payload.skillName}</b> · </> : null}目标 <b>{event.payload.target}</b> · {difficultyLabel(event.payload.requiredDifficulty)}</p>;
    case "check.closed": return <p>{event.payload.outcome === "no-roll" ? "KP 判断无需掷骰，直接推进" : event.payload.outcome === "declined" ? "KP 判断这项行动当前不可行" : isKeeperV2(event.sender) ? "KP 撤回了这次裁定" : "调查员撤回了行动申请"}{event.payload.note ? `：${event.payload.note}` : ""}</p>;
    case "check.outcome.described": return <div><p className="text-[10px] font-semibold uppercase tracking-wide text-emerald-400">本次行动的叙述结果</p><p className="mt-1 whitespace-pre-wrap">{event.payload.text}</p></div>;
    case "clue.claimed": return <p><b>{event.payload.characterName}</b> 将一条公开线索加入了自己的线索栏</p>;
    case "clue.unclaimed": return <p><b>{event.payload.characterName}</b> 将一条公开线索移出了自己的重点</p>;
    case "module.switched": return <p>本次调查改用模组：<b>{event.payload.title}</b></p>;
    case "room.settings.updated": return event.payload.characterBriefing ? <p className="whitespace-pre-wrap">KP 更新了本团车卡说明：{event.payload.characterBriefing.text}</p> : <p>房间新内容默认设为{event.payload.defaultVisibility === "public" ? "公开" : "秘密"}</p>;
    case "scene.focused": return <p>{event.payload.announcement ?? "KP 推进了当前情境"}</p>;
    case "entity.upserted": return <div><b>{event.payload.entity.name}</b><p className="mt-1 whitespace-pre-wrap text-zinc-400">{event.payload.entity.description}</p></div>;
    case "artifact.upserted": return <div><b>{event.payload.artifact.title}</b><p className="mt-1 whitespace-pre-wrap text-zinc-400">{event.payload.artifact.body}</p><ArtifactAttachmentViewerV2 artifact={event.payload.artifact} resolveAsset={resolveAsset} compact /></div>;
    case "board.created": return <p>新建画面：<b>{event.payload.board.name}</b></p>;
    case "board.updated": return <p>调整画面：<b>{event.payload.board.name}</b></p>;
    case "board.activated": return <p>切换当前画面</p>;
    case "board.item.upserted": return <p>移动或放置：<b>{event.payload.item.label || event.payload.item.itemId}</b></p>;
    case "board.item.removed": return <p>从当前画面移除一项内容</p>;
    case "board.edge.upserted": return <p>添加关系线{event.payload.edge.label ? `：${event.payload.edge.label}` : ""}</p>;
    case "board.edge.removed": return <p>移除关系线</p>;
    case "board.fog.revealed": return <p>揭示一块迷雾区域</p>;
    case "audience.expanded": return <p>扩大一项内容的可见范围</p>;
    case "npc.session.upserted": return <p>{event.payload.session.status === "closed" ? "结束交谈" : event.payload.session.status === "paused" ? "暂停交谈" : "开始交谈"}：<b>{event.payload.session.title}</b></p>;
    case "npc.session.message": return <p><b>{event.payload.role === "npc" ? "NPC" : event.payload.role === "human" ? event.sender.displayName : "系统"}：</b>{event.payload.spokenText}</p>;
    case "audio.cued": return <p>开始播放本地音频{event.payload.loop ? "（循环）" : ""}</p>;
    case "audio.stopped": return <p>停止音频</p>;
  }
}

function draftAudience(secret: boolean, seat: SeatV2, canKeep: boolean): AudienceV2 {
  if (!secret) return { kind: "room" };
  return canKeep ? { kind: "host" } : { kind: "seats", seatIds: [seat.seatId] };
}

function canSeatMoveBoardItem(
  world: RoomWorldStateV2,
  board: BoardV1,
  item: BoardItemV1,
  session: RoomSessionV2 | undefined,
): boolean {
  if (!session) return false;
  if (sessionCanKeep(session)) return true;
  if (item.locked) return false;
  if (board.kind === "evidence") return true;
  if (item.reference.kind !== "entity") return false;
  const entity = world.entities.get(item.reference.entityId);
  if (!entity || entity.kind !== "character") return false;
  if (typeof entity.data.ownerSeatId === "string") {
    return entity.data.ownerSeatId === session.localSeat.seatId;
  }
  if (typeof entity.data.characterId !== "string") return false;
  return world.latestCharacters.get(entity.data.characterId)?.ownerPeerId === session.localSeat.seatId;
}

// 只读公开名片，保留房间实例身份。不同模组、不同实例和私密草稿不能相互覆盖。
function stageEntity(world: RoomWorldStateV2, entity: RoomEntityV2): RoomEntityV2;
function stageEntity(world: RoomWorldStateV2, entity?: RoomEntityV2): RoomEntityV2 | undefined;
function stageEntity(world: RoomWorldStateV2, entity?: RoomEntityV2) {
  if (!entity || (entity.kind !== "npc" && entity.kind !== "location") || entity.audience.kind !== "room") return entity;
  const ref = entity.data.sourceRef;
  const moduleId = world.activeModule?.moduleId ?? world.sessionId ?? world.roomId;
  const id = ref && typeof ref === "object" && "moduleId" in ref && ref.moduleId === moduleId
    && "kind" in ref && ref.kind === entity.kind && "id" in ref && typeof ref.id === "string" ? ref.id : entity.entityId;
  const profile = moduleId ? world.publicEntityProfiles.get(publicEntityProfileKeyV2(moduleId, entity.kind, id)) : undefined;
  const current = profile?.roomEntityId === entity.entityId ? profile : entity;
  return { ...entity, name: publicSceneText(current.name), description: publicSceneText(current.description),
    artifactIds: [...current.artifactIds] };
}

function intersectionAudience(left: AudienceV2, right: AudienceV2): AudienceV2 {
  if (left.kind === "host" || right.kind === "host") return { kind: "host" };
  if (left.kind === "room") return right;
  if (right.kind === "room") return left;
  const seats = left.seatIds.filter((seatId) => right.seatIds.includes(seatId));
  return seats.length > 0 ? { kind: "seats", seatIds: seats } : { kind: "host" };
}

function LiveRoomConnectionDetails({ session, ...details }: ComponentProps<typeof RoomConnectionDetails> & { session: RoomSessionV2 }) {
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const attachPanel = useCallback((root: HTMLDivElement | null) => {
    setPanel(root?.querySelector<HTMLElement>('[role="region"][aria-label="房间连接详情"]') ?? null);
  }, []);
  const [, refreshPreference] = useReducer((revision: number) => revision + 1, 0);

  return <div className="contents" ref={attachPanel}>
    <RoomConnectionDetails {...details} />
    {panel && /^wss?:\/\//i.test(details.room.relayUrl) && typeof session.isForceRelay === "function" && createPortal(
      <label className="mt-3 flex cursor-pointer items-start gap-2 border-t border-zinc-800 pt-3 text-zinc-200">
        <input type="checkbox" className="mt-0.5 accent-brass" checked={session.isForceRelay()}
          onChange={(event) => {
            const enabled = event.currentTarget.checked;
            session.setForceRelay(enabled);
            writeForceRelayPreference(enabled);
            refreshPreference();
          }} />
        始终使用中继连接
      </label>, panel,
    )}
  </div>;
}

function pathLabel(path: ConnectionPath | undefined): string {
  if (path === "direct") return "在线";
  if (path === "relay") return "在线（备用连接）";
  if (path === "connecting") return "正在连接";
  // This helper is only called for a seat that currently has an authenticated
  // peer ID. The path callback can arrive a tick later than presence.
  return path === "offline" ? "离线" : "在线（连接方式确认中）";
}

function useManagedAssetUrl(
  asset: AssetDescriptorV1 | undefined,
  resolveAsset?: (asset: AssetDescriptorV1) => Promise<string>,
): { url?: string; state: "absent" | "loading" | "ready" | "error" } {
  const [resolved, setResolved] = useState<{
    assetId?: string;
    url?: string;
    state: "loading" | "ready" | "error";
  }>({ state: "loading" });
  useEffect(() => {
    let cancelled = false;
    setResolved({ assetId: asset?.assetId, state: "loading" });
    if (!asset || !hasManagedAssetStore()) return () => { cancelled = true; };
    void (resolveAsset ? resolveAsset(asset) : resolveManagedAssetUrl(asset.assetId)).then((next) => {
      if (!cancelled) setResolved({ assetId: asset.assetId, url: next, state: "ready" });
    }).catch(() => {
      if (!cancelled) setResolved({ assetId: asset.assetId, state: "error" });
    });
    return () => { cancelled = true; };
  }, [asset?.assetId, resolveAsset]);
  if (!asset) return { state: "absent" };
  if (!hasManagedAssetStore()) return { state: "error" };
  if (resolved.assetId !== asset.assetId) return { state: "loading" };
  return resolved;
}

function safeName(value: string): string {
  return value.replace(/[<>:"/\\|?*]/g, "_");
}

function exportFormatLabel(format: "md" | "html"): string {
  return format === "md" ? "文字记录" : "网页记录";
}

function offlineMediaExportNote(
  assets: Awaited<ReturnType<typeof prepareTranscriptAssetsV2>> | undefined,
): string {
  if (!assets || assets.length === 0) return "";
  const embedded = assets.filter(({ base64 }) => base64 !== undefined).length;
  const omitted = assets.length - embedded;
  return ` 离线媒体已嵌入 ${embedded} 个${omitted > 0 ? `，另有 ${omitted} 个在网页中标明未嵌入原因` : ""}。`;
}

// 公开称呼可能比引用 ID 长，按道具协议上限截断后不保留半个 UTF-16 代理对。
function inventoryText(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

export async function prepareModuleInventory(modulePackage: ModulePackageV1): Promise<InventoryModuleItemV2[]> {
  const { moduleId, revision } = modulePackage;
  const v2 = extractModuleV2Blueprint(modulePackage);
  const publicText = createPublicTextResolver(modulePackage);
  const items = v2 ? v2.items.filter(item => item.portable).map(item => ({
    id: item.id, name: inventoryText(publicText(item.publicName), 240) || "道具", description: publicText(item.publicAppearance),
  })) : modulePackage.items ?? [];
  return Promise.all(items.map(async item => {
    // Use an opaque source reference to find the same published item after reloads.
    const bytes = new TextEncoder().encode(JSON.stringify([moduleId, revision, item.id]));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const reference = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
    return { name: item.name, description: inventoryText(item.description, 8000), sourceItemId: `module-item-${reference}`,
      legacySourceItemId: item.id, sourceModuleId: moduleId, sourceRevision: revision };
  }));
}

function moduleImageAssets(modulePackage: ModulePackageV1 | undefined): Array<{
  asset: AssetDescriptorV1;
  label: string;
}> {
  if (!modulePackage) return [];
  try {
    const seen = new Set<string>();
    return storedCocmodContents(modulePackage).assets.flatMap((asset, index) => {
      if (!asset.mediaType.startsWith("image/") || seen.has(asset.assetId)) return [];
      seen.add(asset.assetId);
      const dimensions = asset.width && asset.height ? ` · ${asset.width} × ${asset.height}` : "";
      return [{ asset, label: `模组图片 ${index + 1}${dimensions}` }];
    });
  } catch {
    // A malformed hand-edited extension must not take down the live room. The
    // module editor remains the place to repair package metadata.
    return [];
  }
}

function defaultBoardName(kind: "scene" | "map"): string {
  switch (kind) {
    case "map": return "新的调查地图";
    case "scene": return "新的调查场景";
  }
}

function roomEntityKindLabel(kind: RoomEntityV2["kind"]): string {
  switch (kind) {
    case "location": return "地点";
    case "npc": return "人物";
    case "character": return "调查员";
    case "clue": return "线索";
    case "handout": return "手记";
    case "scene": return "场景";
    case "custom": return "其他";
  }
}

function roomImageTargetOptions(kind: CodexImageJobKind, world: RoomWorldStateV2): Array<{ value: string; label: string }> {
  if (kind === "textlessMap") {
    return [...world.boards.values()]
      .filter((board) => board.kind === "map" && !board.archived)
      .map((board) => ({ value: `board:${board.boardId}`, label: `地图“${board.name}”的背景` }));
  }
  const entityKind = kind === "location" ? "location" : kind === "npc" ? "npc" : kind === "character" ? "character" : undefined;
  if (!entityKind) return [];
  return [...world.entities.values()]
    .filter((entity) => entity.kind === entityKind)
    .map((entity) => ({ value: `entity:${entity.entityId}`, label: `${roomEntityKindLabel(entity.kind)}“${entity.name}”` }));
}

function imageTargetEmptyMessage(kind: CodexImageJobKind): string {
  if (kind === "textlessMap") return "还没有可用地图。先在现场创建一张“方位地图”，再来生成无文字底图。";
  if (kind === "npc") return "还没有已经介绍到房间的人物。先从模组导演台发布 NPC，再为他生成肖像。";
  if (kind === "character") return "还没有可用的调查员形象位置。先让玩家带入角色并把角色放进现场。";
  if (kind === "cover") return "模组封面属于备团资料，不会在房间里生成或绑定。";
  return "还没有已经公开到房间的地点。先从模组导演台发布地点，再生成它的背景图。";
}

function imageCapabilityMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (/desktop|桌面|安全桥/i.test(detail)) return "当前网页不能生成图片。可使用桌面应用，或直接上传已有图片。";
  if (/login|auth|登录|凭据/i.test(detail)) return "Codex 尚未登录，完成登录后可生成图片；不影响其他功能。";
  return "图片生成暂不可用；不影响聊天、检定和场景推进。";
}

/** Composes an image description from the selected target's own sheet data plus the active module backdrop. */
function composeImageDescription(kind: CodexImageJobKind, target: string, world: RoomWorldStateV2): string {
  const backdrop = world.activeModule ? `模组《${world.activeModule.title}》的世界观与时代氛围。` : "";
  if (target.startsWith("board:")) {
    const board = world.boards.get(target.slice("board:".length));
    if (!board) return "";
    return [`${board.name}的俯视地图底图。`, board.description, backdrop].filter(Boolean).join(" ");
  }
  if (!target.startsWith("entity:")) return "";
  const entity = world.entities.get(target.slice("entity:".length));
  if (!entity) return "";
  const parts: string[] = [];
  if (kind === "character" && entity.kind === "character") {
    const characterId = typeof entity.data.characterId === "string" ? entity.data.characterId : undefined;
    const sheet = characterId ? world.latestCharacters.get(characterId) : undefined;
    if (sheet) {
      parts.push(`${sheet.name}，${sheet.age} 岁，职业：${sheet.occupation}。`);
      if (sheet.background.personalDescription) parts.push(sheet.background.personalDescription);
      if (sheet.background.traits) parts.push(`气质特点：${sheet.background.traits}。`);
    } else {
      parts.push(`调查员${entity.name}。`);
    }
  } else {
    parts.push(`${entity.name}。`);
    if (entity.description) parts.push(entity.description);
  }
  parts.push(backdrop);
  return parts.filter(Boolean).join(" ").slice(0, 4_000);
}

function formatNpcStats(values: Record<string, number>): string {
  return Object.entries(values).map(([name, value]) => `${name} ${value}${characteristicBandSuffix(name, value)}`).join(" · ");
}

function difficultyLabel(value: "regular" | "hard" | "extreme") {
  return value === "regular" ? "普通" : value === "hard" ? "困难" : "极难";
}

function checkOutcomeLabel(value: "critical" | "extreme" | "hard" | "regular" | "failure" | "fumble") {
  switch (value) {
    case "critical": return "大成功";
    case "extreme": return "极难成功";
    case "hard": return "困难成功";
    case "regular": return "普通成功";
    case "failure": return "失败";
    case "fumble": return "大失败";
  }
}

function clampAudio(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(maximum, Math.max(minimum, value));
}

function clampBoardScale(value: number): number {
  return Math.round(Math.min(3, Math.max(0.3, value)) * 10) / 10;
}

function normalizeRotation(value: number): number {
  return ((Math.round(value) % 360) + 360) % 360;
}

function audioStatusLabel(status: AudioSyncStatus): string {
  switch (status.status) {
    case "waiting": return "等待本地资源";
    case "playing": return status.loop ? "循环播放中" : "播放中";
    case "stopped": return "已停止";
    case "skipped": return `已跳过（${status.reason}）`;
    case "error": return `播放失败：${status.message}`;
  }
}

function audioAssetSummary(asset: AssetDescriptorV1): string {
  const size = asset.byteLength >= 1024 * 1024
    ? `${(asset.byteLength / (1024 * 1024)).toFixed(1)} MiB`
    : `${Math.max(1, Math.round(asset.byteLength / 1024))} KiB`;
  if (asset.durationMs === undefined) return `${size} · 时长将在本机读取后显示`;
  const totalSeconds = Math.round(asset.durationMs / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return `${minutes}:${seconds} · ${size}`;
}
