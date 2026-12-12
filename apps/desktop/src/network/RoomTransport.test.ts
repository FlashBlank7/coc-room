import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomTransport } from "./RoomTransport";
import { createRelayFragments, createRoomCommandV2, HostEventSequencerV2, peerMessageSchema } from "@coc-room/protocol";
import { DIRECT_QUEUE_MAX_MESSAGES, DIRECT_QUEUE_TTL_MS } from "./DirectMessageQueue";

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly sent: string[] = [];
  readyState = FakeWebSocket.CONNECTING;

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(value: string): void {
    if (this.readyState !== FakeWebSocket.OPEN) throw new Error("socket is not open");
    this.sent.push(value);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  receive(value: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }

  close(_code?: number, _reason?: string): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
}

class FakeRTCDataChannel {
  readonly sent: string[] = [];
  readyState: RTCDataChannelState = "connecting";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  throwOnSend = false;
  throwAfterFrames?: number;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onbufferedamountlow: (() => void) | null = null;

  constructor(readonly label: string, private readonly beforeOpen?: () => void) {}

  send(value: string): void {
    if (this.throwOnSend || this.sent.length === this.throwAfterFrames) throw new Error("simulated DataChannel send failure");
    this.sent.push(value);
    this.bufferedAmount += new TextEncoder().encode(value).byteLength;
  }

  drain(): void {
    this.bufferedAmount = 0;
    this.onbufferedamountlow?.();
  }

  receive(value: unknown): void {
    this.onmessage?.({ data: typeof value === "string" ? value : JSON.stringify(value) });
  }

  open(): void {
    this.beforeOpen?.();
    this.readyState = "open";
    this.onopen?.();
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
  }
}

class FakeRTCPeerConnection {
  static instances: FakeRTCPeerConnection[] = [];

