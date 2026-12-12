import {
  MAX_RELAY_FRAME_BYTES,
  MAX_RELAY_MESSAGE_BYTES,
  RELAY_INGRESS_REQUEST_PREFIX,
  SAFE_RELAY_FRAME_BYTES,
  RelayFragmentReassembler,
  createRelayFragments,
  relayClientEnvelopeSchema,
  relayServerEnvelopeSchema,
  relayPayloadSchema,
  type ParticipantV1,
  type PeerMessageV1,
  type RelayClientEnvelopeV1,
  type RelayIngress,
  type RelayServerEnvelopeV1,
  type WebRtcSignalV1,
} from "@coc-room/protocol";
import { DIRECT_BUFFER_LOW_WATER, DirectMessageQueue } from "./DirectMessageQueue";
import { createTransportObserver, type TransportObservationReason } from "./transport-observations";

const DISCONNECTED_GRACE_MS = 5_000;
const FORCE_RELAY_PREFERENCE_KEY = "coc-room:force-relay-mode";
let nextConnectionGeneration = 0;

export function readForceRelayPreference(): boolean {
  try { return globalThis.localStorage?.getItem(FORCE_RELAY_PREFERENCE_KEY) === "true"; }
  catch { return false; }
}

export function writeForceRelayPreference(enabled: boolean): void {
  try { globalThis.localStorage?.setItem(FORCE_RELAY_PREFERENCE_KEY, String(enabled)); }
  catch { /* Unavailable storage does not prevent switching the live connection. */ }
}

export type ConnectionPath = "connecting" | "direct" | "relay" | "offline";

export type RoomWireMessage = PeerMessageV1;
type SignalData = WebRtcSignalV1;
type ServerMessage = RelayServerEnvelopeV1;

interface PeerLink {
  generation: number;
  iceTimer?: ReturnType<typeof globalThis.setTimeout>;
  disconnectedTimer?: ReturnType<typeof globalThis.setTimeout>;
  connection?: RTCPeerConnection;
  channel?: RTCDataChannel;
  assetChannel?: RTCDataChannel;
  eventQueue?: DirectMessageQueue;
  assetQueue?: DirectMessageQueue;
  pendingCandidates: RTCIceCandidateInit[];
  path: ConnectionPath;
}

export interface RoomTransportOptions {
  roomId: string;
  token: string;
  relayUrl: string;
  participant: ParticipantV1;
  hostPeerId: string;
  iceTimeoutMs?: number;
  /** Use only the configured WebSocket relay instead of negotiating WebRTC. */
  forceRelay?: boolean;
}

export class RoomTransport {
  private socket?: WebSocket;
  private readonly links = new Map<string, PeerLink>();
  private readonly fragmentReceivers = new Map<string, {
    reassembler: RelayFragmentReassembler;
    timer?: ReturnType<typeof globalThis.setTimeout>;
  }>();
  /** Peers currently advertised by the Worker, independently of direct reachability. */
  private readonly relayPeerIds = new Set<string>();
  private readonly iceTimeoutMs: number;
  private forceRelay: boolean;
  private stopped = false;
  private readonly participants = new Map<string, ParticipantV1>();
  private reconnectTimer?: ReturnType<typeof globalThis.setTimeout>;
  private reconnectAttempts = 0;
  private connecting?: Promise<void>;
  private relayConnected = false;
  private presenceSnapshot?: string;
  private readonly observe = createTransportObserver();

  onWireMessage?: (fromPeerId: string, message: RoomWireMessage) => void;
  onPresence?: (participants: ParticipantV1[]) => void;
  /** Path for room events. Asset transfers can use a separate channel. */
  onPathChange?: (peerId: string, path: ConnectionPath) => void;
  onRelayStateChange?: (connected: boolean, ingress?: RelayIngress) => void;
  onError?: (message: string) => void;

  constructor(private readonly options: RoomTransportOptions) {
    this.iceTimeoutMs = options.iceTimeoutMs ?? 8_000;
    this.forceRelay = options.forceRelay ?? false;
  }

  get isHost(): boolean {
    return this.options.participant.role === "host";
  }

  isForceRelay(): boolean {
    return this.forceRelay;
  }

