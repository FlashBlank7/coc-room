import { lazy, Suspense, useEffect, useRef, useState, type ContextType } from "react";
import { BookOpen, Home, MessageSquare, Settings, UserRound } from "lucide-react";
import {
  createRoomWorldStateV2,
  coc7CharacterSchema,
  deriveRoomWorldState,
  deriveRoomWorldStateFromViewsV2,
  projectRoomViewsForSeatV2,
  readChargenExtension,
  type ParticipantV1,
  type AssetDescriptorV1,
  type RoomCommandV1,
  type RelayIngress,
  type RoomEventV1,
  type RoomEventViewV2,
  type RoomWorldStateV2,
  type SeatV2,
  type Coc7Character,
} from "@coc-room/protocol";
import { getRepository, type RoomRecord } from "./data/repository";
import type { RoomSession } from "./network/RoomSession";
import type { RoomSessionV2, V2AuthenticationState } from "./network/RoomSessionV2";
import type { ConnectionPath } from "./network/RoomTransport";
import { LATE_APPROVED_QUEUE_LIMIT, useAppStore, type AppView, type ConnectionOptions, type RoomCreationModule } from "./store/app-store";
import { LobbyView } from "./views/LobbyView";
import { cn } from "./lib/cn";
import { isRoomHostAvailable } from "./lib/room-availability";
import { hasManagedAssetStore, managedAssetStoreKind, resolveManagedAssetUrl } from "./lib/asset-store";
import { SynchronizedAudioRuntime, type AudioSyncStatus } from "./lib/audio-sync";
import { ViewErrorBoundary } from "./components/ViewErrorBoundary";
import type { RoomAssetCoordinator } from "./network/RoomAssetCoordinator";
import type { LocalCharacterExecutionRequest, RoomAiJobCoordinator } from "./ai/room-ai-job-coordinator";
import { CharacterAiRequestsContext, HostCharacterRequests, type CharacterAiRequestOptions, type HostCharacterDraftRequest } from "./components/characters/HostCharacterRequests";
import type { SoloRoomRuntime } from "./network/solo-session";
import type { SoloKeeperEngine } from "./ai/solo-keeper-engine";
import { SoloKeeperControls } from "./components/SoloKeeperControls";
import { useTableAi } from "./components/useTableAi";
import { createRelayRoom, localTableUrl } from "./lib/room-relay";
import { readForceRelayPreference } from "./network/RoomTransport";
import { ActionError, classifyActionError } from "./lib/action-error";
import { isLoopbackRelayUrl } from "./lib/relay-url";

// The lobby is the only unconditional first screen. Preparation, character
// management, settings, and both room generations are fetched when the user
// actually opens them, keeping their editors/canvases/package tooling out of
// the startup request without changing the in-app navigation model or HMR.
const RoomView = lazy(async () => ({ default: (await import("./views/RoomView")).RoomView }));
const RoomViewV2 = lazy(async () => ({ default: (await import("./views/RoomViewV2")).RoomViewV2 }));
const ModulesView = lazy(async () => ({ default: (await import("./views/ModulesView")).ModulesView }));
const SettingsView = lazy(async () => ({ default: (await import("./views/SettingsView")).SettingsView }));
const CharactersView = lazy(async () => ({ default: (await import("./views/CharactersView")).CharactersView }));

async function executeWithLocalSettings(request: LocalCharacterExecutionRequest, signal: AbortSignal) {
  const { TauriCharacterDraftExecutor } = await import("./ai/tauri-character-draft-executor");
  const settings = useAppStore.getState();
  return new TauriCharacterDraftExecutor().executeCharacterDraft({
    ...request, provider: settings.parserProvider,
    model: settings.parserProvider === "codex" ? settings.codexModel : settings.deepseekModel,
  }, signal);
}

type AppHydrationState =
  | { status: "loading" }
  | { status: "ready" }
  | { status: "failed"; message: string };

interface PendingConnectionAttempt {
  id: number;
  disposed: boolean;
  session?: { stop(): void };
  assetCoordinator?: RoomAssetCoordinator;
  aiCoordinator?: RoomAiJobCoordinator;
  soloRuntime?: SoloRoomRuntime;
  soloEngine?: SoloKeeperEngine;
  soloHostAssets?: RoomAssetCoordinator;
}

class SupersededConnectionAttemptError extends Error {
  constructor() {
    super("正在处理新的入房操作。");
    this.name = "AbortError";
  }
}

function disposePendingConnectionAttempt(attempt: PendingConnectionAttempt | undefined): void {
  if (!attempt || attempt.disposed) return;
  attempt.disposed = true;
  attempt.aiCoordinator?.shutdown();
  attempt.soloEngine?.dispose();
  attempt.soloHostAssets?.dispose();
  attempt.soloRuntime?.stop();
  attempt.assetCoordinator?.dispose();
  attempt.session?.stop();
}

const navigation: Array<{ id: AppView; label: string; icon: typeof Home }> = [
  { id: "lobby", label: "开始", icon: Home },
  { id: "room", label: "调查现场", icon: MessageSquare },
  { id: "characters", label: "我的调查员", icon: UserRound },
  { id: "modules", label: "KP 备团", icon: BookOpen },
  { id: "settings", label: "设置", icon: Settings },
];

