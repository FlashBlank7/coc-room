import {
  EventViewReplicaV2,
  HostEventSequencerV2,
  MAX_RELAY_MESSAGE_BYTES,
  MAX_KP_WIRE_SOURCE_TEXT_UTF8_BYTES,
  createRoomCommandV2,
  isAudienceMemberV2,
  isKeeperV2,
  deriveRoomWorldStateFromViewsV2,
  assertSharedTableCanOpenV2,
  projectRoomEventFromWorldV2,
  roomCommandV2Schema,
  peerMessageSchema,
  roomEventViewV2Schema,
  roomInvitationPayloadV2Schema,
  tableSeatCharacterAssignedEventV2Schema,
  tableSeatAiAssignedEventV2Schema,
  tableSeatRemovedEventV2Schema,
  CHARGEN_PREVIEW_CAPABILITY,
  ROOM_SLICE1_CAPABILITY,
  roomSlice1CapabilitySchema,
  slice1CompatibilityReasonV2,
  CHARGEN_PREVIEW_TTL_MS,
  chargenPreviewCapabilitySchema,
  chargenPreviewMessageSchema,
  sanitizePublicChargenPreview,
  type ActiveModuleSelectionV2,
  type ModulePackageV2,
  pregenCardIdV2,
  anyModulePackageSchema,
  createPregenSecretNoticeV2,
  isPregenSecretNoticeV2,
  createClueDeliveryV2,
  isEntityOnStageV2,
  requiresStageV231,
  ROOM_STAGE_V231_CAPABILITY,
  roomStageV231CapabilitySchema,
  type RoomEntityV2,
  type StageContentsV2,
  type StagePresentationV2,
  type StageUpdateModeV2,
  publicEntityProfileKeyV2,
  chatMessageEventV2Schema,
  systemNoticeEventV2Schema,
  entityIdSchema,
  type PublicEntityProfileV2,
  asModulePackageV1View,
  extractModuleV2Blueprint,
  moduleSwitchedEventV2Schema,
  encodeLegacyChargenViewV2,
  normalizeLegacyChargenViewV2,
  type ChargenPreviewMessage,
  type PublicChargenPreviewWireDto,
  characteristicKeySchema,
  type AudienceTargetV2,
  type AudienceV2,
  type AssetDescriptorV1,
  type ParticipantV1,
  type RandomIntSource,
  type RelayIngress,
  type RoomCommandV2,
  type RoomEventProposalV2,
  type RoomEventV2,
  type RoomEventViewV2,
  type RoomInvitationPayloadV2,
  type RoomWorldStateV2,
  type SeatV2,
  type GameRoleV2,
} from "@coc-room/protocol";
import type { LocalRepository, RoomRecord, RoomSeatRecordV2, StoredModule } from "../data/repository";
import {
  computeSeatProof,
  loadHostSeatCredential,
  saveHostSeatCredential,
  type HostSeatCredential,
  type SeatInvitationOptions,
  randomSeatCredential,
  registerHostSeatVerifier,
  verifySeatProof,
  saveLocalSeatSecret,
} from "../lib/seat-credentials";
import { ActionError } from "../lib/action-error";
import { RoomTransport, type ConnectionPath, type RoomWireMessage } from "./RoomTransport";
import { SceneChangeDeliveryWindow } from "./SceneChangeDeliveryWindow";
import {
  authenticatedClaimSender, pregenClaimSender, preparePregenDelivery, roomModuleCatalog,
  type PregenClaimEvent, type PregenOverrides,
} from "./room-v23-helpers";
import { relayChannelId } from "../lib/room-relay";
import {
  AssetTransferManager,
  type AssetTransferEvent,
  type FinalizeReceivedAssetInput,
  type PersistIncomingAssetChunkInput,
  type RestoredIncomingAssetChunk,
} from "./AssetTransferManager";

const MAX_SYNC_PAGE_EVENTS = 500;
const MAX_SYNC_PAGE_BYTES = 4 * 1024 * 1024;
const AUTH_CHALLENGE_TTL_MS = 30_000;
const ASSET_UPLOAD_LEASE_TTL_MS = 120_000;
const SYNC_PAGE_TIMEOUT_MS = 5_000;
const MAX_SYNC_PAGE_RETRIES = 3;
// Authentication can outlive a stopped session. Serialize replacements across
// sessions sharing the same repository so an old attempt cannot roll back a
// newer authenticated join while finalizing its room and vault writes.
const guestRoomPersistence = new WeakMap<LocalRepository, Map<string, Promise<void>>>();
// KP 私密升级只传 V2 蓝图；超长原文仅从网络副本省略，保留本机完整资料。
function keeperModuleForWire({ package: pkg, sourceText }: StoredModule, recipient: "authority" | "co-keeper") {
  const encoder = new TextEncoder();
  const wireSource = encoder.encode(sourceText).byteLength > MAX_KP_WIRE_SOURCE_TEXT_UTF8_BYTES
    ? undefined : sourceText;
  const original = extractModuleV2Blueprint(pkg) ?? pkg;
  // 只有向权威房主补交原件时保留秘密。按 JSON 字段过滤所有嵌套扩展，不修改缓存蓝图。
  const module = { package: original, sourceText: wireSource };
  if (recipient === "co-keeper") {
    const compact = (text: string) => text.normalize("NFC").replace(/\s+/gu, "");
    const hooks = new Set<string>();
    const hookAnchorIds = new Set<string>();
    const sourceAnchors: unknown[][] = [];
    const isHookAnchor = (anchor: unknown): anchor is Record<string, unknown> => {
      if (!anchor || typeof anchor !== "object") return false;
      const { id, anchorId, passageId } = anchor as Record<string, unknown>;
      return [id, anchorId, passageId].some(key => typeof key === "string" && hookAnchorIds.has(key));
    };
    const collectHook = (value: unknown): void => {
      if (typeof value === "string") {
        if (value.trim()) hooks.add(compact(value.trim()));
        // 合并动机可能来自不同段落；每行和每句也必须单独保护。
        for (const line of value.split(/\r?\n/u)) {
          if (line.trim().length >= 6) hooks.add(compact(line.trim()));
          for (const sentence of line.split(/[。！？；;]+/u)) {
            if (sentence.trim().length >= 6) hooks.add(compact(sentence.trim()));
          }
        }
      } else if (Array.isArray(value)) value.forEach(collectHook);
      else if (value && typeof value === "object") {
        for (const [key, attached] of Object.entries(value)) {
          if (["id", "anchorId", "passageId", "anchorIds", "passageIds"].includes(key)) {
            for (const id of Array.isArray(attached) ? attached : [attached]) if (typeof id === "string") hookAnchorIds.add(id);
          } else if (["text", "quote", "exactQuote", "excerpt", "content", "hook"].includes(key)
            || (attached && typeof attached === "object")) collectHook(attached);
        }
      }
    };
    const serialized = JSON.stringify(original, (key, value: unknown) => {
      if (key === "sourceAnchors" && Array.isArray(value)) sourceAnchors.push(value);
      if (key !== "secretHook") return value;
      collectHook(value);
      return undefined;
    });
    // 先收齐编号再回查引文，避免字段顺序或仅引用编号的秘密漏过原文过滤。
    if (hookAnchorIds.size) for (const anchors of sourceAnchors) {
      for (const anchor of anchors) {
        if (!isHookAnchor(anchor)) continue;
        collectHook(anchor.quote);
        collectHook(anchor.exactQuote);
        collectHook(anchor.excerpt);
      }
    }
    // 正式原文不可改写，以免破坏偏移与摘要；扩展副本仅遮盖命中片段，保留其余内容。
    const containsHook = (value: string) => {
      if (!hooks.size) return false;
      const text = compact(value);
      for (const hook of hooks) if (text.includes(hook)) return true;
      return false;
    };
    const redact = (value: string) => {
      const text = value.normalize("NFC");
      const offsets: number[] = [];
      let searchable = "";
      for (let i = 0; i < text.length; i++) if (!/\s/u.test(text[i]!)) {
        offsets.push(i);
        searchable += text[i];
      }
      // 用紧凑文本的位置映射遮盖所有命中，避免把任意长秘密编译成正则表达式。
      const hidden = new Uint8Array(text.length);
      for (const hook of hooks) for (let start = searchable.indexOf(hook); start >= 0; start = searchable.indexOf(hook, start + 1)) {
        hidden.fill(1, offsets[start]!, offsets[start + hook.length - 1]! + 1);
      }
      return text.split("").map((char, i) => hidden[i] ? "█" : char).join("");
    };
    if (wireSource && containsHook(wireSource)) module.sourceText = undefined;
    module.package = anyModulePackageSchema.parse(JSON.parse(serialized, (key, value: unknown) => {
      if ((key === "exactQuote" || key === "excerpt") && typeof value === "string" && containsHook(value)) return undefined;
      if ((key === "normalizedText" || key === "quote") && typeof value === "string" && containsHook(value)) return redact(value);
      if (key === "sourceAnchors" && Array.isArray(value) && hookAnchorIds.size) return value.filter(anchor => !isHookAnchor(anchor));
      return value;
    }));
  }
  // JSON 转义也占网络容量；给固定消息封装留 1 KiB，超限先省原文，包本体超限则明示原因。
  const payloadLimit = MAX_RELAY_MESSAGE_BYTES - 1024;
  if (encoder.encode(JSON.stringify(module)).byteLength > payloadLimit) module.sourceText = undefined;
  if (module.sourceText === undefined && encoder.encode(JSON.stringify(module)).byteLength > payloadLimit) {
    throw new Error("主持模组包超过网络容量，请精简附件或模组资料后重试。");
  }
  return module;
}

type ModulePregenClaim = NonNullable<Extract<RoomEventV2, { type: "chat.message" }>["payload"]["pregenClaim"]>;
type CheckRequestInput = Extract<RoomEventProposalV2, { type: "check.requested" }>["payload"];
type CheckApprovalInput = Extract<RoomEventProposalV2, { type: "check.authorized" }>["payload"];
type CheckCorrelation = Pick<CheckRequestInput, "sourceMessageId" | "actionCorrelationId">;

// 系统席位仅在房主的串行队列内使用，房主本人可以同时担任调查员。
const tableService: SeatV2 = {
  seatId: "system:table", role: "host", gameRole: "keeper", displayName: "桌上规则", extensions: {},
};

interface RoomTransportV2Like {
  onWireMessage?: (fromPeerId: string, message: RoomWireMessage) => void;
  /** Peers reachable over either relay or a surviving direct channel. */
  onPresence?: (participants: ParticipantV1[]) => void;
  onPathChange?: (peerId: string, path: ConnectionPath) => void;
  onRelayStateChange?: (connected: boolean, ingress?: RelayIngress) => void;
  onError?: (message: string) => void;
  start(): Promise<void>;
  stop(): void;
  fallBackFromDirect?(peerId: string): void;
  setForceRelay?(enabled: boolean): void;
  isForceRelay?(): boolean;
  sendToHost(message: RoomWireMessage): boolean;
  sendToPeer(peerId: string, message: RoomWireMessage): boolean;
}

/** 确认框打开时保存舞台版本。重试同一动作须沿用原 commandId。 */
export interface StageCommandOptionsV2 {
  expectedStageRevision?: number;
  commandId?: ReturnType<Crypto["randomUUID"]>;
}

export type PublicEntityProfileInputV2 = StageCommandOptionsV2 & {
  sourceId: string;
  name?: string;
  description?: string;
  publicDescription?: string;
  artifactIds?: readonly string[];
} & (
  | { kind: PublicEntityProfileV2["kind"]; stagePresence?: never; presentation?: "profile" }
  | { kind: "npc"; stagePresence: { inScene: true }; presentation?: Exclude<StagePresentationV2, "profile"> }
  | { kind: "npc"; stagePresence: { inScene: false }; presentation?: "silent" }
);

export interface FocusStageOptionsV2 extends StageCommandOptionsV2 {
  announcement?: string;
  sceneEntity?: RoomEntityV2;
}

export interface RoomSessionV2Options {
  room: RoomRecord;
  displayName: string;
  repository: LocalRepository;
  relayUrl?: string;
  forceRelay?: boolean;
  transport?: RoomTransportV2Like;
  clock?: () => Date;
  /** Deterministic test seam; production omits this and uses secure randomness. */
  rng?: RandomIntSource;
  syncPageTimeoutMs?: number;
  directCommandFailoverMs?: number;
  /** Candidate invitation credential, kept out of durable storage until proof succeeds. */
  seatSecret?: string;
}

export interface RoomSessionV2AssetAdapter {
  readLocalChunk(input: {
    asset: AssetDescriptorV1;
    offset: number;
    length: number;
  }): Promise<Uint8Array | { bytes: Uint8Array; eof?: boolean }>;
  finalizeReceivedAsset(input: FinalizeReceivedAssetInput): Promise<void>;
  persistIncomingChunk?(input: PersistIncomingAssetChunkInput): Promise<void>;
  hasLocalAsset?(asset: AssetDescriptorV1): Promise<boolean>;
  addEventAssetReference?(input: { asset: AssetDescriptorV1; artifactId: string; revision: number; slot: string }): Promise<void>;
  onEvent?: (event: AssetTransferEvent) => void;
}

interface PendingChallenge {
  seatId: string;
  nonce: string;
  credentialVersion: number;
  expiresAt: number;
}

interface PendingSync {
  requestId: string;
  pages: RoomEventViewV2[][];
  nextPageIndex: number;
  requestedAfter: number;
  retryCount: number;
  timer?: ReturnType<typeof globalThis.setTimeout>;
}

interface PendingCommandConfirmation {
  readonly waitForClaim?: boolean;
  throughSequence?: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof globalThis.setTimeout>;
}

interface PendingAssetReadiness {
  readonly assetKey: string;
  readonly audience: AudienceV2;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof globalThis.setTimeout>;
}

export class RoomCommandRejectedError extends Error {
  constructor(
    message: string,
    readonly code?: "FORBIDDEN" | "CONFLICT" | "INVALID" | "PAUSED" | "INTERNAL",
  ) {
    super(message);
    this.name = "RoomCommandRejectedError";
  }
}

export type V2AuthenticationState = "waiting" | "challenged" | "authenticated" | "failed";

/**
 * V2 deliberately lives beside RoomSession instead of mutating it. This keeps
 * legacy logs readable while making every network data path seat-authenticated
 * and every player persistence path a full-or-redacted view.
 */
export class RoomSessionV2 {
  readonly room: RoomRecord;
  readonly localSeat: SeatV2;

  private readonly repository: LocalRepository;
  private readonly transport: RoomTransportV2Like;
  private readonly clock: () => Date;
  private checkPhaseTimer?: ReturnType<typeof globalThis.setTimeout>;
  private readonly rng?: RandomIntSource;
  private readonly syncPageTimeoutMs: number;
  private readonly directCommandFailoverMs: number;
  private hostPath?: ConnectionPath;
  private relayConnected = false;
  private syncThroughSequence = 0;
  private readonly directRetries = new Map<string, ReturnType<typeof globalThis.setTimeout>>();
  private readonly replica: EventViewReplicaV2;
  private sequencer?: HostEventSequencerV2;
  private seats = new Map<string, HostSeatCredential>();
  private readonly authenticatedByPeer = new Map<string, SeatV2>();
  private readonly protocolUpdateNotices = new Map<string, string>();
  private readonly peerBySeat = new Map<string, string>();
  private readonly challenges = new Map<string, PendingChallenge>();
  private readonly syncByPeer = new Map<string, PendingSync>();
  private readonly relayParticipants = new Map<string, ParticipantV1>();
  private activeSyncRequest?: { requestId: string; nextPageIndex: number; timer?: ReturnType<typeof globalThis.setTimeout> };
  private recentSyncAck?: { requestId: string; pageIndex: number; lastSequence: number; expiresAt: number };
  private repairTimer?: ReturnType<typeof globalThis.setTimeout>;
  private commandQueue: Promise<void> = Promise.resolve();
  private readonly keeperModuleRequests = new Map<string, { resolve: (module: StoredModule | undefined) => void; reject: (error: Error) => void; timer: ReturnType<typeof globalThis.setTimeout>; offer: boolean }>();
  private authenticationState: V2AuthenticationState;
  private stagedSeatSecret?: string;
  private authenticatingResult?: Promise<void>;
  private authenticationGeneration = 0;
  private assetTransfers?: AssetTransferManager;
  private readonly uploadLeases = new Map<string, { expiresAt: number; descriptors: Map<string, string | undefined> }>();
  private readonly pendingUploadTransfers = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  private assetAdapter?: RoomSessionV2AssetAdapter;
  private readonly pendingCommandConfirmations = new Map<string, PendingCommandConfirmation>();
  private readonly authenticationWaiters = new Set<{
    resolve(): void;
    reject(error: Error): void;
    timer: ReturnType<typeof globalThis.setTimeout>;
  }>();
  private readonly readyAssetsBySeat = new Map<string, Set<string>>();
  private readonly assetReadinessWaiters = new Set<PendingAssetReadiness>();
  private stopped = false;
  private readonly sceneChangeDelivery = new SceneChangeDeliveryWindow();
  private hostChargenConnectionId?: string;
  private hostSlice1ConnectionId?: string;
  private hostStageConnectionId?: string;
  private hostDicePreviewSupported = false;
  private hostChargenClockOffsetMs = 0;
  private readonly chargenConnections = new Map<string, { connectionId: string; negotiated: boolean; dicePreview?: boolean; slice1?: boolean; stageV231?: boolean; ready?: boolean }>();
  private readonly chargenCache = new Map<string, ChargenPreviewMessage>();
  private readonly chargenReceivedRevisions = new Map<string, number>();
  private readonly chargenSentRevisions = new Map<string, number>();
  private readonly chargenSourceRevisions = new Map<string, number>();
  private readonly chargenDraftSequences = new Map<string, { draftId: string; seq: number }>();
  private chargenRevision = 0;
  private chargenExpiryTimer?: ReturnType<typeof globalThis.setTimeout>;

  onViews?: (views: RoomEventViewV2[]) => void;
  onWorld?: (world: RoomWorldStateV2) => void;
  onPresence?: (seats: SeatV2[]) => void;
  onAuthenticationState?: (state: V2AuthenticationState) => void;
  onPathChange?: (peerId: string, path: ConnectionPath) => void;
  onRelayStateChange?: (connected: boolean, ingress?: RelayIngress) => void;
  onPreview?: (fromSeat: SeatV2, preview: Extract<RoomWireMessage, { kind: "board.preview" }>) => void;
  /** A transient public spectator view, keyed by the stable author seat ID. */
  onChargenPreviews?: (previews: ReadonlyMap<string, ChargenPreviewMessage>) => void;
  onCommandRejected?: (commandId: string, message: string) => void;
  onUnhandledWireMessage?: (fromSeat: SeatV2, message: RoomWireMessage) => void;
  /** Host only: a seat completed (or re-completed) authentication. */
  onSeatAuthenticated?: (seatId: string) => void;
  onSeatCredentialRotated?: (seatId: string) => void;
  /** The coordinator checks job ownership against this authenticated seat. */
  onAiJobCancel?: (fromSeat: SeatV2, message: Extract<RoomWireMessage, { kind: "ai.job.cancel" }>) => void;
  onError?: (message: string) => void;

