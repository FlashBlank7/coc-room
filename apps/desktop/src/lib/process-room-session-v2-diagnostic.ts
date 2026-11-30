import type { Coc7Character, RoomEventProposalV2, RoomEventViewV2, RoomInvitationPayloadV2 } from "@coc-room/protocol";
import type { LocalRepository, RoomRecord } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { RoomTransport, type ConnectionPath, type RoomWireMessage } from "../network/RoomTransport";
import { createRelayRoom } from "./network-diagnostic";
import { saveLocalSeatSecret } from "./seat-credentials";
import type { NetworkProcessRole, NetworkSmokeRendezvous } from "./process-network-diagnostic";

const MODE = "session-v2-direct" as const;
const HISTORY_COUNT = 50;
const MIN_SYNC_BYTES = Math.floor(3.8 * 1024 * 1024);
const WAIT_MS = 180_000;
const audience = { kind: "room" } as const;
type JsonDetails = Record<string, unknown>;

export interface V2SmokeRendezvous extends NetworkSmokeRendezvous {
  invitationV2: RoomInvitationPayloadV2;
  diagnosticV2: { historySequence: number; historyDigest: string; historyBodyBytes: number };
}
export interface V2SmokeControl {
  schemaVersion: 1;
  runId: string;
  sequence: number;
  phase: "relay-down" | "relay-restored" | "restart-player" | "restart-host";
  details?: JsonDetails;
}
export interface ProcessRoomSessionV2DiagnosticOptions {
  relayOrigin: string;
  role: NetworkProcessRole;
  runId: string;
  generation: number;
  repository: LocalRepository;
  publishRendezvous(value: V2SmokeRendezvous): Promise<void>;
  readRendezvous(): Promise<V2SmokeRendezvous | null>;
  publishPhase(phase: string, details: JsonDetails): Promise<unknown>;
  readControl(): Promise<V2SmokeControl | null>;
}