  readonly channels: FakeRTCDataChannel[] = [];
  readonly addedCandidates: RTCIceCandidateInit[] = [];
  readonly operations: string[] = [];
  connectionState: RTCPeerConnectionState = "new";
  remoteDescription: RTCSessionDescriptionInit | null = null;
  localDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((event: { candidate: RTCIceCandidate | null }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ondatachannel: ((event: { channel: FakeRTCDataChannel }) => void) | null = null;

  constructor(_configuration?: RTCConfiguration) {
    FakeRTCPeerConnection.instances.push(this);
  }

  createDataChannel(label: string, _options?: RTCDataChannelInit): FakeRTCDataChannel {
    const channel = new FakeRTCDataChannel(label, () => {
      if (this.connectionState === "new" || this.connectionState === "connecting") this.setState("connected");
    });
    this.channels.push(channel);
    return channel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.operations.push("createOffer");
    return { type: "offer", sdp: "fake-offer" };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    this.operations.push("createAnswer");
    return { type: "answer", sdp: "fake-answer" };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description;
    this.operations.push(`setLocal:${description.type}`);
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description;
    this.operations.push(`setRemote:${description.type}`);
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.addedCandidates.push(candidate);
    this.operations.push(`addCandidate:${candidate.candidate}`);
  }

  close(): void {
    this.setState("closed");
  }

  setState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
}

const remotePlayer = {
  peerId: "player-peer-5678",
  displayName: "Investigator",
  role: "player" as const,
  status: "online" as const,
};

const wireMessage = {
  kind: "sync.request" as const,
  requestId: "00000000-0000-4000-8000-000000000001",
  lastSequence: 12,
};

describe("RoomTransport authenticated startup", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeRTCPeerConnection.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("waits for the matching ready response rather than resolving on TCP open", async () => {
    const transport = createTransport();
    let resolved = false;
    const relayState = vi.fn();
    const presence = vi.fn();
    transport.onRelayStateChange = relayState;
    transport.onPresence = presence;
    const started = transport.start().then(() => { resolved = true; });
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    await Promise.resolve();
    expect(resolved).toBe(false);

    const join = JSON.parse(socket.sent[0]!) as { requestId: string };
    const ready = {
      kind: "ready",
      protocolVersion: 1,
      ok: true,
      roomId: "room_abcdefghijklmnop",
      self: { peerId: "host-peer-1234", displayName: "Keeper", role: "host", status: "online" },
      peers: [],
      requestId: join.requestId,
    };
    socket.receive({ ...ready, requestId: "unrelated-request", ingress: "china-gateway" });
    expect(relayState).not.toHaveBeenCalled();
    expect(presence).not.toHaveBeenCalled();
    socket.receive(ready);
    await started;
    expect(resolved).toBe(true);
    expect(relayState).toHaveBeenLastCalledWith(true, undefined);
    transport.stop();
  });

  it("reports ingress for the current authenticated socket and clears it before reconnecting", async () => {
    const transport = createTransport();
    const relayState = vi.fn();
    transport.onRelayStateChange = relayState;
    const started = transport.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    const join = JSON.parse(socket.sent[0]!) as { requestId: string };
    expect(join.requestId).toMatch(/^relay-ingress-v1:[\da-f-]{36}$/);
    const ready = {
      kind: "ready",
      protocolVersion: 1,
      ok: true,
      roomId: "room_abcdefghijklmnop",
      self: { peerId: "host-peer-1234", displayName: "Keeper", role: "host", status: "online" },
      peers: [],
      requestId: join.requestId,
    };
    socket.receive({ ...ready, ingress: "china-gateway" });
    await started;
    expect(relayState.mock.calls).toEqual([[true, "china-gateway"]]);
    socket.close();
    expect(relayState).toHaveBeenLastCalledWith(false, undefined);

    await vi.advanceTimersByTimeAsync(1_000);
    const reconnected = FakeWebSocket.instances[1]!;
    reconnected.open();
    const newJoin = JSON.parse(reconnected.sent[0]!) as { requestId: string };
    expect(newJoin.requestId).not.toBe(join.requestId);
    socket.receive({ ...ready, ingress: "china-gateway" });
    reconnected.receive({ ...ready, ingress: "china-gateway" });
    expect(relayState).toHaveBeenCalledTimes(2);
    reconnected.receive({ ...ready, requestId: newJoin.requestId, ingress: "unmarked" });
    expect(relayState).toHaveBeenLastCalledWith(true, "unmarked");
    transport.stop();
    expect(relayState).toHaveBeenLastCalledWith(false, undefined);
  });

  it("rejects an invalid join before opening a socket", async () => {
    const transport = createTransport({ token: "short" });
    await expect(transport.start()).rejects.toThrow();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("rejects a matching authentication error", async () => {
    const transport = createTransport();
    const started = transport.start();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();
    const join = JSON.parse(socket.sent[0]!) as { requestId: string };
    socket.receive({
      kind: "error",
      protocolVersion: 1,
      code: "INVALID_TOKEN",
      message: "invalid room token",
      requestId: join.requestId,
    });
    await expect(started).rejects.toThrow(/invalid room token/);
    transport.stop();
  });
});

describe("RoomTransport delivery paths", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeRTCPeerConnection.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("RTCPeerConnection", FakeRTCPeerConnection);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("sends over an open DataChannel without also emitting a WSS relay", async () => {
    const transport = createTransport();
    const paths: string[] = [];
    transport.onPathChange = (peerId, path) => paths.push(`${peerId}:${path}`);
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();

    const connection = FakeRTCPeerConnection.instances[0]!;
    const channel = connection.channels[0]!;
    channel.open();

    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(channel.sent).toEqual([JSON.stringify(wireMessage)]);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([]);
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:direct`);
    transport.stop();
  });

  it("uses the authenticated WSS relay while the DataChannel is not established", async () => {
    const transport = createTransport();
    const paths: string[] = [];
    transport.onPathChange = (peerId, path) => paths.push(`${peerId}:${path}`);
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();

    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    expect(channel.readyState).toBe("connecting");
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);

    expect(channel.sent).toEqual([]);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([
      { kind: "relay", targetPeerId: remotePlayer.peerId, payload: wireMessage },
    ]);
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:relay`);
    transport.stop();
  });

  it("can force the complete relay path without constructing WebRTC", async () => {
    const transport = createTransport({ forceRelay: true });
    const paths: string[] = [];
    transport.onPathChange = (peerId, path) => paths.push(`${peerId}:${path}`);
    const socket = await authenticateTransport(transport, [remotePlayer]);

    expect(FakeRTCPeerConnection.instances).toHaveLength(0);
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:relay`);
    transport.broadcast(wireMessage);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([
      { kind: "relay", targetPeerId: remotePlayer.peerId, payload: wireMessage },
    ]);
    transport.stop();
  });

  it("switches all live peers and pending sends to the same relay socket, blocking new direct upgrades until disabled", async () => {
    const transport = createTransport({ relayUrl: "wss://relay.example.test/v1/rooms/room_abcdefghijklmnop/ws" });
    const secondPeer = { ...remotePlayer, peerId: "player-peer-2222" };
    const paths = new Map<string, string>();
    const presence = vi.fn();
    transport.onPresence = presence;
    transport.onPathChange = (peerId, path) => paths.set(peerId, path);
    const socket = await authenticateTransport(transport, [remotePlayer, secondPeer]);
    await flushAsyncWork();
    const direct = [...FakeRTCPeerConnection.instances];
    for (const connection of direct) {
      for (const channel of connection.channels) channel.open();
    }
    expect([...paths.values()]).toEqual(["direct", "direct"]);
    expect(transport.isForceRelay()).toBe(false);

    const eventChannel = direct[0]!.channels[0]!;
    eventChannel.bufferedAmount = 1024 * 1024;
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(eventChannel.sent).toEqual([]);
    const signalCount = sentEnvelopes(socket).filter(({ kind }) => kind === "signal").length;
    presence.mockClear();

    transport.setForceRelay(true);

    expect(transport.isForceRelay()).toBe(true);
    expect([...paths.values()]).toEqual(["relay", "relay"]);
    expect(direct.every((connection) => connection.connectionState === "closed" &&
      connection.channels.every((channel) => channel.readyState === "closed"))).toBe(true);
    expect(presence).not.toHaveBeenCalled();
    const nextMessage = { ...wireMessage, lastSequence: 13 };
    expect(transport.sendToPeer(remotePlayer.peerId, nextMessage)).toBe(true);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([
      { kind: "relay", targetPeerId: remotePlayer.peerId, payload: wireMessage },
      { kind: "relay", targetPeerId: remotePlayer.peerId, payload: nextMessage },
    ]);
    expect(FakeWebSocket.instances).toEqual([socket]);
    expect(socket.readyState).toBe(FakeWebSocket.OPEN);

    const thirdPeer = { ...remotePlayer, peerId: "player-peer-3333" };
    socket.receive({ kind: "presence", protocolVersion: 1, action: "joined", peer: thirdPeer });
    const offer = { type: "offer", description: { type: "offer", sdp: "remote-offer" } };
    socket.receive({ kind: "signal", protocolVersion: 1, fromPeerId: thirdPeer.peerId, data: offer });
    await flushAsyncWork();
    expect(paths.get(thirdPeer.peerId)).toBe("relay");
    expect(FakeRTCPeerConnection.instances).toEqual(direct);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "signal")).toHaveLength(signalCount);

    transport.setForceRelay(false);
    expect(transport.isForceRelay()).toBe(false);
    expect(paths.get(remotePlayer.peerId)).toBe("relay");
    socket.receive({ kind: "presence", protocolVersion: 1, action: "joined", peer: { ...remotePlayer, peerId: "player-peer-4444" } });
    await flushAsyncWork();
    expect(FakeRTCPeerConnection.instances).toHaveLength(3);
    transport.stop();
  });

  it("retires timed-out ICE even after pending sends have selected relay", async () => {
    const transport = createTransport({ iceTimeoutMs: 200 });
    const paths = vi.fn();
    transport.onPathChange = paths;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const lateDataChannel = connection.ondatachannel!;
    const fallback = vi.spyOn(transport, "fallBackFromDirect");
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "relay");

    await vi.advanceTimersByTimeAsync(200);

    expect(fallback).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledWith(remotePlayer.peerId);
    expect(connection.connectionState).toBe("closed");
    for (const channel of connection.channels) {
      expect(channel.readyState).toBe("closed");
      expect(channel.onopen).toBeNull();
      expect(channel.onmessage).toBeNull();
      expect(channel.onbufferedamountlow).toBeNull();
      channel.open(); // A stale platform event cannot restore the retired link.
    }
    const late = new FakeRTCDataChannel("coc-room-events");
    lateDataChannel({ channel: late });
    expect(late.readyState).toBe("closed");
    expect(transport.sendToPeer(remotePlayer.peerId, { ...wireMessage, lastSequence: 13 })).toBe(true);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toHaveLength(2);
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "relay");
    transport.stop();
  });

  it("keeps a healthy direct connection after the ICE deadline", async () => {
    const transport = createTransport({ iceTimeoutMs: 200 });
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    connection.channels[0]!.open();
    const fallback = vi.spyOn(transport, "fallBackFromDirect");
    await vi.advanceTimersByTimeAsync(200);
    expect(fallback).not.toHaveBeenCalled();
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(connection.channels[0]!.sent).toEqual([JSON.stringify(wireMessage)]);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([]);
    transport.stop();
  });

  it("demotes an asymmetric open direct path and flushes its queued commands before later relay sends", async () => {
    const transport = createTransport();
    const paths = vi.fn();
    transport.onPathChange = paths;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const channel = connection.channels[0]!;
    channel.open();
    const staleOpen = channel.onopen!;
    channel.bufferedAmount = 2 * 1024 * 1024;
    const first = { ...wireMessage, lastSequence: 41 };
    const second = { ...wireMessage, lastSequence: 42 };
    expect(transport.sendToPeer(remotePlayer.peerId, first)).toBe(true);

    // A session can detect that the remote side did not receive this direct
    // path, even though our local RTC and channel still report open.
    transport.fallBackFromDirect(remotePlayer.peerId);
    expect(connection.connectionState).toBe("closed");
    expect(connection.channels.every((entry) => entry.readyState === "closed")).toBe(true);
    staleOpen();
    transport.fallBackFromDirect(remotePlayer.peerId);
    expect(transport.sendToPeer(remotePlayer.peerId, second)).toBe(true);
    expect(channel.sent).toEqual([]);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay").map(({ payload }) => payload)).toEqual([first, second]);
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "relay");
    transport.stop();
  });

  it.each([false, true])("returns replies over relay when an asymmetric peer replays a command (fragmented=%s)", async (fragmented) => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const channel = connection.channels[0]!;
    channel.open();
    const command = {
      kind: "v2.command" as const,
      command: createRoomCommandV2("room_abcdefghijklmnop",
        { seatId: "player-seat", role: "player", displayName: "调查员", extensions: {} },
        { type: "chat.message", audience: { kind: "room" }, payload: { message: "replayed", format: "plain" } },
        globalThis.crypto.randomUUID()),
    };
    const acknowledgement = peerMessageSchema.parse({
      kind: "v2.command.result", protocolVersion: 2, commandId: command.command.commandId,
      ok: true, eventId: globalThis.crypto.randomUUID(), sequence: 1,
    });
    const delivered = vi.fn((_peerId: string, message: unknown) => {
      expect(message).toEqual(command);
      expect(connection.connectionState).toBe("closed");
      expect(transport.sendToPeer(remotePlayer.peerId, acknowledgement)).toBe(true);
    });
    transport.onWireMessage = delivered;
    const payloads = fragmented ? createRelayFragments(command, globalThis.crypto.randomUUID()) : [command];
    for (const payload of payloads) {
      socket.receive({ kind: "relay", protocolVersion: 1, fromPeerId: remotePlayer.peerId, payload });
    }
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(channel.sent).toEqual([]);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([
      { kind: "relay", targetPeerId: remotePlayer.peerId, payload: acknowledgement },
    ]);
    transport.stop();
  });

  it("keeps direct delivery when relay receives a non-command message", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    connection.channels[0]!.open();
    const delivered = vi.fn();
    transport.onWireMessage = delivered;
    socket.receive({ kind: "relay", protocolVersion: 1, fromPeerId: remotePlayer.peerId, payload: wireMessage });
    expect(delivered).toHaveBeenCalledWith(remotePlayer.peerId, wireMessage);
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(connection.channels[0]!.sent).toEqual([JSON.stringify(wireMessage)]);
    expect(connection.connectionState).toBe("connected");
    transport.stop();
  });

  it("ignores an already queued ICE timeout from a replaced connection generation", async () => {
    const transport = createTransport({ iceTimeoutMs: 200 });
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const old = FakeRTCPeerConnection.instances[0]!;
    const oldTimeout = timeouts.mock.calls.find(([, delay]) => delay === 200)![0] as () => void;
    socket.receive({ kind: "presence", protocolVersion: 1, action: "left", peer: { peerId: remotePlayer.peerId } });
    socket.receive({ kind: "presence", protocolVersion: 1, action: "joined", peer: remotePlayer });
    await flushAsyncWork();
    const replacement = FakeRTCPeerConnection.instances.at(-1)!;
    expect(replacement).not.toBe(old);
    replacement.channels[0]!.open();
    const fallback = vi.spyOn(transport, "fallBackFromDirect");
    oldTimeout();
    await vi.advanceTimersByTimeAsync(200);
    expect(fallback).not.toHaveBeenCalled();
    expect(replacement.connectionState).toBe("connected");
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(replacement.channels[0]!.sent).toEqual([JSON.stringify(wireMessage)]);
    transport.stop();
  });

  it("times out a stalled offer and never signals it after fallback", async () => {
    let releaseOffer!: (offer: RTCSessionDescriptionInit) => void;
    vi.spyOn(FakeRTCPeerConnection.prototype, "createOffer").mockImplementationOnce(
      () => new Promise((resolve) => { releaseOffer = resolve; }),
    );
    const transport = createTransport({ iceTimeoutMs: 200 });
    const socket = await authenticateTransport(transport, [remotePlayer]);
    const connection = FakeRTCPeerConnection.instances[0]!;
    await vi.advanceTimersByTimeAsync(200);
    expect(connection.connectionState).toBe("closed");
    releaseOffer({ type: "offer", sdp: "obsolete-offer" });
    await flushAsyncWork();
    expect(connection.localDescription).toBeNull();
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "signal")).toEqual([]);
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(sentEnvelopes(socket).at(-1)?.kind).toBe("relay");
    transport.stop();
  });

  it.each(["missing", "constructor", "offer"])("automatically uses relay when WebRTC startup fails at %s", async (failure) => {
    if (failure === "missing") vi.stubGlobal("RTCPeerConnection", undefined);
    if (failure === "constructor") vi.stubGlobal("RTCPeerConnection", class { constructor() { throw new Error("WebRTC unavailable"); } });
    if (failure === "offer") vi.spyOn(FakeRTCPeerConnection.prototype, "createOffer").mockRejectedValue(new Error("offer failed"));
    const transport = createTransport();
    const paths: string[] = [];
    transport.onPathChange = (peerId, path) => paths.push(`${peerId}:${path}`);
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    try {
      expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:relay`);
      transport.broadcast(wireMessage);
      expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([
        { kind: "relay", targetPeerId: remotePlayer.peerId, payload: wireMessage },
      ]);
      if (failure === "offer") {
        expect(FakeRTCPeerConnection.instances[0]!.connectionState).toBe("closed");
        expect(FakeRTCPeerConnection.instances[0]!.channels.every((channel) => channel.readyState === "closed")).toBe(true);
      }
    } finally { transport.stop(); }
  });