  setForceRelay(enabled: boolean): void {
    if (this.forceRelay === enabled) return;
    this.forceRelay = enabled;
    if (enabled) {
      for (const peerId of [...this.links.keys()]) {
        if (this.relayConnected && this.relayPeerIds.has(peerId)) {
          this.fallBackFromDirect(peerId);
        }
      }
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.presenceSnapshot = undefined;
    await this.connectSocket();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer !== undefined) globalThis.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.sendSocket({ kind: "leave" });
    this.socket?.close(1000, "client leave");
    this.socket = undefined;
    for (const [peerId, link] of this.links) {
      this.observePeer(peerId, "stop", link);
      this.closeDirectLink(link);
    }
    this.links.clear();
    for (const peerId of this.fragmentReceivers.keys()) this.clearFragmentReceiver(peerId);
    this.relayPeerIds.clear();
    this.setRelayConnected(false);
  }

  sendToHost(message: RoomWireMessage): boolean {
    return this.sendToPeer(this.options.hostPeerId, message);
  }

  sendToPeer(peerId: string, message: RoomWireMessage): boolean {
    const link = this.links.get(peerId);
    const serialized = JSON.stringify(message);
    const serializedBytes = frameByteLength(serialized);
    if (serializedBytes > MAX_RELAY_MESSAGE_BYTES) {
      this.onError?.("Peer message exceeds the 8 MiB transport limit");
      return false;
    }
    const asset = isAssetMessage(message);
    const directChannel = asset ? link?.assetChannel : link?.channel;
    const queue = asset ? link?.assetQueue : link?.eventQueue;
    const relayAvailable = this.relayConnected && this.relayPeerIds.has(peerId);
    if ((!this.forceRelay || !relayAvailable) && link?.connection?.connectionState === "connected" && directChannel?.readyState === "open" && queue) {
      // A full queue is backpressure, not a failed connection. Do not switch
      // paths or bypass the FIFO with a relay send when admission is refused.
      if (!asset && !queue.usingRelay) this.setPath(peerId, "direct");
      const accepted = queue.enqueue(message, serialized, serializedBytes);
      if (!asset && !accepted && queue.usingRelay) this.setPath(peerId, this.hasOpenDirectLink(peerId) ? "direct" : "offline");
      return accepted;
    }
    const sent = this.sendRelay(peerId, message);
    if (!asset) this.setPath(peerId, sent ? "relay" : this.hasOpenDirectLink(peerId) ? "direct" : "offline");
    return sent;
  }

  broadcast(message: RoomWireMessage): void {
    if (!this.isHost) throw new Error("只有房主可以广播房间消息");
    for (const peerId of this.links.keys()) {
      if (!this.sendToPeer(peerId, message)) {
        this.onError?.(`暂时无法向 ${peerId} 发送事件；对方重连后会通过同步补齐`);
      }
    }
  }

  private parseServerMessage(raw: unknown): ServerMessage | undefined {
    if (typeof raw !== "string") return;
    try {
      return relayServerEnvelopeSchema.parse(JSON.parse(raw)) as ServerMessage;
    } catch {
      this.onError?.("中继节点返回了无法解析的消息");
    }
  }