/** Real native session diagnostic. The wrapper delays only real outgoing sync requests. */
export async function runProcessRoomSessionV2Diagnostic(options: ProcessRoomSessionV2DiagnosticOptions): Promise<JsonDetails> {
  if (options.generation !== 1 && options.generation !== 2) throw new Error("V2 smoke generation must be 1 or 2");
  const startedAt = performance.now();
  const rtc = observeNativeRtc();
  const errors: string[] = [];
  const observedErrors: string[] = [];
  let session: RoomSessionV2 | undefined;
  let transport: ObservedTransport | undefined;
  let rendezvous: V2SmokeRendezvous | null = null;
  let relayConnected = false;
  let path: ConnectionPath = "connecting";
  let counterpartPresent = false;
  let hostAuthenticatedPlayer = false;
  let currentViews: RoomEventViewV2[] = [];
  const currentPath = (): ConnectionPath => path;
  let controlSequence = 0;
  const phase = (name: string, details: JsonDetails = {}) => options.publishPhase(name, {
    generation: options.generation, lastSequence: session?.lastContiguousSequence ?? 0,
    authenticated: session?.isAuthenticated ?? false, path, relayConnected, ...details,
  });
  const wait = (predicate: () => boolean | Promise<boolean>, message: string) => waitUntil(predicate, errors, message);
  const control = async (expected: V2SmokeControl["phase"]) => {
    await wait(async () => {
      const value = await options.readControl();
      if (!value) return false;
      if (value.schemaVersion !== 1 || value.runId !== options.runId || value.sequence < controlSequence) throw new Error("V2 smoke control escaped its run or moved backwards");
      controlSequence = value.sequence;
      return value.phase === expected;
    }, `control ${expected} was not published`);
  };
  const roomKey = `native-v2-${options.runId}-room`;
  const details: JsonDetails = { mode: MODE, role: options.role, runId: options.runId, generation: options.generation, imagesAndAssetResumeTested: false };
  try {
    let room: RoomRecord;
    if (options.generation === 2) {
      const stored = await options.repository.getSetting(roomKey);
      if (!stored) throw new Error("native V2 restart has no persisted room");
      room = JSON.parse(stored) as RoomRecord;
      assertRoom(room, options);
      const persisted = await options.repository.listEventViewsV2(room.id);
      assertContiguous(persisted);
      if (persisted.length < 50) throw new Error("native V2 restart lost the initial SQLite history");
      details.persistedSequenceBeforeRestart = persisted.length;
      details.persistedDigestBeforeRestart = await digest(persisted);
    } else if (options.role === "host") {
      const created = await createRelayRoom(options.relayOrigin, `v2-host-${options.runId}`);
      const now = new Date().toISOString();
      room = { id: created.roomId, name: `Native V2 ${options.runId}`, localRole: "host", localPeerId: created.hostPeerId, hostPeerId: created.hostPeerId, inviteToken: created.hostToken, joinToken: created.joinToken, relayUrl: created.websocketUrl, lastSeq: 0, createdAt: now, updatedAt: now, protocolVersion: 2, localSeatId: `host-${options.runId}`, hostSeatId: `host-${options.runId}`, seatCredentialVersion: 1 };
    } else {
      await wait(async () => { rendezvous = await options.readRendezvous(); return rendezvous !== null; }, "host V2 invitation not published");
      const found = rendezvous as V2SmokeRendezvous | null;
      if (!found || found.mode !== MODE || found.runId !== options.runId || found.invitationV2.roomId !== found.roomId) throw new Error("V2 invitation does not belong to this run");
      const invitation = found.invitationV2;
      await saveLocalSeatSecret(invitation.roomId, invitation.seatId, invitation.seatSecret);
      const now = new Date().toISOString();
      room = { id: invitation.roomId, name: invitation.roomName ?? "Native V2 player", localRole: "player", localPeerId: `v2-player-${options.runId}`, hostPeerId: invitation.hostPeerId, inviteToken: invitation.relayToken, relayUrl: invitation.relayUrl, lastSeq: 0, createdAt: now, updatedAt: now, protocolVersion: 2, localSeatId: invitation.seatId, hostSeatId: invitation.hostSeatId, seatCredentialVersion: invitation.credentialVersion };
    }
    assertRoom(room, options);
    await options.repository.setSetting(roomKey, JSON.stringify(room));
    transport = new ObservedTransport(new RoomTransport({ roomId: room.id, token: room.inviteToken, relayUrl: room.relayUrl, participant: { peerId: room.localPeerId, displayName: options.role, role: options.role }, hostPeerId: room.hostPeerId }), options.generation === 1 && options.role === "player");
    session = new RoomSessionV2({ room, displayName: options.role === "host" ? "Native V2 Keeper" : "Native V2 Investigator", repository: options.repository, transport, syncPageTimeoutMs: 60_000 });
    session.onRelayStateChange = (connected) => { relayConnected = connected; };
    session.onPathChange = (_peerId, value) => { path = value; };
    session.onPresence = (seats) => { counterpartPresent = seats.some((seat) => seat.role !== options.role && seat.peerId !== undefined); };
    session.onSeatAuthenticated = () => { hostAuthenticatedPlayer = true; };
    session.onViews = (views) => { currentViews = views; };
    session.onError = (message) => {
      observedErrors.push(message);
      // Expected while the external runner deliberately stops/restarts relay and peers.
      if (!message.startsWith("中继节点连接已断开") && !message.startsWith("中继重连失败") && !message.startsWith("无法连接中继") && !message.startsWith("无法连接到中继")) errors.push(message);
    };
    await session.start();

    if (options.generation === 1 && options.role === "host") {
      const invitationV2 = await session.issueSeatInvitation("Native V2 Investigator", `player-${options.runId}`);
      for (let index = 0; index < HISTORY_COUNT; index++) await session.submitConfirmed(historyArtifact(index));
      await session.submitConfirmed(sceneProposal(1));
      await session.submitConfirmed({ type: "scene.focused", audience, payload: { sceneEntityId: "native-v2-scene" } });
      const history = await options.repository.listEventViewsV2(room.id);
      rendezvous = { protocolVersion: 1, runId: options.runId, mode: MODE, roomId: room.id, hostPeerId: room.hostPeerId, joinToken: room.joinToken!, websocketUrl: room.relayUrl, invitationV2, diagnosticV2: { historySequence: history.length, historyDigest: await digest(history), historyBodyBytes: bytesOf(historyArtifact(0)) } };
      await options.publishRendezvous(rendezvous);
    }
    await wait(() => session!.isAuthenticated && (options.role === "player" || hostAuthenticatedPlayer) && path === "direct" && rtc.openEventChannels() > 0, "native peers did not authenticate over a real open DataChannel");
    await phase("direct-ready", { rtc: await rtc.snapshot(), heldSyncRequests: transport.heldCount });

    if (options.generation === 1) {
      await control("relay-down");
      await wait(() => !relayConnected && path === "direct" && session!.isAuthenticated, "relay stopped but native direct authentication did not survive");
      await phase("relay-down-observed", { rtc: await rtc.snapshot() });
      if (options.role === "player") {
        if (!transport.releaseLatestSync()) throw new Error("no real V2 sync request was held for relay interruption");
        const expected = rendezvous!.diagnosticV2;
        await wait(() => session!.lastContiguousSequence >= expected.historySequence, "large V2 sync page did not converge without relay");
        const reloaded = (await options.repository.listEventViewsV2(room.id)).slice(0, expected.historySequence);
        assertContiguous(reloaded);
        if (await digest(reloaded) !== expected.historyDigest) throw new Error("SQLite V2 history digest differs from host");
        if (transport.maxSyncPageBytes < MIN_SYNC_BYTES) throw new Error("native sync page was not close to 4 MiB");
        details.historyDigestVerified = true;
        await session.submitConfirmed(largeArtifact("player", options.runId), fixedCommandId(1));
        await session.submitConfirmed(largeArtifact("player", options.runId), fixedCommandId(1));
        const confirmations = transport.commandConfirmations.filter((entry) => entry.commandId === fixedCommandId(1));
        if (confirmations.length !== 2 || confirmations.some((entry) => !entry.ok || entry.eventId !== confirmations[0]!.eventId || entry.sequence !== confirmations[0]!.sequence)) throw new Error("duplicate V2 command did not return the same authoritative event");
        await wait(async () => (await options.repository.listEventViewsV2(room.id)).some((view) => view.view === "full" && view.event.causedByCommandId === fixedCommandId(1)), "player command event was not persisted");
        const matchingViews = (await options.repository.listEventViewsV2(room.id)).filter((view) => view.view === "full" && view.event.causedByCommandId === fixedCommandId(1));
        if (matchingViews.length !== 1 || matchingViews[0]?.view !== "full" || matchingViews[0].event.eventId !== confirmations[0]!.eventId) throw new Error("duplicate native command persisted more than one event");
        await session.submitConfirmed({ type: "character.updated", audience, payload: { character: diagnosticCharacter(room.localSeatId!) } });
        await wait(() => session!.world.checkAuthorizations.has("native-v2-check"), "KP authorized check did not arrive without relay");
        await session.rollDice({ expression: "1d100", reason: "Native direct check", target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, checkRequestId: "native-v2-check" });
        await wait(() => session!.world.artifacts.has("native-large-host") && session!.world.checkAuthorizations.get("native-v2-check")?.resolvedByEventId !== undefined, "offline public artifact or authorized dice did not converge");
      } else {
        await wait(() => transport!.syncAcks.some((ack) => ack.lastSequence >= HISTORY_COUNT + 2), "large V2 sync page ACK not received without relay");
        await session.submitConfirmed(largeArtifact("host", options.runId));
        await wait(() => session!.world.latestCharacters.has("native-v2-character"), "player character update did not arrive without relay");
        await session.submitConfirmed({ type: "check.requested", audience, payload: { requestId: "native-v2-check", characterId: "native-v2-character", characterName: "Native Investigator", skillName: "Listen", proposedTarget: 60, reason: "Native direct check" } });
        await session.submitConfirmed({ type: "check.authorized", audience, payload: { requestId: "native-v2-check", target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "Native diagnostic authorization" } });
        await wait(() => session!.world.artifacts.has("native-large-player") && session!.world.checkAuthorizations.get("native-v2-check")?.resolvedByEventId !== undefined, "player large command or authorized dice did not arrive without relay");
      }
      if (relayConnected || currentPath() !== "direct") throw new Error("relay resumed or direct path changed during offline payload test");
      assertLargeBodies(session, options.runId);
      const matchingCommands = (await options.repository.listEventViewsV2(room.id)).filter((view) => view.view === "full" && view.event.causedByCommandId === fixedCommandId(1));
      if (matchingCommands.length !== 1) throw new Error("offline duplicate command did not converge to exactly one SQLite view");
      if (options.role === "host") {
        const matchingAuthority = (await options.repository.listAuthorityEventsV2(room.id)).filter((event) => event.causedByCommandId === fixedCommandId(1));
        if (matchingAuthority.length !== 1 || !transport.receivedDuplicateCommand()) throw new Error("host did not persist exactly one event for the two real commands");
      }
      details.offlineTransferVerified = true;
      details.duplicateCommandWasIdempotent = options.role === "player" ? true : transport.receivedDuplicateCommand();
      details.largeUnicodePayloads = await Promise.all((["host", "player"] as const).map(async (role) => { const body = session!.world.artifacts.get(`native-large-${role}`)!.body; return { role, utf8Bytes: new TextEncoder().encode(body).byteLength, sha256OfJsonBody: await digest(body) }; }));
      await phase("offline-transfer-ok", { transport: await transport.summary(), rtc: await rtc.snapshot(), largeUnicodePayloads: details.largeUnicodePayloads, viewDigest: await digest(await options.repository.listEventViewsV2(room.id)) });
      await control("relay-restored");
      await wait(() => relayConnected, "native peer did not observe relay restoration");
      await phase("relay-restored-observed");
      await control("restart-player");
      if (options.role === "player") return await finish("ready-for-player-restart");
      await wait(() => !counterpartPresent, "host did not observe actual player process exit");
      await session.submitConfirmed(chat("missed-while-player-stopped"));
      await phase("player-offline-event");
      await wait(() => hasChat(currentViews, "player-process-restarted"), "restarted player did not catch up and confirm");
      await phase("player-restart-observed");
      await control("restart-host");
      return await finish("ready-for-host-restart");
    }

    assertLargeBodies(session, options.runId);
    if (session.world.activeSceneEntityId !== "native-v2-scene") throw new Error("active scene was not restored from SQLite");
    if (options.role === "player") {
      await wait(() => hasChat(currentViews, "missed-while-player-stopped"), "restarted player missed the offline authority event");
      await session.submitConfirmed(chat("player-process-restarted"));
      await phase("player-restart-ok", { seatId: session.localSeat.seatId });
      await control("restart-host");
      await wait(() => !session!.isAuthenticated, "player did not observe actual KP process exit");
      await phase("host-disconnected");
      await wait(() => session!.isAuthenticated && session!.world.entities.get("native-v2-scene")?.revision === 2, "restarted KP did not restore authority and update scene");
      await session.submitConfirmed(chat("player-after-host-restart"));
      await wait(() => hasChat(currentViews, "native-v2-final"), "final KP marker not delivered");
    } else {
      const authority = await options.repository.listAuthorityEventsV2(room.id);
      if (authority.length !== session.lastContiguousSequence) throw new Error("KP authority log did not restore exactly");
      await session.submitConfirmed(sceneProposal(2));
      await phase("host-restart-ok", { authorityEvents: authority.length, seatId: session.localSeat.seatId });
      await wait(() => hasChat(currentViews, "player-after-host-restart"), "player could not act after native KP restart");
      await session.submitConfirmed(chat("native-v2-final"));
    }
    details.nativeProcessRestartVerified = true;
    return await finish("native-v2-complete");
  } catch (error) {
    try { await phase("failed", { message: error instanceof Error ? error.message : String(error), transport: await transport?.summary(), rtc: await rtc.snapshot() }); } catch { /* Preserve the original diagnostic failure if phase persistence also fails. */ }
    throw error;
  } finally { session?.stop(); rtc.restore(); }

  async function finish(name: string): Promise<JsonDetails> {
    await delay(1_500);
    const views = await options.repository.listEventViewsV2(session!.room.id);
    assertContiguous(views);
    const result = { ...details, stage: name, lastSequence: session!.lastContiguousSequence, sqliteEvents: views.length, viewDigest: await digest(views), transport: await transport!.summary(), rtc: await rtc.snapshot(), expectedRelayErrors: observedErrors, durationMs: Math.round(performance.now() - startedAt) };
    await phase(name, result);
    return result;
  }
}