  it("falls back to WSS relay when an open DataChannel throws during send", async () => {
    const transport = createTransport();
    const paths: string[] = [];
    transport.onPathChange = (peerId, path) => paths.push(`${peerId}:${path}`);
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();

    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();
    channel.throwOnSend = true;

    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([
      { kind: "relay", targetPeerId: remotePlayer.peerId, payload: wireMessage },
    ]);
    expect(paths).toContain(`${remotePlayer.peerId}:direct`);
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:relay`);
    transport.stop();
  });

  it("reports the room event path independently of asset sends and their relay fallback", async () => {
    const transport = createTransport();
    const paths = vi.fn();
    transport.onPathChange = paths;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const [events, assets] = connection.channels;
    const asset = { kind: "asset.cancel" as const, transferId: wireMessage.requestId };
    events!.open();
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "direct");
    paths.mockClear();
    expect(transport.sendToPeer(remotePlayer.peerId, asset)).toBe(true);
    assets!.open();
    assets!.throwOnSend = true;
    expect(transport.sendToPeer(remotePlayer.peerId, asset)).toBe(true);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([
      { kind: "relay", targetPeerId: remotePlayer.peerId, payload: asset },
      { kind: "relay", targetPeerId: remotePlayer.peerId, payload: asset },
    ]);
    expect(paths).not.toHaveBeenCalled();

    events!.throwOnSend = true;
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "relay");
    paths.mockClear();
    const replacementAssets = new FakeRTCDataChannel("coc-room-assets-v1");
    connection.ondatachannel?.({ channel: replacementAssets });
    replacementAssets.open();
    expect(transport.sendToPeer(remotePlayer.peerId, asset)).toBe(true);
    expect(replacementAssets.sent).toEqual([JSON.stringify(asset)]);
    expect(paths).not.toHaveBeenCalled();
    transport.stop();
  });

  it("marks relay-only peers offline as soon as the relay socket closes", async () => {
    const transport = createTransport();
    const relayStates: boolean[] = [];
    const paths: string[] = [];
    const presence: string[][] = [];
    transport.onRelayStateChange = (connected) => relayStates.push(connected);
    transport.onPathChange = (peerId, path) => paths.push(`${peerId}:${path}`);
    transport.onPresence = (participants) => presence.push(participants.map(({ peerId }) => peerId));
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();

    expect(relayStates).toEqual([true]);
    socket.close();

    expect(relayStates).toEqual([true, false]);
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:offline`);
    expect(presence.at(-1)).toEqual(["host-peer-1234"]);
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(false);
    transport.stop();
  });

  it("keeps an open direct channel usable while the relay reconnects", async () => {
    const transport = createTransport();
    const relayStates: boolean[] = [];
    const presence: string[][] = [];
    transport.onRelayStateChange = (connected) => relayStates.push(connected);
    transport.onPresence = (participants) => presence.push(participants.map(({ peerId }) => peerId));
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();

    socket.close();

    expect(relayStates).toEqual([true, false]);
    expect(presence.at(-1)).toContain(remotePlayer.peerId);
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(channel.sent.at(-1)).toBe(JSON.stringify(wireMessage));
    transport.stop();
  });

  it("delivers a large Unicode public handout over direct after the relay is completely unavailable", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();
    socket.close();
    const message = largeUnicodeWireMessage();
    expect(transport.sendToPeer(remotePlayer.peerId, message)).toBe(true);
    const delivered = vi.fn();
    transport.onWireMessage = delivered;
    for (const frame of channel.sent) {
      expect(new TextEncoder().encode(frame).byteLength).toBeLessThanOrEqual(60 * 1024);
      channel.receive(frame);
    }
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledWith(remotePlayer.peerId, message);
    transport.stop();
  });

  it("queues small events under direct backpressure without falsely declaring a healthy peer offline", async () => {
    const transport = createTransport();
    const paths: string[] = [];
    transport.onPathChange = (_peerId, path) => paths.push(path);
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();
    socket.close();
    channel.bufferedAmount = 2 * 1024 * 1024;
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(channel.sent).toEqual([]);
    expect(paths.at(-1)).toBe("direct");
    channel.drain();
    expect(channel.sent).toEqual([JSON.stringify(wireMessage)]);
    transport.stop();
  });

  it("delivers a 4 MiB V2 sync page and the following event in order through repeated direct backpressure cycles", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const [channel, assets] = FakeRTCPeerConnection.instances[0]!.channels;
    channel!.open();
    assets!.open();
    socket.close();
    const page = fourMiBSyncPage();
    const size = new TextEncoder().encode(JSON.stringify(page)).byteLength;
    expect(size).toBeGreaterThan(4 * 1024 * 1024 - 64 * 1024);
    expect(size).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(transport.sendToPeer(remotePlayer.peerId, page)).toBe(true);
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    const asset = { kind: "asset.cancel" as const, transferId: wireMessage.requestId };
    expect(transport.sendToPeer(remotePlayer.peerId, asset)).toBe(true);
    expect(assets!.sent).toEqual([JSON.stringify(asset)]);
    expect(channel!.bufferedAmount).toBeLessThanOrEqual(1024 * 1024);
    const delivered = vi.fn();
    transport.onWireMessage = delivered;
    let cursor = 0;
    for (let cycle = 0; cycle < 20 && delivered.mock.calls.length < 2; cycle += 1) {
      while (cursor < channel!.sent.length) channel!.receive(channel!.sent[cursor++]!);
      channel!.drain();
      expect(channel!.bufferedAmount).toBeLessThanOrEqual(1024 * 1024);
    }
    expect(delivered.mock.calls).toEqual([[remotePlayer.peerId, page], [remotePlayer.peerId, wireMessage]]);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([]);
    transport.stop();
  });

  it("bounds queued message count and bytes without moving a live direct peer offline", async () => {
    const transport = createTransport();
    const errors = vi.fn();
    const paths = vi.fn();
    transport.onError = errors;
    transport.onPathChange = paths;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();
    socket.close();
    channel.bufferedAmount = 2 * 1024 * 1024;
    for (let index = 0; index < DIRECT_QUEUE_MAX_MESSAGES; index += 1) {
      expect(transport.sendToPeer(remotePlayer.peerId, { ...wireMessage, lastSequence: index })).toBe(true);
    }
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(false);
    expect(errors).toHaveBeenLastCalledWith(expect.stringContaining("队列已满"));
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "direct");
    channel.drain();
    expect(channel.sent.map((frame) => JSON.parse(frame).lastSequence)).toEqual(Array.from({ length: DIRECT_QUEUE_MAX_MESSAGES }, (_, index) => index));
    channel.bufferedAmount = 2 * 1024 * 1024;
    const page = fourMiBSyncPage();
    for (let index = 0; index < 4; index += 1) expect(transport.sendToPeer(remotePlayer.peerId, page)).toBe(true);
    expect(transport.sendToPeer(remotePlayer.peerId, page)).toBe(false);
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "direct");
    transport.stop();
    const sentCount = channel.sent.length;
    channel.drain();
    await vi.advanceTimersByTimeAsync(DIRECT_QUEUE_TTL_MS + 1);
    expect(channel.sent).toHaveLength(sentCount);
  });

  it("expires a stalled queue and permits subsequent sends while the channel stays open", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();
    const errors = vi.fn();
    transport.onError = errors;
    channel.bufferedAmount = 2 * 1024 * 1024;
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    await vi.advanceTimersByTimeAsync(DIRECT_QUEUE_TTL_MS + 1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("等待超时"));
    channel.drain();
    expect(channel.sent).toEqual([]);
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(channel.sent).toEqual([JSON.stringify(wireMessage)]);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toEqual([]);
    transport.stop();
  });

  it.each(["relay-first", "direct-first"])("replays partial direct fragments with the same IDs and delivers only once: %s", async (order) => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();
    channel.throwAfterFrames = 2;
    const message = largeUnicodeWireMessage();
    expect(transport.sendToPeer(remotePlayer.peerId, message)).toBe(true);
    expect(channel.sent).toHaveLength(2);
    const relayed = sentEnvelopes(socket).filter(({ kind }) => kind === "relay");
    expect(relayed.length).toBeGreaterThan(2);
    expect(relayed[0]!.payload).toEqual(JSON.parse(channel.sent[0]!));
    const delivered = vi.fn();
    transport.onWireMessage = delivered;
    const receiveRelay = () => {
      for (const envelope of relayed) socket.receive({ kind: "relay", protocolVersion: 1, fromPeerId: remotePlayer.peerId, payload: envelope.payload });
    };
    const receiveDirect = () => { for (const frame of channel.sent) channel.receive(frame); };
    if (order === "relay-first") { receiveRelay(); receiveDirect(); }
    else { receiveDirect(); receiveRelay(); }
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledWith(remotePlayer.peerId, message);
    transport.stop();
  });

  it("falls back each waiting message exactly once and in FIFO order after a send exception or channel close", async () => {
    for (const failure of ["send", "close"] as const) {
      FakeWebSocket.instances = [];
      FakeRTCPeerConnection.instances = [];
      const transport = createTransport();
      const socket = await authenticateTransport(transport, [remotePlayer]);
      await flushAsyncWork();
      const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
      channel.open();
      channel.bufferedAmount = 2 * 1024 * 1024;
      const following = { ...wireMessage, lastSequence: 13 };
      expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
      expect(transport.sendToPeer(remotePlayer.peerId, following)).toBe(true);
      if (failure === "send") { channel.throwOnSend = true; channel.drain(); }
      else channel.close();
      expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay").map(({ payload }) => payload)).toEqual([wireMessage, following]);
      channel.drain();
      expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toHaveLength(2);
      expect(channel.sent).toEqual([]);
      transport.stop();
    }
  });

  it("keeps new business commands on relay after one temporary direct send error so host sequence preserves A before B", async () => {
    const transport = createTransport();
    const paths = vi.fn();
    transport.onPathChange = paths;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();
    const sender = { seatId: "player-seat", role: "player" as const, displayName: "调查员", extensions: {} };
    const sequencer = new HostEventSequencerV2("room_abcdefghijklmnop");
    const commands = ["A", "B"].map((message) => ({ kind: "v2.command" as const, command: createRoomCommandV2(
      "room_abcdefghijklmnop", sender,
      { type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } },
      globalThis.crypto.randomUUID(),
    ) }));
    channel.throwOnSend = true;
    expect(transport.sendToPeer(remotePlayer.peerId, commands[0]!)).toBe(true);
    channel.throwOnSend = false;
    expect(transport.sendToPeer(remotePlayer.peerId, commands[1]!)).toBe(true);
    expect(channel.sent).toEqual([]);
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "relay");
    transport.onWireMessage = (_peerId, message) => {
      if (message.kind === "v2.command") sequencer.commitCommand(message.command, sender);
    };
    // A healthy direct path could arrive before WSS; it must have no B to
    // deliver after this channel has started sending ordered commands on WSS.
    for (const frame of channel.sent) channel.receive(frame);
    const relayed = sentEnvelopes(socket).filter(({ kind }) => kind === "relay");
    expect(relayed.map(({ payload }) => payload)).toEqual(commands);
    for (const envelope of relayed) socket.receive({ kind: "relay", protocolVersion: 1, fromPeerId: remotePlayer.peerId, payload: envelope.payload });
    expect(sequencer.eventsAfter(0).map((event) => [event.sequence, event.type === "chat.message" ? event.payload.message : null])).toEqual([[1, "A"], [2, "B"]]);
    transport.stop();
  });

  it("reports loss of a relay-latched ordered channel and rebuilds direct delivery on a new connection", async () => {
    const transport = createTransport();
    const paths = vi.fn();
    const errors = vi.fn();
    transport.onPathChange = paths;
    transport.onError = errors;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const channel = connection.channels[0]!;
    channel.open();
    channel.throwOnSend = true;
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    channel.throwOnSend = false;
    socket.close();
    expect(connection.connectionState).toBe("closed");
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "offline");
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(false);
    expect(channel.sent).toEqual([]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("需等待重新连接"));
    // Simulate the authenticated relay membership that permits a new RTC
    // negotiation. The old queue must not poison the replacement queue.
    await vi.advanceTimersByTimeAsync(1_000);
    const reconnected = FakeWebSocket.instances[1]!;
    reconnected.open();
    const join = JSON.parse(reconnected.sent[0]!) as { requestId: string };
    reconnected.receive({ kind: "ready", protocolVersion: 1, ok: true,
      roomId: "room_abcdefghijklmnop",
      self: { peerId: "host-peer-1234", displayName: "Keeper", role: "host", status: "online" },
      peers: [remotePlayer], requestId: join.requestId });
    await flushAsyncWork();
    const replacement = FakeRTCPeerConnection.instances[1]!.channels[0]!;
    replacement.open();
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(replacement.sent).toEqual([JSON.stringify(wireMessage)]);
    expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "direct");
    transport.stop();
  });

  it("rejects malformed fragments, handles unordered duplicates, and releases stale receive buffers", async () => {
    const transport = createTransport();
    await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const [channel, assetChannel] = FakeRTCPeerConnection.instances[0]!.channels;
    channel!.open();
    assetChannel!.open();
    const delivered = vi.fn();
    const errors = vi.fn();
    transport.onWireMessage = delivered;
    transport.onError = errors;
    const message = largeUnicodeWireMessage();
    const fragments = createRelayFragments(message, globalThis.crypto.randomUUID());
    channel!.receive({ ...fragments[0], chunkCount: 1_000_000 });
    channel!.receive({ ...fragments[0], data: "invalid base64" });
    expect(errors).toHaveBeenCalledTimes(2);
    channel!.receive(fragments[0]);
    await vi.advanceTimersByTimeAsync(120_001);
    for (const fragment of fragments.slice(1)) channel!.receive(fragment);
    expect(delivered).not.toHaveBeenCalled();
    // The first chunk expired, so retransmitting it now completes the new transfer.
    channel!.receive(fragments[0]);
    expect(delivered).toHaveBeenCalledTimes(1);
    for (const fragment of [...fragments].reverse()) assetChannel!.receive(fragment);
    expect(delivered).toHaveBeenCalledTimes(1);
    const second = createRelayFragments(message, globalThis.crypto.randomUUID());
    for (const fragment of [...second].reverse()) { assetChannel!.receive(fragment); assetChannel!.receive(fragment); }
    expect(delivered).toHaveBeenCalledTimes(2);
    channel!.receive(wireMessage);
    expect(delivered).toHaveBeenLastCalledWith(remotePlayer.peerId, wireMessage);
    transport.stop();
  });

  it("ignores replaced channel callbacks, retains peer transfer state, and drops pending sends during stop", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const old = connection.channels[0]!;
    old.open();
    const oldReceive = old.onmessage!;
    const oldClose = old.onclose!;
    const oldLow = old.onbufferedamountlow!;
    const fragments = createRelayFragments(largeUnicodeWireMessage(), globalThis.crypto.randomUUID());
    old.receive(fragments[0]);
    old.bufferedAmount = 2 * 1024 * 1024;
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    const replacement = new FakeRTCDataChannel("coc-room-events");
    connection.ondatachannel?.({ channel: replacement });
    replacement.open();
    const delivered = vi.fn();
    const paths = vi.fn();
    transport.onWireMessage = delivered;
    transport.onPathChange = paths;
    oldReceive({ data: JSON.stringify(wireMessage) });
    oldClose();
    oldLow();
    expect(delivered).not.toHaveBeenCalled();
    for (const fragment of fragments.slice(1)) replacement.receive(fragment);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(paths).not.toHaveBeenCalled();
    replacement.bufferedAmount = 2 * 1024 * 1024;
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    const relayCount = sentEnvelopes(socket).filter(({ kind }) => kind === "relay").length;
    transport.stop();
    replacement.drain();
    await vi.advanceTimersByTimeAsync(120_001);
    expect(replacement.sent).toEqual([]);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay")).toHaveLength(relayCount);
  });

  it.each(["coc-room-assets-v1", "coc-room-events"])("keeps an incomplete peer transfer through a %s channel replacement", async (label) => {
    const transport = createTransport();
    await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const events = connection.channels[0]!;
    events.open();
    connection.channels[1]!.open();
    const delivered = vi.fn();
    transport.onWireMessage = delivered;
    const message = largeUnicodeWireMessage();
    const fragments = createRelayFragments(message, globalThis.crypto.randomUUID());
    events.receive(fragments[0]);
    const replacement = new FakeRTCDataChannel(label);
    connection.ondatachannel?.({ channel: replacement });
    replacement.open();
    const receiver = label === "coc-room-events" ? replacement : events;
    for (const fragment of fragments.slice(1)) receiver.receive(fragment);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledWith(remotePlayer.peerId, message);
    transport.stop();
  });

  it.each(["coc-room-assets-v1", "coc-room-events"])("retains completed-transfer deduplication through a %s channel replacement", async (label) => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const events = connection.channels[0]!;
    events.open();
    connection.channels[1]!.open();
    const delivered = vi.fn();
    transport.onWireMessage = delivered;
    const fragments = createRelayFragments(largeUnicodeWireMessage(), globalThis.crypto.randomUUID());
    for (const fragment of fragments) events.receive(fragment);
    expect(delivered).toHaveBeenCalledTimes(1);
    const replacement = new FakeRTCDataChannel(label);
    connection.ondatachannel?.({ channel: replacement });
    replacement.open();
    const receiver = label === "coc-room-events" ? replacement : events;
    for (const fragment of fragments) {
      receiver.receive(fragment);
      socket.receive({ kind: "relay", protocolVersion: 1, fromPeerId: remotePlayer.peerId, payload: fragment });
    }
    expect(delivered).toHaveBeenCalledTimes(1);
    transport.stop();
  });

  it("retains partial and completed peer transfers while a negotiation failure falls back to relay", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const events = connection.channels[0]!;
    events.open();
    const delivered = vi.fn();
    transport.onWireMessage = delivered;
    const message = largeUnicodeWireMessage();
    const fragments = createRelayFragments(message, globalThis.crypto.randomUUID());
    events.receive(fragments[0]);
    vi.spyOn(connection, "setRemoteDescription").mockRejectedValueOnce(new Error("renegotiation failed"));
    socket.receive({ kind: "signal", protocolVersion: 1, fromPeerId: remotePlayer.peerId,
      data: { type: "offer", description: { type: "offer", sdp: "reoffer" } } });
    await flushAsyncWork();
    expect(connection.connectionState).toBe("closed");
    for (const fragment of fragments.slice(1)) socket.receive({ kind: "relay", protocolVersion: 1, fromPeerId: remotePlayer.peerId, payload: fragment });
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledWith(remotePlayer.peerId, message);
    for (const fragment of fragments) socket.receive({ kind: "relay", protocolVersion: 1, fromPeerId: remotePlayer.peerId, payload: fragment });
    expect(delivered).toHaveBeenCalledTimes(1);
    transport.stop();
  });

  it.each(["resolve", "reject"])("ignores a stale negotiation %s after the same peer has rejoined on a new connection", async (outcome) => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const old = FakeRTCPeerConnection.instances[0]!;
    let settle!: () => void;
    vi.spyOn(old, "setRemoteDescription").mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      settle = outcome === "resolve" ? resolve : () => reject(new Error("obsolete negotiation failed"));
    }));
    const oldAnswer = vi.spyOn(old, "createAnswer");
    socket.receive({ kind: "signal", protocolVersion: 1, fromPeerId: remotePlayer.peerId,
      data: { type: "offer", description: { type: "offer", sdp: "obsolete-offer" } } });
    await flushAsyncWork();
    socket.receive({ kind: "presence", protocolVersion: 1, action: "left", peer: { peerId: remotePlayer.peerId } });
    socket.receive({ kind: "presence", protocolVersion: 1, action: "joined", peer: remotePlayer });
    await flushAsyncWork();
    const replacement = FakeRTCPeerConnection.instances[1]!;
    replacement.channels[0]!.open();
    const paths = vi.fn();
    const errors = vi.fn();
    transport.onPathChange = paths;
    transport.onError = errors;
    settle();
    await flushAsyncWork();
    expect(replacement.connectionState).not.toBe("closed");
    expect(replacement.channels[0]!.readyState).toBe("open");
    expect(oldAnswer).not.toHaveBeenCalled();
    expect(paths).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(replacement.channels[0]!.sent).toEqual([JSON.stringify(wireMessage)]);
    transport.stop();
  });

  it("bounds incomplete receive transfers and the total fragment buffer, then reclaims capacity on expiry", async () => {
    const transport = createTransport();
    await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();
    const errors = vi.fn();
    transport.onError = errors;
    const template = createRelayFragments(largeUnicodeWireMessage(), globalThis.crypto.randomUUID())[0]!;
    for (let index = 0; index < 16; index += 1) channel.receive({ ...template, transferId: globalThis.crypto.randomUUID() });
    expect(errors).not.toHaveBeenCalled();
    channel.receive({ ...template, transferId: globalThis.crypto.randomUUID() });
    expect(errors).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_001);
    errors.mockClear();
    // Two nearly complete 8 MiB transfers plus two chunks fill 16 MiB.
    for (let transfer = 0; transfer < 3; transfer += 1) {
      const transferId = globalThis.crypto.randomUUID();
      const count = transfer < 2 ? 255 : 2;
      for (let chunkIndex = 0; chunkIndex < count; chunkIndex += 1) {
        channel.receive({ ...template, transferId, messageBytes: 8 * 1024 * 1024, chunkCount: 256, chunkIndex });
      }
    }
    expect(errors).not.toHaveBeenCalled();
    channel.receive({ ...template, transferId: globalThis.crypto.randomUUID() });
    expect(errors).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_001);
    errors.mockClear();
    channel.receive({ ...template, transferId: globalThis.crypto.randomUUID() });
    expect(errors).not.toHaveBeenCalled();
    transport.stop();
  });

  it("refuses an oversized message without taking an open direct connection offline", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const channel = FakeRTCPeerConnection.instances[0]!.channels[0]!;
    channel.open();
    socket.close();
    const paths = vi.fn();
    const errors = vi.fn();
    transport.onPathChange = paths;
    transport.onError = errors;
    expect(transport.sendToPeer(remotePlayer.peerId, {
      kind: "ai.job.status", jobId: wireMessage.requestId, status: "completed", message: "done", result: "x".repeat(8 * 1024 * 1024),
    })).toBe(false);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining("8 MiB"));
    expect(paths).not.toHaveBeenCalled();
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    transport.stop();
  });

  it("keeps a healthy direct peer when the Worker reports its transient relay disconnect", async () => {
    const transport = createTransport();
    const paths: string[] = [];
    const presence: string[][] = [];
    transport.onPathChange = (peerId, path) => paths.push(`${peerId}:${path}`);
    transport.onPresence = (participants) => presence.push(participants.map(({ peerId }) => peerId));
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const channel = connection.channels[0]!;
    channel.open();

    socket.receive({
      kind: "presence",
      protocolVersion: 1,
      action: "left",
      peer: { peerId: remotePlayer.peerId },
    });

    expect(connection.connectionState).not.toBe("closed");
    expect(presence.at(-1)).toContain(remotePlayer.peerId);
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:direct`);
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(channel.sent.at(-1)).toBe(JSON.stringify(wireMessage));

    socket.receive({
      kind: "presence",
      protocolVersion: 1,
      action: "joined",
      peer: remotePlayer,
    });
    expect(FakeRTCPeerConnection.instances).toHaveLength(1);
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:direct`);
    transport.stop();
  });

  it("removes a peer after both its relay membership and direct channel are gone", async () => {
    const transport = createTransport();
    const paths: string[] = [];
    const presence: string[][] = [];
    transport.onPathChange = (peerId, path) => paths.push(`${peerId}:${path}`);
    transport.onPresence = (participants) => presence.push(participants.map(({ peerId }) => peerId));
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const channel = connection.channels[0]!;
    channel.open();

    socket.receive({
      kind: "presence",
      protocolVersion: 1,
      action: "left",
      peer: { peerId: remotePlayer.peerId },
    });
    channel.close();

    expect(connection.connectionState).toBe("closed");
    expect(presence.at(-1)).toEqual(["host-peer-1234"]);
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:offline`);
    transport.stop();
  });

  it.each([
    { terminal: "failed" as const, relayFirst: true }, { terminal: "failed" as const, relayFirst: false },
    { terminal: "closed" as const, relayFirst: true }, { terminal: "closed" as const, relayFirst: false },
  ])("removes stale open channels when RTC is $terminal and relay-first is $relayFirst", async ({ terminal, relayFirst }) => {
      const transport = createTransport();
      const presence: string[][] = [];
      const paths = vi.fn();
      transport.onPresence = (peers) => presence.push(peers.map(({ peerId }) => peerId));
      transport.onPathChange = paths;
      const socket = await authenticateTransport(transport, [remotePlayer]);
      await flushAsyncWork();
      const connection = FakeRTCPeerConnection.instances.at(-1)!;
      connection.channels[0]!.open();
      const leave = () => socket.receive({ kind: "presence", protocolVersion: 1, action: "left", peer: { peerId: remotePlayer.peerId } });
      if (relayFirst) leave();
      connection.setState(terminal); // The platform never dispatches channel.onclose.
      if (!relayFirst) leave();
      expect(presence.at(-1)).toEqual(["host-peer-1234"]);
      expect(paths).toHaveBeenLastCalledWith(remotePlayer.peerId, "offline");
      transport.stop();
  });

  it("gives a disconnected direct peer exactly five seconds without relay, without extending it on repeated events", async () => {
    const transport = createTransport();
    const presence = vi.fn();
    transport.onPresence = presence;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances.at(-1)!;
    connection.channels[0]!.open();
    socket.receive({ kind: "presence", protocolVersion: 1, action: "left", peer: { peerId: remotePlayer.peerId } });
    connection.setState("disconnected");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(presence.mock.calls.at(-1)![0]).toContainEqual(expect.objectContaining({ peerId: remotePlayer.peerId }));
    connection.setState("disconnected");
    await vi.advanceTimersByTimeAsync(1);
    expect(presence.mock.calls.at(-1)![0]).toEqual([expect.objectContaining({ peerId: "host-peer-1234" })]);
    const notifications = presence.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(presence).toHaveBeenCalledTimes(notifications);
    transport.stop();
  });

  it("cancels disconnected grace on genuine RTC recovery and never expires a healthy direct peer when relay stays down", async () => {
    const transport = createTransport();
    const presence = vi.fn();
    transport.onPresence = presence;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances.at(-1)!;
    connection.channels[0]!.open();
    socket.close();
    connection.setState("disconnected");
    await vi.advanceTimersByTimeAsync(4_000);
    connection.setState("connected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(presence.mock.calls.at(-1)![0]).toContainEqual(expect.objectContaining({ peerId: remotePlayer.peerId }));
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(connection.channels[0]!.sent.at(-1)).toBe(JSON.stringify(wireMessage));
    transport.stop();
  });

  it("keeps relay reachability when RTC fails, and a previous generation's callbacks cannot remove its replacement", async () => {
    const transport = createTransport();
    const presence = vi.fn();
    transport.onPresence = presence;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const old = FakeRTCPeerConnection.instances.at(-1)!;
    old.channels[0]!.open();
    old.setState("failed");
    expect(presence.mock.calls.at(-1)![0]).toContainEqual(expect.objectContaining({ peerId: remotePlayer.peerId }));
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(sentEnvelopes(socket).at(-1)?.kind).toBe("relay");
    socket.receive({ kind: "presence", protocolVersion: 1, action: "left", peer: { peerId: remotePlayer.peerId } });
    socket.receive({ kind: "presence", protocolVersion: 1, action: "joined", peer: remotePlayer });
    await flushAsyncWork();
    const replacement = FakeRTCPeerConnection.instances.at(-1)!;
    expect(replacement).not.toBe(old);
    replacement.channels[0]!.open();
    old.setState("closed");
    await vi.advanceTimersByTimeAsync(5_001);
    expect(presence.mock.calls.at(-1)![0]).toContainEqual(expect.objectContaining({ peerId: remotePlayer.peerId }));
    expect(replacement.connectionState).toBe("connected");
    transport.stop();
  });

  it("flushes queued commands before subsequent relay commands when RTC disconnects but relay remains available", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances.at(-1)!;
    const channel = connection.channels[0]!;
    channel.open();
    channel.bufferedAmount = 2 * 1024 * 1024;
    const first = { ...wireMessage, lastSequence: 41 };
    const second = { ...wireMessage, lastSequence: 42 };
    expect(transport.sendToPeer(remotePlayer.peerId, first)).toBe(true);
    connection.setState("disconnected");
    expect(transport.sendToPeer(remotePlayer.peerId, second)).toBe(true);
    expect(sentEnvelopes(socket).filter(({ kind }) => kind === "relay").map(({ payload }) => payload)).toEqual([first, second]);
    expect(channel.sent).toEqual([]);
    transport.stop();
  });

  it("ignores an already queued grace callback and RTC callback from a replaced connection generation", async () => {
    const transport = createTransport();
    const presence = vi.fn();
    transport.onPresence = presence;
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const old = FakeRTCPeerConnection.instances.at(-1)!;
    old.channels[0]!.open();
    socket.receive({ kind: "presence", protocolVersion: 1, action: "left", peer: { peerId: remotePlayer.peerId } });
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    old.setState("disconnected");
    const oldGrace = timeouts.mock.calls.find(([, delay]) => delay === 5_000)![0] as () => void;
    const oldStateCallback = old.onconnectionstatechange!;
    old.setState("failed");
    socket.receive({ kind: "presence", protocolVersion: 1, action: "joined", peer: remotePlayer });
    await flushAsyncWork();
    const replacement = FakeRTCPeerConnection.instances.at(-1)!;
    replacement.channels[0]!.open();
    const notifications = presence.mock.calls.length;
    oldGrace();
    oldStateCallback();
    await vi.advanceTimersByTimeAsync(5_001);
    expect(presence).toHaveBeenCalledTimes(notifications);
    expect(replacement.connectionState).toBe("connected");
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(replacement.channels[0]!.sent.at(-1)).toBe(JSON.stringify(wireMessage));
    transport.stop();
  });

  it("fragments a large Unicode relay message into Worker-safe frames and reassembles it once", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const delivered = vi.fn();
    transport.onWireMessage = delivered;
    const message = largeUnicodeWireMessage();

    expect(transport.sendToPeer(remotePlayer.peerId, message)).toBe(true);
    const fragmentEnvelopes = sentEnvelopes(socket).filter(
      (envelope) =>
        envelope.kind === "relay" &&
        (envelope.payload as { kind?: unknown } | undefined)?.kind === "transport.fragment",
    );
    expect(fragmentEnvelopes.length).toBeGreaterThan(2);
    for (const envelope of fragmentEnvelopes) {
      expect(new TextEncoder().encode(JSON.stringify(envelope)).byteLength).toBeLessThanOrEqual(64 * 1024);
      const forwarded = {
        kind: "relay",
        protocolVersion: 1,
        fromPeerId: remotePlayer.peerId,
        payload: envelope.payload,
      };
      expect(new TextEncoder().encode(JSON.stringify(forwarded)).byteLength).toBeLessThanOrEqual(64 * 1024);
    }

    const first = fragmentEnvelopes[0]!;
    socket.receive({
      kind: "relay",
      protocolVersion: 1,
      fromPeerId: remotePlayer.peerId,
      payload: first.payload,
    });
    socket.receive({
      kind: "relay",
      protocolVersion: 1,
      fromPeerId: remotePlayer.peerId,
      payload: first.payload,
    });
    for (const envelope of fragmentEnvelopes.slice(1).reverse()) {
      socket.receive({
        kind: "relay",
        protocolVersion: 1,
        fromPeerId: remotePlayer.peerId,
        payload: envelope.payload,
      });
    }
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveBeenCalledWith(remotePlayer.peerId, message);

    for (const envelope of fragmentEnvelopes) {
      socket.receive({
        kind: "relay",
        protocolVersion: 1,
        fromPeerId: remotePlayer.peerId,
        payload: envelope.payload,
      });
    }
    expect(delivered).toHaveBeenCalledTimes(1);
    transport.stop();
  });

  it("buffers an early ICE candidate and flushes it after the offer sets a remote description", async () => {
    const transport = createTransport();
    const socket = await authenticateTransport(transport);
    const candidate = {
      candidate: "candidate:early",
      sdpMid: "0",
      sdpMLineIndex: 0,
    };

    socket.receive({
      kind: "signal",
      protocolVersion: 1,
      fromPeerId: remotePlayer.peerId,
      data: { type: "candidate", candidate },
    });
    await flushAsyncWork();

    const connection = FakeRTCPeerConnection.instances[0]!;
    expect(connection.remoteDescription).toBeNull();
    expect(connection.addedCandidates).toEqual([]);

    socket.receive({
      kind: "signal",
      protocolVersion: 1,
      fromPeerId: remotePlayer.peerId,
      data: { type: "offer", description: { type: "offer", sdp: "remote-offer" } },
    });
    await flushAsyncWork();

    expect(connection.addedCandidates).toEqual([candidate]);
    expect(connection.operations).toEqual([
      "setRemote:offer",
      "addCandidate:candidate:early",
      "createAnswer",
      "setLocal:answer",
    ]);
    expect(sentEnvelopes(socket)).toContainEqual({
      kind: "signal",
      targetPeerId: remotePlayer.peerId,
      data: { type: "answer", description: { type: "answer", sdp: "fake-answer" } },
    });
    transport.stop();
  });

  it("defers forceRelay demotion while relay WebSocket is reconnecting, preserving direct delivery and switching to relay upon reconnect", async () => {
    const transport = createTransport();
    const paths: string[] = [];
    transport.onPathChange = (peerId, path) => paths.push(`${peerId}:${path}`);
    const socket = await authenticateTransport(transport, [remotePlayer]);
    await flushAsyncWork();
    const connection = FakeRTCPeerConnection.instances[0]!;
    const channel = connection.channels[0]!;
    channel.open();
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:direct`);

    // Simulate relay WebSocket momentarily disconnected/reconnecting while direct link is still healthy.
    socket.close();
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:direct`);

    // Toggling forceRelay(true) while relay is unavailable must NOT drop the live direct channel or lose messages.
    transport.setForceRelay(true);
    expect(transport.isForceRelay()).toBe(true);
    expect(connection.connectionState).not.toBe("closed");
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:direct`);
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(channel.sent.at(-1)).toBe(JSON.stringify(wireMessage));

    // Once relay reconnects and peer is reachable over relay, transport immediately demotes direct -> relay.
    vi.advanceTimersByTime(1000);
    const reconnectedSocket = FakeWebSocket.instances.at(-1)!;
    expect(reconnectedSocket).not.toBe(socket);
    reconnectedSocket.open();
    const rejoin = JSON.parse(reconnectedSocket.sent[0]!) as { requestId: string };
    reconnectedSocket.receive({
      kind: "ready",
      protocolVersion: 1,
      ok: true,
      roomId: "room_abcdefghijklmnop",
      self: { peerId: "host-peer-1234", displayName: "Keeper", role: "host", status: "online" },
      peers: [remotePlayer],
      requestId: rejoin.requestId,
    });
    await flushAsyncWork();

    expect(connection.connectionState).toBe("closed");
    expect(paths.at(-1)).toBe(`${remotePlayer.peerId}:relay`);
    expect(transport.sendToPeer(remotePlayer.peerId, wireMessage)).toBe(true);
    expect(sentEnvelopes(reconnectedSocket)).toContainEqual({
      kind: "relay",
      targetPeerId: remotePlayer.peerId,
      payload: wireMessage,
    });
    transport.stop();
  });
});