export function App() {
  const webDevelopmentMode = managedAssetStoreKind() === "web-development";
  const activeView = useAppStore((state) => state.activeView);
  const setActiveView = useAppStore((state) => state.setActiveView);
  const currentRoom = useAppStore((state) => state.currentRoom);
  const previousRoom = useAppStore(state => state.previousRoom);
  const lateAssist = useAppStore(state => state.lateApprovedCharacterAssist);
  const connectionPhase = useAppStore((state) => state.connectionPhase);
  const participants = useAppStore((state) => state.participants);
  const paths = useAppStore((state) => state.paths);
  const relayConnected = useAppStore((state) => state.relayConnected);
  const connectionError = useAppStore((state) => state.connectionError);
  const setConnectionError = useAppStore((state) => state.setConnectionError);
  const beginConnection = useAppStore((state) => state.beginConnection);
  const enterRoom = useAppStore((state) => state.enterRoom);
  const leaveRoomState = useAppStore((state) => state.leaveRoom);
  const [hydration, setHydration] = useState<AppHydrationState>({ status: "loading" });
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const [session, setSession] = useState<RoomSession>();
  const [sessionV2, setSessionV2] = useState<RoomSessionV2>();
  const [mountFailure, setMountFailure] = useState<{
    session: RoomSessionV2; selection: RoomCreationModule; message: string; retrying?: boolean;
  }>();
  const [viewsV2, setViewsV2] = useState<RoomEventViewV2[]>([]);
  const [worldV2, setWorldV2] = useState<RoomWorldStateV2>(() => createRoomWorldStateV2());
  const tableAi = useTableAi(sessionV2, worldV2);
  const [enablingNetwork, setEnablingNetwork] = useState(false);
  const [failedLoopbackOrigin, setFailedLoopbackOrigin] = useState<string>();
  const localCharacterRuns = useRef(new Set<AbortController>());
  const gameRole = worldV2.sharedTable
    ? worldV2.members.get(currentRoom?.localSeatId ?? "")?.gameRole ?? "unassigned"
    : currentRoom?.localRole === "host" ? "keeper" : "investigator";
  const canPrepare = !currentRoom || gameRole === "keeper";
  const navigate = (view: AppView) => {
    if (view === "modules" && currentRoom && canPrepare) {
      // 无论从哪个页面进入，都以当前桌的修订为准。旧版房间从已确认事件读取。
      const state = useAppStore.getState();
      const target = sessionV2 ? worldV2.activeModule : session && deriveRoomWorldState(state.events).activeModule;
      if (target) return state.openKeeperPreparation(target);
    }
    setActiveView(view);
  };
  const visibleNavigation = navigation
    .filter(({ id }) => id !== "room" || (currentRoom && connectionPhase !== "connecting"))
    .filter(({ id }) => id !== "modules" || canPrepare)
    .map(item => item.id === "lobby" && currentRoom && connectionPhase !== "connecting" ? { ...item, label: "大厅" } : item);
  useEffect(() => {
    if (activeView === "modules" && !canPrepare) setActiveView("room");
  }, [activeView, canPrepare, setActiveView]);
  const [seatsV2, setSeatsV2] = useState<SeatV2[]>([]);
  const [relayIngress, setRelayIngress] = useState<RelayIngress>();
  const [authenticationV2, setAuthenticationV2] = useState<V2AuthenticationState>("waiting");
  const [isViewingLocalRecord, setIsViewingLocalRecord] = useState(false);
  const sessionRef = useRef<RoomSession>();
  const sessionV2Ref = useRef<RoomSessionV2>();
  const assetCoordinatorRef = useRef<RoomAssetCoordinator>();
  const aiCoordinatorRef = useRef<RoomAiJobCoordinator>();
  const soloRuntimeRef = useRef<SoloRoomRuntime>();
  const soloEngineRef = useRef<SoloKeeperEngine>();
  const soloHostAssetsRef = useRef<RoomAssetCoordinator>();
  const [soloEngine, setSoloEngine] = useState<SoloKeeperEngine>();
  const connectionAttemptIdRef = useRef(0);
  const previousNickname = useRef<string>();
  const pendingConnectionAttemptRef = useRef<PendingConnectionAttempt>();
  const [requestCharacterDraft, setRequestCharacterDraft] = useState<(prompt: string, playerName: string, options?: CharacterAiRequestOptions) => Promise<Coc7Character>>();
  const [hostCharacterRequests, setHostCharacterRequests] = useState<HostCharacterDraftRequest[]>([]);
  const [aiDraftStage, setAiDraftStage] = useState<string>();
  const [lateApprovedDraftQueue, setLateApprovedDraftQueue] = useState<Coc7Character[]>([]);
  const lateApprovedDraftJobs = useRef(new WeakMap<Coc7Character, string>());
  const lateApprovedDraft = lateApprovedDraftQueue[0];
  const enqueueLateApprovedDraft = (character: Coc7Character, jobId?: string) => {
    const jobs = lateApprovedDraftJobs.current;
    if (jobId) jobs.set(character, jobId);
    setLateApprovedDraftQueue(queue => {
      if (jobId && queue.some(candidate => jobs.get(candidate) === jobId)) return queue;
      return [...queue, character].slice(-LATE_APPROVED_QUEUE_LIMIT);
    });
  };
  const [resolveRoomAsset, setResolveRoomAsset] = useState<((asset: AssetDescriptorV1) => Promise<string>)>();
  // Ambience audio survives main-nav switches: the runtime lives with the
  // session here, not with the room view that unmounts on every tab change.
  const [audioStatus, setAudioStatus] = useState<AudioSyncStatus>();
  const [audioVolume, setAudioVolume] = useState(1);
  const [audioMuted, setAudioMuted] = useState(false);
  const audioRuntimeRef = useRef<SynchronizedAudioRuntime>();
  const resolveRoomAssetRef = useRef<typeof resolveRoomAsset>();
  resolveRoomAssetRef.current = resolveRoomAsset;

  useEffect(() => {
    if (!sessionV2) return;
    const runtime = new SynchronizedAudioRuntime({
      resolveAssetUrl: async (asset) => {
        const resolver = resolveRoomAssetRef.current;
        if (resolver) return resolver(asset);
        if (!hasManagedAssetStore()) return null;
        return resolveManagedAssetUrl(asset.assetId);
      },
      localVolume: 1,
      muted: false,
      onStatus: setAudioStatus,
    });
    audioRuntimeRef.current = runtime;
    setAudioVolume(1);
    setAudioMuted(false);
    return () => {
      if (audioRuntimeRef.current === runtime) audioRuntimeRef.current = undefined;
      runtime.dispose();
      setAudioStatus(undefined);
    };
  }, [sessionV2]);

  useEffect(() => {
    audioRuntimeRef.current?.setLocalVolume(audioVolume);
    audioRuntimeRef.current?.setMuted(audioMuted);
  }, [audioMuted, audioVolume, sessionV2]);

  useEffect(() => {
    const runtime = audioRuntimeRef.current;
    if (!runtime) return;
    for (const view of viewsV2) runtime.consumeView(view);
  }, [viewsV2]);
  const isV2PlayerRoom = Boolean(currentRoom && (currentRoom.protocolVersion ?? 1) === 2 && currentRoom.localRole === "player");
  const seatAuthFailedV2 = Boolean(isV2PlayerRoom && !isViewingLocalRecord && authenticationV2 === "failed");
  const hostPathV2 = currentRoom ? paths[currentRoom.hostPeerId] : undefined;
  // The transport only reports "offline" when it tears down an existing link,
  // so a host absent from the moment we joined never gets a path entry. Once
  // the relay is up and presence has arrived, a missing host seat is offline.
  const hostOfflineV2 = Boolean(isV2PlayerRoom && (
    hostPathV2 === "offline"
    || (hostPathV2 === undefined && relayConnected && seatsV2.length > 0 && !seatsV2.some((seat) => seat.role === "host"))
  ));
  const roomPaused = Boolean(currentRoom && !isViewingLocalRecord && (
    (currentRoom.protocolVersion ?? 1) === 2
      ? seatAuthFailedV2 || hostOfflineV2
      : !isRoomHostAvailable(currentRoom, participants, paths[currentRoom.hostPeerId])
  ));

  useEffect(() => {
    let active = true;
    setHydration({ status: "loading" });
    void getRepository().then(async (repository) => {
      const [rooms, modules, relayUrl, parserProvider, codexModel, deepseekModel, keeperInputMode, deepseekTeammateModel] = await Promise.all([
        repository.listRooms(),
        repository.listModules(),
        repository.getSetting("relayUrl"),
        repository.getSetting("moduleParserProvider"),
        repository.getSetting("codexModel"),
        repository.getSetting("deepseekModel"),
        repository.getSetting("keeperInputMode"),
        repository.getSetting("deepseekTeammateModel"),
      ]);
      if (!active) return;
      const state = useAppStore.getState();
      state.setRooms(rooms);
      state.setModules(modules.map((item) => item.package));
      if (relayUrl) state.setRelayUrl(relayUrl);
      if (parserProvider === "codex" || parserProvider === "deepseek") state.setParserProvider(parserProvider);
      if (codexModel !== undefined) state.setCodexModel(codexModel);
      if (deepseekModel) state.setDeepseekModel(deepseekModel);
      state.setKeeperInputMode(keeperInputMode === "compact" || keeperInputMode === "economy" ? keeperInputMode : "standard");
      state.setDeepseekTeammateModel(deepseekTeammateModel === "deepseek-flash" ? "deepseek-flash" : "follow");
      setHydration({ status: "ready" });
    }).catch((error) => {
      if (active) setHydration({ status: "failed", message: error instanceof Error ? error.message : String(error) });
    });
    return () => {
      active = false;
    };
  }, [hydrationAttempt]);

  useEffect(() => {
    return () => {
      for (const run of localCharacterRuns.current) run.abort();
      disposePendingConnectionAttempt(pendingConnectionAttemptRef.current);
      pendingConnectionAttemptRef.current = undefined;
      const liveSession = sessionRef.current;
      const liveSessionV2 = sessionV2Ref.current;
      const liveAiCoordinator = aiCoordinatorRef.current;
      const liveAssetCoordinator = assetCoordinatorRef.current;
      sessionRef.current = undefined;
      sessionV2Ref.current = undefined;
      aiCoordinatorRef.current = undefined;
      assetCoordinatorRef.current = undefined;
      liveAiCoordinator?.shutdown();
      soloEngineRef.current?.dispose();
      soloEngineRef.current = undefined;
      soloHostAssetsRef.current?.dispose();
      soloHostAssetsRef.current = undefined;
      soloRuntimeRef.current?.stop();
      soloRuntimeRef.current = undefined;
      liveAssetCoordinator?.dispose();
      liveSession?.stop();
      liveSessionV2?.stop();
      useAppStore.getState().leaveRoom();
    };
  }, []);

  if (hydration.status !== "ready") {
    return <AppStartupScreen hydration={hydration} onRetry={() => setHydrationAttempt((attempt) => attempt + 1)} />;
  }

  const stopLiveRuntime = () => {
    for (const run of localCharacterRuns.current) run.abort();
    const liveSession = sessionRef.current;
    const liveSessionV2 = sessionV2Ref.current;
    const liveAiCoordinator = aiCoordinatorRef.current;
    const liveAssetCoordinator = assetCoordinatorRef.current;
    sessionRef.current = undefined;
    sessionV2Ref.current = undefined;
    aiCoordinatorRef.current = undefined;
    assetCoordinatorRef.current = undefined;
    liveAiCoordinator?.shutdown();
    soloEngineRef.current?.dispose();
    soloEngineRef.current = undefined;
    soloHostAssetsRef.current?.dispose();
    soloHostAssetsRef.current = undefined;
    soloRuntimeRef.current?.stop();
    soloRuntimeRef.current = undefined;
    liveAssetCoordinator?.dispose();
    liveSession?.stop();
    liveSessionV2?.stop();
  };

  const clearSessionPresentation = (roomId?: string) => {
    setRequestCharacterDraft(undefined);
    setHostCharacterRequests([]);
    setAiDraftStage(undefined);
    setLateApprovedDraftQueue([]);
    lateApprovedDraftJobs.current = new WeakMap();
    useAppStore.getState().clearLateApprovedCandidates();
    setFailedLoopbackOrigin(undefined);
    setResolveRoomAsset(undefined);
    setSession(undefined);
    setSessionV2(undefined);
    setMountFailure(undefined);
    setSoloEngine(undefined);
    setViewsV2([]);
    setWorldV2(createRoomWorldStateV2(roomId));
    setSeatsV2([]);
    setRelayIngress(undefined);
  };

  // 只在本次新建的主持端会话上挂载。重连补初始化、手动卸下都没有重放入口。
  const mountInitialModule = async (target: RoomSessionV2, { initialGameRole, ...selection }: RoomCreationModule, assertOwner: () => void) => {
    const stored = await (await getRepository()).getModule(selection.moduleId, selection.revision);
    assertOwner();
    if (target.world.activeModule) return;
    if (!stored || stored.package.moduleId !== selection.moduleId || stored.package.revision !== selection.revision) {
      throw new Error(`本机缺少《${selection.title}》第 ${selection.revision} 版。请从原备份导入这一版模组。`);
    }
    await target.switchModule(selection);
    assertOwner();
    // 挂载已成功，选角失败只提示手动入座，不能重试挂载或放弃已创建的桌子。
    if (initialGameRole === "keeper") {
      try { await target.selectGameRole("keeper"); }
      catch {
        assertOwner();
        return "模组已选好，请点自己的座位选择本团分工。";
      }
    }
  };

  const retryMount = async () => {
    if (!mountFailure || mountFailure.retrying || mountFailure.session !== sessionV2Ref.current) return;
    const { session: target, selection } = mountFailure;
    setMountFailure({ ...mountFailure, retrying: true });
    try {
      const roleWarning = await mountInitialModule(target, selection, () => {
        if (sessionV2Ref.current !== target) throw new SupersededConnectionAttemptError();
      });
      if (sessionV2Ref.current === target) {
        setMountFailure(undefined);
        if (roleWarning) setConnectionError(roleWarning);
      }
    } catch (cause) {
      if (sessionV2Ref.current === target) setMountFailure({ session: target, selection, message: String(cause) });
    }
  };

  const connect = async (room: RoomRecord, nickname: string, options?: ConnectionOptions) => {
    const initialModuleSelection = options?.initializeTable && room.localRole === "host" && options.initialModuleSelection
      ? { ...options.initialModuleSelection } : undefined;
    const state = useAppStore.getState();
    if (state.currentRoom || !state.previousRoom) previousNickname.current = sessionV2Ref.current?.localSeat?.displayName ?? nickname;
    state.setPreviousRoom(state.currentRoom ?? state.previousRoom ?? state.rooms.find(saved => saved.id === room.id) ?? state.rooms[0]);
    const attempt: PendingConnectionAttempt = {
      id: connectionAttemptIdRef.current + 1,
      disposed: false,
    };
    connectionAttemptIdRef.current = attempt.id;
    const previousPendingAttempt = pendingConnectionAttemptRef.current;
    pendingConnectionAttemptRef.current = attempt;
    disposePendingConnectionAttempt(previousPendingAttempt);
    stopLiveRuntime();
    clearSessionPresentation(room.id);
    setAuthenticationV2(room.localRole === "host" ? "authenticated" : "waiting");
    beginConnection();

    const assertAttemptOwner = () => {
      if (pendingConnectionAttemptRef.current !== attempt || attempt.disposed) {
        throw new SupersededConnectionAttemptError();
      }
    };

    let repository: Awaited<ReturnType<typeof getRepository>> | undefined;
    try {
      repository = await getRepository();
      assertAttemptOwner();

      if ((room.protocolVersion ?? 1) === 2) {
        const [
          { RoomSessionV2: RoomSessionV2Runtime },
          { RoomAiJobCoordinator: RoomAiJobCoordinatorRuntime },
        ] = await Promise.all([
          import("./network/RoomSessionV2"),
          import("./ai/room-ai-job-coordinator"),
        ]);
        assertAttemptOwner();
        const soloRuntime = room.relayUrl === "local://solo"
          ? await (await import("./network/solo-session")).SoloRoomRuntime.create({ room, displayName: nickname, repository })
          : undefined;
        attempt.soloRuntime = soloRuntime;
        assertAttemptOwner();
        const localTransport = room.relayUrl === localTableUrl
          ? new (await import("./network/solo-local-transport")).SoloLocalTransportHub().create({
              peerId: room.localPeerId, displayName: nickname, role: "host",
            }, room.hostPeerId)
          : undefined;
        const next = soloRuntime?.player ?? new RoomSessionV2Runtime({ room, displayName: nickname, relayUrl: room.relayUrl,
          repository, transport: localTransport, seatSecret: options?.seatSecret,
          forceRelay: options?.forceRelay ?? readForceRelayPreference() });
        attempt.session = next;
        let active = false;
        const settings = useAppStore.getState();
        const aiProvider = settings.parserProvider;
        const aiModel = aiProvider === "codex" ? settings.codexModel : settings.deepseekModel;
        const aiCoordinator = new RoomAiJobCoordinatorRuntime({
          session: next,
          provider: aiProvider,
          model: aiModel,
          ...(next.isHost ? { executor: { executeCharacterDraft: executeWithLocalSettings } } : {}),
          onHostStatus: () => {
            if (active && sessionV2Ref.current === next) setHostCharacterRequests(aiCoordinator.listPendingApprovals());
          },
          onClientStatus: (status) => {
            if (!active || sessionV2Ref.current !== next) return;
            setAiDraftStage(status.message);
            if (status.status === "completed" && status.result && typeof status.result === "object"
              && "character" in status.result && !("binding" in status.result)) {
              const candidate = coc7CharacterSchema.safeParse(status.result.character);
              if (candidate.success) enqueueLateApprovedDraft(candidate.data, status.jobId);
            }
          },
          onLateCharacterDraft: result => {
            if (active && sessionV2Ref.current === next) enqueueLateApprovedDraft(result.character, result.jobId);
          },
          onLateScopedCompletion: result => {
            if (active && sessionV2Ref.current === next) useAppStore.getState().setLateApprovedScopedDraft(result);
          },
          onLateCharacterAssist: result => {
            if (active && sessionV2Ref.current === next) useAppStore.getState().setLateApprovedCharacterAssist(result);
          },
        });
        attempt.aiCoordinator = aiCoordinator;
        next.onUnhandledWireMessage = (fromSeat, message) => {
          aiCoordinator.handleWireMessage(fromSeat, message);
        };
        next.onAiJobCancel = (fromSeat, message) => aiCoordinator.handleWireMessage(fromSeat, message);
        next.onSeatAuthenticated = (seatId) => {
          aiCoordinator.flushOutbox(seatId);
        };
        next.onSeatCredentialRotated = (seatId) => {
          aiCoordinator.forgetSeat(seatId);
          if (active && sessionV2Ref.current === next) {
            setHostCharacterRequests(current => current.filter(request => request.requesterSeatId !== seatId));
          }
        };
        let coordinator: RoomAssetCoordinator | undefined;
        let latestViews: RoomEventViewV2[] = [];
        let latestWorld = createRoomWorldStateV2(room.id);
        let latestSeats: SeatV2[] = [];
        let latestAuthentication: V2AuthenticationState = room.localRole === "host" ? "authenticated" : "waiting";
        let latestRelayConnected = false;
        let latestRelayIngress: RelayIngress | undefined;
        const latestPaths: Record<string, ConnectionPath> = {};
        next.onViews = (views) => {
          latestViews = views;
          if (active && sessionV2Ref.current === next) setViewsV2(views);
        };
        next.onWorld = (world) => {
          latestWorld = world;
          if (active && sessionV2Ref.current === next) {
            setWorldV2(world);
            const state = useAppStore.getState();
            if (world.activeModule) setMountFailure(undefined);
            const upgrade = state.roomModuleUpgrade;
            if (upgrade && (world.activeModule?.moduleId !== upgrade.selection.moduleId
              || world.activeModule.revision !== upgrade.baseRevision || !next.canKeep)) state.setRoomModuleUpgrade(undefined);
            state.setRooms(state.rooms.map((savedRoom) => savedRoom.id === room.id
              ? { ...savedRoom, lastSeq: world.lastSequence }
              : savedRoom));
          }
        };
        next.onPresence = (seats) => {
          latestSeats = seats;
          if (active && sessionV2Ref.current === next) setSeatsV2(seats);
        };
        next.onAuthenticationState = (state) => {
          latestAuthentication = state;
          // A re-authenticated player replays unfinished draft requests so the
          // host can re-send any status lost while the connection blinked.
          if (state === "authenticated") aiCoordinator.resendPendingRequests();
          if (active && sessionV2Ref.current === next) setAuthenticationV2(state);
        };
        next.onPathChange = (peerId, path) => {
          latestPaths[peerId] = path;
          if (active && sessionV2Ref.current === next) useAppStore.getState().setPath(peerId, path);
        };
        next.onRelayStateChange = (connected, ingress) => {
          latestRelayConnected = connected;
          latestRelayIngress = connected ? ingress : undefined;
          if (active && sessionV2Ref.current === next) {
            const state = useAppStore.getState();
            state.setRelayConnected(connected);
            setRelayIngress(latestRelayIngress);
            if (connected) state.setConnectionError(undefined);
          }
        };
        next.onCommandRejected = (_commandId, message) => {
          if (active && sessionV2Ref.current === next) useAppStore.getState().setConnectionError(message);
        };
        next.onError = (message) => {
          if (active && sessionV2Ref.current === next) useAppStore.getState().setConnectionError(message);
        };

        const setupKey = `shared-table-init:${room.id}`;
        if (options?.initializeTable) await repository.setSetting(setupKey, "pending");
        const finishSetup = options?.initializeTable || room.relayUrl === localTableUrl
          || (next.isHost && await repository.getSetting(setupKey) === "pending");
        if (soloRuntime) await soloRuntime.start();
        else await next.start({ waitForAuthentication: true });
        assertAttemptOwner();
        let failedMount: typeof mountFailure;
        let roleWarning: string | undefined;
        if (finishSetup) {
          await next.initializeSharedTable();
          assertAttemptOwner();
          if (initialModuleSelection && next.isHost) {
            try { roleWarning = await mountInitialModule(next, initialModuleSelection, assertAttemptOwner); }
            catch (cause) {
              assertAttemptOwner();
              failedMount = { session: next, selection: initialModuleSelection, message: String(cause) };
            }
            assertAttemptOwner();
          }
          await repository.setSetting(setupKey, "ready");
          assertAttemptOwner();
        }
        if (hasManagedAssetStore()) {
          const { RoomAssetCoordinator: RoomAssetCoordinatorRuntime } = await import("./network/RoomAssetCoordinator");
          assertAttemptOwner();
          coordinator = new RoomAssetCoordinatorRuntime(next, (event) => {
            if (active && sessionV2Ref.current === next && event.kind === "error") {
              useAppStore.getState().setConnectionError(event.message);
            }
          });
          attempt.assetCoordinator = coordinator;
          if (soloRuntime) {
            attempt.soloHostAssets = new RoomAssetCoordinatorRuntime(soloRuntime.host, (event) => {
              if (active && sessionV2Ref.current === next && event.kind === "error") useAppStore.getState().setConnectionError(event.message);
            });
          }
        }
        let nextSoloEngine: SoloKeeperEngine | undefined;
        if (soloRuntime) {
          const [{ SoloKeeperEngine: SoloKeeperEngineRuntime }, storedModule] = await Promise.all([
            import("./ai/solo-keeper-engine"),
            repository.getModule(soloRuntime.metadata.moduleId, soloRuntime.metadata.moduleRevision),
          ]);
          assertAttemptOwner();
          if (!storedModule) throw new Error("本机缺少这局调查使用的模组版本。请从原备份导入这一版模组。");
          nextSoloEngine = new SoloKeeperEngineRuntime({
            host: soloRuntime.host, repository: soloRuntime.hostRepository, module: storedModule.package,
            sourceText: storedModule.sourceText,
            provider: soloRuntime.metadata.provider, model: soloRuntime.metadata.model,
          });
          attempt.soloEngine = nextSoloEngine;
          const engine = nextSoloEngine;
          soloRuntime.onHostWorld = () => {
            void engine.observe().catch((error) => {
              if (active && sessionV2Ref.current === next) useAppStore.getState().setConnectionError(error instanceof Error ? error.message : String(error));
            });
          };
          soloRuntime.host.onError = (message) => {
            if (active && sessionV2Ref.current === next) useAppStore.getState().setConnectionError(message);
          };
          await engine.start();
          assertAttemptOwner();
        }
        const refreshedRooms = await repository.listRooms();
        assertAttemptOwner();

        pendingConnectionAttemptRef.current = undefined;
        attempt.disposed = true;
        attempt.session = undefined;
        attempt.aiCoordinator = undefined;
        attempt.assetCoordinator = undefined;
        sessionV2Ref.current = next;
        aiCoordinatorRef.current = aiCoordinator;
        assetCoordinatorRef.current = coordinator;
        soloRuntimeRef.current = soloRuntime;
        soloEngineRef.current = nextSoloEngine;
        soloHostAssetsRef.current = attempt.soloHostAssets;
        attempt.soloRuntime = undefined;
        attempt.soloEngine = undefined;
        attempt.soloHostAssets = undefined;
        setSoloEngine(nextSoloEngine);
        active = true;
        if (next.isHost) setHostCharacterRequests(aiCoordinator.listPendingApprovals());
        if (!soloRuntime) setRequestCharacterDraft(() => (prompt: string, playerName: string, options?: CharacterAiRequestOptions) => {
          setAiDraftStage(undefined);
          return aiCoordinator.requestCharacterDraft(prompt, playerName, options)
            .finally(() => { if (sessionV2Ref.current === next) setAiDraftStage(undefined); });
        });
        if (coordinator) setResolveRoomAsset(() => (asset: AssetDescriptorV1) => coordinator.resolve(asset));
        setViewsV2(latestViews);
        setWorldV2(latestWorld);
        setSeatsV2(latestSeats);
        setAuthenticationV2(latestAuthentication);
        setIsViewingLocalRecord(false);
        setSessionV2(next);
        useAppStore.getState().setRooms(refreshedRooms);
        enterRoom(room);
        setMountFailure(failedMount);
        if (roleWarning) setConnectionError(roleWarning);
        useAppStore.getState().setRelayConnected(latestRelayConnected);
        setRelayIngress(latestRelayIngress);
        for (const [peerId, path] of Object.entries(latestPaths)) useAppStore.getState().setPath(peerId, path);
        return;
      }

      const { RoomSession: RoomSessionRuntime } = await import("./network/RoomSession");
      assertAttemptOwner();
      const next = new RoomSessionRuntime({ room, displayName: nickname, relayUrl: room.relayUrl, repository });
      attempt.session = next;
      let active = false;
      let latestEvents: RoomEventV1[] = [];
      let latestParticipants: ParticipantV1[] = [];
      let latestRelayConnected = false;
      const latestPaths: Record<string, ConnectionPath> = {};
      next.onEvents = (events) => {
        latestEvents = events;
        if (active && sessionRef.current === next) {
          const state = useAppStore.getState();
          state.setEvents(events);
          const lastSeq = events.at(-1)?.sequence ?? 0;
          state.setRooms(state.rooms.map((savedRoom) => savedRoom.id === room.id ? { ...savedRoom, lastSeq } : savedRoom));
        }
      };
      next.onPresence = (participants) => {
        latestParticipants = participants;
        if (active && sessionRef.current === next) useAppStore.getState().setParticipants(participants);
      };
      next.onPathChange = (peerId, path) => {
        latestPaths[peerId] = path;
        if (active && sessionRef.current === next) useAppStore.getState().setPath(peerId, path);
      };
      next.onRelayStateChange = (connected) => {
        latestRelayConnected = connected;
        if (active && sessionRef.current === next) {
          const state = useAppStore.getState();
          state.setRelayConnected(connected);
          if (connected) state.setConnectionError(undefined);
        }
      };
      next.onError = (message) => {
        if (active && sessionRef.current === next) useAppStore.getState().setConnectionError(message);
      };

      await next.start();
      assertAttemptOwner();
      const refreshedRooms = await repository.listRooms();
      assertAttemptOwner();

      pendingConnectionAttemptRef.current = undefined;
      attempt.disposed = true;
      attempt.session = undefined;
      sessionRef.current = next;
      active = true;
      setIsViewingLocalRecord(false);
      setSession(next);
      useAppStore.getState().setRooms(refreshedRooms);
      enterRoom(room);
      useAppStore.getState().setEvents(latestEvents);
      useAppStore.getState().setParticipants(latestParticipants);
      useAppStore.getState().setRelayConnected(latestRelayConnected);
      for (const [peerId, path] of Object.entries(latestPaths)) useAppStore.getState().setPath(peerId, path);
    } catch (error) {
      const stillOwner = pendingConnectionAttemptRef.current === attempt;
      disposePendingConnectionAttempt(attempt);
      if (!stillOwner) throw new SupersededConnectionAttemptError();

      pendingConnectionAttemptRef.current = undefined;
      clearSessionPresentation();
      setAuthenticationV2("waiting");
      setIsViewingLocalRecord(false);
      leaveRoomState();
      const failure = classifyActionError(error);
      useAppStore.getState().setConnectionError(failure.userMessage);
      if (repository) {
        try {
          const refreshedRooms = await repository.listRooms();
          if (connectionAttemptIdRef.current === attempt.id && useAppStore.getState().connectionPhase === "idle") {
            useAppStore.getState().setRooms(refreshedRooms);
          }
        } catch {
          // The original connection error is the actionable failure.
        }
      }
      if (connectionAttemptIdRef.current !== attempt.id) throw new SupersededConnectionAttemptError();
      throw failure;
    }
  };

  const openLocalRecord = async (room: RoomRecord) => {
    const attemptId = ++connectionAttemptIdRef.current;
    const pendingAttempt = pendingConnectionAttemptRef.current;
    pendingConnectionAttemptRef.current = undefined;
    disposePendingConnectionAttempt(pendingAttempt);
    const repository = await getRepository();
    const isV2 = (room.protocolVersion ?? 1) === 2;
    const events = isV2 ? [] : await repository.listEvents(room.id);
    const recordRepository = room.relayUrl === "local://solo"
      ? (await import("./data/solo-scoped-repository")).createSoloScopedRepository(repository, room.id, "player")
      : repository;
    const storedViews = isV2 ? await recordRepository.listEventViewsV2(room.id) : [];
    if (connectionAttemptIdRef.current !== attemptId) return;
    const localViewsV2 = room.localSeatId
      ? projectRoomViewsForSeatV2(storedViews, { seatId: room.localSeatId, role: room.localRole })
      : storedViews;
    stopLiveRuntime();
    clearSessionPresentation();
    useAppStore.getState().setConnectionError(undefined);
    enterRoom(room, "idle");
    useAppStore.getState().setEvents(events);
    setViewsV2(localViewsV2);
    setWorldV2(isV2 ? deriveRoomWorldStateFromViewsV2(localViewsV2) : createRoomWorldStateV2());
    setSeatsV2([]);
    setAuthenticationV2("waiting");
    setIsViewingLocalRecord(true);
  };

  const leave = () => {
    connectionAttemptIdRef.current += 1;
    const pendingAttempt = pendingConnectionAttemptRef.current;
    pendingConnectionAttemptRef.current = undefined;
    disposePendingConnectionAttempt(pendingAttempt);
    stopLiveRuntime();
    clearSessionPresentation();
    setIsViewingLocalRecord(false);
    useAppStore.getState().setPreviousRoom(undefined);
    leaveRoomState();
  };

  const returnToPreviousRoom = async () => {
    if (!previousRoom) return;
    const nickname = previousNickname.current || useAppStore.getState().lobbyDraft?.nickname?.trim() || "房间成员";
    try { await connect(previousRoom, nickname); }
    catch { /* connect publishes the failure for the recovery banner. */ }
  };

  const runLocalCharacterAi = async (request: LocalCharacterExecutionRequest, options?: CharacterAiRequestOptions) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const cancelled = () => new ActionError("cancelled", "操作已取消。");
    if (options?.signal?.aborted) throw cancelled();
    options?.signal?.addEventListener("abort", abort, { once: true });
    localCharacterRuns.current.add(controller);
    try {
      options?.onPhase?.("queued");
      if (controller.signal.aborted) throw cancelled();
      options?.onPhase?.("running");
      const result = await executeWithLocalSettings(request, controller.signal);
      if (controller.signal.aborted) throw cancelled();
      return result;
    } finally {
      localCharacterRuns.current.delete(controller);
      options?.signal?.removeEventListener("abort", abort);
    }
  };
  const requestLocalCharacterDraft = async (prompt: string, playerName: string, options?: CharacterAiRequestOptions) => {
    const raw = await runLocalCharacterAi({ jobId: crypto.randomUUID(), task: "character-draft", playerName,
      ownerSeatId: sessionV2?.localSeat.seatId ?? "local-investigator", prompt }, options);
    return coc7CharacterSchema.parse(raw && typeof raw === "object" && "character" in raw ? raw.character : raw);
  };

  const relayDegraded = Boolean(connectionPhase === "live" && currentRoom && !isViewingLocalRecord && !relayConnected);
  const characterAi: NonNullable<ContextType<typeof CharacterAiRequestsContext>> = {
    async complete(input, baseline, currentBinding, options) {
      const [{ scopedAiCompletionRequestSchema, isScopedAiCompletionCurrent, mergeScopedAiCandidate,
        extractRoomPublicScenarioContext, StaleScopedAiCompletionError }, { currentCharacterBriefing }, { WEAPON_PACK_ID, weaponCatalog }] = await Promise.all([
        import("./ai/scoped-character-completion"), import("./lib/character-creation-guidance"), import("./lib/rules/weapon-catalog"),
      ]);
      const request = scopedAiCompletionRequestSchema.parse(input);
      const binding = currentBinding();
      if (!binding || !isScopedAiCompletionCurrent(request, binding) || sessionV2Ref.current !== sessionV2)
        throw new StaleScopedAiCompletionError();
      const extension = readChargenExtension(baseline);
      const locked = {
        lockedCharacteristics: request.mask.characteristics ? undefined : baseline.characteristics,
        gender: request.mask.identity ? undefined : extension?.identity?.gender,
        weaponIds: request.mask.weaponsAndGear ? undefined : [...new Set(extension?.weapons?.flatMap(({ ref }) =>
          ref?.packId === WEAPON_PACK_ID && weaponCatalog.some(weapon => weapon.id === ref.entryId) ? [ref.entryId] : []))],
      };
      const world = sessionV2?.world;
      const briefing = currentCharacterBriefing(world);
      let character: Coc7Character;
      if (sessionV2 && !soloRuntimeRef.current) {
        const coordinator = aiCoordinatorRef.current;
        if (!coordinator) throw new Error("房间 AI 尚未连接");
        character = await coordinator.requestCharacterDraft(request.prompt, baseline.playerName, { request, currentBinding, ...locked }, options);
      } else {
        const raw = await runLocalCharacterAi({
          jobId: crypto.randomUUID(), task: "character-draft", playerName: baseline.playerName, ownerSeatId: baseline.ownerPeerId,
          prompt: request.prompt, completionScope: request.mask, randomMode: !request.prompt.trim() || request.randomMode === true,
          eraHint: request.eraHint, roomScenarioPublicContext: extractRoomPublicScenarioContext({
            activeModule: world?.activeModule, publishedBriefing: world?.characterBriefing,
          }), ...locked,
        }, options);
        character = coc7CharacterSchema.parse(raw && typeof raw === "object" && "character" in raw ? raw.character : raw);
      }
      if (sessionV2Ref.current !== sessionV2) throw new StaleScopedAiCompletionError();
      return mergeScopedAiCandidate(baseline, character, request.mask, { request, currentBinding: currentBinding(), briefing });
    },
    async assist(action, options) {
      const seat = sessionV2?.localSeat;
      if (sessionV2Ref.current !== sessionV2) throw new Error("已切换房间，请按当前房间的内容重新生成。");
      if (sessionV2 && !soloRuntimeRef.current) {
        const coordinator = aiCoordinatorRef.current;
        if (!coordinator) throw new Error("房间 AI 尚未连接");
        return coordinator.requestCharacterAssist(action, sessionV2.localSeat.displayName, options);
      }
      const result = await runLocalCharacterAi({
        jobId: crypto.randomUUID(), task: "character-draft", prompt: "", playerName: seat?.displayName || "调查员",
        ownerSeatId: seat?.seatId || "local-investigator", ...action,
      }, options);
      if (sessionV2Ref.current !== sessionV2) throw new Error("已切换房间，请按当前房间的内容重新生成。");
      return result;
    },
  };
  const connectionLabel = connectionPhase === "connecting"
    ? "正在连接房间…"
    : isViewingLocalRecord
    ? "本地记录（只读）"
    : connectionPhase === "live" && seatAuthFailedV2
    ? "邀请可能已失效，请向房主索取新邀请。"
    : connectionPhase === "live" && roomPaused
      ? "房主离线 · 房间暂停"
      : relayDegraded
        ? paths[currentRoom?.hostPeerId ?? ""] === "direct"
          ? "仍可正常游玩 · 正在恢复备用连接"
          : "连接不稳定 · 正在自动恢复"
        : currentRoom && connectionPhase === "live"
          ? "房间已连接"
          : currentRoom
            ? "尚未连接房间"
          : "尚未进入调查";

  return (
    <div className="flex h-screen overflow-hidden bg-[#101317] text-ink">
      <aside className="hidden w-56 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950 px-3 py-4 md:flex">
        <div className="mb-7 flex items-center gap-3 px-1">
          <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-brass/40 bg-brass/10 font-serif text-xl text-brass">秘</div>
          <div className="min-w-0">
            <div className="truncate font-serif text-sm text-ink">密斯卡托尼克</div>
            <div className="text-[10px] uppercase tracking-[.18em] text-zinc-600">CoC Room</div>
          </div>
        </div>
        {currentRoom && <div className="mb-4 rounded-xl border border-zinc-800 bg-zinc-900/60 p-3">
          <div className="mb-1 flex items-center gap-2"><span className={`rounded-full px-1.5 py-0.5 text-[9px] font-semibold ${gameRole === "keeper" ? "bg-brass/15 text-brass" : "bg-sky-950 text-sky-300"}`}>{gameRole === "keeper" ? "KP" : gameRole === "investigator" ? "调查员" : "待选身份"}</span><span className="truncate text-xs font-medium text-zinc-300">{currentRoom.name}</span></div>
          <p className="text-[10px] leading-4 text-zinc-600">{connectionLabel}</p>
        </div>}
        <nav aria-label="主导航" className="grid w-full gap-1">
          {visibleNavigation.map(({ id, label, icon: Icon }) => {
            return (
              <button
                key={id}
                title={label}
                aria-current={activeView === id ? "page" : undefined}
                onClick={() => navigate(id)}
                className={cn(
                  "flex h-11 items-center gap-3 rounded-lg px-3 text-left text-sm text-zinc-500 transition hover:bg-zinc-800 hover:text-ink",
                  activeView === id && "bg-zinc-800 text-brass",
                )}
              >
                <Icon className="h-5 w-5 shrink-0" />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
        <div className="mt-auto grid gap-2">
          {webDevelopmentMode && <details className="rounded-md border border-amber-900/40 bg-amber-950/10 p-2 text-[10px] leading-4 text-amber-300">
            <summary className="cursor-pointer">本机保存提醒</summary>
            <p className="mt-1 text-amber-300/70">当前记录只保存在这个浏览器；清除浏览器数据会一并删除。</p>
          </details>}
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col pb-16 md:pb-0">
        {activeView === "lobby" && connectionPhase === "idle" && previousRoom && connectionError && (
          <div role="alert" className="flex items-center gap-3 px-4 py-2 text-sm text-amber-200">
            <span>{connectionError}</span>
            <button type="button" className="shrink-0 underline" onClick={returnToPreviousRoom}>回到刚才的房间</button>
          </div>
        )}
        {lateAssist && <section aria-label="此前申请的 AI 草稿" className="px-4 py-2 text-sm">
          <details><summary>此前申请的{lateAssist.action === "session-titles" ? "团名" : "角色"}草稿已生成</summary>
            <p className="whitespace-pre-wrap">{("titles" in lateAssist.result ? lateAssist.result.titles : [lateAssist.result.candidate]).join("\n")}</p>
          </details>
          <button type="button" className="underline" onClick={() => useAppStore.getState().setLateApprovedCharacterAssist(undefined)}>收起候选</button>
        </section>}
        {sessionV2?.isHost && !isViewingLocalRecord && hostCharacterRequests.length > 0 &&
          <div className="max-h-[45vh] shrink-0 overflow-y-auto p-2">
            <HostCharacterRequests requests={hostCharacterRequests}
              onApprove={jobId => {
                aiCoordinatorRef.current?.approveRequest(jobId);
                setHostCharacterRequests(current => current.filter(request => request.jobId !== jobId));
              }}
              onReject={jobId => {
                aiCoordinatorRef.current?.rejectRequest(jobId);
                setHostCharacterRequests(current => current.filter(request => request.jobId !== jobId));
              }} />
          </div>}
        <div className="min-h-0 flex-1">
        <CharacterAiRequestsContext.Provider value={characterAi}>
        <ViewErrorBoundary resetKey={activeView}>
        <Suspense fallback={<AppViewLoading />}>
          {activeView === "lobby" && <LobbyView onConnect={connect} onOpenLocalRecord={openLocalRecord} sharedTable={worldV2.sharedTable} />}
          {activeView === "room" && currentRoom && (currentRoom.protocolVersion ?? 1) === 2
            ? <div className="flex h-full min-h-0 flex-col">
              {soloEngine && <SoloKeeperControls engine={soloEngine} />}
              {tableAi.engine && tableAi.turnStatus !== "idle" && <SoloKeeperControls shared engine={tableAi.engine} />}
              {!isViewingLocalRecord && sessionV2?.isHost && !worldV2.sharedTable && currentRoom.relayUrl !== "local://solo" &&
                <div className="flex flex-wrap items-center gap-3 px-4 py-1 text-sm text-zinc-400">
                  此房间使用旧版座位。<button type="button" className="text-brass underline" onClick={async () => {
                    try { await sessionV2.initializeSharedTable(); }
                    catch (error) { setConnectionError(error instanceof Error ? error.message : String(error)); }
                  }}>启用席位分工</button><span>启用后，成员各自选择 KP 或调查员。</span>
                </div>}
              {tableAi.failure && <p role="alert" className="px-4 py-1 text-sm text-red-300">{tableAi.failure}
                <button className="ml-3 underline" onClick={tableAi.retry}>{tableAi.engine ? "重试本回合" : "重新连接 AI"}</button></p>}
              {mountFailure && mountFailure.session === sessionV2 && !worldV2.activeModule &&
                <div role="alert" className="flex shrink-0 flex-wrap items-center gap-3 bg-amber-950/30 px-4 py-2 text-sm text-amber-200">
                  房间已创建，但模组没有载入。请从「本桌模组」重新选择。
                  <details><summary className="cursor-pointer">查看原因</summary>{mountFailure.message}</details>
                  <button type="button" className="underline" disabled={mountFailure.retrying}
                    onClick={() => void retryMount()}>重新载入模组</button>
                </div>}
              {tableAi.needsModule && !mountFailure && <p className="px-4 py-1 text-sm text-brass">请先在房间菜单的「本桌模组」中选择剧本，再检查 AI 主持设置。</p>}

              <div className="min-h-0 flex-1"><RoomViewV2
                aiControls={tableAi.engine && tableAi.turnStatus === "idle" ? <SoloKeeperControls shared engine={tableAi.engine} /> : undefined}
                networkControls={currentRoom.relayUrl === localTableUrl && sessionV2 ? <div className="flex items-center gap-3 px-4 py-1 text-sm text-zinc-400">
                当前在本机开桌。<button type="button" disabled={enablingNetwork} className="text-brass underline"
                  onClick={async () => {
                    const current = sessionV2;
                    const origin = useAppStore.getState().relayUrl;
                    let owner = connectionAttemptIdRef.current;
                    setFailedLoopbackOrigin(undefined);
                    setEnablingNetwork(true);
                    try {
                      const relay = await createRelayRoom(origin, currentRoom.localPeerId);
                      if (sessionV2Ref.current !== current) return;
                      const replacement = connectionAttemptIdRef.current + 1;
                      owner = replacement;
                      try {
                        await connect({ ...currentRoom, relayUrl: relay.websocketUrl, inviteToken: relay.hostToken,
                          joinToken: relay.joinToken }, current.localSeat.displayName);
                      } catch (error) {
                        if (connectionAttemptIdRef.current !== replacement) return;
                        owner = replacement + 1;
                        await connect(currentRoom, current.localSeat.displayName);
                        throw error;
                      }
                    } catch (error) {
                      if (connectionAttemptIdRef.current !== owner) return;
                      const failure = classifyActionError(error, { url: origin });
                      if (isLoopbackRelayUrl(origin)) {
                        setFailedLoopbackOrigin(origin);
                        setConnectionError(failure.userMessage + " " + new URL(origin).host + " 是本机开发地址。朋友在其他电脑使用此地址时只会连接到自己的电脑。");
                      } else setConnectionError(failure.userMessage);
                    }
                    finally { setEnablingNetwork(false); }
                  }}>{enablingNetwork ? "正在连接…" : "启用联机，邀请朋友"}</button>
                  {failedLoopbackOrigin && <button type="button" className="text-brass underline" onClick={() => setActiveView("settings")}>去设置填写公网中继地址</button>}
              </div> : undefined}
                requestCharacterDraft={requestCharacterDraft ?? (soloRuntimeRef.current ? requestLocalCharacterDraft : undefined)}
                aiDraftStage={aiDraftStage}
                room={currentRoom}
                session={sessionV2}
                views={viewsV2}
                world={worldV2}
                seats={seatsV2}
                paths={paths}
                relayConnected={relayConnected}
                relayIngress={relayIngress}
                authenticationState={authenticationV2}
                readOnly={isViewingLocalRecord}
                connectionError={connectionError}
                setConnectionError={setConnectionError}
                resolveAsset={resolveRoomAsset}
                audioStatus={audioStatus}
                audioVolume={audioVolume}
                audioMuted={audioMuted}
                onAudioVolumeChange={setAudioVolume}
                onAudioMutedChange={setAudioMuted}
                onLeave={leave}
              /></div>
              </div>
            : activeView === "room" && <RoomView session={session} readOnly={isViewingLocalRecord} onLeave={leave} />}
          {activeView === "characters" && <CharactersView
            session={sessionV2 ?? session}
            worldV2={worldV2}
            requestCharacterDraft={requestCharacterDraft ?? (!currentRoom || soloRuntimeRef.current ? requestLocalCharacterDraft : undefined)}
            aiDraftStage={aiDraftStage}
            lateApprovedDraft={lateApprovedDraft}
            onConsumeLateApprovedDraft={() => setLateApprovedDraftQueue(queue => queue.slice(1))}
          />}
          {activeView === "modules" && canPrepare && <ModulesView session={sessionV2 ?? session} />}
          {activeView === "settings" && <SettingsView />}
        </Suspense>
        </ViewErrorBoundary>
        </CharacterAiRequestsContext.Provider>
        </div>
      </main>
      <nav aria-label="主导航" className={cn("fixed inset-x-0 bottom-0 z-50 grid h-16 border-t border-zinc-800 bg-zinc-950/95 px-1 backdrop-blur md:hidden", visibleNavigation.length === 4 ? "grid-cols-4" : "grid-cols-5")}>
        {visibleNavigation.map(({ id, label, icon: Icon }) => {
          return <button key={id} type="button" aria-current={activeView === id ? "page" : undefined} onClick={() => navigate(id)} className={cn("grid place-items-center content-center gap-1 text-[10px] text-zinc-500", activeView === id && "text-brass")}><Icon className="h-5 w-5" /><span>{label}</span></button>;
        })}
      </nav>
    </div>
  );
}

function AppViewLoading() {
  return <div role="status" className="grid h-full min-h-48 place-items-center px-6 text-sm text-zinc-500">正在打开这部分资料…</div>;
}

function AppStartupScreen({ hydration, onRetry }: { hydration: Exclude<AppHydrationState, { status: "ready" }>; onRetry(): void }) {
  const failed = hydration.status === "failed";
  return (
    <main className="grid h-screen place-items-center bg-[#101317] p-6 text-ink">
      <section
        role={failed ? "alert" : "status"}
        aria-busy={!failed}
        className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-950 p-6 shadow-2xl"
      >
        <p className="text-xs font-semibold uppercase tracking-[.22em] text-brass">CoC Room</p>
        <h1 className="mt-3 font-serif text-2xl">{failed ? "暂时打不开本机调查资料" : "正在打开你的调查资料"}</h1>
        <p className="mt-3 text-sm leading-6 text-zinc-400">
          {failed
            ? "本机保存的房间、模组库与设置暂时无法读取。请重试。"
            : "正在读取本机保存的房间、模组库与设置。"}
        </p>
        {failed && (
          <>
            <button
              type="button"
              className="mt-5 inline-flex h-10 items-center rounded-md bg-brass px-4 text-sm font-semibold text-zinc-950 hover:bg-amber-300"
              onClick={onRetry}
            >
              重新读取
            </button>
            <button
              type="button"
              className="ml-2 inline-flex h-10 items-center rounded-md border border-zinc-700 px-4 text-sm font-semibold text-zinc-300 hover:bg-zinc-900"
              onClick={() => window.location.reload()}
            >
              重新加载应用
            </button>
            <details className="mt-4 rounded-md border border-zinc-800 bg-black/20 px-3 py-2 text-xs text-zinc-500">
              <summary className="cursor-pointer text-zinc-400">查看技术信息</summary>
              <p className="mt-2 break-words">{hydration.message}</p>
            </details>
          </>
        )}
      </section>
    </main>
  );
}

// Retain compile-time correlation with the shared command protocol at the app boundary.
type _SharedCommandContract = RoomCommandV1;
