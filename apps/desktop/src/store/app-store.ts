import { create } from "zustand";
import type { ModulePackageV1, ParticipantV1, RoomEventV1 } from "@coc-room/protocol";
import type { ConnectionPath } from "../network/RoomTransport";
import type { RoomRecord } from "../data/repository";
import type { LateCharacterAssist, LateScopedCompletion } from "../ai/room-ai-job-coordinator";

export type AppView = "lobby" | "room" | "characters" | "modules" | "settings";
export type ConnectionPhase = "idle" | "connecting" | "live";
export type ModuleParserProvider = "codex" | "deepseek";
export type KeeperInputMode = "standard" | "compact" | "economy";
export type DeepseekTeammateModel = "follow" | "deepseek-flash";
export const isBrowserTrial = import.meta.env.MODE === "trial";
export interface PendingRoomModule {
  moduleId: string;
  revision: number;
  title: string;
}

export interface LobbyFormDraft {
  mode?: "local" | "online";
  roomName?: string;
  nickname?: string;
  inviteInput?: string;
}

export type LateApprovedScopedDraft = LateScopedCompletion;
export type LateApprovedCharacterAssist = LateCharacterAssist;
export const LATE_APPROVED_QUEUE_LIMIT = 8;

function enqueueLateApproved<T extends { jobId?: string }>(queue: T[], candidate: T): T[] {
  if (candidate.jobId && queue.some(item => item.jobId === candidate.jobId)) return queue;
  return [...queue, candidate].slice(-LATE_APPROVED_QUEUE_LIMIT);
}

interface AppState {
  lobbyDraft?: LobbyFormDraft;
  setLobbyDraft(patch: Partial<LobbyFormDraft> | undefined): void;
  previousRoom?: RoomRecord;
  setPreviousRoom(room?: RoomRecord): void;
  lateApprovedScopedDraftQueue: LateApprovedScopedDraft[];
  lateApprovedScopedDraft?: LateApprovedScopedDraft;
  setLateApprovedScopedDraft(draft?: LateApprovedScopedDraft): void;
  consumeLateApprovedScopedDraft(): void;
  lateApprovedCharacterAssistQueue: LateApprovedCharacterAssist[];
  lateApprovedCharacterAssist?: LateApprovedCharacterAssist;
  setLateApprovedCharacterAssist(assist?: LateApprovedCharacterAssist): void;
  clearLateApprovedCandidates(): void;
  activeView: AppView;
  relayUrl: string;
  parserProvider: ModuleParserProvider;
  codexModel: string;
  deepseekModel: string;
  keeperInputMode: KeeperInputMode;
  deepseekTeammateModel: DeepseekTeammateModel;
  rooms: RoomRecord[];
  modules: ModulePackageV1[];
  pendingRoomModule?: PendingRoomModule;
  characterTableTarget?: { roomId: string; tableSeatId: string };
  currentRoom?: RoomRecord;
  events: RoomEventV1[];
  participants: ParticipantV1[];
  paths: Record<string, ConnectionPath>;
  relayConnected: boolean;
  connectionPhase: ConnectionPhase;
  connectionError?: string;
  setActiveView(view: AppView): void;
  openTableCharacter(roomId: string, tableSeatId: string): void;
  setRelayUrl(value: string): void;
  setParserProvider(value: ModuleParserProvider): void;
  setCodexModel(value: string): void;
  setDeepseekModel(value: string): void;
  setKeeperInputMode(value: KeeperInputMode): void;
  setDeepseekTeammateModel(value: DeepseekTeammateModel): void;
  setRooms(value: RoomRecord[]): void;
  setModules(value: ModulePackageV1[]): void;
  setPendingRoomModule(value?: PendingRoomModule): void;
  beginConnection(): void;
  enterRoom(room: RoomRecord, connectionPhase?: Exclude<ConnectionPhase, "connecting">): void;
  leaveRoom(): void;
  setEvents(value: RoomEventV1[]): void;
  setParticipants(value: ParticipantV1[]): void;
  setPath(peerId: string, path: ConnectionPath): void;
  setRelayConnected(value: boolean): void;
  setConnectionError(value?: string): void;
}

function emptyLateApprovedCandidates(): Pick<AppState,
  "lateApprovedScopedDraftQueue" | "lateApprovedScopedDraft"
  | "lateApprovedCharacterAssistQueue" | "lateApprovedCharacterAssist"> {
  return {
    lateApprovedScopedDraftQueue: [],
    lateApprovedScopedDraft: undefined,
    lateApprovedCharacterAssistQueue: [],
    lateApprovedCharacterAssist: undefined,
  };
}