async function authenticateTransport(
  transport: RoomTransport,
  peers: typeof remotePlayer[] = [],
): Promise<FakeWebSocket> {
  const started = transport.start();
  const socket = FakeWebSocket.instances[0]!;
  socket.open();
  const join = JSON.parse(socket.sent[0]!) as { requestId: string };
  socket.receive({
    kind: "ready",
    protocolVersion: 1,
    ok: true,
    roomId: "room_abcdefghijklmnop",
    self: { peerId: "host-peer-1234", displayName: "Keeper", role: "host", status: "online" },
    peers,
    requestId: join.requestId,
  });
  await started;
  return socket;
}

function sentEnvelopes(socket: FakeWebSocket): Array<Record<string, unknown>> {
  return socket.sent.slice(1).map((value) => JSON.parse(value) as Record<string, unknown>);
}

async function flushAsyncWork(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function createTransport(overrides: Partial<ConstructorParameters<typeof RoomTransport>[0]> = {}): RoomTransport {
  return new RoomTransport({
    roomId: "room_abcdefghijklmnop",
    token: "01234567890123456789012345678901",
    relayUrl: "ws://127.0.0.1:8787/v1/rooms/room_abcdefghijklmnop",
    participant: { peerId: "host-peer-1234", displayName: "Keeper", role: "host" },
    hostPeerId: "host-peer-1234",
    ...overrides,
  });
}

function largeUnicodeWireMessage() {
  return {
    kind: "event" as const,
    event: {
      protocolVersion: 1 as const,
      roomId: "room_abcdefghijklmnop",
      eventId: "00000000-0000-4000-8000-000000000301",
      sequence: 1,
      sender: { peerId: remotePlayer.peerId, displayName: "调查员", role: "player" as const },
      type: "content.revealed" as const,
      occurredAt: "2026-08-28T00:00:00.000Z",
      payload: {
        moduleId: "module-butterfly",
        revision: 1,
        contentId: "handout-butterfly",
        contentType: "handout" as const,
        title: "见世之蝶",
        body: "见🦋".repeat(15_000),
      },
    },
  };
}

function fourMiBSyncPage() {
  return peerMessageSchema.parse({
    kind: "v2.sync.page",
    requestId: wireMessage.requestId,
    pageIndex: 0,
    pageCount: 1,
    views: Array.from({ length: 69 }, (_, index) => ({
      view: "full",
      event: {
        protocolVersion: 2,
        roomId: "room_abcdefghijklmnop",
        eventId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        sequence: index + 1,
        sender: { seatId: "host-seat", role: "host", displayName: "KP", extensions: {} },
        occurredAt: "2026-11-07T00:00:00.000Z",
        audience: { kind: "room" },
        type: "chat.message",
        payload: { message: "调".repeat(20_000), format: "plain" },
      },
    })),
  });
}