  constructor(options: RoomSessionV2Options) {
    if ((options.room.protocolVersion ?? 1) !== 2) throw new Error("RoomSessionV2 只能打开 V2 房间");
    if (!options.room.localSeatId || !options.room.hostSeatId) throw new Error("V2 房间缺少稳定席位信息");
    this.room = options.room;
    this.repository = options.repository;
    this.clock = options.clock ?? (() => new Date());
    this.rng = options.rng;
    this.stagedSeatSecret = options.seatSecret;
    this.directCommandFailoverMs = options.directCommandFailoverMs ?? 1200;
    if (!Number.isInteger(this.directCommandFailoverMs) || this.directCommandFailoverMs < 1 || this.directCommandFailoverMs > 60_000) {
      throw new RangeError("直连命令回退超时必须在 1 到 60000 毫秒之间");
    }
    this.syncPageTimeoutMs = options.syncPageTimeoutMs ?? SYNC_PAGE_TIMEOUT_MS;
    if (!Number.isInteger(this.syncPageTimeoutMs) || this.syncPageTimeoutMs < 10 || this.syncPageTimeoutMs > 60_000) {
      throw new RangeError("同步页超时必须在 10 到 60000 毫秒之间");
    }
    this.localSeat = {
      seatId: options.room.localSeatId,
      role: options.room.localRole,
      displayName: options.displayName.trim(),
      peerId: options.room.localPeerId,
      extensions: {},
    };
    this.replica = new EventViewReplicaV2(options.room.id);
    this.authenticationState = options.room.localRole === "host" ? "authenticated" : "waiting";
    this.transport = options.transport ?? new RoomTransport({
      roomId: relayChannelId(options.room.relayUrl, options.room.id),
      token: options.room.inviteToken,
      relayUrl: options.relayUrl ?? options.room.relayUrl,
      participant: {
        peerId: options.room.localPeerId,
        displayName: this.localSeat.displayName,
        role: options.room.localRole,
      },
      hostPeerId: options.room.hostPeerId,
      forceRelay: options.forceRelay,
    });
  }

  get isHost(): boolean {
    return this.room.localRole === "host";
  }

  setForceRelay(enabled: boolean): void {
    this.transport.setForceRelay?.(enabled);
  }

  isForceRelay(): boolean {
    return this.transport.isForceRelay?.() ?? false;
  }

  get chargenPreviews(): ReadonlyMap<string, ChargenPreviewMessage> {
    return new Map([...this.chargenCache].map(([seatId, message]) => [seatId, structuredClone(message)]));
  }

  /** Builds the public whitelist before any data reaches a transport. */
  sendChargenPreview(tableSeatId: string, input: unknown): boolean {
    const preview = sanitizePublicChargenPreview(input);
    if (preview.seatId !== this.localSeat.seatId) return false;
    return this.sendChargenPreviewMessage(tableSeatId, this.witnessedPreview(preview, this.localSeat, tableSeatId));
  }

  clearChargenPreview(tableSeatId: string): boolean {
    return this.sendChargenPreviewMessage(tableSeatId);
  }

  private sendChargenPreviewMessage(tableSeatId: string, preview?: ChargenPreviewMessage["preview"]): boolean {
    if (this.stopped || !this.isAuthenticated) return false;
    if (!this.isHost && !this.hostDicePreviewSupported) return false;
    const world = this.sequencer?.world ?? this.replica.deriveWorld();
    const tableSeat = world.tableSeats.get(tableSeatId);
    if (tableSeat?.occupantKind !== "human" || tableSeat.occupantSeatId !== this.localSeat.seatId) return false;
    const connectionId = this.isHost ? this.localChargenConnectionId : this.hostChargenConnectionId;
    if (!connectionId) return false;
    const revision = (this.chargenSentRevisions.get(tableSeatId) ?? 0) + 1;
    const message = chargenPreviewMessageSchema.parse({
      kind: "chargen.preview", seatId: this.localSeat.seatId, tableSeatId,
      seatEpoch: world.seatEpochs.get(tableSeatId) ?? 0,
      connectionId,
      revision, expiresAt: new Date(this.chargenNow() + CHARGEN_PREVIEW_TTL_MS).toISOString(),
      ...(preview ? { preview } : {}),
    });
    this.chargenSentRevisions.set(tableSeatId, revision);
    if (this.isHost) return this.acceptChargenPreview(this.room.localPeerId, this.localSeat, message);
    return this.transport.sendToHost(message);
  }

  private readonly localChargenConnectionId = globalThis.crypto.randomUUID();

  get gameRole(): GameRoleV2 {
    const raw = this.sequencer?.world ?? this.replica.deriveWorld();
    return raw.sharedTable ? raw.members.get(this.localSeat.seatId)?.gameRole ?? "unassigned" : this.isHost ? "keeper" : "investigator";
  }

  get canKeep(): boolean { return this.gameRole === "keeper"; }

  /** 按当前公开目录认领。只有姓名与性别可改，卡面数值始终由房主生成。 */
  async claimPregenCharacter(pregenId: string, overrides: PregenOverrides = {}): Promise<string> {
    const selected = this.world.activeModule;
    if (!selected) throw new Error("请先选择本桌模组");
    return this.claimModulePregen({ moduleId: selected.moduleId, moduleRevision: selected.revision, pregenId }, undefined, overrides);
  }

  /** 兼容旧车卡入口，重试沿用原命令编号，确认包含绑卡和秘密交付。 */
  async claimModulePregen(claim: ModulePregenClaim, commandId = globalThis.crypto.randomUUID(), overrides: PregenOverrides = {}): Promise<string> {
    if (!this.isHost && (!this.hostChargenConnectionId || !this.hostSlice1ConnectionId)) throw new Error("房主连接尚未支持领取模组预设卡");
    const world = this.world;
    const selected = world.activeModule;
    const pregen = selected?.pregenDirectory?.find(row => row.id === claim.pregenId);
    if (!pregen || selected?.moduleId !== claim.moduleId || selected.revision !== claim.moduleRevision) {
      throw new Error("预设卡与本桌选定的模组修订不符");
    }
    this.requireCommandConnection(commandId);
    const command = createRoomCommandV2(this.room.id, pregenClaimSender(world, this.localSeat, overrides), {
      type: "chat.message", audience: { kind: "room" },
      payload: { message: `领取模组预设卡「${pregen.name}」`, format: "plain", pregenClaim: claim },
    }, commandId, this.clock().toISOString());
    if (!this.isHost) return this.awaitCommandAck(command, 30_000, undefined, true);
    await this.enqueueCommand(command, this.localSeat);
    return commandId;
  }

  /** 另一位 KP 在开场前按原认领编号解除，不能撤回已经读过的秘密。 */
  async releasePregenClaim(claimantSeatId: string): Promise<string> {
    if (!this.canKeep) throw new Error("只有 KP 可以解除预设卡认领");
    const claimEventId = this.world.pregenClaimEventIdsBySeat.get(claimantSeatId);
    if (!claimEventId) throw new Error("该席位没有有效的预设卡认领");
    return this.submitConfirmed({
      type: "system.notice", audience: { kind: "room" },
      payload: { level: "info", message: "KP 已解除预设卡认领", pregenRelease: { claimantSeatId, claimEventId } },
    });
  }

  /** 主持原件仅走独立的 KP 资料通道，绝不作为玩家视图发送。 */
  async getKeeperModule(): Promise<StoredModule | undefined> {
    if (!this.canKeep) throw new Error("只有 KP 可以读取主持模组资料");
    const selected = this.world.activeModule;
    if (!selected) return;
    if (this.isHost) return this.repository.getModule(selected.moduleId, selected.revision);
    return this.requestKeeperModule();
  }

  /** 显式向房主提供修订，恢复本桌待交付的卡片，不自动切换模组。 */
  async provideKeeperModule(module: StoredModule): Promise<void> {
    if (!this.canKeep) throw new Error("只有 KP 可以提供主持模组资料");
    if (this.isHost) return this.queueAuthorityOperation(async () => {
      if (!this.canKeep) throw new Error("KP 身份已经变更");
      await this.repository.saveModule(module, "restore");
      await this.recoverPendingPregens();
    });
    await this.requestKeeperModule(module);
  }

  private requestKeeperModule(module?: StoredModule): Promise<StoredModule | undefined> {
    const requestId = globalThis.crypto.randomUUID();
    const wireModule = module && keeperModuleForWire(module, "authority");
    return new Promise((resolve, reject) => {
      const timer = globalThis.setTimeout(() => { this.keeperModuleRequests.delete(requestId); reject(new Error("等待房间模组资料超时")); }, 30_000);
      this.keeperModuleRequests.set(requestId, { resolve, reject, timer, offer: module !== undefined });
      const sent = this.transport.sendToHost(wireModule ? { kind: "v2.keeper.module.offer", requestId, module: wireModule } : { kind: "v2.keeper.module.request", requestId });
      if (!sent) { globalThis.clearTimeout(timer); this.keeperModuleRequests.delete(requestId); reject(new Error("房主当前离线")); }
    });
  }

  get authorityWorld(): RoomWorldStateV2 {
    if (!this.isHost) throw new Error("只有传输房主可以读取完整权威状态");
    return this.requireSequencer().world;
  }

  get isAuthenticated(): boolean {
    return this.authenticationState === "authenticated";
  }

  get lastContiguousSequence(): number {
    return this.replica.lastContiguousSequence;
  }

  get world(): RoomWorldStateV2 {
    return this.localProjection().world;
  }

  /** 本机展示、AI 上下文与战报均消费逐席投影，权威日志包含私密原文。 */
  projectForSeat(seatId: string): { world: RoomWorldStateV2; views: RoomEventViewV2[] } {
    if (!this.isHost && seatId !== this.localSeat.seatId) throw new Error("只能读取自己的可见内容");
    const raw = this.sequencer?.world ?? this.replica.deriveWorld();
    const storedSeat = this.seats.get(seatId)?.seat;
    const member = this.effectiveSeat(storedSeat ?? (seatId === this.localSeat.seatId ? this.localSeat : {
      seatId,
      role: (seatId === this.room.hostSeatId ? "host" : "player") as "host" | "player",
      displayName: seatId,
      extensions: {},
    }));
    const views = this.sequencer
      ? this.sequencer.viewsAfter(member, 0)
      : this.replica.orderedViews().map(view => view.view === "full" ? projectRoomEventFromWorldV2(raw, view.event, member) : view);
    return { views, world: deriveRoomWorldStateFromViewsV2(views) };
  }

  private localProjection(): { world: RoomWorldStateV2; views: RoomEventViewV2[] } {
    return this.projectForSeat(this.localSeat.seatId);
  }

  async initializeSharedTable(): Promise<void> {
    this.requireHost();
    const operation = this.commandQueue.then(async () => {
      const occupiedIds = new Set([...this.authorityWorld.tableSeats.values()].flatMap(seat => seat.occupantSeatId ? [seat.occupantSeatId] : []));
      const members = new Map<string, SeatV2>([
        ...[...this.seats.values()].filter(record => !record.disabled && occupiedIds.has(record.seat.seatId)).map(record => [record.seat.seatId, record.seat] as const),
        ...[...this.authenticatedByPeer.values()].map(seat => [seat.seatId, seat] as const),
        [this.localSeat.seatId, this.localSeat],
      ]);
      if (!this.authorityWorld.sharedTable) {
        assertSharedTableCanOpenV2(this.authorityWorld, [...members.keys()]);
        await this.commitCommand(createRoomCommandV2(this.room.id, this.localSeat, { type: "table.opened", audience: { kind: "room" }, payload: {} }, globalThis.crypto.randomUUID(), this.clock().toISOString()), this.localSeat);
      }
      // Register occupied legacy seats before newcomers can consume vacancies.
      const ordered = [...members.values()].sort((a, b) => Number(occupiedIds.has(b.seatId)) - Number(occupiedIds.has(a.seatId)));
      for (const seat of ordered) {
        if (this.authorityWorld.members.has(seat.seatId)) continue;
        await this.commitCommand(createRoomCommandV2(this.room.id, this.localSeat, {
          type: "table.member.joined", audience: { kind: "room" }, payload: this.joinedMemberPayload(seat),
        }, globalThis.crypto.randomUUID(), this.clock().toISOString()), this.localSeat);
      }
    });
    this.commandQueue = operation.catch(() => undefined);
    await operation;
  }

  async selectGameRole(gameRole: GameRoleV2): Promise<void> {
    await this.submitConfirmed({ type: "table.member.updated", audience: { kind: "room" }, payload: { seatId: this.localSeat.seatId, gameRole } });
  }

  /** 只提交选版意图，公开目录由房主组装。协议按模组身份决定复用现场或回到入场阶段。 */
  async switchModule(selection: ActiveModuleSelectionV2 | null, expectedModuleRevision?: number): Promise<void> {
    if (selection === null && expectedModuleRevision !== undefined) throw new Error("升级模组时必须指定目标版本。");
    const proposal: RoomEventProposalV2 = selection === null
      ? { type: "module.unmounted", audience: { kind: "room" }, payload: {} }
      : { type: "module.switched", audience: { kind: "room" },
          payload: { moduleId: selection.moduleId, revision: selection.revision, title: selection.title,
            ...(selection.era !== undefined && { era: selection.era }),
            ...(selection.publicIntro !== undefined && { publicIntro: selection.publicIntro }) } };
    if (expectedModuleRevision === undefined) await this.submitConfirmed(proposal);
    else await this.submitConfirmed(proposal, undefined, undefined, expectedModuleRevision);
  }

  /** 按模组、类型和来源编号查已公开的名片，跨舞台复用，绝不回退到主持原文。 */
  getPublicEntityProfile(kind: PublicEntityProfileV2["kind"], sourceId: string): PublicEntityProfileV2 | undefined {
    const world = this.world;
    return world.publicEntityProfiles.get(publicEntityProfileKeyV2(world.activeModule?.moduleId ?? world.sessionId ?? this.room.id, kind, sourceId));
  }

  /** 发布或修订公开名片，保留已有房间实体和未改动的展示资料，返回房间实体编号。 */
  async publishPublicEntityProfile(input: PublicEntityProfileInputV2): Promise<string> {
    if (!this.canKeep) throw new Error("只有 KP 可以发布人物或地点");
    const world = this.world;
    const { kind, sourceId } = input;
    const moduleId = world.activeModule?.moduleId ?? world.sessionId ?? this.room.id;
    const profile = world.publicEntityProfiles.get(publicEntityProfileKeyV2(moduleId, kind, sourceId));
    const previous = profile && world.entities.get(profile.roomEntityId);
    if (previous && (previous.kind !== kind || previous.audience.kind !== "room")) throw new Error("实体已变更，请重新选择");
    const name = input.name ?? previous?.name;
    if (!name?.trim()) throw new Error("请填写公开名称");
    const entityId = previous?.entityId ?? input.commandId ?? globalThis.crypto.randomUUID();
    const sceneEntityId = world.publicStageEntityId;
    if (input.stagePresence && (!sceneEntityId || world.activeSceneEntityId !== sceneEntityId)) {
      throw new Error("请先选择当前公开舞台");
    }
    if (input.stagePresence && !input.stagePresence.inScene && !previous) throw new Error("人物尚未登场");
    const sourceRef = { moduleId, kind, id: entityIdSchema.parse(sourceId), ...(world.activeModule && { revision: world.activeModule.revision }) };
    await this.submitConfirmed({
      type: "entity.upserted", audience: { kind: "room" },
      payload: {
        ...(input.stagePresence && sceneEntityId ? {
          stagePresence: { sceneEntityId, inScene: input.stagePresence.inScene },
          presentation: input.presentation ?? (input.stagePresence.inScene ? "banner" : "silent"),
          expectedStageRevision: input.expectedStageRevision ?? world.stageRevision,
        } : input.presentation || input.expectedStageRevision !== undefined ? {
          presentation: "profile", expectedStageRevision: input.expectedStageRevision ?? world.stageRevision,
        } : {}),
        entity: {
          schemaVersion: 2, entityId, kind, revision: (previous?.revision ?? 0) + 1,
          audience: { kind: "room" }, name, description: input.publicDescription ?? input.description ?? previous?.description ?? "",
          artifactIds: [...(input.artifactIds ?? previous?.artifactIds ?? [])],
          data: { ...previous?.data, sourceRef }, extensions: previous?.extensions ?? {},
        },
      },
    }, input.commandId);
    return entityId;
  }

  /** 省略名单才沿用 V2.3 回访记忆。新版即使无人也应明确传两个空数组。 */
  async focusStage(sceneEntityId: string, stageContents?: StageContentsV2, options: FocusStageOptionsV2 = {}): Promise<string> {
    if (!stageContents && (options.sceneEntity || options.expectedStageRevision !== undefined)) {
      throw new Error("新版切幕需要明确的携带名单");
    }
    return this.submitConfirmed({ type: "scene.focused", audience: { kind: "room" }, payload: {
      sceneEntityId, ...(options.announcement !== undefined && { announcement: options.announcement }),
      ...(stageContents && { stageContents, expectedStageRevision: options.expectedStageRevision ?? this.world.stageRevision,
        ...(options.sceneEntity && { sceneEntity: options.sceneEntity }) }),
    } }, options.commandId);
  }