export const useAppStore = create<AppState>((set) => ({
  ...emptyLateApprovedCandidates(),
  setLobbyDraft: patch => set(state => ({ lobbyDraft: patch && { ...state.lobbyDraft, ...patch } })),
  setPreviousRoom: previousRoom => set({ previousRoom }),
  setLateApprovedScopedDraft: draft => set(state => {
    const lateApprovedScopedDraftQueue = draft
      ? enqueueLateApproved(state.lateApprovedScopedDraftQueue, draft)
      : state.lateApprovedScopedDraftQueue.slice(1);
    return { lateApprovedScopedDraftQueue, lateApprovedScopedDraft: lateApprovedScopedDraftQueue[0] };
  }),
  consumeLateApprovedScopedDraft: () => set(state => {
    const lateApprovedScopedDraftQueue = state.lateApprovedScopedDraftQueue.slice(1);
    return { lateApprovedScopedDraftQueue, lateApprovedScopedDraft: lateApprovedScopedDraftQueue[0] };
  }),
  setLateApprovedCharacterAssist: assist => set(state => {
    const lateApprovedCharacterAssistQueue = assist
      ? enqueueLateApproved(state.lateApprovedCharacterAssistQueue, assist)
      : state.lateApprovedCharacterAssistQueue.slice(1);
    return { lateApprovedCharacterAssistQueue, lateApprovedCharacterAssist: lateApprovedCharacterAssistQueue[0] };
  }),
  clearLateApprovedCandidates: () => set(emptyLateApprovedCandidates()),
  activeView: "lobby",
  relayUrl: isBrowserTrial
    ? window.location.origin
    : import.meta.env.VITE_RELAY_URL ?? "http://127.0.0.1:8787",
  parserProvider: "codex",
  codexModel: "",
  deepseekModel: "deepseek-v4-flash",
  keeperInputMode: "standard",
  deepseekTeammateModel: "follow",
  rooms: [],
  modules: [],
  pendingRoomModule: undefined,
  events: [],
  participants: [],
  paths: {},
  relayConnected: false,
  connectionPhase: "idle",
  setActiveView: (activeView) => set({ activeView, ...(activeView === "characters" ? { characterTableTarget: undefined } : {}) }),
  openTableCharacter: (roomId, tableSeatId) => set({ activeView: "characters", characterTableTarget: { roomId, tableSeatId } }),
  setRelayUrl: (relayUrl) => { if (!isBrowserTrial) set({ relayUrl }); },
  setParserProvider: (parserProvider) => { if (!isBrowserTrial) set({ parserProvider }); },
  setCodexModel: (codexModel) => set({ codexModel }),
  setDeepseekModel: (deepseekModel) => set({ deepseekModel }),
  setKeeperInputMode: (keeperInputMode) => set({ keeperInputMode }),
  setDeepseekTeammateModel: (deepseekTeammateModel) => set({ deepseekTeammateModel }),
  setRooms: (rooms) => set({ rooms }),
  setModules: (modules) => set({ modules }),
  setPendingRoomModule: (pendingRoomModule) => set({ pendingRoomModule }),
  beginConnection: () => set({ ...emptyLateApprovedCandidates(), currentRoom: undefined, activeView: "lobby", events: [], participants: [], paths: {}, relayConnected: false, connectionPhase: "connecting", connectionError: undefined }),
  enterRoom: (currentRoom, connectionPhase = "live") => set({ ...emptyLateApprovedCandidates(), currentRoom, previousRoom: undefined, activeView: "room", events: [], participants: [], paths: {}, relayConnected: false, connectionPhase, connectionError: undefined }),
  leaveRoom: () => set({ ...emptyLateApprovedCandidates(), currentRoom: undefined, activeView: "lobby", events: [], participants: [], paths: {}, relayConnected: false, connectionPhase: "idle", connectionError: undefined }),
  setEvents: (events) => set({ events }),
  setParticipants: (participants) => set({ participants }),
  setPath: (peerId, path) => set((state) => ({ paths: { ...state.paths, [peerId]: path } })),
  setRelayConnected: (relayConnected) => set({ relayConnected }),
  setConnectionError: (connectionError) => set({ connectionError }),
}));