export function historyArtifact(index: number): RoomEventProposalV2 { return artifact(`native-history-${index}`, `History ${index}`, "见🦋".repeat(11_700)); }
function largeArtifact(role: NetworkProcessRole, runId: string): RoomEventProposalV2 { return artifact(`native-large-${role}`, `${role} large Unicode`, `${runId}:` + (role === "host" ? "见🦋" : "蝶🎲").repeat(12_000)); }
function artifact(id: string, title: string, body: string): RoomEventProposalV2 { return { type: "artifact.upserted", audience, payload: { artifact: { schemaVersion: 2, artifactId: id, revision: 1, kind: "handout", title, description: "Native V2 diagnostic", body, attachments: [], audience, locked: false, archived: false, extensions: {} } } }; }
function chat(message: string): RoomEventProposalV2 { return { type: "chat.message", audience, payload: { message, format: "plain" } }; }
function sceneProposal(revision: number): RoomEventProposalV2 { return { type: "entity.upserted", audience, payload: { entity: { schemaVersion: 2, entityId: "native-v2-scene", revision, kind: "scene", name: "Native diagnostic scene", description: revision === 1 ? "Before native process restart" : "After native process restart", artifactIds: [], audience, data: {}, extensions: {} } } }; }
function hasChat(views: readonly RoomEventViewV2[], text: string): boolean { return views.some((view) => view.view === "full" && view.event.type === "chat.message" && view.event.payload.message === text); }
function assertLargeBodies(session: RoomSessionV2, runId: string): void { for (const role of ["host", "player"] as const) { const expected = largeArtifact(role, runId); if (expected.type !== "artifact.upserted" || session.world.artifacts.get(`native-large-${role}`)?.body !== expected.payload.artifact.body) throw new Error(`${role} native Unicode artifact content mismatch`); } }
function assertRoom(room: RoomRecord, options: ProcessRoomSessionV2DiagnosticOptions): void { if (room.protocolVersion !== 2 || room.localRole !== options.role || !room.name.includes(options.runId)) throw new Error("persisted V2 room escaped this diagnostic run"); }
function assertContiguous(views: RoomEventViewV2[]): void { for (const [index, view] of views.entries()) { const sequence = view.view === "full" ? view.event.sequence : view.sequence; if (sequence !== index + 1) throw new Error("native SQLite event views have a gap or duplicate"); } }
function fixedCommandId(index: number): ReturnType<Crypto["randomUUID"]> { return `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`; }
function bytesOf(value: unknown): number { return new TextEncoder().encode(JSON.stringify(value)).byteLength; }
async function digest(value: unknown): Promise<string> { const bytes = new TextEncoder().encode(JSON.stringify(value)); return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join(""); }
async function waitUntil(predicate: () => boolean | Promise<boolean>, errors: string[], message: string): Promise<void> { const deadline = Date.now() + WAIT_MS; while (Date.now() < deadline) { if (errors.length) throw new Error(errors.join("\n")); if (await predicate()) return; await delay(100); } throw new Error(message); }
function delay(ms: number): Promise<void> { return new Promise((resolve) => globalThis.setTimeout(resolve, ms)); }