  /** 更新同一实例，不重复聚焦，不重置骰子和在场名单。 */
  async updateStageDescription(mode: StageUpdateModeV2 | "quiet", publicDescription: string, options: StageCommandOptionsV2 = {}): Promise<string> {
    const world = this.world;
    const id = world.publicStageEntityId;
    if (!id || id !== world.activeSceneEntityId) throw new Error("请先选择当前公开舞台");
    const updateMode = mode === "quiet" ? "description" : mode;
    const expectedStageRevision = options.expectedStageRevision ?? world.stageRevision;
    const entity = world.entities.get(id);
    if (entity) {
      return this.submitConfirmed({ type: "entity.upserted", audience: { kind: "room" }, payload: {
        entity: { ...entity, revision: entity.revision + 1, description: publicDescription },
        updateMode, expectedStageRevision,
      } }, options.commandId);
    }
    const location = world.tableActivities.locations[id];
    if (!location) throw new Error("当前画布地点不存在");
    return this.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: {
      action: { ...location, kind: "activity.location.publish", text: publicDescription }, updateMode, expectedStageRevision,
    } }, options.commandId);
  }

  async setNpcStagePresence(npcEntityId: string, present: boolean, presentation: "banner" | "silent" = present ? "banner" : "silent",
    options: StageCommandOptionsV2 = {}): Promise<string> {
    const world = this.world;
    const npc = world.entities.get(npcEntityId);
    if (npc?.kind !== "npc" || npc.audience.kind !== "room" || !world.publicStageEntityId
      || world.publicStageEntityId !== world.activeSceneEntityId) throw new Error("请先选择当前公开舞台和已公开的人物");
    return this.submitConfirmed({ type: "entity.upserted", audience: { kind: "room" }, payload: {
      entity: { ...npc, revision: npc.revision + 1 },
      stagePresence: { sceneEntityId: world.publicStageEntityId, inScene: present },
      presentation, expectedStageRevision: options.expectedStageRevision ?? world.stageRevision,
    } }, options.commandId);
  }

  isNpcOnStage(npcEntityId: string): boolean {
    const world = this.world;
    return world.entities.get(npcEntityId)?.kind === "npc" && isEntityOnStageV2(world, npcEntityId);
  }

  /** 每次发行使用新编号，只发本次确认的正文和附件。私发目标是成员席位，省略才公开。 */
  async deliverClueV2(input: {
    clueId?: string; kind?: "clue" | "handout"; title: string; content: string;
    targetSeatIds?: readonly string[]; attachments?: readonly AssetDescriptorV1[];
  }): Promise<string> {
    if (!this.canKeep) throw new Error("只有 KP 可以发放线索或资料");
    const artifactId = globalThis.crypto.randomUUID();
    const delivery = createClueDeliveryV2({
      artifactId, sourceEntityId: input.clueId, kind: input.kind ?? "clue", title: input.title, body: input.content,
      targetSeatIds: input.targetSeatIds, attachments: input.attachments,
    });
    const active = this.world.activeModule;
    if (active && input.clueId && delivery.type === "artifact.upserted") {
      // 只保存发行当时的来源身份，不能在读卡时借用当前挂载的模组。
      const artifact = delivery.payload.artifact;
      artifact.extensions.sourceModuleId = active.moduleId;
      artifact.extensions.sourceRef = { moduleId: active.moduleId, revision: active.revision, kind: artifact.kind, id: input.clueId };
    }
    await this.submitConfirmed(delivery);
    return artifactId;
  }

  /** 聊天行动和快捷申请可共用关联编号。由房主串行核对作者与唯一性，返回申请编号。 */
  async requestCheck(input: Omit<CheckRequestInput, "requestId" | "characterName"> & {
    requestId?: string; characterName?: string; audience?: AudienceV2;
  }): Promise<string> {
    const { audience = { kind: "room" }, requestId = globalThis.crypto.randomUUID(), ...payload } = input;
    const characterName = payload.characterName ?? this.world.latestCharacters.get(input.characterId)?.name;
    if (!characterName) throw new Error("请选择本桌调查员");
    await this.submitConfirmed({ type: "check.requested", audience, payload: { ...payload, requestId, characterName } });
    return requestId;
  }

  /** 批准沿用申请可见范围；协议会继承遗漏的行动编号并拒绝重复裁定。 */
  async approveCheck(input: Pick<CheckApprovalInput, "requestId" | "target"> & Partial<CheckApprovalInput>): Promise<string> {
    const request = this.world.checkRequests.get(input.requestId);
    if (!request) throw new Error("未找到检定申请");
    return this.submitConfirmed({ type: "check.authorized", audience: request.audience,
      payload: { requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "", ...input } });
  }

  /** 免骰事件只允许申请编号。先核对关联，再由房主按唯一申请关闭，避免两位 KP 重复裁定。 */
  async resolveCheckWithoutDice(input: CheckCorrelation & { requestId: string; note: string }): Promise<string> {
    const request = this.world.checkRequests.get(input.requestId);
    if (!request) throw new Error("未找到检定申请");
    if ((input.sourceMessageId !== undefined && input.sourceMessageId !== request.sourceMessageId)
      || (input.actionCorrelationId !== undefined && input.actionCorrelationId !== request.actionCorrelationId)) {
      throw new Error("免骰裁定与原行动不符");
    }
    return this.submitConfirmed({ type: "check.closed", audience: request.audience,
      payload: { requestId: input.requestId, outcome: "no-roll", note: input.note, onlyIfPending: true } });
  }

  async removeTableSeat(tableSeatId: string): Promise<void> {
    this.requireHost();
    await this.submitConfirmed({ type: "table.seat.removed", audience: { kind: "room" },
      payload: { tableSeatId, expectedEpoch: this.authorityWorld.seatEpochs.get(tableSeatId) ?? 0, removedBySeatId: this.localSeat.seatId } });
  }

  async createEmptyTableSeat(name: string): Promise<string> {
    const tableSeatId = globalThis.crypto.randomUUID();
    await this.submitConfirmed({ type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId, name } });
    return tableSeatId;
  }

  async assignAiSeat(tableSeatId: string, gameRole: "keeper" | "investigator", displayName: string): Promise<void> {
    await this.submitConfirmed({ type: "table.seat.ai.assigned", audience: { kind: "room" }, payload: { tableSeatId, gameRole, displayName } });
  }

  getAiSeat(tableSeatId: string): SeatV2 | undefined {
    const seat = (this.sequencer?.world ?? this.world).tableSeats.get(tableSeatId);
    if (seat?.occupantKind !== "ai" || !seat.occupantSeatId) return;
    return { seatId: seat.occupantSeatId, role: "player", gameRole: seat.gameRole ?? "investigator", displayName: seat.name, extensions: { tableAiAssignmentId: seat.aiAssignmentId } };
  }

  async submitAsAiSeat(tableSeatId: string, proposal: RoomEventProposalV2, commandId = globalThis.crypto.randomUUID()): Promise<string> {
    this.requireHost();
    const actor = this.getAiSeat(tableSeatId);
    if (!actor) throw new Error("AI 已离开这个座位");
    proposal = this.proposalForHost(proposal);
    await this.enqueueCommand(createRoomCommandV2(this.room.id, actor, proposal, commandId, this.clock().toISOString()), actor);
    return commandId;
  }

  async rollAsAiSeat(tableSeatId: string, payload: Extract<RoomCommandV2, { type: "dice.roll" }>["payload"], commandId = globalThis.crypto.randomUUID()): Promise<string> {
    this.requireHost();
    const actor = this.getAiSeat(tableSeatId);
    if (!actor) throw new Error("AI 已离开这个座位");
    const command = roomCommandV2Schema.parse({ protocolVersion: 2, roomId: this.room.id, commandId, sender: actor, sentAt: this.clock().toISOString(), type: "dice.roll", audience: { kind: "room" }, payload });
    await this.enqueueCommand(command, actor);
    return commandId;
  }

  private joinedMemberPayload(seat: SeatV2) {
    const member = { seatId: seat.seatId, displayName: seat.displayName, gameRole: "unassigned" as const };
    const reserved = this.seats.get(seat.seatId)?.reservedTableSeatId;
    const chairs = this.authorityWorld.tableSeats;
    if (reserved && chairs.has(reserved) && !chairs.get(reserved)?.occupantSeatId) {
      return { ...member, preferredTableSeatId: reserved };
    }
    const empty = [...chairs.values()].filter(chair => !chair.occupantSeatId);
    if (!empty.some(chair => this.pendingReservation(chair.tableSeatId))) return member;
    const available = empty.find(chair => !this.pendingReservation(chair.tableSeatId));
    return available ? { ...member, preferredTableSeatId: available.tableSeatId } : { ...member, createNewSeat: true };
  }

  private ensureHumanTableSeat(seat: SeatV2): Promise<void> {
    const operation = this.commandQueue.then(async () => {
      if (!this.requireSequencer().world.sharedTable || this.requireSequencer().world.members.has(seat.seatId)) return;
      await this.commitCommand(createRoomCommandV2(this.room.id, this.localSeat, {
        type: "table.member.joined", audience: { kind: "room" }, payload: this.joinedMemberPayload(seat),
      }, globalThis.crypto.randomUUID(), this.clock().toISOString()), this.localSeat);
    });
    this.commandQueue = operation.catch(() => undefined);
    return operation;
  }

  async start(options: { waitForAuthentication?: boolean } = {}): Promise<void> {
    if (this.stopped && !this.isHost) this.authenticationState = "waiting";
    this.stopped = false;
    if (this.isHost) await this.repository.saveRoom(this.room);
    const storedViews = await this.repository.listEventViewsV2(this.room.id);
    for (const view of storedViews) this.replica.apply(view);

    if (this.isHost) {
      const authority = await this.repository.listAuthorityEventsV2(this.room.id);
      this.sequencer = new HostEventSequencerV2(this.room.id, {
        initialEvents: authority,
        isSeatCredentialDisabled: seatId => this.seats.get(seatId)?.disabled === true,
        clock: this.clock,
        ...(this.rng ? { rng: this.rng } : {}),
      });
      const records = await this.repository.listSeatsV2(this.room.id);
      const credentials = await Promise.all(records.map(record => loadHostSeatCredential(this.repository, record)));
      this.seats = new Map(credentials.map(record => [record.seat.seatId, record]));
      await this.ensureHostSeat();
      this.authenticatedByPeer.set(this.room.localPeerId, this.localSeat);
      this.peerBySeat.set(this.localSeat.seatId, this.room.localPeerId);
      if (this.sequencer.world.sharedTable) await this.ensureHumanTableSeat(this.localSeat);
      // 崩溃可能发生在认领、绑卡、通知任意两次落库之间。先按权威日志恢复，再开放连接。
      await this.queueAuthorityOperation(() => this.recoverPendingPregens());
    }

    this.transport.onWireMessage = (fromPeerId, message) => {
      void this.handleWireMessage(fromPeerId, message).catch((error) => this.reportError(error));
    };
    this.transport.onPresence = (participants) => this.handlePresence(participants);
    this.transport.onPathChange = (peerId, path) => {
      if (peerId === this.room.hostPeerId) this.hostPath = path;
      this.onPathChange?.(peerId, path);
    };
    this.transport.onRelayStateChange = (connected, ingress) => this.handleRelayConnectionState(connected, ingress);
    this.transport.onError = (message) => this.onError?.(message);
    this.emitProjection();
    this.setAuthenticationState(this.authenticationState);
    await this.transport.start();
    if (options.waitForAuthentication) await this.waitForAuthentication();
  }

  /** Local authority owners release their exclusive lock only after persistence drains. */
  whenCommandsIdle(): Promise<void> { return this.commandQueue; }

  stop(): void {
    this.stopped = true;
    this.clearDirectRetries();
    this.hostPath = undefined;
    this.relayConnected = false;
    this.authenticationGeneration += 1;
    this.stagedSeatSecret = undefined;
    this.authenticatingResult = undefined;
    this.resetChargenPreviews();
    this.chargenConnections.clear();
    this.protocolUpdateNotices.clear();
    for (const pending of this.keeperModuleRequests.values()) { globalThis.clearTimeout(pending.timer); pending.reject(new Error("房间连接已关闭")); }
    this.keeperModuleRequests.clear();
    this.sceneChangeDelivery.clear();
    if (this.checkPhaseTimer !== undefined) globalThis.clearTimeout(this.checkPhaseTimer);
    this.checkPhaseTimer = undefined;
    if (this.repairTimer !== undefined) globalThis.clearTimeout(this.repairTimer);
    this.repairTimer = undefined;
    if (this.activeSyncRequest?.timer) globalThis.clearTimeout(this.activeSyncRequest.timer);
    this.activeSyncRequest = undefined;
    this.recentSyncAck = undefined;
    this.challenges.clear();
    for (const pending of this.syncByPeer.values()) if (pending.timer) globalThis.clearTimeout(pending.timer);
    this.syncByPeer.clear();
    this.assetTransfers?.dispose();
    this.assetTransfers = undefined;
    this.assetAdapter = undefined;
    this.uploadLeases.clear();
    for (const pending of this.pendingUploadTransfers.values()) pending.reject(new Error("房间连接已关闭"));
    this.pendingUploadTransfers.clear();
    for (const waiter of [...this.authenticationWaiters]) {
      this.authenticationWaiters.delete(waiter);
      globalThis.clearTimeout(waiter.timer);
      waiter.reject(new Error("房间连接已关闭"));
    }
    for (const [commandId, pending] of this.pendingCommandConfirmations) {
      globalThis.clearTimeout(pending.timer);
      pending.reject(new ActionError("ack_timeout", "命令已发送后房间连接关闭，尚未收到确认", { commandId, committedUnknown: true }));
      this.pendingCommandConfirmations.delete(commandId);
    }
    for (const pending of this.assetReadinessWaiters) {
      globalThis.clearTimeout(pending.timer);
      pending.reject(new Error("房间连接已关闭"));
    }
    this.assetReadinessWaiters.clear();
    this.transport.stop();
  }

  enableAssetTransfers(adapter: RoomSessionV2AssetAdapter): void {
    this.assetAdapter = adapter;
    this.assetTransfers?.dispose();
    this.assetTransfers = new AssetTransferManager({
      sendToPeer: (peerId, message) => this.transport.sendToPeer(peerId, message),
      readLocalChunk: ({ asset, offset, length }) => adapter.readLocalChunk({ asset, offset, length }),
      finalizeReceivedAsset: (input) => adapter.finalizeReceivedAsset(input),
      persistIncomingChunk: adapter.persistIncomingChunk,
      canServeAsset: (peerId, asset, context) => this.canServeAsset(peerId, asset, context.transferId),
      onEvent: (event) => {
        adapter.onEvent?.(event);
        if (this.isHost && event.kind === "completed" && event.direction === "outgoing") {
          const seat = this.authenticatedByPeer.get(event.peerId);
          if (seat) this.markAssetReady(seat.seatId, event.asset);
        }
        const pending = this.pendingUploadTransfers.get(event.transferId);
        if (!pending) return;
        if (event.kind === "completed" && event.direction === "incoming") {
          this.pendingUploadTransfers.delete(event.transferId);
          pending.resolve();
        } else if (event.kind === "error" || event.kind === "cancelled") {
          this.pendingUploadTransfers.delete(event.transferId);
          pending.reject(new Error(event.kind === "error" ? event.message : "资源上传已取消"));
        }
      },
    });
  }

  requestAssetFromHost(asset: AssetDescriptorV1): string {
    if (this.isHost) throw new Error("房主已经是房间资源的来源");
    if (!this.isAuthenticated) throw new Error("席位认证完成前不能请求资源");
    if (!this.assetTransfers) throw new Error("资源传输尚未初始化");
    return this.assetTransfers.requestAsset(this.room.hostPeerId, asset);
  }

  restoreAssetFromHost(
    asset: AssetDescriptorV1,
    transferId: string,
    chunks: readonly RestoredIncomingAssetChunk[],
  ): string {
    if (this.isHost) throw new Error("The host is already the room asset source");
    if (!this.isAuthenticated) throw new Error("Assets cannot resume before seat authentication");
    if (!this.assetTransfers) throw new Error("Asset transfer is not initialized");
    return this.assetTransfers.restoreIncoming(this.room.hostPeerId, asset, transferId, chunks);
  }

  cancelAssetTransfer(transferId: string): boolean {
    if (!this.assetTransfers) return false;
    return this.assetTransfers.cancelTransfer(
      transferId,
      this.isHost ? undefined : this.room.hostPeerId,
    );
  }

  announceAssetReady(asset: AssetDescriptorV1): boolean {
    if (!this.isAuthenticated) return false;
    if (this.isHost) {
      this.markAssetReady(this.localSeat.seatId, asset);
      return true;
    }
    return this.transport.sendToHost({ kind: "asset.ready", asset });
  }

  async waitForAssetReady(
    asset: AssetDescriptorV1,
    audience: AudienceV2,
    timeoutMs = 120_000,
  ): Promise<void> {
    this.requireHost();
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 300_000) {
      throw new RangeError("资源就绪等待时间必须在 1 到 300 秒之间");
    }
    const assetKey = assetDescriptorKey(asset);
    if (this.pendingAssetSeatIds(assetKey, audience).length === 0) return;
    await new Promise<void>((resolve, reject) => {
      const pending: PendingAssetReadiness = {
        assetKey,
        audience,
        resolve: () => {
          globalThis.clearTimeout(pending.timer);
          this.assetReadinessWaiters.delete(pending);
          resolve();
        },
        reject: (error) => {
          globalThis.clearTimeout(pending.timer);
          this.assetReadinessWaiters.delete(pending);
          reject(error);
        },
        timer: globalThis.setTimeout(() => {
          const seats = this.pendingAssetSeatIds(assetKey, audience);
          pending.reject(new Error(`仍有 ${seats.length} 个在线席位未完成音频预取`));
        }, timeoutMs),
      };
      this.assetReadinessWaiters.add(pending);
      this.settleAssetReadinessWaiters();
    });
  }

  async submit(proposal: RoomEventProposalV2, commandId = globalThis.crypto.randomUUID()): Promise<string> {
    this.requireCommandConnection(commandId, "席位认证完成前不能发送房间内容");
    proposal = this.proposalForHost(proposal);
    const command = createRoomCommandV2(
      this.room.id,
      this.localSeat,
      proposal,
      commandId,
      this.clock().toISOString(),
    );
    if (!this.isHost) this.createUploadLease(command);
    if (this.isHost) {
      await this.enqueueCommand(command, this.localSeat);
    } else this.sendCommandToHost(command);
    return commandId;
  }

  /**
   * Submits a command and waits for the host's authoritative ACK. Editors use
   * this narrow path so a revision conflict can open a merge UI instead of
   * clearing the local draft optimistically.
   */
  async submitConfirmed(
    proposal: RoomEventProposalV2,
    commandId = globalThis.crypto.randomUUID(),
    timeoutMs = 30_000,
    expectedModuleRevision?: number,
  ): Promise<string> {
    if (!this.isAuthenticated) await this.waitForCommandAuthentication(commandId);
    this.requireCommandConnection(commandId);
    proposal = this.proposalForHost(proposal);
    const command = createRoomCommandV2(
      this.room.id,
      this.localSeat,
      proposal,
      commandId,
      this.clock().toISOString(),
    );
    if (this.isHost) {
      await this.enqueueCommand(command, this.localSeat, undefined, expectedModuleRevision);
      return commandId;
    }
    return this.awaitCommandAck(command, timeoutMs, expectedModuleRevision);
  }

  /** Old hosts parse command payloads strictly; only negotiated hosts accept guards. */
  private proposalForHost(proposal: RoomEventProposalV2): RoomEventProposalV2 {
    if (!this.isHost && !this.hostStageConnectionId && requiresStageV231(proposal)) {
      throw new Error("房主版本不支持新版舞台操作，请更新房主后重试，命令未发送");
    }
    const unsupported = slice1CompatibilityReasonV2(proposal);
    if (!this.isHost && !this.hostSlice1ConnectionId && unsupported) {
      throw new Error(`房主版本不支持${unsupported}；请更新房主后重试，命令未发送`);
    }
    if (!this.isHost && !this.hostChargenConnectionId && proposal.type === "module.switched") {
      const { moduleId, revision, title } = proposal.payload;
      return { ...proposal, payload: { moduleId, revision, title } };
    }
    if (proposal.type !== "character.updated" && proposal.type !== "table.seat.character.assigned") return proposal;
    const payload = { ...proposal.payload };
    if (!this.isHost && !this.hostChargenConnectionId) {
      delete payload.expectedCharacterId;
      delete payload.expectedCharacterRevision;
      delete payload.expectedSeatEpoch;
    } else if (proposal.type === "table.seat.character.assigned") {
      const world = this.sequencer?.world ?? this.replica.deriveWorld();
      const seat = world.tableSeats.get(proposal.payload.tableSeatId);
      // A freshly claimed empty seat may reach the authority before its event
      // reaches this replica. Initial placement needs no invented epoch; a
      // concurrent occupied seat is still protected by the authority's guard.
      if (seat?.characterId || payload.expectedCharacterId !== undefined || payload.expectedCharacterRevision !== undefined || payload.expectedSeatEpoch !== undefined) {
        const characterId = seat?.characterId ?? proposal.payload.character?.id;
        if (payload.expectedCharacterId === undefined) payload.expectedCharacterId = seat?.characterId ?? null;
        payload.expectedCharacterRevision ??= characterId ? world.characterRevisions.get(characterId) ?? 0 : 0;
        payload.expectedSeatEpoch ??= world.seatEpochs.get(proposal.payload.tableSeatId) ?? 0;
      }
    }
    return { ...proposal, payload } as RoomEventProposalV2;
  }

  async rollDiceConfirmed(
    payload: Extract<RoomCommandV2, { type: "dice.roll" }>["payload"],
    audience: AudienceV2 = { kind: "room" },
    commandId = globalThis.crypto.randomUUID(), timeoutMs = 30_000,
  ): Promise<string> {
    if (this.isHost) return this.rollDice(payload, audience, commandId);
    if (!this.isAuthenticated) await this.waitForCommandAuthentication(commandId);
    this.requireCommandConnection(commandId);
    const command = roomCommandV2Schema.parse({ protocolVersion: 2, roomId: this.room.id, commandId, sender: this.localSeat, sentAt: this.clock().toISOString(), type: "dice.roll", audience, payload });
    return this.awaitCommandAck(command, timeoutMs);
  }

  private awaitCommandAck(command: RoomCommandV2, timeoutMs: number, expectedModuleRevision?: number, waitForClaim = false): Promise<string> {
    const { commandId } = command;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) throw new RangeError("命令确认超时必须在 1 到 120 秒之间");
    if (this.pendingCommandConfirmations.has(commandId)) throw new Error("命令 ID 正在等待确认");
    if (command.type === "event.submit") this.createUploadLease(command);
    return new Promise<string>((resolve, reject) => {
      const timer = globalThis.setTimeout(() => {
        this.cancelDirectRetry(commandId);
        this.pendingCommandConfirmations.delete(commandId);
        this.uploadLeases.delete(commandId);
        reject(new ActionError("ack_timeout", "等待房主确认超时", { commandId, committedUnknown: true }));
      }, timeoutMs);
      this.pendingCommandConfirmations.set(commandId, {
        waitForClaim,
        resolve: () => resolve(commandId),
        reject,
        timer,
      });
      try { this.sendCommandToHost(command, expectedModuleRevision); } catch (error) {
        globalThis.clearTimeout(timer);
        this.pendingCommandConfirmations.delete(commandId);
        this.uploadLeases.delete(commandId);
        reject(error);
      }
    });
  }

  async rollDice(
    payload: Extract<RoomCommandV2, { type: "dice.roll" }>["payload"],
    audience: AudienceV2 = { kind: "room" },
    commandId = globalThis.crypto.randomUUID(),
  ): Promise<string> {
    this.requireCommandConnection(commandId, "席位认证完成前不能掷骰");
    const command = roomCommandV2Schema.parse({
      protocolVersion: 2,
      roomId: this.room.id,
      commandId,
      sender: this.localSeat,
      sentAt: this.clock().toISOString(),
      type: "dice.roll",
      audience,
      payload,
    });
    if (this.isHost) await this.enqueueCommand(command, this.localSeat);
    else this.sendCommandToHost(command);
    return commandId;
  }

  private requireCommandConnection(commandId: string, detail = "房间连接未就绪，命令未发送"): void {
    if (this.stopped || !this.isAuthenticated) throw new ActionError("offline", this.stopped ? "房间连接已关闭，命令未发送" : detail, { commandId, committedUnknown: false });
  }

  private async waitForCommandAuthentication(commandId: string): Promise<void> {
    if (!this.stopped && !this.isAuthenticated) {
      try { await this.waitForAuthentication(); } catch (error) {
        throw new ActionError("offline", error instanceof Error ? error.message : "席位认证未完成，命令未发送", { commandId, committedUnknown: false });
      }
    }
    this.requireCommandConnection(commandId);
  }

  private cancelDirectRetry(commandId: string): void {
    globalThis.clearTimeout(this.directRetries.get(commandId));
    this.directRetries.delete(commandId);
  }

  private clearDirectRetries(): void {
    for (const timer of this.directRetries.values()) globalThis.clearTimeout(timer);
    this.directRetries.clear();
  }

  private sendCommandToHost(command: RoomCommandV2, expectedModuleRevision?: number): void {
    const { commandId } = command;
    this.requireCommandConnection(commandId);
    const unsupported = command.type === "dice.roll" && command.payload.chargenMeta ? "车卡骰组记录" : undefined;
    if (!this.hostSlice1ConnectionId && unsupported) {
      throw new ActionError("offline", `房主版本不支持${unsupported}；请更新房主后重试，命令未发送`, { commandId, committedUnknown: false });
    }
    let sent: boolean;
    const canRetry = this.hostPath === "direct" && this.transport.fallBackFromDirect !== undefined;
    const frame = { kind: "v2.command" as const, command: canRetry ? structuredClone(command) : command,
      ...(expectedModuleRevision !== undefined && { expectedModuleRevision }) };
    if (canRetry) {
      this.cancelDirectRetry(commandId);
      // Arm before send: a local transport can deliver the ACK synchronously.
      this.directRetries.set(commandId, globalThis.setTimeout(() => {
        this.directRetries.delete(commandId);
        if (this.stopped || !this.isAuthenticated || !this.relayConnected) return;
        try {
          this.transport.fallBackFromDirect!(this.room.hostPeerId);
          this.transport.sendToHost(frame);
        } catch (error) {
          // The first copy may already be committed. Its ACK timeout still applies.
          this.reportError(error);
        }
      }, this.directCommandFailoverMs));
    }
    try { sent = this.transport.sendToHost(frame); } catch (error) {
      this.cancelDirectRetry(commandId);
      this.uploadLeases.delete(commandId);
      if (error instanceof DOMException && error.name === "InvalidStateError") {
        throw new ActionError("offline", "房间连接已关闭，命令未发送", { commandId, committedUnknown: false });
      }
      // Transport callbacks can throw after the frame was queued. A thrown
      // send cannot prove that the host never received this command.
      throw new ActionError("ack_timeout", "发送命令时连接异常，尚未收到房主确认", { commandId, committedUnknown: true });
    }
    if (!sent) {
      this.cancelDirectRetry(commandId);
      this.uploadLeases.delete(commandId);
      throw new ActionError("offline", "房主当前离线，命令未发送", { commandId, committedUnknown: false });
    }
  }

  sendPreview(preview: Omit<Extract<RoomWireMessage, { kind: "board.preview" }>, "kind">): boolean {
    if (!this.isAuthenticated) return false;
    const message: Extract<RoomWireMessage, { kind: "board.preview" }> = { kind: "board.preview", ...preview };
    if (this.isHost) {
      this.forwardPreview(this.localSeat, message);
      return true;
    }
    return this.transport.sendToHost(message);
  }

  /**
   * Sends one narrowly-scoped AI draft request to the room host. The host is
   * the only machine allowed to execute providers; this is intentionally not
   * a generic peer-message or Codex proxy API.
   */
  sendAiJobRequest(message: Extract<RoomWireMessage, { kind: "ai.job.request" }>): void {
    if (this.isHost) throw new Error("房主的本地 AI 请求应直接交给房主任务代理");
    if (!this.isAuthenticated) throw new Error("席位认证完成前不能请求 AI 草稿");
    if (!this.transport.sendToHost(message)) throw new Error("房主当前离线，无法处理 AI 草稿");
  }

  sendAiJobCancel(message: Extract<RoomWireMessage, { kind: "ai.job.cancel" }>): void {
    if (this.isHost) throw new Error("房主的本地 AI 取消应直接交给房主任务代理");
    if (this.stopped || !this.isAuthenticated) throw new Error("席位认证完成前不能取消 AI 草稿");
    const parsed = peerMessageSchema.parse(message);
    if (parsed.kind !== "ai.job.cancel") throw new Error("AI 取消消息无效");
    if (!this.transport.sendToHost(parsed)) throw new ActionError("offline", "房主当前离线，无法取消 AI 草稿", { committedUnknown: false });
  }

  /** Sends a job status/result only to the authenticated requesting seat. */
  sendAiJobStatusToSeat(
    seatId: string,
    message: Extract<RoomWireMessage, { kind: "ai.job.status" }>,
  ): boolean {
    this.requireHost();
    const peerId = this.peerBySeat.get(seatId);
    if (!peerId || peerId === this.room.localPeerId) return false;
    return this.transport.sendToPeer(peerId, message);
  }

  private pendingReservation(tableSeatId: string): HostSeatCredential | undefined {
    return [...this.seats.values()].find(record => !record.disabled && record.reservedTableSeatId === tableSeatId
      && !this.authorityWorld.members.has(record.seat.seatId));
  }

  getSeatInvitationForTableSeat(tableSeatId: string): HostSeatCredential | undefined {
    this.requireHost();
    const chair = this.authorityWorld.tableSeats.get(tableSeatId);
    if (!chair) return;
    const credential = chair.occupantSeatId ? this.seats.get(chair.occupantSeatId) : this.pendingReservation(tableSeatId);
    if (credential && !credential.disabled && credential.seat.role === "player") return structuredClone(credential);
  }

  isSeatCredentialDisabled(seatId: string): boolean {
    this.requireHost();
    return this.seats.get(seatId)?.disabled === true;
  }

  private checkInvitationCapacity(): void {
    if ([...this.seats.values()].filter(record => !record.disabled).length >= 8) throw new Error("房间最多支持 8 个席位");
  }

  private queueAuthorityOperation<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.commandQueue.then(action);
    this.commandQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  issueSeatInvitation(displayName: string, options?: SeatInvitationOptions | string): Promise<RoomInvitationPayloadV2> {
    return this.queueAuthorityOperation(() => this.createInvitation(displayName, options));
  }

  private async createInvitation(displayName: string, options?: SeatInvitationOptions | string): Promise<RoomInvitationPayloadV2> {
    const seatId = typeof options === "string" ? options : globalThis.crypto.randomUUID();
    const reservedTableSeatId = typeof options === "object" ? options.reservedTableSeatId : undefined;
    this.requireHost();
    if (!this.room.joinToken) throw new Error("房间缺少玩家中继令牌");
    this.checkInvitationCapacity();
    if (reservedTableSeatId !== undefined) {
      const chair = this.authorityWorld.tableSeats.get(reservedTableSeatId);
      if (!chair || chair.occupantSeatId) throw new Error("只能邀请朋友进入现有空座");
      if (this.pendingReservation(reservedTableSeatId)) throw new Error("这个座位已有邀请，请换新或撤销");
    }
    if (this.seats.has(seatId)) throw new Error("席位已经存在；请使用轮换邀请");
    const secret = randomSeatCredential();
    const now = this.clock().toISOString();
    const seat: SeatV2 = { seatId, role: "player", displayName: displayName.trim(), extensions: {} };
    const record: HostSeatCredential = {
      ...(reservedTableSeatId !== undefined && { reservedTableSeatId }),
      roomId: this.room.id,
      seat,
      credentialVersion: 1,
      disabled: false,
      createdAt: now,
      updatedAt: now,
    };
    await registerHostSeatVerifier(this.room.id, seatId, secret);
    await saveHostSeatCredential(this.repository, record);
    this.seats.set(seatId, record);
    this.emitPresence();
    return roomInvitationPayloadV2Schema.parse({
      protocolVersion: 2,
      roomId: this.room.id,
      roomName: this.room.name,
      seatId,
      role: "player",
      relayToken: this.room.joinToken,
      seatSecret: secret,
      credentialVersion: 1,
      hostSeatId: this.room.hostSeatId,
      hostPeerId: this.room.hostPeerId,
      relayUrl: this.room.relayUrl,
    });
  }

  rotateSeatInvitation(seatId: string): Promise<RoomInvitationPayloadV2> {
    return this.queueAuthorityOperation(() => this.rotateInvitation(seatId));
  }

  private async rotateInvitation(seatId: string): Promise<RoomInvitationPayloadV2> {
    this.requireHost();
    if (!this.room.joinToken) throw new Error("房间缺少玩家中继令牌");
    const current = this.seats.get(seatId);
    if (!current || current.seat.role !== "player") throw new Error("找不到可轮换的玩家席位");
    const secret = randomSeatCredential();
    if (current.disabled) this.checkInvitationCapacity();
    const next: HostSeatCredential = {
      ...current,
      credentialVersion: current.credentialVersion + 1,
      disabled: false,
      updatedAt: this.clock().toISOString(),
    };
    await registerHostSeatVerifier(this.room.id, seatId, secret);
    await saveHostSeatCredential(this.repository, next);
    this.seats.set(seatId, next);
    const oldPeer = this.peerBySeat.get(seatId);
    if (oldPeer) {
      // Best-effort kick before forgetting: without it the connected client
      // keeps a live-looking session whose messages the host silently drops.
      this.sendAuthenticationFailure(oldPeer);
      this.forgetAuthenticatedPeer(oldPeer);
    } else {
      this.emitPresence();
    }
    this.onSeatCredentialRotated?.(seatId);
    return roomInvitationPayloadV2Schema.parse({
      protocolVersion: 2,
      roomId: this.room.id,
      roomName: this.room.name,
      seatId,
      role: "player",
      relayToken: this.room.joinToken,
      seatSecret: secret,
      credentialVersion: next.credentialVersion,
      hostSeatId: this.room.hostSeatId,
      hostPeerId: this.room.hostPeerId,
      relayUrl: this.room.relayUrl,
    });
  }

  disableSeat(seatId: string): Promise<void> {
    return this.queueAuthorityOperation(async () => {
      await this.revokeCredential(seatId);
      await this.reclaimDisabledChairs(seatId);
    });
  }

  private async reclaimDisabledChairs(seatId: string): Promise<void> {
    for (const chair of this.authorityWorld.tableSeats.values()) {
      if (chair.occupantSeatId !== seatId || chair.occupantKind === "ai") continue;
      await this.commitCommand(createRoomCommandV2(this.room.id, this.localSeat, {
        type: "table.seat.removed", audience: { kind: "room" },
        payload: { tableSeatId: chair.tableSeatId, expectedEpoch: this.authorityWorld.seatEpochs.get(chair.tableSeatId) ?? 0,
          removedBySeatId: this.localSeat.seatId },
      }, globalThis.crypto.randomUUID(), this.clock().toISOString()), this.localSeat);
    }
  }

  private async revokeCredential(seatId: string): Promise<void> {
    this.requireHost();
    const current = this.seats.get(seatId);
    if (!current || current.seat.role !== "player") throw new Error("找不到玩家席位");
    const { reservedTableSeatId: _reservation, ...credential } = current;
    const next = { ...credential, disabled: true, updatedAt: this.clock().toISOString() };
    await this.repository.saveSeatV2(next);
    this.seats.set(seatId, next);
    const peerId = this.peerBySeat.get(seatId);
    if (peerId) {
      this.sendAuthenticationFailure(peerId);
      this.forgetAuthenticatedPeer(peerId);
    } else {
      this.emitPresence();
    }
    this.onSeatCredentialRotated?.(seatId);
  }

  private async ensureHostSeat(): Promise<void> {
    const current = this.seats.get(this.localSeat.seatId);
    if (current?.seat.role === "player") throw new Error("房主席位与玩家席位冲突");
    const now = this.clock().toISOString();
    const record: RoomSeatRecordV2 = {
      roomId: this.room.id,
      seat: this.localSeat,
      credentialVersion: current?.credentialVersion ?? 1,
      disabled: false,
      createdAt: current?.createdAt ?? now,
      updatedAt: now,
    };
    await this.repository.saveSeatV2(record);
    this.seats.set(this.localSeat.seatId, record);
  }

  private handlePresence(participants: ParticipantV1[]): void {
    this.relayParticipants.clear();
    for (const participant of participants) this.relayParticipants.set(participant.peerId, participant);
    for (const peerId of [...this.authenticatedByPeer.keys()]) {
      if (peerId !== this.room.localPeerId && !this.relayParticipants.has(peerId)) this.forgetAuthenticatedPeer(peerId);
    }
    for (const peerId of this.protocolUpdateNotices.keys()) {
      if (!this.relayParticipants.has(peerId)) this.protocolUpdateNotices.delete(peerId);
    }
    for (const peerId of [...this.challenges.keys()]) {
      if (!this.relayParticipants.has(peerId)) this.challenges.delete(peerId);
    }
    if (!this.isHost) {
      if (this.relayParticipants.has(this.room.hostPeerId)) this.sendAuthenticationHello();
      else this.resetPlayerAuthentication();
    }
    this.emitPresence();
  }

  private handleRelayConnectionState(connected: boolean, ingress?: RelayIngress): void {
    // Losing the relay is not losing the peer: RoomTransport emits a reachable
    // presence snapshot after checking surviving DataChannels. handlePresence
    // invalidates only peers absent from that snapshot, keeping authenticated
    // direct play and pending command confirmations alive through relay loss.
    this.relayConnected = connected;
    this.onRelayStateChange?.(connected, connected ? ingress : undefined);
  }

  private resetPlayerAuthentication(state: "waiting" | "failed" = "waiting"): void {
    if (this.isHost || this.stopped) return;
    this.clearDirectRetries();
    this.syncThroughSequence = 0;
    this.authenticationGeneration += 1;
    this.authenticatingResult = undefined;
    this.resetChargenPreviews();
    this.activeSyncRequest = undefined;
    if (this.repairTimer !== undefined) globalThis.clearTimeout(this.repairTimer);
    this.repairTimer = undefined;
    this.uploadLeases.clear();
    const rejection = state === "failed" ? "席位认证已失效，房间已暂停" : "房主连接中断，房间已暂停";
    for (const [commandId, pending] of this.pendingCommandConfirmations) {
      globalThis.clearTimeout(pending.timer);
      pending.reject(new ActionError("ack_timeout", rejection, { commandId, committedUnknown: true }));
      this.pendingCommandConfirmations.delete(commandId);
    }
    if (this.authenticationState !== state) this.setAuthenticationState(state);
  }

  private sendAuthenticationHello(): void {
    if (
      this.authenticationState === "authenticated" ||
      this.authenticationState === "challenged" ||
      this.stopped
    ) return;
    this.transport.sendToHost({
      kind: "v2.auth.hello",
      protocolVersion: 2,
      seatId: this.localSeat.seatId,
      credentialVersion: this.room.seatCredentialVersion ?? 1,
    });
  }

  private async handleWireMessage(fromPeerId: string, message: RoomWireMessage): Promise<void> {
    if (this.stopped) return;
    if (this.isHost) {
      if (message.kind === "v2.auth.hello") return this.handleAuthHello(fromPeerId, message);
      if (message.kind === "v2.auth.proof") {
        if (this.authenticatedByPeer.has(fromPeerId)) return;
        return this.handleAuthProof(fromPeerId, message);
      }
      const seat = this.authenticatedByPeer.get(fromPeerId);
      if (!seat) {
        // Revocation forgets seat authority immediately. A lost update notice
        // must still be recoverable by the same live connection's sync retry.
        const notice = this.protocolUpdateNotices.get(fromPeerId);
        if (message.kind === "v2.sync.request" && notice) this.sendProtocolUpdateNotice(fromPeerId, notice);
        return;
      }
      return this.handleAuthenticatedHostMessage(fromPeerId, seat, message);
    }

    if (fromPeerId !== this.room.hostPeerId) return;
    if (message.kind === "v2.auth.challenge") return this.handleAuthChallenge(message);
    if (message.kind === "v2.auth.result") return this.handleAuthResult(message);
    if (!this.isAuthenticated) return;
    return this.handleAuthenticatedPlayerMessage(message);
  }

  private handleAuthHello(
    peerId: string,
    message: Extract<RoomWireMessage, { kind: "v2.auth.hello" }>,
  ): void {
    const record = this.seats.get(message.seatId);
    const relayPeer = this.relayParticipants.get(peerId);
    const occupiedBy = this.peerBySeat.get(message.seatId);
    if (
      !record || record.disabled || record.seat.role !== "player" ||
      record.credentialVersion !== message.credentialVersion ||
      relayPeer?.role !== "player" ||
      (occupiedBy !== undefined && occupiedBy !== peerId)
    ) {
      this.sendAuthenticationFailure(peerId);
      return;
    }
    const existing = this.challenges.get(peerId);
    if (
      existing && existing.expiresAt >= Date.now() &&
      existing.seatId === message.seatId && existing.credentialVersion === message.credentialVersion
    ) {
      this.transport.sendToPeer(peerId, {
        kind: "v2.auth.challenge",
        protocolVersion: 2,
        seatId: existing.seatId,
        nonce: existing.nonce,
      });
      return;
    }
    const nonce = randomSeatCredential(24);
    this.challenges.set(peerId, {
      seatId: message.seatId,
      nonce,
      credentialVersion: message.credentialVersion,
      expiresAt: Date.now() + AUTH_CHALLENGE_TTL_MS,
    });
    this.transport.sendToPeer(peerId, {
      kind: "v2.auth.challenge",
      protocolVersion: 2,
      seatId: message.seatId,
      nonce,
    });
  }

  private async handleAuthChallenge(
    message: Extract<RoomWireMessage, { kind: "v2.auth.challenge" }>,
  ): Promise<void> {
    if (message.seatId !== this.localSeat.seatId || this.isAuthenticated) return;
    this.setAuthenticationState("challenged");
    const generation = this.authenticationGeneration;
    try {
      const proof = this.stagedSeatSecret === undefined
        ? await computeSeatProof(this.room.id, this.localSeat.seatId, message.nonce)
        : await computeStagedSeatProof(this.stagedSeatSecret, this.room.id, this.localSeat.seatId, message.nonce);
      if (this.stopped || this.authenticationState !== "challenged" || generation !== this.authenticationGeneration) return;
      this.transport.sendToHost({
        kind: "v2.auth.proof",
        protocolVersion: 2,
        seatId: this.localSeat.seatId,
        nonce: message.nonce,
        proof,
      });
    } catch (error) {
      if (this.stopped || generation !== this.authenticationGeneration) return;
      this.setAuthenticationState("failed");
      this.reportError(error);
    }
  }

  private async handleAuthProof(
    peerId: string,
    message: Extract<RoomWireMessage, { kind: "v2.auth.proof" }>,
  ): Promise<void> {
    const pending = this.challenges.get(peerId);
    if (
      !pending || pending.expiresAt < Date.now()
    ) {
      this.challenges.delete(peerId);
      this.sendAuthenticationFailure(peerId);
      return;
    }
    if (pending.seatId !== message.seatId || pending.nonce !== message.nonce) return;
    this.challenges.delete(peerId); // one matching challenge permits exactly one attempt
    const record = this.seats.get(message.seatId);
    if (!record || record.disabled || record.credentialVersion !== pending.credentialVersion) {
      this.sendAuthenticationFailure(peerId);
      return;
    }
    const valid = await verifySeatProof(this.room.id, message.seatId, message.nonce, message.proof);
    if (!valid) {
      this.sendAuthenticationFailure(peerId);
      return;
    }
    // Authentication and initial seating share the authority queue with role
    // changes. Concurrent proofs cannot take the same identity twice.
    const operation = this.commandQueue.then(async () => {
      const current = this.seats.get(message.seatId);
      const relayPeer = this.relayParticipants.get(peerId);
      const occupied = this.peerBySeat.get(message.seatId);
      if (!current || current.disabled || current.credentialVersion !== pending.credentialVersion
        || !relayPeer || relayPeer.role !== "player" || (occupied !== undefined && occupied !== peerId)) {
        this.sendAuthenticationFailure(peerId);
        return;
      }
      const seat = this.effectiveSeat({ ...current.seat, peerId, extensions: {} });
      const nextRecord = { ...current, seat, updatedAt: this.clock().toISOString() };
      await this.repository.saveSeatV2(nextRecord);
      this.seats.set(seat.seatId, nextRecord);
      if (this.authorityWorld.sharedTable && !this.authorityWorld.members.has(seat.seatId)) {
        await this.commitCommand(createRoomCommandV2(this.room.id, this.localSeat, {
          type: "table.member.joined", audience: { kind: "room" }, payload: this.joinedMemberPayload(seat),
        }, globalThis.crypto.randomUUID(), this.clock().toISOString()), this.localSeat);
      } else if (!this.authorityWorld.sharedTable && current.reservedTableSeatId) {
        const chairs = this.authorityWorld.tableSeats;
        const chair = chairs.get(current.reservedTableSeatId);
        if (chair && !chair.occupantSeatId && ![...chairs.values()].some(item => item.occupantSeatId === seat.seatId)) {
          await this.commitCommand(createRoomCommandV2(this.room.id, seat, {
            type: "table.seat.claimed", audience: { kind: "room" }, payload: { tableSeatId: chair.tableSeatId },
          }, globalThis.crypto.randomUUID(), this.clock().toISOString()), seat);
        }
      }
      // 在认证队列中补发，再由首次同步逐席投影。新连接号不能改变认领归属。
      await this.recoverPendingPregens();
      this.authenticatedByPeer.set(peerId, seat);
      this.protocolUpdateNotices.delete(peerId);
      this.peerBySeat.set(seat.seatId, peerId);
      const connectionId = globalThis.crypto.randomUUID();
      this.chargenConnections.set(peerId, { connectionId, negotiated: false });
      // Legacy readers already accept arbitrary seat.extensions. Do not add
      // fields to hello/challenge/proof: those old envelopes are strict.
      this.transport.sendToPeer(peerId, { kind: "v2.auth.result", protocolVersion: 2, ok: true,
        seat: { ...seat, extensions: { ...seat.extensions,
          [CHARGEN_PREVIEW_CAPABILITY]: { version: 2, connectionId, serverTime: this.clock().toISOString() },
          [ROOM_SLICE1_CAPABILITY]: { version: 1, connectionId },
          [ROOM_STAGE_V231_CAPABILITY]: { version: 1, connectionId },
        } } });
      this.emitPresence();
      this.onSeatAuthenticated?.(seat.seatId);
    });
    this.commandQueue = operation.catch(() => undefined);
    try { await operation; } catch (error) { this.sendAuthenticationFailure(peerId); throw error; }
  }

  private async handleAuthResult(message: Extract<RoomWireMessage, { kind: "v2.auth.result" }>): Promise<void> {
    if (this.isAuthenticated) {
      // A failed result on a live seat is the host revoking it (invitation
      // rotated or seat disabled); a duplicate success stays ignored.
      if (message.ok) return;
      this.resetPlayerAuthentication("failed");
      this.onError?.(message.message ?? "席位认证失败；邀请可能已轮换或失效");
      return;
    }
    if (!message.ok || !message.seat || message.seat.seatId !== this.localSeat.seatId) {
      this.resetPlayerAuthentication("failed");
      this.onError?.(message.message ?? "席位认证失败；邀请可能已轮换或失效");
      return;
    }
    if (this.authenticatingResult) return this.authenticatingResult;
    const generation = this.authenticationGeneration;
    const stagedSecret = this.stagedSeatSecret;
    // The caller retains the room object, so it can change while a write is
    // pending. Both the write and its ownership check must use this snapshot.
    const candidate = structuredClone(this.room);
    const canFinish = () => !this.stopped && this.authenticationState !== "failed" && generation === this.authenticationGeneration;
    const persist = async () => {
      if (!canFinish()) return;
      // A candidate invitation must never overwrite an authority record on the
      // same machine. App also guards this before constructing the session.
      const saved = (await this.repository.listRooms()).find(room => room.id === candidate.id);
      const existing = saved === undefined ? undefined : structuredClone(saved);
      if (existing?.localRole === "host") throw new Error("本机已保存该房间的房主身份，不能用玩家邀请覆盖");
      if (!canFinish()) return;
      // Normalize metadata retained/defaulted by the repository so the
      // ownership check compares against the actual persisted row shape.
      const replacement = {
        ...candidate,
        createdAt: existing?.createdAt ?? candidate.createdAt,
        // Tentative authentication cannot advance a saved event cursor: the
        // max-only upsert would make that advance impossible to roll back.
        lastSeq: existing?.lastSeq ?? candidate.lastSeq,
        seatCredentialVersion: candidate.seatCredentialVersion ?? 1,
      };
      const restoreOwnedRow = async () => {
        const current = (await this.repository.listRooms()).find(room => room.id === candidate.id);
        if (current && sameRoomRecord(current, replacement)) {
          if (existing) await this.repository.saveRoom(existing);
          else await this.repository.deleteRoom(candidate.id);
        }
      };
      try {
        // Save the room first for every join, including a new credential key.
        // A revoked/stopped attempt during this await must never reach the vault.
        await this.repository.saveRoom(replacement);
        if (!canFinish()) { await restoreOwnedRow(); return; }
        if (stagedSecret !== undefined) await saveLocalSeatSecret(candidate.id, this.localSeat.seatId, stagedSecret);
      } catch (error) {
        // A rejected persistence promise can have applied its write already.
        await restoreOwnedRow();
        throw error;
      }
      if (!canFinish()) { await restoreOwnedRow(); return; }
      this.stagedSeatSecret = undefined;
      const capability = chargenPreviewCapabilitySchema.safeParse(message.seat!.extensions[CHARGEN_PREVIEW_CAPABILITY]);
      this.hostChargenConnectionId = capability.success ? capability.data.connectionId : undefined;
      this.hostDicePreviewSupported = capability.success && capability.data.version === 2;
      const slice1 = roomSlice1CapabilitySchema.safeParse(message.seat!.extensions[ROOM_SLICE1_CAPABILITY]);
      this.hostSlice1ConnectionId = slice1.success ? slice1.data.connectionId : undefined;
      const stage = roomStageV231CapabilitySchema.safeParse(message.seat!.extensions[ROOM_STAGE_V231_CAPABILITY]);
      this.hostStageConnectionId = stage.success && stage.data.connectionId === this.hostSlice1ConnectionId ? stage.data.connectionId : undefined;
      this.hostChargenClockOffsetMs = capability.success && capability.data.serverTime
        ? Date.parse(capability.data.serverTime) - this.clock().getTime() : 0;
      this.setAuthenticationState("authenticated");
      this.requestSync();
      this.emitPresence();
    };
    const operation = serializeGuestRoomPersistence(this.repository, candidate.id, persist).catch(error => {
      if (generation === this.authenticationGeneration && !this.stopped) this.setAuthenticationState("failed");
      throw error;
    }).finally(() => { if (this.authenticatingResult === operation) this.authenticatingResult = undefined; });
    this.authenticatingResult = operation;
    return operation;
  }

  private sendAuthenticationFailure(peerId: string): void {
    this.transport.sendToPeer(peerId, {
      kind: "v2.auth.result",
      protocolVersion: 2,
      ok: false,
      message: "席位认证失败；邀请可能已轮换或失效",
    });
  }

  private async handleAuthenticatedHostMessage(peerId: string, seat: SeatV2, message: RoomWireMessage): Promise<void> {
    if (isAssetWireMessage(message)) {
      if (this.assetTransfers) await this.assetTransfers.handleMessage(peerId, message);
      return;
    }
    switch (message.kind) {
      case "ai.job.cancel":
        if (peerMessageSchema.safeParse(message).success) this.onAiJobCancel?.(seat, message);
        return;
      case "v2.keeper.module.request":
      case "v2.keeper.module.offer": {
        try {
          if (!isKeeperV2(this.effectiveSeat(seat))) throw new Error("只有 KP 可以使用主持模组资料");
          if (message.kind === "v2.keeper.module.offer") {
            const pkg = asModulePackageV1View(message.module.package);
            // 网络省略原文不代表删除；同版重送沿用房主已有原文，缺省值满足存储契约。
            const existing = message.module.sourceText === undefined
              ? await this.repository.getModule(pkg.moduleId, pkg.revision) : undefined;
            // 远端 KP 补齐原修订后同样触发恢复。保存和补发共享命令队列，避免与换团、解除交错。
            await this.queueAuthorityOperation(async () => {
              if (this.authenticatedByPeer.get(peerId)?.seatId !== seat.seatId || !isKeeperV2(this.effectiveSeat(seat))) {
                throw new Error("KP 身份已经变更");
              }
              await this.repository.saveModule({
                package: pkg, sourceText: message.module.sourceText ?? existing?.sourceText ?? "",
              }, "restore");
              await this.recoverPendingPregens();
            });
            this.transport.sendToPeer(peerId, { kind: "v2.keeper.module.result", requestId: message.requestId, ok: true });
          } else {
            const ref = this.authorityWorld.activeModule;
            const module = ref && await this.repository.getModule(ref.moduleId, ref.revision);
            // Recheck after I/O in case the requester changed role meanwhile.
            if (this.authenticatedByPeer.get(peerId)?.seatId !== seat.seatId || !isKeeperV2(this.effectiveSeat(seat))) {
              throw new Error("KP 身份已经变更");
            }
            this.transport.sendToPeer(peerId, { kind: "v2.keeper.module.result", requestId: message.requestId, ok: true, ...(module ? { module: keeperModuleForWire(module, "co-keeper") } : {}) });
          }
        } catch (error) {
          this.transport.sendToPeer(peerId, { kind: "v2.keeper.module.result", requestId: message.requestId, ok: false, message: safeCommandError(error) });
        }
        return;
      }
      case "v2.command":
        await this.prepareRemoteCommand(message.command, seat, peerId, message.expectedModuleRevision);
        return;
      case "v2.sync.request":
        this.negotiateChargenPreview(peerId, seat, message.seat);
        // 快照不能读到已编号却尚未落库的认领、角色卡或秘密。
        await this.queueAuthorityOperation(async () => {
          if (this.authenticatedByPeer.get(peerId)?.seatId !== seat.seatId) return;
          await this.beginSync(peerId, seat, message.requestId, message.lastSequence);
        });
        return;
      case "v2.sync.ack":
        await this.ackSync(peerId, message);
        return;
      case "board.preview":
        this.forwardPreview(seat, message);
        return;
      case "chargen.preview":
        this.acceptChargenPreview(peerId, seat, message);
        return;
      case "asset.ready":
        if (await this.repository.hasAssetGrantV2(this.room.id, seat.seatId, message.asset)) {
          this.markAssetReady(seat.seatId, message.asset);
        }
        return;
      default:
        if (isV2DataMessage(message)) this.onUnhandledWireMessage?.(seat, message);
    }
  }

  private async handleAuthenticatedPlayerMessage(message: RoomWireMessage): Promise<void> {
    if (isAssetWireMessage(message)) {
      if (this.assetTransfers) await this.assetTransfers.handleMessage(this.room.hostPeerId, message);
      return;
    }
    switch (message.kind) {
      case "v2.keeper.module.result": {
        const pending = this.keeperModuleRequests.get(message.requestId);
        if (!pending) return;
        this.keeperModuleRequests.delete(message.requestId);
        globalThis.clearTimeout(pending.timer);
        const selected = this.world.activeModule;
        if (!message.ok || !this.canKeep) { pending.reject(new Error(message.message ?? "KP 身份已经变更")); return; }
        if (!pending.offer && message.module && (selected?.moduleId !== message.module.package.moduleId || selected.revision !== message.module.package.revision)) {
          pending.reject(new Error("房间当前模组已经变化")); return;
        }
        pending.resolve(message.module && {
          package: asModulePackageV1View(message.module.package), sourceText: message.module.sourceText ?? "",
        });
        return;
      }
      case "v2.event":
        await this.receiveView(message.view);
        return;
      case "v2.sync.page":
        await this.receiveSyncPage(message);
        return;
      case "v2.command.result":
        this.settleCommandConfirmation(message);
        if (!message.ok) this.onCommandRejected?.(message.commandId, message.message ?? "命令被房主拒绝");
        return;
      case "chargen.preview":
        this.receiveChargenPreview(message);
        return;
      case "board.preview": {
        const host = this.hostSeatFromRelay();
        if (host) this.onPreview?.(host, message);
        return;
      }
      default: {
        const host = this.hostSeatFromRelay();
        if (host && isV2DataMessage(message)) this.onUnhandledWireMessage?.(host, message);
      }
    }
  }

  private enqueueCommand(command: RoomCommandV2, seat: SeatV2, peerId?: string, expectedModuleRevision?: number): Promise<void> {
    return this.queueAuthorityOperation(() => this.commitCommand(command, seat, peerId, expectedModuleRevision));
  }

  /** Slow uploads run outside the global authority queue after a pure check. */
  private async prepareRemoteCommand(command: RoomCommandV2, seat: SeatV2, peerId: string, expectedModuleRevision?: number): Promise<void> {
    try {
      const { duplicate } = this.requireSequencer().preflightCommand(command, seat);
      if (!duplicate) {
        this.requireCharacterWriteConditions(command);
        await this.receiveCommandAssets(command, peerId);
      }
    } catch (error) {
      this.transport.sendToPeer(peerId, {
        kind: "v2.command.result",
        protocolVersion: 2,
        commandId: command.commandId,
        ok: false,
        code: classifyCommandError(error),
        message: safeCommandError(error),
      });
      return;
    }
    await this.enqueueCommand(command, seat, peerId, expectedModuleRevision);
  }

  /** Even legacy rooms must reject a delayed clear or replacement of an occupied seat. */
  private requireCharacterWriteConditions(command: RoomCommandV2): void {
    if (command.type !== "event.submit" || command.proposal.type !== "table.seat.character.assigned") return;
    const payload = tableSeatCharacterAssignedEventV2Schema.shape.payload.parse(command.proposal.payload);
    const seat = this.requireSequencer().world.tableSeats.get(payload.tableSeatId);
    if (seat?.characterId && seat.characterId !== payload.character?.id
      && (payload.expectedCharacterId === undefined || payload.expectedCharacterRevision === undefined || payload.expectedSeatEpoch === undefined)) {
      throw new Error("character revision conflict: clearing or replacing a card requires its identity, revision and seat epoch");
    }
  }

  private async commitCommand(command: RoomCommandV2, seat: SeatV2, peerId?: string, expectedModuleRevision?: number): Promise<void> {
    try {
      const sequencer = this.requireSequencer();
      // 认领编号全桌可见。待补发期间也不能让其他命令抢占这条秘密通知的幂等键。
      const reserved = sequencer.findById(command.commandId);
      if (seat !== tableService && reserved?.type === "chat.message" && reserved.payload.pregenClaim) {
        throw new Error("认领事件编号仅可用于房主交付秘密");
      }
      if (command.type === "event.submit" && command.proposal.type === "module.switched" && command.proposal.audience.kind === "room"
        && !sequencer.preflightCommand(command, this.effectiveSeat(seat)).duplicate) {
        const selection = moduleSwitchedEventV2Schema.shape.payload.parse(command.proposal.payload);
        // 来源端确认到房主提交之间可能又换了模组。串行队列内只放行仍在原版本的真人 KP 升级。
        if (expectedModuleRevision !== undefined) {
          const active = sequencer.world.activeModule;
          if (!isKeeperV2(this.effectiveSeat(seat)) || seat.seatId.startsWith("ai:")
            || active?.moduleId !== selection.moduleId || active.revision !== expectedModuleRevision
            || selection.revision <= expectedModuleRevision) {
            throw new RoomCommandRejectedError("本桌模组版本或 KP 身份已变更，请重新查看备团资料。", "CONFLICT");
          }
        }
        const stored = await this.repository.getModule(selection.moduleId, selection.revision);
        if (expectedModuleRevision !== undefined && !stored) throw new RoomCommandRejectedError("房主未保存目标版本。", "CONFLICT");
        // 禁止转发提案中的目录、锚点或 KP 字段。缺原包的旧桌只能挂载基本介绍。
        const { era, publicIntro, originTier } = stored?.package.extensions ?? selection;
        const payload = moduleSwitchedEventV2Schema.shape.payload.parse({
          moduleId: selection.moduleId, revision: selection.revision, title: stored?.package.metadata.title ?? selection.title,
          ...(era !== undefined && { era }), ...(publicIntro !== undefined && { publicIntro }),
          ...(originTier !== undefined && { originTier }),
          ...(stored && roomModuleCatalog(stored.package)),
        });
        command = { ...command, proposal: { ...command.proposal, payload } };
      }
      // Revalidate the live identity inside the serialized queue. A preceding
      // role change or AI removal must invalidate already prepared work.
      if (peerId && this.authenticatedByPeer.get(peerId)?.seatId !== seat.seatId) throw new Error("Seat is no longer authenticated");
      if (seat.seatId.startsWith("ai:") && ![...sequencer.world.tableSeats.values()].some(item => item.occupantKind === "ai" && item.occupantSeatId === seat.seatId && item.aiAssignmentId === seat.extensions.tableAiAssignmentId)) throw new Error("AI seat is no longer assigned");
      if (command.type === "event.submit" && (command.proposal.type === "table.seat.image.updated" || command.proposal.type === "table.seat.character.assigned")) {
        const { duplicate } = sequencer.preflightCommand(command, this.effectiveSeat(seat));
        if (!duplicate) {
          this.requireCharacterWriteConditions(command);
          await this.verifyCommandSeatImages(command);
        }
      }
      if (command.type === "event.submit" && command.proposal.type === "table.seat.removed"
        && !sequencer.preflightCommand(command, this.effectiveSeat(seat)).duplicate) {
        // Validation (including epoch and authority) must precede revocation.
        const { tableSeatId } = tableSeatRemovedEventV2Schema.shape.payload.parse(command.proposal.payload);
        const pending = this.pendingReservation(tableSeatId);
        if (pending) await this.revokeCredential(pending.seat.seatId);
      }
      if (command.type === "event.submit" && command.proposal.type === "table.seat.ai.assigned"
        && !sequencer.preflightCommand(command, this.effectiveSeat(seat)).duplicate) {
        const { tableSeatId } = tableSeatAiAssignedEventV2Schema.shape.payload.parse(command.proposal.payload);
        if (this.getSeatInvitationForTableSeat(tableSeatId)) {
          throw new RoomCommandRejectedError("该席位已为受邀朋友预留，请先撤销邀请或改选其他空座", "CONFLICT");
        }
      }
      // 即使房主本人也不能从通用提交入口跳过绑卡，伪造一次已交付回执。
      if (seat !== tableService && command.type === "event.submit" && command.proposal.type === "system.notice"
        && systemNoticeEventV2Schema.shape.payload.parse(command.proposal.payload).pregenSecret) {
        throw new Error("预设卡秘密只能由房主在绑卡后自动交付");
      }
      const actor = command.type === "event.submit" && command.proposal.type === "chat.message"
        && chatMessageEventV2Schema.shape.payload.parse(command.proposal.payload).pregenClaim
        ? authenticatedClaimSender(this.effectiveSeat(seat), command.sender) : this.effectiveSeat(seat);
      // 旧端仍可参加普通操作。新版事件一旦落盘就无法降级回放，须在提交之前拦截。
      if (command.type === "event.submit" && requiresStageV231(command.proposal as RoomEventProposalV2)
        && [...this.chargenConnections.values()].some(connection => connection.ready && !connection.stageV231)
        && !sequencer.preflightCommand(command, actor).duplicate) {
        throw new RoomCommandRejectedError("有成员的客户端版本不支持新版舞台操作，请更新后重试", "CONFLICT");
      }
      const { event, duplicate } = sequencer.commitCommand(command, actor);
      // 先用原修订和席位写保护预检整张卡。转换或校验失败时未持久化、未广播认领。
      const claim = event.type === "chat.message" && event.payload.pregenClaim ? event : undefined;
      // 补偿解除已结束这次交付。重传旧命令不能把历史认领事件误当作成功绑卡的回执。
      if (claim && duplicate && sequencer.world.pregenClaimEventIdsBySeat.get(claim.sender.seatId) !== claim.eventId) {
        throw new RoomCommandRejectedError("这次预设卡认领已解除，请重新选择角色卡。", "CONFLICT");
      }
      const delivery = claim && await this.pendingPregenDelivery(claim, duplicate);
      if (!duplicate) {
        assertViewFitsSyncPage({ view: "full", event });
        if (event.type === "module.switched") assertViewFitsSyncPage(encodeLegacyChargenViewV2({ view: "full", event }));
        await this.persistEventAssetReferences(event);
        if (claim || (seat === tableService && (event.type === "table.seat.character.assigned" || isPregenSecretNoticeV2(event)))) {
          await this.persistPregenEvent(event);
        } else {
          await this.repository.saveAuthorityEventV2(event);
        }
        this.replica.apply({ view: "full", event });
        this.refreshGameplaySeats();
        if (event.type === "table.member.updated") {
          const changedPeer = this.peerBySeat.get(event.payload.seatId);
          const changed = changedPeer && this.authenticatedByPeer.get(changedPeer);
          if (changedPeer && changed && changedPeer !== this.room.localPeerId) {
            const pending = this.syncByPeer.get(changedPeer);
            if (pending?.timer) globalThis.clearTimeout(pending.timer);
            this.syncByPeer.delete(changedPeer);
            if (isKeeperV2(changed)) {
              for (const view of sequencer.viewsAfter(changed, 0).filter(view => view.view === "full" && view.event.sequence < event.sequence)) {
                await this.persistDeliveredAssetGrants(changed, view);
                this.sendEventViewToPeer(changedPeer, view);
              }
            }
          }
        }
        this.emitProjection();
        // Upgrade the target history before the expansion event itself. A
        // seat must never reduce an expansion against redacted prerequisites.
        if (event.type === "audience.expanded") {
          await this.sendExpandedPayload(event.payload.target);
        }
        for (const [targetPeerId, targetSeat] of this.authenticatedByPeer) {
          if (targetPeerId === this.room.localPeerId) continue;
          // 即时发送与历史同步使用同一投影规则。KP 身份也不能放行他人的认领秘密。
          const view = projectRoomEventFromWorldV2(sequencer.world, event, this.effectiveSeat(targetSeat));
          await this.persistDeliveredAssetGrants(targetSeat, view);
          this.sendEventViewToPeer(targetPeerId, view);
        }
        if (event.type === "scene.focused") {
          this.sceneChangeDelivery.open(() => {
            if (this.stopped || this.requireSequencer().world.activeSceneEntityId !== event.payload.sceneEntityId) return;
            // Repeat the same event identity, never a new focus or chat command.
            // EventViewReplicaV2 removes duplicates and applies sequence order.
            for (const [targetPeerId, targetSeat] of this.authenticatedByPeer) {
              if (targetPeerId === this.room.localPeerId) continue;
              const view = projectRoomEventFromWorldV2(this.authorityWorld, event, this.effectiveSeat(targetSeat));
              this.sendEventViewToPeer(targetPeerId, view);
            }
          });
        }
      }
      if (delivery) await delivery();
      if (event.type === "module.switched") await this.recoverPendingPregens();
      if (peerId) {
        // 以本次交付的最后一个事件确认，编号和序号必须成对，旧命令重试也不能指向无关事件。
        const receipt = claim ? this.pregenReceipt(claim) : event;
        this.transport.sendToPeer(peerId, {
          kind: "v2.command.result",
          protocolVersion: 2,
          commandId: command.commandId,
          ok: true,
          eventId: receipt.eventId,
          sequence: receipt.sequence,
        });
      }
    } catch (error) {
      await this.rebuildSequencer();
      if (peerId) {
        this.transport.sendToPeer(peerId, {
          kind: "v2.command.result",
          protocolVersion: 2,
          commandId: command.commandId,
          ok: false,
          code: classifyCommandError(error),
          message: safeCommandError(error),
        });
        return;
      }
      throw error;
    }
  }

  /** 串行队列内重试一次，沿用同一事件和序号。回执丢失时先读回，仍走正常广播路径。 */
  private async persistPregenEvent(event: RoomEventV2): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.repository.saveAuthorityEventV2(event);
        return;
      } catch (error) {
        const [stored] = await this.repository.listAuthorityEventsV2(this.room.id, event.sequence - 1);
        if (stored && JSON.stringify(stored) === JSON.stringify(event)) return;
        if (stored || attempt > 0) throw error;
      }
    }
  }

  /** 只认可房主系统实际写入的卡片和通知。冒用相同卡号的普通角色事件不能充当交付凭证。 */
  private pregenReceipt(claim: PregenClaimEvent): RoomEventV2 {
    const id = pregenCardIdV2(claim.eventId);
    return this.requireSequencer().eventsAfter(claim.sequence).reverse().find(event =>
      event.sender.role === "host" && event.sender.seatId === tableService.seatId && (
        (event.type === "table.seat.character.assigned" && event.payload.character?.id === id)
        || (isPregenSecretNoticeV2(event) && event.causedByCommandId === claim.eventId)
      )) ?? claim;
  }

  /** 仅在权威队列内准备交付。升级保留原认领，绝不能用新修订的同名卡替换旧秘密。 */
  private async pendingPregenDelivery(event: PregenClaimEvent, persisted: boolean): Promise<(() => Promise<void>) | undefined> {
    const world = this.authorityWorld;
    const claim = event.payload.pregenClaim;
    const owner = event.sender.seatId;
    if (!claim || world.activeModule?.moduleId !== claim.moduleId
      || world.pregenClaimEventIdsBySeat.get(owner) !== event.eventId
      || world.deliveredPregenClaimIds.has(event.eventId) || this.seats.get(owner)?.disabled) return;
    const stored = await this.repository.getModule(claim.moduleId, claim.moduleRevision);
    const pkg = stored && extractModuleV2Blueprint(stored.package);
    if (!pkg) throw new Error("房主缺少该版本的预设卡");
    try {
      return this.preparePregenCommands(event, pkg);
    } catch (error) {
      // 首次预检失败还没有认领事件。旧档补交时若原卡无法通过校验，解除空占的认领。
      if (persisted) await this.releaseUndeliveredPregen(event);
      throw error;
    }
  }

  private preparePregenCommands(event: PregenClaimEvent, pkg: ModulePackageV2): () => Promise<void> {
    const world = this.authorityWorld;
    const owner = event.sender.seatId;
    const { assignment, secretHook } = preparePregenDelivery(world, event, pkg);
    if (!assignment && this.pregenReceipt(event).type !== "table.seat.character.assigned") {
      throw new Error("未找到房主绑定的预设卡记录");
    }
    const cardCommand = assignment && createRoomCommandV2(this.room.id, tableService, assignment, undefined, this.clock().toISOString());
    if (cardCommand) this.requireSequencer().preflightCommand(cardCommand, tableService);
    return async () => {
      // 认领是持久化的待办。只有角色卡成功落库并仍归原成员时才发密，断线不改变收件人。
      if (cardCommand) {
        try {
          await this.commitCommand(cardCommand, tableService);
        } catch (error) {
          await this.releaseUndeliveredPregen(event);
          throw error;
        }
      }
      if (!secretHook) return;
      const id = pregenCardIdV2(event.eventId);
      if (this.authorityWorld.latestCharacters.get(id)?.ownerPeerId !== owner
        || ![...this.authorityWorld.tableSeats.values()].some(row => row.occupantSeatId === owner && row.characterId === id)) {
        throw new Error("角色卡尚未绑定原认领席位");
      }
      // 通知命令固定使用认领事件编号，重试、重启和远端 KP 重传都不会重复发密。
      await this.commitCommand(createRoomCommandV2(this.room.id, tableService,
        createPregenSecretNoticeV2(event, secretHook), event.eventId, this.clock().toISOString()), tableService);
    };
  }

  /** 绑卡彻底失败时用公开解除补偿认领。若卡已写入则保留进度，等原席位补收通知。 */
  private async releaseUndeliveredPregen(event: PregenClaimEvent): Promise<void> {
    const world = this.authorityWorld;
    const claimantSeatId = event.sender.seatId;
    if (world.sessionPhase !== "pre_game" || world.pregenClaimEventIdsBySeat.get(claimantSeatId) !== event.eventId
      || world.latestCharacters.has(pregenCardIdV2(event.eventId))) return;
    await this.commitCommand(createRoomCommandV2(this.room.id, tableService, {
      type: "system.notice", audience: { kind: "room" },
      payload: { level: "warning", message: "预设卡未能绑定，已解除本次认领。",
        pregenRelease: { claimantSeatId, claimEventId: event.eventId } },
    }), tableService);
  }

  /** 按有效认领补齐缺失步骤。单张卡缺原包或写入失败不得阻塞其他成员认证、同步。 */
  private async recoverPendingPregens(): Promise<void> {
    for (const claimId of this.authorityWorld.pregenClaimEventIdsBySeat.values()) {
      if (this.authorityWorld.deliveredPregenClaimIds.has(claimId)) continue;
      const event = this.requireSequencer().findById(claimId);
      if (event?.type !== "chat.message") continue;
      try {
        const delivery = await this.pendingPregenDelivery(event, true);
        await delivery?.();
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private async beginSync(peerId: string, seat: SeatV2, requestId: string, lastSequence: number): Promise<void> {
    const sequencer = this.requireSequencer();
    seat = this.effectiveSeat(seat);
    const boundedSequence = Math.min(lastSequence, sequencer.lastSequence);
    // 先按当前认证席位投影整份历史，再分页或补发游标之前的可见记录。
    const history = sequencer.viewsAfter(seat, 0);
    if (history.some(view => !this.ensurePeerCanReadView(peerId, view))) return;
    const views: RoomEventViewV2[] = [];
    for (const view of history) {
      if (viewSequence(view) > boundedSequence) {
        views.push(this.wireEventViewForPeer(peerId, view));
        continue;
      }
      await this.persistDeliveredAssetGrants(seat, view);
      if (view.view === "full" && (!isAudienceMemberV2(view.event.audience, seat) || (sequencer.world.sharedTable && isKeeperV2(seat)))) {
        this.sendEventViewToPeer(peerId, view);
      }
    }
    const pages = paginateRoomEventViewsV2(views);
    const previous = this.syncByPeer.get(peerId);
    if (previous?.timer) globalThis.clearTimeout(previous.timer);
    this.syncByPeer.set(peerId, { requestId, pages, nextPageIndex: 0, requestedAfter: lastSequence, retryCount: 0 });
    await this.sendCurrentSyncPage(peerId);
  }

  private async sendCurrentSyncPage(peerId: string): Promise<void> {
    const pending = this.syncByPeer.get(peerId);
    if (!pending) return;
    const pageIndex = pending.nextPageIndex;
    const views = pending.pages[pageIndex];
    if (!views) {
      this.syncByPeer.delete(peerId);
      return;
    }
    const seat = this.authenticatedByPeer.get(peerId);
    if (!seat) {
      this.syncByPeer.delete(peerId);
      return;
    }
    for (const view of views) await this.persistDeliveredAssetGrants(seat, view);
    // 等待附件授权时，连接可能已断开或 KP 已改身份，禁止继续发送旧快照。
    if (this.syncByPeer.get(peerId) !== pending || this.authenticatedByPeer.get(peerId)?.seatId !== seat.seatId) return;
    const wire = {
      kind: "v2.sync.page",
      requestId: pending.requestId,
      pageIndex,
      pageCount: pending.pages.length,
      views,
    } as const;
    if (utf8Bytes(JSON.stringify(wire)) > MAX_SYNC_PAGE_BYTES) throw new Error("V2 同步页传输封包超过 4 MiB");
    this.transport.sendToPeer(peerId, wire);
    if (pending.timer) globalThis.clearTimeout(pending.timer);
    pending.timer = globalThis.setTimeout(() => {
      const current = this.syncByPeer.get(peerId);
      if (current !== pending || current.nextPageIndex !== pageIndex) return;
      if (current.retryCount >= MAX_SYNC_PAGE_RETRIES) {
        this.syncByPeer.delete(peerId);
        this.onError?.(`同步页 ${pageIndex} 等待 ACK 超时`);
        return;
      }
      current.retryCount += 1;
      void this.sendCurrentSyncPage(peerId).catch((error) => this.reportError(error));
    }, this.syncPageTimeoutMs);
  }

  private async ackSync(peerId: string, message: Extract<RoomWireMessage, { kind: "v2.sync.ack" }>): Promise<void> {
    const pending = this.syncByPeer.get(peerId);
    if (!pending || pending.requestId !== message.requestId || pending.nextPageIndex !== message.pageIndex) return;
    const page = pending.pages[pending.nextPageIndex] ?? [];
    const expectedLast = page.length === 0
      ? Math.min(pending.requestedAfter, this.requireSequencer().lastSequence)
      : viewSequence(page[page.length - 1]!);
    if (message.lastSequence !== expectedLast) return;
    if (pending.timer) globalThis.clearTimeout(pending.timer);
    pending.timer = undefined;
    pending.retryCount = 0;
    pending.nextPageIndex += 1;
    if (pending.nextPageIndex >= pending.pages.length) {
      this.syncByPeer.delete(peerId);
      for (const message of this.chargenCache.values()) this.sendChargenPreviewToPeer(peerId, message);
    }
    else await this.sendCurrentSyncPage(peerId);
  }

  private async receiveSyncPage(message: Extract<RoomWireMessage, { kind: "v2.sync.page" }>): Promise<void> {
    const active = this.activeSyncRequest;
    if (!active || active.requestId !== message.requestId) {
      const recent = this.recentSyncAck;
      if (recent && recent.expiresAt > Date.now() && recent.requestId === message.requestId && recent.pageIndex === message.pageIndex) {
        this.transport.sendToHost({ kind: "v2.sync.ack", requestId: recent.requestId, pageIndex: recent.pageIndex, lastSequence: recent.lastSequence });
      }
      return;
    }
    if (message.pageIndex === active.nextPageIndex - 1) {
      const lastSequence = message.views.length > 0
        ? viewSequence(message.views[message.views.length - 1]!)
        : this.replica.lastContiguousSequence;
      this.transport.sendToHost({ kind: "v2.sync.ack", requestId: message.requestId, pageIndex: message.pageIndex, lastSequence });
      return;
    }
    if (active.nextPageIndex !== message.pageIndex) return;
    if (active.timer) globalThis.clearTimeout(active.timer);
    active.timer = undefined;
    for (const view of message.views) await this.receiveView(view, false);
    const lastSequence = message.views.length > 0
      ? viewSequence(message.views[message.views.length - 1]!)
      : this.replica.lastContiguousSequence;
    this.transport.sendToHost({
      kind: "v2.sync.ack",
      requestId: message.requestId,
      pageIndex: message.pageIndex,
      lastSequence,
    });
    this.recentSyncAck = { requestId: message.requestId, pageIndex: message.pageIndex, lastSequence, expiresAt: Date.now() + this.syncPageTimeoutMs * (MAX_SYNC_PAGE_RETRIES + 1) };
    if (message.pageIndex + 1 >= message.pageCount) {
      this.activeSyncRequest = undefined;
      if (this.replica.lastContiguousSequence < this.syncThroughSequence || this.replica.missingSequences().length > 0) this.scheduleRepair();
    } else {
      active.nextPageIndex += 1;
      this.armClientSyncTimeout(active);
    }
    this.emitProjection();
  }

  private async receiveView(candidate: RoomEventViewV2, emit = true): Promise<void> {
    const normalized = normalizeLegacyChargenViewV2(candidate);
    // 旧房主可能向 KP 补发原版桌上规则通知。落库前按本人席位再次过滤这类固定收件人事件。
    const view = normalized.view === "full" && isPregenSecretNoticeV2(normalized.event)
      ? projectRoomEventFromWorldV2(this.replica.deriveWorld(), normalized.event, this.localSeat) : normalized;
    await this.repository.saveEventViewV2(view);
    this.replica.apply(view);
    // ACK 可能先于卡片或通知抵达。只在这些视图连续且落库后结束认领等待。
    for (const [id, pending] of this.pendingCommandConfirmations) {
      if (pending.throughSequence === undefined || pending.throughSequence > this.replica.lastContiguousSequence) continue;
      globalThis.clearTimeout(pending.timer);
      this.pendingCommandConfirmations.delete(id);
      pending.resolve();
    }
    if (emit) this.emitProjection();
    if (this.replica.missingSequences().length > 0) this.scheduleRepair();
  }

  private requestSync(): void {
    if (this.isHost || !this.isAuthenticated || this.activeSyncRequest || this.stopped) return;
    const requestId = globalThis.crypto.randomUUID();
    const active = { requestId, nextPageIndex: 0 };
    this.activeSyncRequest = active;
    if (!this.transport.sendToHost({
      kind: "v2.sync.request",
      requestId,
      lastSequence: this.replica.lastContiguousSequence,
      ...(this.hostDicePreviewSupported || this.hostSlice1ConnectionId ? { seat: { ...this.localSeat, extensions: {
        ...this.localSeat.extensions,
        ...(this.hostDicePreviewSupported ? { [CHARGEN_PREVIEW_CAPABILITY]: { version: 2 as const, connectionId: this.hostChargenConnectionId } } : {}),
        ...(this.hostStageConnectionId ? { [ROOM_STAGE_V231_CAPABILITY]: { version: 1 as const, connectionId: this.hostStageConnectionId } } : {}),
        ...(this.hostSlice1ConnectionId ? { [ROOM_SLICE1_CAPABILITY]: { version: 1 as const, connectionId: this.hostSlice1ConnectionId } } : {}),
      } } } : {}),
    })) this.activeSyncRequest = undefined;
    else this.armClientSyncTimeout(active);
  }

  private wireEventViewForPeer(peerId: string, view: RoomEventViewV2): RoomEventViewV2 {
    return this.chargenConnections.get(peerId)?.negotiated ? view : encodeLegacyChargenViewV2(view);
  }

  private ensurePeerCanReadView(peerId: string, view: RoomEventViewV2): boolean {
    if (view.view !== "full") return true;
    const connection = this.chargenConnections.get(peerId);
    const reason = !connection?.stageV231 && requiresStageV231(view.event) ? "新版舞台操作"
      : connection?.slice1 ? undefined : slice1CompatibilityReasonV2(view.event);
    if (!reason) return true;
    const message = `客户端版本不支持本桌的${reason}；请更新客户端后重新加入`;
    this.protocolUpdateNotices.set(peerId, message);
    this.sendProtocolUpdateNotice(peerId, message);
    this.forgetAuthenticatedPeer(peerId);
    this.onError?.(message);
    return false;
  }

  private sendProtocolUpdateNotice(peerId: string, message: string): void {
    this.transport.sendToPeer(peerId, { kind: "v2.auth.result", protocolVersion: 2, ok: false, message });
  }

  private sendEventViewToPeer(peerId: string, view: RoomEventViewV2): void {
    // The first sync supplies capability echoes and catches up events emitted
    // while the successful authentication result was being persisted.
    if (!this.chargenConnections.get(peerId)?.ready) return;
    if (!this.ensurePeerCanReadView(peerId, view)) return;
    this.transport.sendToPeer(peerId, { kind: "v2.event", view: this.wireEventViewForPeer(peerId, view) });
  }

  private armClientSyncTimeout(active: { requestId: string; nextPageIndex: number; timer?: ReturnType<typeof globalThis.setTimeout> }): void {
    if (active.timer) globalThis.clearTimeout(active.timer);
    active.timer = globalThis.setTimeout(() => {
      if (this.activeSyncRequest !== active) return;
      this.activeSyncRequest = undefined;
      this.requestSync();
    }, this.syncPageTimeoutMs);
  }

  private scheduleRepair(): void {
    if (this.repairTimer !== undefined || this.activeSyncRequest || this.isHost) return;
    this.repairTimer = globalThis.setTimeout(() => {
      this.repairTimer = undefined;
      this.requestSync();
    }, 25);
  }

  private negotiateChargenPreview(peerId: string, seat: SeatV2, advertised?: SeatV2): void {
    const connection = this.chargenConnections.get(peerId);
    if (!connection) return;
    connection.ready = true;
    if (advertised?.seatId !== seat.seatId) return;
    const capability = chargenPreviewCapabilitySchema.safeParse(advertised.extensions[CHARGEN_PREVIEW_CAPABILITY]);
    if (capability.success && capability.data.connectionId === connection.connectionId) {
      connection.negotiated = true;
      connection.dicePreview = capability.data.version === 2;
    }
    const slice1 = roomSlice1CapabilitySchema.safeParse(advertised.extensions[ROOM_SLICE1_CAPABILITY]);
    if (slice1.success && slice1.data.connectionId === connection.connectionId) connection.slice1 = true;
    const stage = roomStageV231CapabilitySchema.safeParse(advertised.extensions[ROOM_STAGE_V231_CAPABILITY]);
    if (connection.slice1 && stage.success && stage.data.connectionId === connection.connectionId) connection.stageV231 = true;
  }

  private witnessedPreview(preview: PublicChargenPreviewWireDto, seat: SeatV2, tableSeatId: string): PublicChargenPreviewWireDto {
    const { characteristics, recentRoll, ...step } = preview;
    const confirmed: NonNullable<typeof characteristics> = {};
    let confirmedRoll: typeof recentRoll;
    if (characteristics || recentRoll) {
      const epoch = (this.sequencer?.world ?? this.replica.deriveWorld()).seatEpochs.get(tableSeatId) ?? 0;
      for (const view of this.replica.orderedViews()) {
        if (view.view !== "full" || view.event.type !== "dice.result") continue;
        const event = view.event;
        if (event.sequence <= epoch || event.sender.seatId !== seat.seatId || event.audience.kind !== "room") continue;
        const { result, chargenMeta, reason } = event.payload;
        if (result.kind !== "standard" || result.sides !== 6) continue;
        // Older witnessed chargen commands identified the stat in their reason.
        const key = characteristicKeySchema.safeParse(chargenMeta?.characteristic.toLowerCase()
          ?? /^车卡 · .+ (STR|CON|SIZ|DEX|APP|INT|POW|EDU|LUCK)$/.exec(reason)?.[1]?.toLowerCase());
        if (!key.success || (chargenMeta?.rollSetNumber ?? 1) !== preview.rollSetNumber) continue;
        const twoDice = ["siz", "int", "edu"].includes(key.data);
        if (result.count !== (twoDice ? 2 : 3) || result.modifier !== (twoDice ? 6 : 0)) continue;
        const total = result.total * 5;
        if (characteristics?.[key.data] === total) confirmed[key.data] = total;
        if (recentRoll?.source === "table_witnessed" && recentRoll.roomDiceEventId === event.eventId
          && recentRoll.characteristic === key.data && recentRoll.total === total
          && recentRoll.dice.every((die, index) => die === result.rolls[index])) confirmedRoll = recentRoll;
      }
    }
    return { ...step, displayName: seat.displayName, ...(Object.keys(confirmed).length > 0 && { characteristics: confirmed }),
      ...(confirmedRoll && { recentRoll: confirmedRoll }) };
  }

  private acceptChargenPreview(peerId: string, seat: SeatV2, candidate: ChargenPreviewMessage): boolean {
    const parsed = chargenPreviewMessageSchema.safeParse(candidate);
    if (!parsed.success) return false;
    const message = parsed.data;
    const connection = this.chargenConnections.get(peerId);
    const expectedConnection = peerId === this.room.localPeerId ? this.localChargenConnectionId
      : connection?.dicePreview ? connection.connectionId : undefined;
    if (!expectedConnection || message.connectionId !== expectedConnection || message.seatId !== seat.seatId) return false;
    const world = this.requireSequencer().world;
    const tableSeat = world.tableSeats.get(message.tableSeatId);
    if (tableSeat?.occupantKind !== "human" || tableSeat.occupantSeatId !== seat.seatId
      || message.seatEpoch !== (world.seatEpochs.get(message.tableSeatId) ?? 0)) return false;
    const now = this.clock().getTime();
    const expiry = Date.parse(message.expiresAt);
    if (expiry <= now || expiry > now + CHARGEN_PREVIEW_TTL_MS) return false;
    const key = `${peerId}/${expectedConnection}/${message.tableSeatId}`;
    if (message.revision <= (this.chargenSourceRevisions.get(key) ?? 0)) return false;
    const draftKey = `${key}/${message.seatEpoch}`;
    const previousDraft = this.chargenDraftSequences.get(draftKey);
    if (message.preview && previousDraft?.draftId === message.preview.draftId && message.preview.seq <= previousDraft.seq) return false;
    this.chargenSourceRevisions.set(key, message.revision);
    if (message.preview) this.chargenDraftSequences.set(draftKey, { draftId: message.preview.draftId, seq: message.preview.seq });
    else this.chargenDraftSequences.delete(draftKey);
    const forwarded = chargenPreviewMessageSchema.parse({
      ...message, revision: ++this.chargenRevision, connectionId: this.localChargenConnectionId,
      ...(message.preview && { preview: this.witnessedPreview(sanitizePublicChargenPreview(message.preview), seat, message.tableSeatId) }),
    });
    if (forwarded.preview) this.chargenCache.set(seat.seatId, forwarded);
    else this.chargenCache.delete(seat.seatId);
    this.emitChargenPreviews();
    for (const targetPeerId of this.authenticatedByPeer.keys()) this.sendChargenPreviewToPeer(targetPeerId, forwarded);
    return true;
  }

  private sendChargenPreviewToPeer(peerId: string, message: ChargenPreviewMessage): void {
    const connection = this.chargenConnections.get(peerId);
    if (!connection?.dicePreview || !this.authenticatedByPeer.has(peerId)) return;
    this.transport.sendToPeer(peerId, { ...message, connectionId: connection.connectionId });
  }

  private receiveChargenPreview(candidate: ChargenPreviewMessage): void {
    const parsed = chargenPreviewMessageSchema.safeParse(candidate);
    if (!parsed.success || !this.hostChargenConnectionId || !this.hostDicePreviewSupported) return;
    const message = parsed.data;
    if (message.connectionId !== this.hostChargenConnectionId) return;
    const world = this.replica.deriveWorld();
    if (message.seatEpoch !== (world.seatEpochs.get(message.tableSeatId) ?? 0)) return;
    const tableSeat = world.tableSeats.get(message.tableSeatId);
    if (message.preview && (tableSeat?.occupantKind !== "human" || tableSeat.occupantSeatId !== message.seatId)) return;
    const now = this.chargenNow();
    if (Date.parse(message.expiresAt) <= now) return;
    // A host sample can lag by one handshake's transit time. Bound local
    // retention without rejecting a valid host frame because clocks differ.
    const retained = { ...message, expiresAt: new Date(Math.min(Date.parse(message.expiresAt), now + CHARGEN_PREVIEW_TTL_MS)).toISOString() };
    if (message.revision <= (this.chargenReceivedRevisions.get(message.tableSeatId) ?? 0)) return;
    this.chargenReceivedRevisions.set(message.tableSeatId, message.revision);
    if (message.preview) this.chargenCache.set(message.seatId, retained);
    else this.chargenCache.delete(message.seatId);
    this.emitChargenPreviews();
  }

  private removeChargenPreview(seatId: string, broadcast: boolean): void {
    const current = this.chargenCache.get(seatId);
    if (!current) return;
    this.chargenCache.delete(seatId);
    if (broadcast && this.isHost && !this.stopped) {
      const { preview: _preview, ...envelope } = current;
      const clear: ChargenPreviewMessage = { ...envelope, revision: ++this.chargenRevision,
        seatEpoch: this.requireSequencer().world.seatEpochs.get(current.tableSeatId) ?? 0,
        expiresAt: new Date(this.clock().getTime() + CHARGEN_PREVIEW_TTL_MS).toISOString() };
      for (const peerId of this.authenticatedByPeer.keys()) this.sendChargenPreviewToPeer(peerId, clear);
    }
    this.emitChargenPreviews();
  }

  private invalidateChargenPreviews(): void {
    const world = this.sequencer?.world ?? this.replica.deriveWorld();
    const now = this.chargenNow();
    for (const [seatId, message] of this.chargenCache) {
      const seat = world.tableSeats.get(message.tableSeatId);
      if (Date.parse(message.expiresAt) <= now || message.seatEpoch !== (world.seatEpochs.get(message.tableSeatId) ?? 0)
        || seat?.occupantKind !== "human" || seat.occupantSeatId !== seatId) {
        this.removeChargenPreview(seatId, this.isHost);
      }
    }
  }

  private emitChargenPreviews(): void {
    if (this.chargenExpiryTimer !== undefined) globalThis.clearTimeout(this.chargenExpiryTimer);
    this.chargenExpiryTimer = undefined;
    const expiries = [...this.chargenCache.values()].map(message => Date.parse(message.expiresAt));
    if (!this.stopped && expiries.length > 0) this.chargenExpiryTimer = globalThis.setTimeout(() => {
      this.chargenExpiryTimer = undefined;
      this.invalidateChargenPreviews();
    }, Math.max(0, Math.min(...expiries) - this.chargenNow()));
    this.onChargenPreviews?.(this.chargenPreviews);
  }

  private resetChargenPreviews(): void {
    this.hostChargenConnectionId = undefined;
    this.hostSlice1ConnectionId = undefined;
    this.hostStageConnectionId = undefined;
    this.hostDicePreviewSupported = false;
    this.hostChargenClockOffsetMs = 0;
    this.chargenCache.clear();
    this.chargenReceivedRevisions.clear();
    this.chargenSentRevisions.clear();
    this.chargenSourceRevisions.clear();
    this.chargenDraftSequences.clear();
    this.emitChargenPreviews();
  }

  private chargenNow(): number {
    return this.clock().getTime() + (this.isHost ? 0 : this.hostChargenClockOffsetMs);
  }

  private forwardPreview(
    fromSeat: SeatV2,
    message: Extract<RoomWireMessage, { kind: "board.preview" }>,
  ): void {
    const board = this.requireSequencer().world.boards.get(message.boardId);
    if (!board || !isAudienceMemberV2(board.audience, fromSeat)) return;
    this.onPreview?.(fromSeat, message);
    for (const [peerId, seat] of this.authenticatedByPeer) {
      if (peerId === this.room.localPeerId || seat.seatId === fromSeat.seatId) continue;
      if (isAudienceMemberV2(board.audience, seat)) this.transport.sendToPeer(peerId, message);
    }
  }

  /** Sends the newly authorized historical snapshot after an irreversible audience expansion. */
  private async sendExpandedPayload(target: AudienceTargetV2): Promise<void> {
    const sequencer = this.requireSequencer();
    const candidates = sequencer.eventsAfter(0).filter((event) => eventMatchesAudienceTarget(event, target));
    if (candidates.length === 0) return;
    const expandedAudience = audienceForTarget(sequencer.world, target);
    if (!expandedAudience) return;
    for (const [peerId, seat] of this.authenticatedByPeer) {
      if (peerId === this.room.localPeerId) continue;
      if (!isAudienceMemberV2(expandedAudience, seat)) continue;
      for (const event of candidates) {
        // 扩权也必须逐条投影，禁止把权威原件直接包装成完整视图补发。
        const view = projectRoomEventFromWorldV2(sequencer.world, event, this.effectiveSeat(seat));
        if (view.view !== "full") continue;
        await this.persistDeliveredAssetGrants(seat, view);
        this.sendEventViewToPeer(peerId, view);
      }
    }
  }

  private async persistDeliveredAssetGrants(seat: SeatV2, view: RoomEventViewV2): Promise<void> {
    if (view.view !== "full") return;
    const descriptors = assetDescriptorsInEvent(view.event);
    if (descriptors.length === 0) return;
    for (const descriptor of descriptors) {
      await this.repository.saveAssetGrantV2({
        roomId: this.room.id,
        seatId: seat.seatId,
        asset: descriptor,
        grantedSequence: view.event.sequence,
        createdAt: this.clock().toISOString(),
      });
    }
  }

  private async canServeDeliveredAsset(peerId: string, asset: AssetDescriptorV1): Promise<boolean> {
    if (!this.isHost) return false;
    const seat = this.authenticatedByPeer.get(peerId);
    if (!seat) return false;
    if (this.requireSequencer().world.sharedTable) {
      const member = this.effectiveSeat(seat);
      const descriptor = JSON.stringify(asset);
      // 附件授权与正文使用相同投影，旧授权不能绕过身份变化或定向发行范围。
      const entitled = this.requireSequencer().eventsAfter(0).some(event =>
        assetDescriptorsInEvent(event).some(candidate => JSON.stringify(candidate) === descriptor)
        && projectRoomEventFromWorldV2(this.authorityWorld, event, member).view === "full");
      if (!entitled) return false;
    }
    return this.repository.hasAssetGrantV2(this.room.id, seat.seatId, asset);
  }

  private async canServeAsset(peerId: string, asset: AssetDescriptorV1, transferId: string): Promise<boolean> {
    if (this.isHost) return this.canServeDeliveredAsset(peerId, asset);
    if (peerId !== this.room.hostPeerId) return false;
    const descriptor = JSON.stringify(asset);
    const now = Date.now();
    for (const [commandId, lease] of this.uploadLeases) {
      if (lease.expiresAt <= now) {
        this.uploadLeases.delete(commandId);
        continue;
      }
      if (!lease.descriptors.has(descriptor)) continue;
      const claimedTransfer = lease.descriptors.get(descriptor);
      if (claimedTransfer !== undefined && claimedTransfer !== transferId) return false;
      lease.descriptors.set(descriptor, transferId);
      return true;
    }
    return false;
  }

  private createUploadLease(command: RoomCommandV2): void {
    const descriptors = assetDescriptorsInCommand(command);
    if (descriptors.length === 0) return;
    this.uploadLeases.set(command.commandId, {
      expiresAt: Date.now() + ASSET_UPLOAD_LEASE_TTL_MS,
      descriptors: new Map(descriptors.map((asset) => [JSON.stringify(asset), undefined])),
    });
  }

  private async receiveCommandAssets(command: RoomCommandV2, peerId: string): Promise<void> {
    const descriptors = assetDescriptorsInCommand(command);
    if (descriptors.length === 0) return;
    if (!this.assetTransfers || !this.assetAdapter?.hasLocalAsset) {
      throw new Error("房主资源传输尚未初始化，不能发布玩家附件");
    }
    for (const asset of descriptors) {
      if (await this.assetAdapter.hasLocalAsset(asset)) continue;
      const transferId = globalThis.crypto.randomUUID();
      const completed = new Promise<void>((resolve, reject) => {
        this.pendingUploadTransfers.set(transferId, { resolve, reject });
      });
      try {
        this.assetTransfers.requestAsset(peerId, asset, transferId);
      } catch (error) {
        this.pendingUploadTransfers.delete(transferId);
        throw error;
      }
      await completed;
      if (!await this.assetAdapter.hasLocalAsset(asset)) throw new Error("玩家附件完成传输后仍未进入房主资源库");
    }
  }

  private async persistEventAssetReferences(event: RoomEventV2): Promise<void> {
    if (!this.assetAdapter?.addEventAssetReference) return;
    if (event.type !== "artifact.upserted" && event.type !== "table.seat.image.updated" && event.type !== "table.seat.character.assigned") return;
    const artifactId = event.type === "artifact.upserted" ? event.payload.artifact.artifactId : event.eventId;
    const revision = event.type === "artifact.upserted" ? event.payload.artifact.revision : 1;
    const assets = assetDescriptorsInEvent(event);
    for (const [index, asset] of assets.entries()) {
      await this.assetAdapter.addEventAssetReference({ asset, artifactId, revision, slot: `event.attachment.${index}` });
    }
  }

  /** A declared image MIME alone cannot publish audio/file bytes as seat art.
   * Managed stores additionally verify the complete hash and decode the image. */
  private async verifyCommandSeatImages(command: RoomCommandV2): Promise<void> {
    for (const asset of assetDescriptorsInCommand(command)) {
      if (!this.assetAdapter?.hasLocalAsset || !await this.assetAdapter.hasLocalAsset(asset)) throw new Error("座位图片尚未进入房主资源库");
      const result = await this.assetAdapter.readLocalChunk({ asset, offset: 0, length: Math.min(32, asset.byteLength) });
      const bytes = result instanceof Uint8Array ? result : result.bytes;
      const starts = (expected: readonly number[]) => expected.every((value, index) => bytes[index] === value);
      const ascii = (offset: number, value: string) => [...value].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
      const detected = starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) ? "image/png"
        : starts([0xff, 0xd8, 0xff]) ? "image/jpeg"
          : ascii(0, "RIFF") && ascii(8, "WEBP") ? "image/webp"
            : ascii(0, "GIF87a") || ascii(0, "GIF89a") ? "image/gif" : undefined;
      if (!detected || detected !== asset.mediaType.toLowerCase()) throw new Error("座位图片的实际 MIME 与资源描述符不一致");
    }
  }

  /** The host owns phase deadlines even when its room drawer is closed or the page reloads. */
  private scheduleCheckPhase(): void {
    if (this.checkPhaseTimer !== undefined) globalThis.clearTimeout(this.checkPhaseTimer);
    this.checkPhaseTimer = undefined;
    if (!this.isHost || this.stopped || !this.sequencer) return;
    const current = [...this.sequencer.world.tableChecks.checks.values()].find(check => check.phase === "ready" || check.phase === "choosing");
    if (!current?.deadline) return;
    const finished = current.phase === "ready"
      ? current.readySeatIds.length === current.participants.length
      : Object.keys(current.choices).length === current.readySeatIds.length;
    const delay = finished ? 0 : Math.max(0, Date.parse(current.deadline) - this.clock().getTime());
    this.checkPhaseTimer = globalThis.setTimeout(() => {
      this.checkPhaseTimer = undefined;
      const active = this.sequencer?.world.tableChecks.checks.get(current.id);
      if (this.stopped || active?.phase !== current.phase || active.deadline !== current.deadline) return;
      const randomInt = this.rng ?? ((max: number) => Math.floor(Math.random() * max));
      const shuffle = () => {
        const seats = active.phase === "choosing" ? [...active.readySeatIds] : [];
        for (let index = seats.length - 1; index > 0; index--) {
          const drawn = randomInt(index + 1);
          [seats[index], seats[drawn]] = [seats[drawn]!, seats[index]!];
        }
        return seats;
      };
      const lottery = shuffle();
      const overflowLottery = shuffle();
      const service: SeatV2 = { seatId: "system:table", role: "host", gameRole: "keeper", displayName: "桌上规则", extensions: {} };
      const command = createRoomCommandV2(this.room.id, service, { type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.advance", id: active.id, lottery, overflowLottery } } }, globalThis.crypto.randomUUID(), this.clock().toISOString());
      void this.enqueueCommand(command, service).catch(error=>this.reportError(error));
    }, delay);
  }

  private emitProjection(): void {
    this.scheduleCheckPhase();
    this.refreshGameplaySeats();
    this.invalidateChargenPreviews();
    const { views, world } = this.localProjection();
    this.onViews?.(views);
    this.onWorld?.(world);
  }

  private effectiveSeat(seat: SeatV2): SeatV2 {
    if (seat.role === "host" && seat.seatId === "system:table") return seat;
    const world = this.sequencer?.world ?? this.replica.deriveWorld();
    if (!world.sharedTable) return seat;
    const ai = [...world.tableSeats.values()].find(item => item.occupantKind === "ai" && item.occupantSeatId === seat.seatId);
    return { ...seat, gameRole: world.members.get(seat.seatId)?.gameRole ?? ai?.gameRole ?? "unassigned" };
  }

  private refreshGameplaySeats(): void {
    Object.assign(this.localSeat, this.effectiveSeat(this.localSeat));
    for (const [peerId, seat] of this.authenticatedByPeer) this.authenticatedByPeer.set(peerId, this.effectiveSeat(seat));
  }

  private emitPresence(): void {
    if (this.isHost) {
      const seats = [...this.seats.values()]
        .filter(({ disabled }) => !disabled)
        .map(({ seat }) => {
          // A stored seat may still contain the peer ID from its previous
          // connection. Presence is the live view: preserve the stable seat,
          // but only expose a peer ID while that seat is authenticated now.
          const { peerId: _storedPeerId, ...stableSeat } = this.effectiveSeat(seat);
          const peerId = this.peerBySeat.get(seat.seatId);
          return peerId === undefined ? stableSeat : { ...stableSeat, peerId };
        });
      this.onPresence?.(seats);
      return;
    }
    const host = this.hostSeatFromRelay();
    this.onPresence?.(host ? [host, this.localSeat] : [this.localSeat]);
  }

  private hostSeatFromRelay(): SeatV2 | undefined {
    const participant = this.relayParticipants.get(this.room.hostPeerId);
    if (!participant) return;
    return {
      seatId: this.room.hostSeatId!,
      role: "host",
      displayName: participant.displayName,
      peerId: participant.peerId,
      extensions: {},
    };
  }

  private forgetAuthenticatedPeer(peerId: string): void {
    const seat = this.authenticatedByPeer.get(peerId);
    this.chargenConnections.delete(peerId);
    for (const key of this.chargenSourceRevisions.keys()) if (key.startsWith(`${peerId}/`)) this.chargenSourceRevisions.delete(key);
    if (seat) this.removeChargenPreview(seat.seatId, true);
    this.authenticatedByPeer.delete(peerId);
    const pendingSync = this.syncByPeer.get(peerId);
    if (pendingSync?.timer) globalThis.clearTimeout(pendingSync.timer);
    this.syncByPeer.delete(peerId);
    this.challenges.delete(peerId);
    if (seat && this.peerBySeat.get(seat.seatId) === peerId) this.peerBySeat.delete(seat.seatId);
    this.settleAssetReadinessWaiters();
    this.emitPresence();
  }

  private markAssetReady(seatId: string, asset: AssetDescriptorV1): void {
    const ready = this.readyAssetsBySeat.get(seatId) ?? new Set<string>();
    ready.add(assetDescriptorKey(asset));
    this.readyAssetsBySeat.set(seatId, ready);
    this.settleAssetReadinessWaiters();
  }

  private pendingAssetSeatIds(assetKey: string, audience: AudienceV2): string[] {
    if (audience.kind === "host") return [];
    const requested = audience.kind === "seats" ? new Set(audience.seatIds) : undefined;
    return [...this.peerBySeat.keys()].filter((seatId) => (
      seatId !== this.localSeat.seatId
      && (requested === undefined || requested.has(seatId))
      && !this.readyAssetsBySeat.get(seatId)?.has(assetKey)
    ));
  }

  private settleAssetReadinessWaiters(): void {
    for (const pending of [...this.assetReadinessWaiters]) {
      if (this.pendingAssetSeatIds(pending.assetKey, pending.audience).length === 0) {
        pending.resolve();
      }
    }
  }

  private setAuthenticationState(state: V2AuthenticationState): void {
    this.authenticationState = state;
    this.onAuthenticationState?.(state);
    this.settleAuthenticationWaiters();
  }

  private settleAuthenticationWaiters(): void {
    if (this.authenticationState === "waiting" || this.authenticationState === "challenged") return;
    for (const waiter of [...this.authenticationWaiters]) {
      this.authenticationWaiters.delete(waiter);
      globalThis.clearTimeout(waiter.timer);
      if (this.authenticationState === "authenticated") waiter.resolve();
      else waiter.reject(new Error("席位认证失败：邀请可能已被换新，请向 KP 索取新邀请串"));
    }
  }

  /**
   * Authentication normally completes within seconds of joining; editor
   * actions wait for it instead of greeting the player with an instant error.
   */
  waitForAuthentication(timeoutMs = 15_000): Promise<void> {
    if (this.stopped) return Promise.reject(new Error("房间连接已关闭"));
    if (this.isAuthenticated) return Promise.resolve();
    if (this.authenticationState === "failed") {
      return Promise.reject(new Error("席位认证失败：邀请可能已被换新，请向 KP 索取新邀请串"));
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: globalThis.setTimeout(() => {
          this.authenticationWaiters.delete(waiter);
          reject(new Error("席位还在验证中（房主可能暂时离线）。请稍等几秒重试；若一直如此，请向 KP 确认房间在线。"));
        }, timeoutMs),
      };
      this.authenticationWaiters.add(waiter);
    });
  }

  private settleCommandConfirmation(
    message: Extract<RoomWireMessage, { kind: "v2.command.result" }>,
  ): void {
    this.cancelDirectRetry(message.commandId);
    if (message.ok && message.sequence !== undefined && message.sequence > this.replica.lastContiguousSequence) {
      this.syncThroughSequence = Math.max(this.syncThroughSequence, message.sequence);
      this.requestSync();
    }
    this.uploadLeases.delete(message.commandId);
    const pending = this.pendingCommandConfirmations.get(message.commandId);
    if (!pending) return;
    if (pending.waitForClaim && message.ok && message.sequence !== undefined && message.sequence > this.replica.lastContiguousSequence) {
      pending.throughSequence = message.sequence;
      return;
    }
    globalThis.clearTimeout(pending.timer);
    this.pendingCommandConfirmations.delete(message.commandId);
    if (message.ok) pending.resolve();
    else pending.reject(new RoomCommandRejectedError(message.message ?? "命令被房主拒绝", message.code));
  }

  private async rebuildSequencer(): Promise<void> {
    if (!this.isHost) return;
    const authority = await this.repository.listAuthorityEventsV2(this.room.id);
    this.sequencer = new HostEventSequencerV2(this.room.id, {
      initialEvents: authority,
      isSeatCredentialDisabled: seatId => this.seats.get(seatId)?.disabled === true,
      clock: this.clock,
      ...(this.rng ? { rng: this.rng } : {}),
    });
    // 写入可能已提交但回执丢失。用落库记录补齐房主游标，后续序号不能永久卡在缺口之后。
    for (const event of authority) {
      if (event.sequence > this.replica.lastContiguousSequence) this.replica.apply({ view: "full", event });
    }
  }

  private requireHost(): void {
    if (!this.isHost) throw new Error("只有房主可以管理席位邀请");
  }

  private requireSequencer(): HostEventSequencerV2 {
    if (!this.sequencer) throw new Error("V2 房主权威日志尚未初始化");
    return this.sequencer;
  }

  private reportError(error: unknown): void {
    this.onError?.(error instanceof Error ? error.message : String(error));
  }
}

function serializeGuestRoomPersistence(repository: LocalRepository, roomId: string, operation: () => Promise<void>): Promise<void> {
  let queue = guestRoomPersistence.get(repository);
  if (!queue) { queue = new Map(); guestRoomPersistence.set(repository, queue); }
  const previous = queue.get(roomId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation).finally(() => {
    if (queue.get(roomId) === next) queue.delete(roomId);
  });
  queue.set(roomId, next);
  return next;
}

function sameRoomRecord(left: RoomRecord, right: RoomRecord): boolean {
  const canonical = (room: RoomRecord) => JSON.stringify(Object.entries(room).filter(([, value]) => value !== undefined).sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey)));
  return canonical(left) === canonical(right);
}