  private handleServerMessage(message: ServerMessage): void {
    switch (message.kind) {
      case "ready":
        // A Worker snapshot describes relay membership, not end-to-end
        // reachability. Keep peers whose DataChannel stayed open while either
        // side reconnected its relay WebSocket.
        const directlyReachable = [...this.participants.entries()].filter(
          ([peerId]) => this.hasOpenDirectLink(peerId) || this.canWaitForDirectRecovery(this.links.get(peerId)),
        );
        this.relayPeerIds.clear();
        this.participants.clear();
        this.participants.set(this.options.participant.peerId, this.options.participant);
        this.relayPeerIds.add(this.options.participant.peerId);
        for (const peer of message.peers ?? []) {
          this.participants.set(peer.peerId, peer);
          this.relayPeerIds.add(peer.peerId);
        }
        for (const [peerId, participant] of directlyReachable) {
          if (!this.participants.has(peerId)) this.participants.set(peerId, participant);
        }
        for (const peerId of [...this.participants.keys()]) {
          if (peerId !== this.options.participant.peerId) this.coordinateReachability(peerId, "relay-ready");
        }
        this.updatePresence();
        break;
      case "presence":
        if (message.action === "left") {
          this.relayPeerIds.delete(message.peer.peerId);
          this.coordinateReachability(message.peer.peerId, "relay-left");
        } else {
          this.relayPeerIds.add(message.peer.peerId);
          this.participants.set(message.peer.peerId, message.peer as ParticipantV1);
          this.coordinateReachability(message.peer.peerId, "relay-joined");
        }
        this.updatePresence();
        break;
      case "signal":
        void this.handleSignal(message.fromPeerId, message.data);
        break;
      case "relay":
        if (message.payload.kind === "transport.fragment") {
          try {
            const assembled = this.addFragment(message.fromPeerId, message.payload);
            if (assembled !== undefined) this.deliverRelayedMessage(message.fromPeerId, assembled);
          } catch (error) {
            this.onError?.(
              `Unable to reassemble relayed message from ${message.fromPeerId}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        } else {
          this.deliverRelayedMessage(message.fromPeerId, message.payload);
        }
        break;
      case "error":
        this.onError?.(message.message);
        break;
    }
  }

  private deliverRelayedMessage(fromPeerId: string, message: RoomWireMessage): void {
    // A peer replaying a command over relay has abandoned our direct path.
    // Demote before dispatch so its acknowledgement and sync use that same
    // reachable route, even if our local DataChannel still reports open.
    if (message.kind === "v2.command" && this.hasOpenDirectLink(fromPeerId)) {
      this.fallBackFromDirect(fromPeerId);
    }
    this.onWireMessage?.(fromPeerId, message);
  }

  private updatePresence(): void {
    const participants = [...this.participants.values()];
    const currentIds = new Set(participants.map((participant) => participant.peerId));
    for (const participant of participants) {
      if (participant.peerId === this.options.participant.peerId) continue;
      if (this.isHost && participant.role === "player") {
        const existing = this.links.get(participant.peerId);
        if (existing?.connection && ["failed", "closed"].includes(existing.connection.connectionState)) {
          this.closeDirectLink(existing);
          this.links.delete(participant.peerId);
        }
        if (!this.links.has(participant.peerId)) void this.createPeer(participant.peerId, true);
      }
    }
    for (const [peerId, link] of this.links) {
      if (!currentIds.has(peerId)) {
        this.observePeer(peerId, "peer-removed", link);
        this.closeDirectLink(link);
        this.clearFragmentReceiver(peerId);
        this.links.delete(peerId);
        this.onPathChange?.(peerId, "offline");
      }
    }
    const snapshot = JSON.stringify(participants);
    if (snapshot !== this.presenceSnapshot) {
      this.presenceSnapshot = snapshot;
      this.onPresence?.(participants);
    }
  }

  private async createPeer(peerId: string, initiator: boolean): Promise<PeerLink> {
    const existing = this.links.get(peerId);
    if (existing) return existing;

    const link: PeerLink = { generation: ++nextConnectionGeneration, pendingCandidates: [], path: "connecting" };
    this.links.set(peerId, link);
    this.observePeer(peerId, "peer-created", link);
    if (this.forceRelay || typeof RTCPeerConnection === "undefined") {
      this.setPath(peerId, "relay");
      return link;
    }
    try {
      await this.initializeDirectPeer(peerId, link, initiator);
    } catch {
      // The relay is already authenticated. A browser refusing WebRTC, or an
      // offer failing, must not reject the presence callback or lose this peer.
      if (!this.stopped && this.links.get(peerId) === link) this.fallBackFromDirect(peerId);
    }
    return link;
  }

  private async initializeDirectPeer(peerId: string, link: PeerLink, initiator: boolean): Promise<void> {
    const connection = new RTCPeerConnection({
      iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
      bundlePolicy: "max-bundle",
    });
    link.connection = connection;
    this.setPath(peerId, "connecting");

    connection.onicecandidate = ({ candidate }) => {
      if (this.stopped || this.links.get(peerId) !== link || link.connection !== connection) return;
      if (candidate) {
        if (!this.sendSocket({
          kind: "signal",
          targetPeerId: peerId,
          data: { type: "candidate", candidate: candidate.toJSON() },
        })) this.setPath(peerId, "relay");
      }
    };
    connection.onconnectionstatechange = () => {
      if (this.stopped || this.links.get(peerId) !== link || link.connection !== connection) return;
      this.coordinateReachability(peerId, "rtc-state");
      this.updatePresence();
      if (this.links.get(peerId) === link && link.connection === connection && connection.connectionState === "connected") {
        link.eventQueue?.drain();
        link.assetQueue?.drain();
      }
    };
    connection.ondatachannel = ({ channel }) => {
      if (this.stopped || this.links.get(peerId) !== link || link.connection !== connection) {
        channel.close();
        return;
      }
      this.attachChannel(peerId, link, channel);
    };

    const generation = link.generation;
    const timer = globalThis.setTimeout(() => {
      if (this.stopped || this.links.get(peerId) !== link || link.connection !== connection ||
        link.generation !== generation || link.iceTimer !== timer) return;
      link.iceTimer = undefined;
      // Relay sends can already have changed the displayed path while ICE is
      // pending. Timeout still has to retire that negotiation and its queues.
      if (!this.hasOpenDirectLink(peerId)) this.fallBackFromDirect(peerId);
    }, this.iceTimeoutMs);
    link.iceTimer = timer;

    if (initiator) {
      const channel = connection.createDataChannel("coc-room-events", { ordered: true });
      this.attachChannel(peerId, link, channel);
      const assetChannel = connection.createDataChannel("coc-room-assets-v1", { ordered: false });
      this.attachChannel(peerId, link, assetChannel);
      const offer = await connection.createOffer();
      if (this.stopped || this.links.get(peerId) !== link || link.connection !== connection) return;
      await connection.setLocalDescription(offer);
      if (this.stopped || this.links.get(peerId) !== link || link.connection !== connection) return;
      if (!this.sendSocket({ kind: "signal", targetPeerId: peerId, data: { type: "offer", description: offer } })) {
        this.setPath(peerId, "relay");
      }
    }
  }

  /** Retire an unusable or asymmetric direct path before continuing over relay. */
  fallBackFromDirect(peerId: string): void {
    const link = this.links.get(peerId);
    if (this.stopped || !link) return;
    this.observePeer(peerId, "negotiation-fallback", link);
    this.closeDirectLink(link, !this.stopped);
    this.coordinateReachability(peerId, "negotiation-fallback");
    this.updatePresence();
  }

  private closeDirectLink(link: PeerLink, useFallback = false): void {
    this.cancelIceTimeout(link);
    this.cancelDisconnectedGrace(link);
    this.clearDirectQueues(link, useFallback);
    if (link.connection) {
      link.connection.onicecandidate = null;
      link.connection.onconnectionstatechange = null;
      link.connection.ondatachannel = null;
    }
    for (const channel of [link.channel, link.assetChannel]) {
      if (!channel) continue;
      channel.onopen = null;
      channel.onclose = null;
      channel.onerror = null;
      channel.onmessage = null;
      channel.onbufferedamountlow = null;
      channel.close();
    }
    link.connection?.close();
    link.connection = undefined;
    link.channel = undefined;
    link.assetChannel = undefined;
    link.pendingCandidates = [];
  }

  private attachChannel(peerId: string, link: PeerLink, channel: RTCDataChannel): void {
    if (this.stopped || this.links.get(peerId) !== link) {
      channel.close();
      return;
    }
    const isAssetChannel = channel.label === "coc-room-assets-v1";
    const previous = isAssetChannel ? link.assetChannel : link.channel;
    const previousQueue = isAssetChannel ? link.assetQueue : link.eventQueue;
    previousQueue?.close(!this.stopped);
    if (isAssetChannel) link.assetChannel = channel;
    else link.channel = channel;
    if (previous && previous !== channel) previous.close();
    const isCurrent = () => !this.stopped && this.links.get(peerId) === link &&
      (isAssetChannel ? link.assetChannel : link.channel) === channel;
    const queue = new DirectMessageQueue(channel, (frames) => {
      if (!isCurrent()) return false;
      for (const frame of frames) {
        if (!this.sendSocket({ kind: "relay", targetPeerId: peerId, payload: JSON.parse(frame) })) return false;
      }
      if (!isAssetChannel) this.setPath(peerId, "relay");
      return true;
    }, (message) => this.onError?.(message));
    if (isAssetChannel) link.assetQueue = queue;
    else link.eventQueue = queue;
    channel.bufferedAmountLowThreshold = DIRECT_BUFFER_LOW_WATER;
    channel.onbufferedamountlow = () => { if (isCurrent() && link.connection?.connectionState === "connected") queue.drain(); };
    channel.onopen = () => {
      if (!isCurrent()) return;
      if (!isAssetChannel) {
        this.coordinateReachability(peerId, "channel-open");
        this.updatePresence();
      }
      if (isCurrent()) queue.drain();
    };
    channel.onclose = () => {
      if (!isCurrent()) return;
      queue.close(true);
      if (isAssetChannel) {
        if (link.assetChannel === channel) link.assetChannel = undefined;
        return;
      }
      if (link.channel !== channel) return;
      this.coordinateReachability(peerId, "channel-close");
      this.updatePresence();
    };
    channel.onerror = () => {
      if (!isCurrent()) return;
      // An error event need not close a reliable DataChannel. Preserve a live
      // direct path and let the next send/close determine fallback.
      if (channel.readyState !== "open") queue.close(true);
      if (isAssetChannel) return;
      this.coordinateReachability(peerId, "channel-error");
      this.updatePresence();
    };
    channel.onmessage = ({ data }) => {
      if (!isCurrent()) return;
      if (typeof data !== "string") return;
      try {
        if (frameByteLength(data) > MAX_RELAY_MESSAGE_BYTES) throw new Error("Direct frame exceeds transport limit");
        const payload = relayPayloadSchema.parse(JSON.parse(data));
        const message = payload.kind === "transport.fragment" ? this.addFragment(peerId, payload) : payload;
        if (message !== undefined) this.onWireMessage?.(peerId, message);
      } catch {
        this.onError?.(`来自 ${peerId} 的直连消息格式无效`);
      }
    };
  }

  private addFragment(peerId: string, fragment: Parameters<RelayFragmentReassembler["add"]>[1]): RoomWireMessage | undefined {
    let receiver = this.fragmentReceivers.get(peerId);
    if (!receiver) {
      if (this.fragmentReceivers.size >= 64) throw new Error("Too many fragment senders");
      receiver = { reassembler: new RelayFragmentReassembler() };
      this.fragmentReceivers.set(peerId, receiver);
    }
    const totalBuffered = [...this.fragmentReceivers.values()].reduce(
      (total, current) => total + current.reassembler.bufferedBytes, 0,
    );
    const fragmentBytes = fragment.data.length / 4 * 3 - (fragment.data.endsWith("==") ? 2 : fragment.data.endsWith("=") ? 1 : 0);
    if (totalBuffered + fragmentBytes > 16 * 1024 * 1024) throw new Error("Fragment receive buffer limit exceeded");
    // add() prunes each transfer at its fixed 120-second deadline. Also free
    // idle buffers when no further fragments arrive to trigger that pruning.
    if (receiver.timer !== undefined) globalThis.clearTimeout(receiver.timer);
    receiver.timer = globalThis.setTimeout(() => this.clearFragmentReceiver(peerId), 120_000);
    return receiver.reassembler.add(peerId, fragment);
  }

  private clearFragmentReceiver(peerId: string): void {
    const receiver = this.fragmentReceivers.get(peerId);
    if (!receiver) return;
    if (receiver.timer !== undefined) globalThis.clearTimeout(receiver.timer);
    receiver.reassembler.clear();
    this.fragmentReceivers.delete(peerId);
  }

  private clearDirectQueues(link: PeerLink, useFallback = false): void {
    link.eventQueue?.close(useFallback);
    link.assetQueue?.close(useFallback);
    link.eventQueue = undefined;
    link.assetQueue = undefined;
  }

  private async handleSignal(fromPeerId: string, signal: SignalData): Promise<void> {
    if (this.forceRelay) return;
    let attemptedLink: PeerLink | undefined;
    let attemptedConnection: RTCPeerConnection | undefined;
    try {
      const link = await this.createPeer(fromPeerId, false);
      const connection = link.connection;
      attemptedLink = link;
      attemptedConnection = connection;
      if (connection === undefined) return;
      const isCurrent = () => !this.stopped && this.links.get(fromPeerId) === link && link.connection === connection;
      if (!isCurrent()) return;
      if (signal.type === "offer") {
        await connection.setRemoteDescription(signal.description);
        if (!isCurrent()) return;
        await this.flushPendingCandidates(link);
        if (!isCurrent()) return;
        const answer = await connection.createAnswer();
        if (!isCurrent()) return;
        await connection.setLocalDescription(answer);
        if (!isCurrent()) return;
        if (!this.sendSocket({ kind: "signal", targetPeerId: fromPeerId, data: { type: "answer", description: answer } })) {
          this.setPath(fromPeerId, "relay");
        }
      } else if (signal.type === "answer") {
        await connection.setRemoteDescription(signal.description);
        if (!isCurrent()) return;
        await this.flushPendingCandidates(link);
      } else {
        if (connection.remoteDescription) await connection.addIceCandidate(signal.candidate);
        else link.pendingCandidates.push(signal.candidate);
      }
    } catch (error) {
      // An older negotiation may reject after this peer has rejoined with a
      // new link. Never close that replacement or report its path as failed.
      if (this.stopped || !attemptedLink || this.links.get(fromPeerId) !== attemptedLink ||
        attemptedLink.connection !== attemptedConnection) return;
      this.fallBackFromDirect(fromPeerId);
      this.onError?.(`直连协商失败，已切换中继：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async flushPendingCandidates(link: PeerLink): Promise<void> {
    const connection = link.connection;
    if (connection === undefined) throw new Error("WebRTC connection was not initialized");
    const pending = link.pendingCandidates.splice(0);
    for (const candidate of pending) await connection.addIceCandidate(candidate);
  }

  private sendRelay(peerId: string, message: RoomWireMessage): boolean {
    const unfragmented = relayClientEnvelopeSchema.parse({
      kind: "relay",
      targetPeerId: peerId,
      payload: message,
    });
    if (frameByteLength(JSON.stringify(unfragmented)) <= SAFE_RELAY_FRAME_BYTES) {
      return this.sendSocket(unfragmented);
    }

    let fragments;
    try {
      fragments = createRelayFragments(message, globalThis.crypto.randomUUID());
    } catch (error) {
      this.onError?.(
        `Unable to split relayed message: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    for (const fragment of fragments) {
      if (!this.sendSocket({ kind: "relay", targetPeerId: peerId, payload: fragment })) {
        return false;
      }
    }
    return true;
  }

  private sendSocket(message: unknown): boolean {
    const envelope = relayClientEnvelopeSchema.parse(message);
    const serialized = JSON.stringify(envelope);
    if (frameByteLength(serialized) > MAX_RELAY_FRAME_BYTES) {
      this.onError?.("WebSocket relay frame exceeds the 64 KiB limit");
      return false;
    }
    if (this.socket?.readyState === WebSocket.OPEN) {
      try {
        this.socket.send(serialized);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  private connectSocket(): Promise<void> {
    if (this.connecting) return this.connecting;
    const request = relayClientEnvelopeSchema.parse({
      kind: "join",
      protocolVersion: 1,
      roomId: this.options.roomId,
      token: this.options.token,
      peerId: this.options.participant.peerId,
      displayName: this.options.participant.displayName,
      role: this.options.participant.role,
      requestId: `${RELAY_INGRESS_REQUEST_PREFIX}${globalThis.crypto.randomUUID()}`,
    }) as Extract<RelayClientEnvelopeV1, { kind: "join" }>;

    const attempt = this.openSocket(request);
    this.connecting = attempt;
    void attempt.finally(() => {
      if (this.connecting === attempt) this.connecting = undefined;
    }).catch(() => undefined);
    return attempt;
  }

  private openSocket(request: Extract<RelayClientEnvelopeV1, { kind: "join" }>): Promise<void> {
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.options.relayUrl);
    } catch (error) {
      return Promise.reject(error);
    }
    this.socket = socket;

    return new Promise<void>((resolve, reject) => {
      let authenticated = false;
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        globalThis.clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      const timeout = globalThis.setTimeout(() => {
        finish(new Error("连接中继节点或验证房间超时"));
        socket.close(4000, "join timeout");
      }, 10_000);

      socket.addEventListener("message", (event) => {
        if (this.stopped || this.socket !== socket) return;
        const message = this.parseServerMessage(event.data);
        if (!message) return;
        if (message.kind === "ready") {
          if (settled || message.requestId !== request.requestId) return;
          if (
            message.roomId !== this.options.roomId ||
            message.self.peerId !== this.options.participant.peerId ||
            message.self.role !== this.options.participant.role
          ) {
            finish(new Error("中继节点返回了不匹配的房间身份"));
            socket.close(4003, "identity mismatch");
            return;
          }
          authenticated = true;
          this.reconnectAttempts = 0;
          this.setRelayConnected(true, message.ingress);
          this.handleServerMessage(message);
          finish();
          return;
        }
        this.handleServerMessage(message);
        if (message.kind === "error" && message.requestId === request.requestId && !authenticated) {
          finish(new Error(message.message));
          socket.close(4003, message.code);
        }
      });
      socket.addEventListener("open", () => {
        try {
          socket.send(JSON.stringify(request));
        } catch {
          finish(new Error("无法向中继节点发送入房验证"));
          socket.close();
        }
      }, { once: true });
      socket.addEventListener("error", () => {
        if (!authenticated) {
          finish(new Error(describeRelayConnectFailure(this.options.relayUrl)));
          socket.close();
        }
      });
      socket.addEventListener("close", () => {
        const wasCurrentSocket = this.socket === socket;
        if (wasCurrentSocket) {
          this.socket = undefined;
          this.markRelayUnavailable();
        }
        if (!authenticated) finish(new Error("中继节点在入房验证前关闭了连接"));
        if (!this.stopped && wasCurrentSocket) {
          this.onError?.("中继节点连接已断开；现有直连可继续，正在尝试重连");
          this.scheduleReconnect();
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined) return;
    const delay = Math.min(1_000 * 2 ** this.reconnectAttempts, 15_000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = globalThis.setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.connectSocket().catch((error) => {
        this.onError?.(`中继重连失败：${error instanceof Error ? error.message : String(error)}`);
        this.scheduleReconnect();
      });
    }, delay);
  }

  private setPath(peerId: string, path: ConnectionPath): void {
    const link = this.links.get(peerId);
    if (link && link.path === path) return;
    if (link) link.path = path;
    this.onPathChange?.(peerId, path);
  }

  private setRelayConnected(connected: boolean, ingress?: RelayIngress): void {
    if (this.relayConnected === connected) return;
    this.relayConnected = connected;
    this.onRelayStateChange?.(connected, ingress);
  }

  private markRelayUnavailable(): void {
    this.setRelayConnected(false);
    this.relayPeerIds.clear();
    for (const peerId of [...this.participants.keys()]) {
      if (peerId === this.options.participant.peerId) continue;
      if (this.links.get(peerId)?.eventQueue?.usingRelay) {
        this.onError?.("此连接已切换中继；中继断开后需等待重新连接，再继续发送有序消息");
      }
      this.coordinateReachability(peerId, "relay-down");
    }
    this.updatePresence();
  }

  private hasOpenDirectLink(peerId: string): boolean {
    const link = this.links.get(peerId);
    // A channel that handed ordered messages to relay cannot safely resume
    // direct sends without a new connection or a delivery barrier. Otherwise
    // new commands could overtake older relay commands and be sequenced first.
    return link?.connection?.connectionState === "connected" && link.channel?.readyState === "open" && !link.eventQueue?.usingRelay;
  }

  private canWaitForDirectRecovery(link?: PeerLink): boolean {
    return link?.connection?.connectionState === "disconnected" && link.channel?.readyState === "open" && !link.eventQueue?.usingRelay;
  }

  /** One decision for all event orders: relay OR healthy RTC, with bounded disconnection grace. */
  private coordinateReachability(peerId: string, reason: TransportObservationReason, allowGrace = true): void {
    const link = this.links.get(peerId);
    this.observePeer(peerId, reason, link);
    const relayAvailable = this.relayConnected && this.relayPeerIds.has(peerId);
    if (this.forceRelay && relayAvailable && this.hasOpenDirectLink(peerId)) {
      this.fallBackFromDirect(peerId);
      return;
    }
    if (this.hasOpenDirectLink(peerId)) {
      if (link) {
        this.cancelIceTimeout(link);
        this.cancelDisconnectedGrace(link);
      }
      this.setPath(peerId, "direct");
      return;
    }
    if (relayAvailable) {
      if (link) {
        this.cancelDisconnectedGrace(link);
        // Flush the pending FIFO through the existing fallback before new
        // sends use relay; they must not overtake queued direct commands.
        if (link.connection && ["failed", "closed", "disconnected"].includes(link.connection.connectionState)) this.closeDirectLink(link, true);
      }
      this.setPath(peerId, "relay");
      return;
    }
    if (allowGrace && link && this.canWaitForDirectRecovery(link)) {
      if (link.disconnectedTimer === undefined) {
        const connection = link.connection;
        const generation = link.generation;
        const timer = globalThis.setTimeout(() => {
          if (this.stopped || this.links.get(peerId) !== link || link.connection !== connection || link.generation !== generation || link.disconnectedTimer !== timer) return;
          link.disconnectedTimer = undefined;
          this.coordinateReachability(peerId, "disconnect-grace-expired", false);
          this.updatePresence();
        }, DISCONNECTED_GRACE_MS);
        link.disconnectedTimer = timer;
        this.observePeer(peerId, "disconnect-grace-start", link);
      }
      this.setPath(peerId, "connecting");
      return;
    }
    this.setPath(peerId, "offline");
    this.participants.delete(peerId);
    this.observePeer(peerId, "peer-removed", link);
    if (link) this.closeDirectLink(link);
    this.links.delete(peerId);
    this.clearFragmentReceiver(peerId);
  }

  private cancelDisconnectedGrace(link: PeerLink): void {
    if (link.disconnectedTimer !== undefined) globalThis.clearTimeout(link.disconnectedTimer);
    link.disconnectedTimer = undefined;
  }

  private cancelIceTimeout(link: PeerLink): void {
    if (link.iceTimer !== undefined) globalThis.clearTimeout(link.iceTimer);
    link.iceTimer = undefined;
  }

  private observePeer(peerId: string, reason: TransportObservationReason, link = this.links.get(peerId)): void {
    this.observe(peerId, { at: Date.now(), generation: link?.generation ?? 0, relayConnected: this.relayConnected, relayMember: this.relayPeerIds.has(peerId), rtcState: link?.connection?.connectionState ?? null, iceState: link?.connection?.iceConnectionState ?? null, channelState: link?.channel?.readyState ?? null, present: this.participants.has(peerId), reason });
  }
}

function frameByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isAssetMessage(message: RoomWireMessage): boolean {
  return message.kind === "asset.request" || message.kind === "asset.chunk" ||
    message.kind === "asset.ack" || message.kind === "asset.cancel" || message.kind === "asset.error";
}

/**
 * A player staring at "cannot connect" needs to know WHICH relay failed and
 * whether the invite could ever have worked from their machine at all.
 */
function describeRelayConnectFailure(relayUrl: string): string {
  try {
    const url = new URL(relayUrl);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost"
      || url.hostname === "[::1]" || url.hostname === "::1";
    if (loopback) {
      return `无法连接中继节点（${url.host}）。这份邀请指向房主本机的中继，其他电脑连不上：请 KP 在设置里改用公网中继后重新建房并重新发邀请。`;
    }
    return `无法连接中继节点（${url.host}）。请检查网络；如果这个地址在你的网络环境里无法访问，请向 KP 索取可直连的入口地址。`;
  } catch {
    return "无法连接中继节点";
  }
}