class ObservedTransport {
  onWireMessage?: RoomTransport["onWireMessage"];
  onPresence?: RoomTransport["onPresence"];
  onPathChange?: RoomTransport["onPathChange"];
  onRelayStateChange?: RoomTransport["onRelayStateChange"];
  onError?: RoomTransport["onError"];
  private held?: RoomWireMessage;
  heldCount = 0;
  maxSyncPageBytes = 0;
  readonly syncAcks: Array<{ lastSequence: number; pageIndex: number }> = [];
  readonly commandConfirmations: Array<{ commandId: string; ok: boolean; eventId?: string; sequence?: number }> = [];
  private readonly pages: Array<Promise<JsonDetails>> = [];
  private readonly commands = new Map<string, number>();
  constructor(private readonly real: RoomTransport, private holdSync: boolean) {}
  async start(): Promise<void> {
    this.real.onWireMessage = (peer, message) => { this.observe(message, "incoming"); this.onWireMessage?.(peer, message); };
    this.real.onPresence = (value) => this.onPresence?.(value);
    this.real.onPathChange = (peer, value) => this.onPathChange?.(peer, value);
    this.real.onRelayStateChange = (value) => this.onRelayStateChange?.(value);
    this.real.onError = (value) => this.onError?.(value);
    await this.real.start();
  }
  stop(): void { this.real.stop(); }
  sendToHost(message: RoomWireMessage): boolean { if (this.holdSync && message.kind === "v2.sync.request") { this.held = message; this.heldCount++; return true; } this.observe(message, "outgoing"); return this.real.sendToHost(message); }
  sendToPeer(peer: string, message: RoomWireMessage): boolean { this.observe(message, "outgoing"); return this.real.sendToPeer(peer, message); }
  releaseLatestSync(): boolean { this.holdSync = false; const held = this.held; this.held = undefined; return held !== undefined && this.real.sendToHost(held); }
  receivedDuplicateCommand(): boolean { return [...this.commands.values()].some((count) => count > 1); }
  private observe(message: RoomWireMessage, direction: string): void {
    if (message.kind === "v2.sync.page") { const bytes = bytesOf(message); this.maxSyncPageBytes = Math.max(this.maxSyncPageBytes, bytes); this.pages.push(digest(message).then((sha256) => ({ direction, bytes, sha256, requestId: message.requestId, pageIndex: message.pageIndex, pageCount: message.pageCount, events: message.views.length }))); }
    if (message.kind === "v2.sync.ack") this.syncAcks.push({ lastSequence: message.lastSequence, pageIndex: message.pageIndex });
    if (message.kind === "v2.command.result") this.commandConfirmations.push({ commandId: message.commandId, ok: message.ok, eventId: message.eventId, sequence: message.sequence });
    if (message.kind === "v2.command" && direction === "incoming") this.commands.set(message.command.commandId, (this.commands.get(message.command.commandId) ?? 0) + 1);
  }
  async summary(): Promise<JsonDetails> { return { heldSyncRequests: this.heldCount, maxSyncPageBytes: this.maxSyncPageBytes, syncPages: await Promise.all(this.pages), syncAcks: this.syncAcks, commandConfirmations: this.commandConfirmations, duplicateCommandObserved: this.receivedDuplicateCommand() }; }
}