export function paginateRoomEventViewsV2(
  views: readonly RoomEventViewV2[],
  maxEvents = MAX_SYNC_PAGE_EVENTS,
  maxBytes = MAX_SYNC_PAGE_BYTES,
): RoomEventViewV2[][] {
  if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 500) {
    throw new RangeError("V2 同步页事件数必须在 1 到 500 之间");
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > MAX_SYNC_PAGE_BYTES) {
    throw new RangeError("V2 同步页字节上限无效");
  }
  if (views.length === 0) return [[]];
  const pages: RoomEventViewV2[][] = [];
  let current: RoomEventViewV2[] = [];
  for (const candidate of views) {
    const view = roomEventViewV2Schema.parse(candidate);
    const proposed = [...current, view];
    if (current.length >= maxEvents || syncPageEnvelopeBytes(proposed) > maxBytes) {
      if (current.length === 0) throw new Error("单个 V2 事件视图及同步封包超过 4 MiB 上限");
      pages.push(current);
      current = [];
    }
    if (syncPageEnvelopeBytes([...current, view]) > maxBytes) {
      throw new Error("单个 V2 事件视图及同步封包超过 4 MiB 上限");
    }
    current.push(view);
  }
  if (current.length > 0) pages.push(current);
  return pages;
}

/** Same wire proof as seat-credentials.ts, without replacing an existing vault
 * credential merely to try a newly pasted invitation. */