/** Captures genuine platform objects without changing their SDP, ICE, send, or receive. */
function observeNativeRtc() {
  const NativeRtc = globalThis.RTCPeerConnection;
  if (typeof NativeRtc !== "function") throw new Error("native diagnostic requires the platform RTCPeerConnection");
  const connections: RTCPeerConnection[] = [];
  const channels: RTCDataChannel[] = [];
  globalThis.RTCPeerConnection = new Proxy(NativeRtc, { construct(target, args) {
    const connection = Reflect.construct(target, args) as RTCPeerConnection;
    connections.push(connection);
    const createChannel = connection.createDataChannel.bind(connection);
    connection.createDataChannel = (...channelArgs: Parameters<RTCPeerConnection["createDataChannel"]>) => { const channel = createChannel(...channelArgs); channels.push(channel); return channel; };
    connection.addEventListener("datachannel", (event) => channels.push(event.channel));
    return connection;
  } });
  return {
    openEventChannels: () => channels.filter((channel) => channel.label === "coc-room-events" && channel.readyState === "open").length,
    snapshot: async () => ({ platform: "native RTCPeerConnection", connections: await Promise.all(connections.map(async (connection) => {
      const stats: JsonDetails[] = [];
      try { (await connection.getStats()).forEach((entry) => { if (entry.type === "data-channel" || (entry.type === "candidate-pair" && entry.nominated)) { const row: JsonDetails = {}; for (const key of ["type", "state", "label", "messagesSent", "messagesReceived", "bytesSent", "bytesReceived", "nominated"]) if (key in entry) row[key] = entry[key]; stats.push(row); } }); } catch { /* Closed connections may no longer supply stats. */ }
      return { connectionState: connection.connectionState, iceConnectionState: connection.iceConnectionState, stats };
    })), channels: channels.map((channel) => ({ label: channel.label, readyState: channel.readyState, ordered: channel.ordered, bufferedAmount: channel.bufferedAmount })) }),
    restore: () => { globalThis.RTCPeerConnection = NativeRtc; },
  };
}

function diagnosticCharacter(ownerPeerId: string): Coc7Character {
  return { schemaVersion: 1, id: "native-v2-character", ownerPeerId, name: "Native Investigator", playerName: "Native player", occupation: "Reporter", age: 29, residence: "Tokyo", birthplace: "Tokyo", characteristics: { str: 45, con: 55, siz: 50, dex: 60, app: 55, int: 70, pow: 60, edu: 65, luck: 50 }, derived: { hitPoints: 10, maxHitPoints: 10, magicPoints: 12, maxMagicPoints: 12, sanity: 60, maxSanity: 99, movementRate: 8, build: 0, damageBonus: "0" }, skills: [{ id: "native-listen", name: "Listen", baseValue: 20, value: 60, checked: false }], status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false }, inventory: [], background: { personalDescription: "", ideologyAndBeliefs: "", significantPeople: "", meaningfulLocations: "", treasuredPossessions: "", traits: "", injuriesAndScars: "", phobiasAndManias: "", arcaneTomesSpellsAndArtifacts: "", encountersWithStrangeEntities: "" }, notes: "", updatedAt: "2026-11-07T00:00:00.000Z", extensions: {} };
}