async function computeStagedSeatProof(secret: string, roomId: string, seatId: string, nonce: string): Promise<string> {
  const encoder = new TextEncoder();
  const sign = async (bytes: Uint8Array, data: Uint8Array) => {
    const key = await globalThis.crypto.subtle.importKey("raw", new Uint8Array(bytes).buffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", key, new Uint8Array(data).buffer));
  };
  const verifier = await sign(encoder.encode(secret), encoder.encode("coc-room:seat-verifier:v1\0"));
  const fields = [roomId, seatId, nonce].map(value => {
    const bytes = encoder.encode(value);
    if (bytes.byteLength > 0xffff) throw new Error("席位认证字段过长");
    const prefixed = new Uint8Array(bytes.byteLength + 2);
    new DataView(prefixed.buffer).setUint16(0, bytes.byteLength, false);
    prefixed.set(bytes, 2);
    return prefixed;
  });
  const parts = [encoder.encode("coc-room:seat-proof:v1\0"), ...fields];
  const data = new Uint8Array(parts.reduce((size, bytes) => size + bytes.byteLength, 0));
  let offset = 0;
  for (const bytes of parts) { data.set(bytes, offset); offset += bytes.byteLength; }
  return Array.from(await sign(verifier, data), byte => byte.toString(16).padStart(2, "0")).join("");
}

function syncPageEnvelopeBytes(views: readonly RoomEventViewV2[]): number {
  return utf8Bytes(JSON.stringify({
    kind: "v2.sync.page",
    requestId: "00000000-0000-4000-8000-000000000000",
    pageIndex: 99_999,
    pageCount: 100_000,
    views,
  }));
}

function assertViewFitsSyncPage(view: RoomEventViewV2): void {
  paginateRoomEventViewsV2([view]);
}

function viewSequence(view: RoomEventViewV2): number {
  return view.view === "full" ? view.event.sequence : view.sequence;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isV2DataMessage(message: RoomWireMessage): boolean {
  return message.kind.startsWith("asset.") || message.kind.startsWith("ai.job.");
}

function isAssetWireMessage(message: RoomWireMessage): boolean {
  return message.kind === "asset.request" || message.kind === "asset.chunk"
    || message.kind === "asset.ack" || message.kind === "asset.cancel"
    || message.kind === "asset.error";
}

function assetDescriptorKey(asset: AssetDescriptorV1): string {
  return JSON.stringify([
    asset.assetId,
    asset.mediaType,
    asset.byteLength,
    asset.width ?? null,
    asset.height ?? null,
    asset.durationMs ?? null,
  ]);
}

function assetDescriptorsInEvent(event: RoomEventV2): AssetDescriptorV1[] {
  switch (event.type) {
    case "artifact.upserted":
      return [
        ...event.payload.artifact.attachments,
        ...(event.payload.artifact.asset ? [event.payload.artifact.asset] : []),
      ];
    case "audio.cued":
      return [event.payload.asset];
    case "table.seat.image.updated":
      return event.payload.asset ? [event.payload.asset] : [];
    case "table.seat.character.assigned":
      return event.payload.portrait && event.payload.character ? [event.payload.portrait] : [];
    default:
      return [];
  }
}

function assetDescriptorsInCommand(command: RoomCommandV2): AssetDescriptorV1[] {
  if (command.type !== "event.submit") return [];
  // `roomCommandV2Schema` has already validated this payload; Zod's mapped
  // proposal inference loses the discriminated-union correlation at this edge.
  return assetDescriptorsInProposal(command.proposal as RoomEventProposalV2);
}

function assetDescriptorsInProposal(proposal: RoomEventProposalV2): AssetDescriptorV1[] {
  if (proposal.type === "table.seat.image.updated") return proposal.payload.asset ? [proposal.payload.asset] : [];
  if (proposal.type === "table.seat.character.assigned") return proposal.payload.character && proposal.payload.portrait ? [proposal.payload.portrait] : [];
  if (proposal.type !== "artifact.upserted") return [];
  const artifact = proposal.payload.artifact;
  const values = [...artifact.attachments, ...(artifact.asset ? [artifact.asset] : [])];
  const unique = new Map(values.map((asset) => [JSON.stringify(asset), asset]));
  return [...unique.values()];
}

function eventMatchesAudienceTarget(event: RoomEventV2, target: AudienceTargetV2): boolean {
  switch (target.kind) {
    case "event": return event.eventId === target.eventId;
    case "entity": return (
      (event.type === "entity.upserted" && event.payload.entity.entityId === target.entityId)
      || (event.type === "scene.focused" && event.payload.sceneEntityId === target.entityId)
    );
    case "artifact": return event.type === "artifact.upserted" && event.payload.artifact.artifactId === target.artifactId;
    case "board": return (event.type === "board.created" || event.type === "board.updated") && event.payload.board.boardId === target.boardId;
    case "board-item": return event.type === "board.item.upserted" && event.payload.boardId === target.boardId && event.payload.item.itemId === target.itemId;
    case "board-edge": return event.type === "board.edge.upserted" && event.payload.boardId === target.boardId && event.payload.edge.edgeId === target.edgeId;
    case "fog-mask": return event.type === "board.fog.revealed" && event.payload.boardId === target.boardId;
    case "npc-session": return event.type === "npc.session.upserted" && event.payload.session.sessionId === target.sessionId;
  }
}

function audienceForTarget(world: RoomWorldStateV2, target: AudienceTargetV2) {
  switch (target.kind) {
    case "event": return world.eventAudiences.get(target.eventId);
    case "entity": return world.entities.get(target.entityId)?.audience;
    case "artifact": return world.artifacts.get(target.artifactId)?.audience;
    case "board": return world.boards.get(target.boardId)?.audience;
    case "board-item": return world.boards.get(target.boardId)?.items.find(({ itemId }) => itemId === target.itemId)?.audience;
    case "board-edge": return world.boards.get(target.boardId)?.edges.find(({ edgeId }) => edgeId === target.edgeId)?.audience;
    case "fog-mask": return world.boards.get(target.boardId)?.fogMask?.audience;
    case "npc-session": return world.npcSessions.get(target.sessionId)?.audience;
  }
}

function safeCommandError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 1_000);
}

function classifyCommandError(error: unknown): "FORBIDDEN" | "CONFLICT" | "INVALID" | "INTERNAL" {
  if (error instanceof RoomCommandRejectedError && error.code === "CONFLICT") return "CONFLICT";
  const message = error instanceof Error ? error.message : String(error);
  if (/only the host|cannot submit|cannot see|visible|locked|own character/i.test(message)) return "FORBIDDEN";
  if (/revision|conflict|already|sequence|duplicate/i.test(message)) return "CONFLICT";
  if (/invalid|parse|required|exceed|must/i.test(message)) return "INVALID";
  return "INTERNAL";
}
