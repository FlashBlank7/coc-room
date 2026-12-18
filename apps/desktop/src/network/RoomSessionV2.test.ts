import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ROOM_STAGE_V231_CAPABILITY, stagePresentationV2, ROOM_SLICE1_CAPABILITY, extractModuleV2Blueprint, buildSessionZeroExtension,
  exportEventsV2ToHtml, exportEventsV2ToMarkdown,
} from "@coc-room/protocol";
import type { ActivityAction, Coc7Character, ParticipantV1, RelayIngress, RoomEventV2, RoomEventViewV2, SeatV2, ModulePackageV1 } from "@coc-room/protocol";
import { CHARGEN_PREVIEW_CAPABILITY, CHARGEN_PREVIEW_TTL_MS, LEGACY_CHARGEN_VIEW_EXTENSION, asModulePackageV1View, modulePackageV2Schema, chargenPreviewMessageSchema, encodeLegacyChargenViewV2, normalizeLegacyChargenViewV2, peerMessageSchema, relayClientEnvelopeSchema, roomEventV2Schema, roomEventViewV2Schema, rollDice, seatV2Schema, writeChargenExtension, readChargenExtension, createRoomCommandV2, projectRoomViewsForSeatV2, assertSharedTableCanOpenV2, investigationRevealAudience } from "@coc-room/protocol";
import { MemoryRepository, type RoomRecord } from "../data/repository";
import { miniModule } from "../test/scenarios/mini-investigation";
import { publishedCards } from "../components/room/v2/human-keeper/sandbox-decks";
import { computeSeatProof, saveLocalSeatSecret, verifySeatProof } from "../lib/seat-credentials";
import * as seatCredentials from "../lib/seat-credentials";
import { RoomCommandRejectedError, RoomSessionV2, paginateRoomEventViewsV2 } from "./RoomSessionV2";
import type { ConnectionPath, RoomWireMessage } from "./RoomTransport";

class MemoryTransportHub {
  readonly messages: Array<{ from: string; to: string; message: RoomWireMessage }> = [];
  dropOnce?: (from: string, to: string, message: RoomWireMessage) => boolean;
  mapMessage?: (from: string, to: string, message: RoomWireMessage) => RoomWireMessage;
  private readonly transports = new Map<string, MemoryTransportV2>();

  create(participant: ParticipantV1, hostPeerId: string): MemoryTransportV2 {
    const transport = new MemoryTransportV2(this, participant, hostPeerId);
    this.transports.set(participant.peerId, transport);
    return transport;
  }

  presence(): void {
    const online = [...this.transports.values()].filter((transport) => transport.started);
    const participants = online.map(({ participant }) => ({ ...participant, status: "online" as const }));
    for (const transport of online) transport.onPresence?.(participants);
  }

  deliver(from: string, to: string, message: RoomWireMessage): boolean {
    const target = this.transports.get(to);
    if (!target?.started) return false;
    message = this.mapMessage?.(from, to, message) ?? message;
    this.messages.push({ from, to, message: structuredClone(message) });
    if (this.dropOnce?.(from, to, message)) {
      this.dropOnce = undefined;
      return true;
    }
    target.onWireMessage?.(from, structuredClone(message));
    return true;
  }
}

class MemoryTransportV2 {
  onWireMessage?: (fromPeerId: string, message: RoomWireMessage) => void;
  onPresence?: (participants: ParticipantV1[]) => void;
  onPathChange?: (peerId: string, path: ConnectionPath) => void;
  onRelayStateChange?: (connected: boolean, ingress?: RelayIngress) => void;
  onError?: (message: string) => void;
  started = false;
  fallBackFromDirect = vi.fn((peerId: string) => this.onPathChange?.(peerId, "relay"));

  constructor(
    private readonly hub: MemoryTransportHub,
    readonly participant: ParticipantV1,
    private readonly hostPeerId: string,
  ) {}

  async start(): Promise<void> {
    this.started = true;
    this.onRelayStateChange?.(true);
    this.hub.presence();
  }

  stop(): void {
    this.started = false;
    this.onRelayStateChange?.(false);
    this.onPresence?.([this.participant]);
    this.hub.presence();
  }

  sendToHost(message: RoomWireMessage): boolean {
    return this.hub.deliver(this.participant.peerId, this.hostPeerId, message);
  }

  sendToPeer(peerId: string, message: RoomWireMessage): boolean {
    return this.hub.deliver(this.participant.peerId, peerId, message);
  }
}

describe("RoomSessionV2", () => {
  it("mounts during creation before role selection and leaves the module unmounted after restart", async () => {
    const hub = new MemoryTransportHub();
    const room = roomRecord("creator-peer", "host", "creator-seat");
    const repository = new MemoryRepository();
    const host = new RoomSessionV2({ room, repository, displayName: "Creator", transport: hub.create(participant(room, "Creator"), room.hostPeerId) });
    const selection = { moduleId: "chosen", revision: 3, title: "旧宅" };
    await repository.saveModule({
      package: {
        schemaVersion: 1, moduleId: selection.moduleId, revision: selection.revision,
        metadata: { title: selection.title, authors: [], language: "zh", summary: "", createdAt: room.createdAt, updatedAt: room.createdAt },
        overview: "主持资料", sourceDocuments: [], chapters: [], scenes: [], locations: [], npcs: [], clues: [], handouts: [],
        suggestedChecks: [], keeperNotes: [], relations: [], extensions: {},
      },
      sourceText: "私密原文",
    });
    try {
      await host.start();
      await host.initializeSharedTable();
      await host.switchModule(selection);
      expect(host.world.activeModule).toEqual(selection);
      expect(host.gameRole).toBe("unassigned");
      await expect(host.getKeeperModule()).rejects.toThrow(/只有 KP/);
      await host.switchModule(null);
      host.stop();
      await host.start();
      await host.initializeSharedTable();
      expect(host.world.activeModule).toBeUndefined();
      expect((await repository.listAuthorityEventsV2(room.id)).filter(event => event.type === "module.switched")).toHaveLength(1);
    } finally { host.stop(); }
  });

  it("persists chair reservations, seats the invitee after unrelated joins and frees revoked chairs", async () => {
    const hub = new MemoryTransportHub();
    const room = roomRecord("reserve-host-peer", "host", "reserve-host-seat");
    const repository = new MemoryRepository();
    const host = new RoomSessionV2({ room, repository, displayName: "Host", transport: hub.create(participant(room, "Host"), room.hostPeerId) });
    const guests: RoomSessionV2[] = [];
    const join = async (invite: Awaited<ReturnType<RoomSessionV2["issueSeatInvitation"]>>, peerId: string) => {
      const guestRoom = playerRoom(invite, peerId);
      const guest = new RoomSessionV2({ room: guestRoom, repository: new MemoryRepository(), displayName: peerId,
        transport: hub.create(participant(guestRoom, peerId), room.hostPeerId), seatSecret: invite.seatSecret });
      guests.push(guest);
      await guest.start({ waitForAuthentication: true });
      return guest;
    };
    try {
      await host.start();
      const legacyChair = await host.createEmptyTableSeat("legacy reserved");
      const legacyInvite = await host.issueSeatInvitation("Legacy guest", { reservedTableSeatId: legacyChair });
      await join(legacyInvite, "legacy-reserved-player");
      expect(host.authorityWorld.tableSeats.get(legacyChair)?.occupantSeatId).toBe(legacyInvite.seatId);
      guests[0]!.stop();
      await host.initializeSharedTable();
      const chair = await host.createEmptyTableSeat("reserved");
      const removed = await host.createEmptyTableSeat("later removed");
      const invite = await host.issueSeatInvitation("Friend", { reservedTableSeatId: chair });
      const unused = await host.issueSeatInvitation("Pending", { reservedTableSeatId: removed });
      await expect(host.issueSeatInvitation("Duplicate", { reservedTableSeatId: chair })).rejects.toThrow();
      host.stop();
      await host.start();
      expect(host.getSeatInvitationForTableSeat(chair)?.seat.seatId).toBe(invite.seatId);
      await host.removeTableSeat(removed);
      expect(host.getSeatInvitationForTableSeat(removed)).toBeUndefined();
      expect((await repository.listSeatsV2(room.id)).find(record => record.seat.seatId === unused.seatId)?.disabled).toBe(true);
      await join(await host.issueSeatInvitation("Other"), "other-player");
      expect(host.authorityWorld.tableSeats.get(chair)?.occupantSeatId).toBeUndefined();
      const guest = await join(invite, "reserved-player");
      expect(host.authorityWorld.tableSeats.get(chair)?.occupantSeatId).toBe(invite.seatId);
      await guest.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "hello", format: "plain" } });
      await expect(host.removeTableSeat(chair)).rejects.toThrow();
      await host.disableSeat(invite.seatId);
      expect(host.authorityWorld.removedTableSeatIds.has(chair)).toBe(true);
      expect(host.authorityWorld.members.has(invite.seatId)).toBe(false);
      await host.selectGameRole("keeper");
      await host.switchModule({ moduleId: "scenario", revision: 1, title: "Scenario" });
      await host.switchModule(null);
      expect(host.authorityWorld.activeModule).toBeUndefined();
      expect((await repository.listAuthorityEventsV2(room.id)).some(event => event.type === "chat.message" && event.payload.message === "hello")).toBe(true);
    } finally { for (const guest of guests) guest.stop(); host.stop(); }
  });

  it("serializes concurrent invitations at eight active credentials and frees capacity on revoke", async () => {
    const hub = new MemoryTransportHub();
    const room = roomRecord("capacity-peer", "host", "capacity-host");
    const host = new RoomSessionV2({ room, displayName: "Host", repository: new MemoryRepository(), transport: hub.create(participant(room, "Host"), room.hostPeerId) });
    try {
      await host.start();
      const batch = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => host.issueSeatInvitation("Player" + i, "capacity-" + i)));
      expect(batch.filter(item => item.status === "fulfilled")).toHaveLength(7);
      expect(batch[7]?.status).toBe("rejected");
      await host.disableSeat("capacity-0");
      await expect(host.issueSeatInvitation("Replacement")).resolves.toHaveProperty("seatId");
      await expect(host.rotateSeatInvitation("capacity-0")).rejects.toThrow(/8/);
    } finally { host.stop(); }
  });

  it("admits a replacement friend after kicking a human with a pending check from a full eight-chair table", async () => {
    const hub = new MemoryTransportHub();
    const room = roomRecord("full-table-host", "host", "full-table-creator");
    const host = new RoomSessionV2({ room, displayName: "Host", repository: new MemoryRepository(),
      transport: hub.create(participant(room, "Host"), room.hostPeerId) });
    const guests: RoomSessionV2[] = [];
    const join = async (name: string) => {
      const invite = await host.issueSeatInvitation(name);
      const joined = playerRoom(invite, name);
      const guest = new RoomSessionV2({ room: joined, displayName: name, repository: new MemoryRepository(),
        transport: hub.create(participant(joined, name), room.hostPeerId), seatSecret: invite.seatSecret });
      guests.push(guest);
      await guest.start({ waitForAuthentication: true });
      return invite.seatId;
    };
    try {
      await host.start();
      await host.initializeSharedTable();
      const kicked = await join("departing-friend");
      for (let index = 0; index < 6; index++) await join(`friend-${index}`);
      expect(host.authorityWorld.tableSeats.size).toBe(8);
      const departing = guests[0]!;
      await departing.selectGameRole("investigator");
      const chair = [...host.authorityWorld.tableSeats.values()].find(seat => seat.occupantSeatId === kicked)!;
      const character = scenarioCharacter(kicked);
      await departing.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" },
        payload: { tableSeatId: chair.tableSeatId, character } });
      const requestId = "pending-at-kick";
      await departing.submitConfirmed({ type: "check.requested", audience: { kind: "room" },
        payload: { requestId, characterId: character.id, characterName: character.name, skillName: "侦查", reason: "调查现场" } });
      expect(host.authorityWorld.checkRequests.has(requestId)).toBe(true);
      await host.disableSeat(kicked);
      expect(host.authorityWorld.tableSeats.size).toBe(7);
      expect(host.authorityWorld.members.has(kicked)).toBe(false);
      expect(host.authorityWorld.checkClosures.get(requestId)?.outcome).toBe("cancelled");
      await eventually(() => guests[1]!.world.checkClosures.get(requestId)?.outcome === "cancelled");
      const replacement = await join("replacement-friend");
      const occupants = [...host.authorityWorld.tableSeats.values()].map(chair => chair.occupantSeatId);
      expect(occupants).toHaveLength(8);
      expect(occupants).toContain(replacement);
      expect(occupants).not.toContain(kicked);
    } finally { for (const guest of guests) guest.stop(); host.stop(); }
  });

  it("publishes only the exact host revision's era and intro, even when absent or blank", async () => {
    const fixture = await chargenFixture();
    const { host, alice, bob, repository } = fixture;
    try {
      await alice.selectGameRole("keeper");
      const { moduleId, metadata } = miniModule;
      const remote = { moduleId, title: "Remote copy", era: "Remote era", publicIntro: "Remote intro" };
      for (const [index, fields] of [{}, { era: "", publicIntro: "" }].entries()) {
        const revision = index + 1;
        await repository.saveModule({ package: { ...miniModule, revision, extensions: fields }, sourceText: "" });
        await alice.switchModule({ ...remote, revision });
        await eventually(() => bob.world.activeModule?.revision === revision);
        const expected = { moduleId, revision, title: metadata.title, ...fields };
        expect(host.authorityWorld.activeModule).toStrictEqual(expected);
        expect(bob.world.activeModule).toStrictEqual(expected);
      }
      const missingRevision = { ...remote, revision: 3 };
      await alice.switchModule(missingRevision);
      expect(host.authorityWorld.activeModule).toStrictEqual(missingRevision);
    } finally { fixture.stop(); }
  });

  it("retries the identical direct command on relay and catches up a silently lost committed event", async () => {
    const hub = new MemoryTransportHub();
    const room = roomRecord("failover-host", "host", "host-seat-failover");
    const repository = new MemoryRepository();
    const host = new RoomSessionV2({ room, displayName: "Host", repository, transport: hub.create(participant(room, "Host"), room.hostPeerId) });
    await host.start();
    const invite = await host.issueSeatInvitation("Guest");
    const guestRoom = playerRoom(invite, "failover-player");
    const transport = hub.create(participant(guestRoom, "Guest"), room.hostPeerId);
    const guest = new RoomSessionV2({ room: guestRoom, displayName: "Guest", repository: new MemoryRepository(),
      seatSecret: invite.seatSecret, transport, directCommandFailoverMs: 20 });
    try {
      await guest.start({ waitForAuthentication: true });
      await eventually(() => hub.messages.some(item => item.message.kind === "v2.sync.ack"));
      transport.onPathChange?.(room.hostPeerId, "direct");
      // Lose both host replies on direct even though the original dice command committed.
      hub.mapMessage = (from, to, message) => {
        if (from === room.hostPeerId && to === guestRoom.localPeerId && !transport.fallBackFromDirect.mock.calls.length
          && (message.kind === "v2.event" || message.kind === "v2.command.result")) hub.dropOnce = () => true;
        return message;
      };
      const commandId = await guest.rollDiceConfirmed({ expression: "1d6", reason: "witness", bonusDice: 0, penaltyDice: 0 });
      await eventually(() => guest.lastContiguousSequence === host.lastContiguousSequence);
      const commands = hub.messages.filter(item => item.message.kind === "v2.command" && item.message.command.commandId === commandId);
      expect(commands).toHaveLength(2);
      expect(commands[0]!.message).toStrictEqual(commands[1]!.message);
      expect(transport.fallBackFromDirect).toHaveBeenCalledTimes(1);
      expect((await repository.listAuthorityEventsV2(room.id)).filter(event => event.causedByCommandId === commandId)).toHaveLength(1);
      expect(guest.projectForSeat(guest.localSeat.seatId).views.some(view => view.view === "full" && view.event.causedByCommandId === commandId)).toBe(true);
      transport.onPathChange?.(room.hostPeerId, "direct");
      await guest.rollDiceConfirmed({ expression: "1d6", reason: "healthy", bonusDice: 0, penaltyDice: 0 });
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(transport.fallBackFromDirect).toHaveBeenCalledTimes(1);
    } finally { guest.stop(); host.stop(); }
  });

  it("reports every unauthenticated or stopped command entry as definitively unsent", async () => {
    const hub = new MemoryTransportHub();
    const room = roomRecord("unauth-command-peer", "player", "unauth-command-seat");
    const transport = hub.create(participant(room, "Guest"), room.hostPeerId);
    const guest = new RoomSessionV2({ room, displayName: "Guest", repository: new MemoryRepository(), transport });
    const proposal = { type: "chat.message" as const, audience: { kind: "room" as const }, payload: { message: "unsent", format: "plain" as const } };
    const commands = [
      (id: ReturnType<Crypto["randomUUID"]>) => guest.submit(proposal, id),
      (id: ReturnType<Crypto["randomUUID"]>) => guest.submitConfirmed(proposal, id),
      (id: ReturnType<Crypto["randomUUID"]>) => guest.rollDice({ expression: "1d6", reason: "unsent", bonusDice: 0, penaltyDice: 0 }, { kind: "room" }, id),
      (id: ReturnType<Crypto["randomUUID"]>) => guest.rollDiceConfirmed({ expression: "1d6", reason: "unsent", bonusDice: 0, penaltyDice: 0 }, { kind: "room" }, id),
    ];
    await guest.start();
    transport.onWireMessage?.(room.hostPeerId, { kind: "v2.auth.result", protocolVersion: 2, ok: false, message: "Invalid invitation" });
    const send = vi.spyOn(transport, "sendToHost");
    for (const state of ["unauthenticated", "stopped"]) {
      if (state === "stopped") guest.stop();
      for (const command of commands) {
        const id = crypto.randomUUID();
        await expect(command(id)).rejects.toMatchObject({ kind: "offline", committedUnknown: false, commandId: id });
      }
    }
    expect(send).not.toHaveBeenCalled();
    guest.stop();
  });

  it.each(["room", "credential"] as const)("preserves a saved guest room when its authenticated replacement %s write fails", async failure => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord(`host-persistence-${failure}`, "host", `host-seat-persistence-${failure}`);
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository: new MemoryRepository(), transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId) });
    await host.start();
    const invite = await host.issueSeatInvitation("Guest", `guest-seat-persistence-${failure}`);
    const candidate = playerRoom(invite, `guest-persistence-${failure}`);
    const prior = { ...candidate, name: "Saved guest", localPeerId: "saved-guest-peer" };
    const repository = new MemoryRepository();
    await repository.saveRoom(prior);
    await saveLocalSeatSecret(prior.id, invite.seatId, "former-guest-secret");
    const formerProof = await computeSeatProof(prior.id, invite.seatId, "nonce");
    const saveRoom = vi.spyOn(repository, "saveRoom");
    const saveCredential = vi.spyOn(seatCredentials, "saveLocalSeatSecret");
    const saveView = vi.spyOn(repository, "saveEventViewV2");
    if (failure === "room") saveRoom.mockRejectedValueOnce(new Error("injected room write failure"));
    else saveCredential.mockRejectedValueOnce(new Error("injected credential write failure"));
    const guest = new RoomSessionV2({ room: candidate, displayName: "Guest", repository, seatSecret: invite.seatSecret, transport: hub.create(participant(candidate, "Guest"), hostRoom.hostPeerId) });
    try {
      await expect(guest.start({ waitForAuthentication: true })).rejects.toThrow(/认证失败/);
      expect(hub.messages.some(row => row.to === candidate.localPeerId && row.message.kind === "v2.auth.result" && row.message.ok)).toBe(true);
      expect(guest.isAuthenticated).toBe(false);
      expect(await repository.listRooms()).toEqual([prior]);
      expect(await computeSeatProof(prior.id, invite.seatId, "nonce")).toBe(formerProof);
      expect(saveView).not.toHaveBeenCalled();
      if (failure === "room") expect(saveCredential).not.toHaveBeenCalled();
      else expect(saveRoom.mock.calls.map(([room]) => room)).toEqual([candidate, prior]);
    } finally { guest.stop(); host.stop(); saveCredential.mockRestore(); }
  });

  it.each([
    ["same-seat", "failure"], ["same-seat", "stop"], ["same-seat", "write-failure"],
    ["different-seat", "failure"], ["different-seat", "stop"], ["different-seat", "write-failure"],
    ["new-room", "failure"], ["new-room", "stop"], ["new-room", "write-failure"],
  ] as const)("rolls back a delayed %s room write on %s before touching credentials", async (storage, interruption) => {
    const hub = new MemoryTransportHub();
    const candidate = roomRecord(`delayed-${storage}-${interruption}`, "player", `seat-${storage}-${interruption}`);
    const prior = storage === "new-room" ? undefined : {
      ...candidate, name: "Saved room", localPeerId: "saved-peer", lastSeq: 12,
      createdAt: "2025-01-01T00:00:00.000Z",
      localSeatId: storage === "same-seat" ? candidate.localSeatId : `old-${candidate.localSeatId}`,
    };
    const repository = new MemoryRepository();
    if (prior) {
      await repository.saveRoom(prior);
      await saveLocalSeatSecret(prior.id, prior.localSeatId!, "former-secret");
    }
    const previousProof = prior ? await computeSeatProof(prior.id, prior.localSeatId!, "nonce") : undefined;
    let releaseWrite!: () => void;
    const blocked = new Promise<void>(resolve => { releaseWrite = resolve; });
    let rollbackComplete = false;
    const write = repository.saveRoom.bind(repository);
    const remove = repository.deleteRoom.bind(repository);
    const saveRoom = vi.spyOn(repository, "saveRoom").mockImplementation(async room => {
      await write(room);
      rollbackComplete = true;
    }).mockImplementationOnce(async room => {
      await blocked;
      await write(room);
      if (interruption === "write-failure") throw new Error("write applied before rejection");
    });
    const deleteRoom = vi.spyOn(repository, "deleteRoom").mockImplementation(async id => {
      await remove(id);
      rollbackComplete = true;
    });
    const saveCredential = vi.spyOn(seatCredentials, "saveLocalSeatSecret");
    const saveView = vi.spyOn(repository, "saveEventViewV2");
    const transport = hub.create(participant(candidate, "Guest"), candidate.hostPeerId);
    const guest = new RoomSessionV2({ room: candidate, displayName: "Guest", repository, seatSecret: "candidate-secret", transport });
    try {
      await guest.start();
      transport.onWireMessage?.(candidate.hostPeerId, {
        kind: "v2.auth.result", protocolVersion: 2, ok: true, seat: guest.localSeat,
      });
      await eventually(() => saveRoom.mock.calls.length === 1);
      // Neither mutation may change the write snapshot or its rollback target.
      candidate.name = "Changed while saving";
      if (prior) (await repository.listRooms())[0]!.name = "Changed after snapshot";
      if (interruption === "failure") transport.onWireMessage?.(candidate.hostPeerId, {
        kind: "v2.auth.result", protocolVersion: 2, ok: false, message: "revoked during save",
      });
      if (interruption === "stop") guest.stop();
      releaseWrite();
      await eventually(() => rollbackComplete);
      expect(guest.isAuthenticated).toBe(false);
      expect(await repository.listRooms()).toEqual(prior ? [prior] : []);
      expect(saveRoom.mock.calls[0]![0]).toMatchObject({ name: "V2 integration", lastSeq: prior?.lastSeq ?? 0 });
      expect(saveCredential).not.toHaveBeenCalled();
      expect(saveView).not.toHaveBeenCalled();
      expect(hub.messages.some(row => row.message.kind === "v2.sync.request")).toBe(false);
      expect(deleteRoom).toHaveBeenCalledTimes(prior ? 0 : 1);
      if (prior) expect(await computeSeatProof(prior.id, prior.localSeatId!, "nonce")).toBe(previousProof);
      if (storage !== "same-seat") await expect(computeSeatProof(candidate.id, candidate.localSeatId!, "nonce")).rejects.toThrow("没有该席位凭据");
    } finally { releaseWrite(); guest.stop(); saveCredential.mockRestore(); }
  });

  it("serializes a stopped guest's pending replacement before a newer join persists", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-persistence-generation", "host", "host-seat-persistence-generation");
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository: new MemoryRepository(), transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId) });
    await host.start();
    const invite = await host.issueSeatInvitation("Guest", "guest-seat-persistence-generation");
    const firstRoom = playerRoom(invite, "guest-persistence-old");
    const secondRoom = { ...firstRoom, localPeerId: "guest-persistence-new" };
    const prior = { ...firstRoom, localPeerId: "saved-guest", name: "Saved guest" };
    const repository = new MemoryRepository();
    await repository.saveRoom(prior);
    await saveLocalSeatSecret(prior.id, invite.seatId, "former-guest-secret");
    let releaseWrite!: () => void;
    const blocked = new Promise<void>(resolve => { releaseWrite = resolve; });
    const write = repository.saveRoom.bind(repository);
    const saveRoom = vi.spyOn(repository, "saveRoom").mockImplementationOnce(async room => { await blocked; await write(room); });
    const first = new RoomSessionV2({ room: firstRoom, displayName: "Guest", repository, seatSecret: invite.seatSecret, transport: hub.create(participant(firstRoom, "Guest"), hostRoom.hostPeerId) });
    const second = new RoomSessionV2({ room: secondRoom, displayName: "Guest", repository, seatSecret: invite.seatSecret, transport: hub.create(participant(secondRoom, "Guest"), hostRoom.hostPeerId) });
    try {
      await first.start();
      await eventually(() => saveRoom.mock.calls.length === 1);
      first.stop();
      const joined = second.start({ waitForAuthentication: true });
      await eventually(() => hub.messages.some(row => row.to === secondRoom.localPeerId && row.message.kind === "v2.auth.result" && row.message.ok));
      expect(saveRoom).toHaveBeenCalledTimes(1);
      releaseWrite();
      await joined;
      expect(await repository.listRooms()).toEqual([secondRoom]);
      expect(saveRoom.mock.calls.map(([room]) => room)).toEqual([firstRoom, prior, secondRoom]);
      expect(await verifySeatProof(prior.id, invite.seatId, "nonce", await computeSeatProof(prior.id, invite.seatId, "nonce"))).toBe(true);
      expect(first.isAuthenticated).toBe(false);
      expect(second.isAuthenticated).toBe(true);
    } finally { releaseWrite(); first.stop(); second.stop(); host.stop(); }
  });

  it("serializes a failed guest's delayed credential rejection before its next authentication attempt", async () => {
    const hub = new MemoryTransportHub();
    const candidate = roomRecord("vault-delay-peer", "player", "vault-delay-seat");
    const prior = { ...candidate, name: "Saved guest", localPeerId: "saved-peer" };
    const repository = new MemoryRepository();
    await repository.saveRoom(prior);
    await saveLocalSeatSecret(prior.id, prior.localSeatId!, "prior-secret");
    let rejectWrite!: () => void;
    const blocked = new Promise<void>(resolve => { rejectWrite = resolve; });
    const saveCredential = vi.spyOn(seatCredentials, "saveLocalSeatSecret").mockImplementationOnce(async () => {
      await blocked;
      throw new Error("delayed credential rejection");
    });
    const saveRoom = vi.spyOn(repository, "saveRoom");
    const transport = hub.create(participant(candidate, "Guest"), candidate.hostPeerId);
    const guest = new RoomSessionV2({ room: candidate, displayName: "Guest", repository, seatSecret: "candidate-secret", transport });
    const success = { kind: "v2.auth.result" as const, protocolVersion: 2 as const, ok: true, seat: guest.localSeat };
    try {
      await guest.start();
      transport.onWireMessage?.(candidate.hostPeerId, success);
      await eventually(() => saveCredential.mock.calls.length === 1);
      transport.onWireMessage?.(candidate.hostPeerId, { kind: "v2.auth.result", protocolVersion: 2, ok: false });
      transport.onWireMessage?.(candidate.hostPeerId, { kind: "v2.auth.challenge", protocolVersion: 2, seatId: guest.localSeat.seatId, nonce: "n".repeat(32) });
      transport.onWireMessage?.(candidate.hostPeerId, success);
      expect(saveRoom).toHaveBeenCalledTimes(1);
      expect(saveCredential).toHaveBeenCalledTimes(1);
      rejectWrite();
      await guest.waitForAuthentication();
      expect(saveRoom.mock.calls.map(([room]) => room)).toEqual([candidate, prior, candidate]);
      expect(saveCredential).toHaveBeenCalledTimes(2);
      expect(await repository.listRooms()).toEqual([candidate]);
      expect(guest.isAuthenticated).toBe(true);
    } finally { rejectWrite(); guest.stop(); saveCredential.mockRestore(); }
  });

  it("keeps an independently edited room when a pending authentication write is revoked", async () => {
    const hub = new MemoryTransportHub();
    const candidate = roomRecord("independent-edit-peer", "player", "independent-edit-seat");
    const prior = { ...candidate, name: "Saved guest", localPeerId: "saved-peer", lastSeq: 5 };
    candidate.lastSeq = 100;
    candidate.seatCredentialVersion = undefined;
    const repository = new MemoryRepository();
    await repository.saveRoom(prior);
    let releaseWrite!: () => void;
    const blocked = new Promise<void>(resolve => { releaseWrite = resolve; });
    const write = repository.saveRoom.bind(repository);
    const saveRoom = vi.spyOn(repository, "saveRoom").mockImplementationOnce(async room => {
      await write(room);
      await blocked;
    });
    const saveCredential = vi.spyOn(seatCredentials, "saveLocalSeatSecret");
    const transport = hub.create(participant(candidate, "Guest"), candidate.hostPeerId);
    const guest = new RoomSessionV2({ room: candidate, displayName: "Guest", repository, seatSecret: "candidate-secret", transport });
    let checkedRollback = false;
    const listRooms = repository.listRooms.bind(repository);
    try {
      await guest.start();
      transport.onWireMessage?.(candidate.hostPeerId, { kind: "v2.auth.result", protocolVersion: 2, ok: true, seat: guest.localSeat });
      await eventually(() => saveRoom.mock.calls.length === 1);
      expect(saveRoom.mock.calls[0]![0]).toMatchObject({ lastSeq: 5, seatCredentialVersion: 1 });
      const independent = { ...saveRoom.mock.calls[0]![0], name: "Independently edited" };
      await write(independent);
      transport.onWireMessage?.(candidate.hostPeerId, { kind: "v2.auth.result", protocolVersion: 2, ok: false });
      const read = vi.spyOn(repository, "listRooms").mockImplementation(async () => {
        const rows = await listRooms();
        checkedRollback = true;
        return rows;
      });
      releaseWrite();
      await eventually(() => checkedRollback);
      expect(await repository.listRooms()).toEqual([independent]);
      expect(saveRoom).toHaveBeenCalledTimes(1);
      expect(saveCredential).not.toHaveBeenCalled();
      read.mockRestore();
    } finally { releaseWrite(); guest.stop(); saveCredential.mockRestore(); }
  });

  it("stages an invitation until proof succeeds, preserving failed-join storage and the prior credential", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-staged", "host", "seat-host-staged");
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository: new MemoryRepository(), transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId) });
    await host.start();
    const invite = await host.issueSeatInvitation("Guest", "seat-staged-guest");
    const guestRoom = playerRoom(invite, "guest-staged");
    await saveLocalSeatSecret(guestRoom.id, invite.seatId, "previous-vault-secret");
    const oldProof = await computeSeatProof(guestRoom.id, invite.seatId, "nonce");
    const repository = new MemoryRepository();
    const oldRoom = { ...guestRoom, name: "Previously saved", localPeerId: "old-peer" };
    await repository.saveRoom(oldRoom);
    const saveRoom = vi.spyOn(repository, "saveRoom");
    const saveView = vi.spyOn(repository, "saveEventViewV2");
    const bad = new RoomSessionV2({ room: guestRoom, displayName: "Guest", repository, seatSecret: "invalid-candidate", transport: hub.create(participant(guestRoom, "Guest"), hostRoom.hostPeerId) });
    try {
      await expect(bad.start({ waitForAuthentication: true })).rejects.toThrow(/认证失败/);
      expect(saveRoom).not.toHaveBeenCalled();
      expect(saveView).not.toHaveBeenCalled();
      expect(await repository.listRooms()).toEqual([oldRoom]);
      expect(await computeSeatProof(guestRoom.id, invite.seatId, "nonce")).toBe(oldProof);
    } finally { bad.stop(); }
    const freshRoom = { ...guestRoom, localPeerId: "guest-staged-fresh" };
    const transport = hub.create(participant(freshRoom, "Guest"), hostRoom.hostPeerId);
    const good = new RoomSessionV2({ room: freshRoom, displayName: "Guest", repository, seatSecret: invite.seatSecret, transport });
    hub.dropOnce = (_from, _to, message) => message.kind === "v2.auth.result";
    try {
      await good.start();
      await eventually(() => hub.messages.some(row => row.to === freshRoom.localPeerId && row.message.kind === "v2.auth.result"));
      expect(saveRoom).not.toHaveBeenCalled();
      expect(saveView).not.toHaveBeenCalled();
      const success = hub.messages.find(row => row.to === freshRoom.localPeerId && row.message.kind === "v2.auth.result")!.message;
      transport.onWireMessage?.(hostRoom.hostPeerId, success);
      await good.waitForAuthentication();
      expect(await repository.listRooms()).toEqual([freshRoom]);
      const proof = await computeSeatProof(guestRoom.id, invite.seatId, "nonce");
      expect(proof).not.toBe(oldProof);
      expect(await verifySeatProof(guestRoom.id, invite.seatId, "nonce", proof)).toBe(true);
    } finally { good.stop(); host.stop(); }
  });

  it("never overwrites a locally stored host room after a guest proof", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-guarded", "host", "seat-host-guarded");
    const repository = new MemoryRepository();
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository, transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId) });
    await host.start();
    const invite = await host.issueSeatInvitation("Guest", "seat-guarded-guest");
    const guestRoom = playerRoom(invite, "guest-guarded");
    const guest = new RoomSessionV2({ room: guestRoom, displayName: "Guest", repository, seatSecret: invite.seatSecret, transport: hub.create(participant(guestRoom, "Guest"), hostRoom.hostPeerId) });
    try {
      await expect(guest.start({ waitForAuthentication: true })).rejects.toThrow(/认证失败/);
      expect(await repository.listRooms()).toEqual([hostRoom]);
    } finally { guest.stop(); host.stop(); }
  });

  it("routes cancel to the host with the authenticated seat and rejects unauthenticated or claimed identities", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-cancel", "host", "seat-host-cancel");
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository: new MemoryRepository(), transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId) });
    await host.start();
    const invite = await host.issueSeatInvitation("Guest", "seat-cancel-guest");
    const guestRoom = playerRoom(invite, "guest-cancel");
    const guest = new RoomSessionV2({ room: guestRoom, displayName: "Guest", repository: new MemoryRepository(), seatSecret: invite.seatSecret, transport: hub.create(participant(guestRoom, "Guest"), hostRoom.hostPeerId) });
    const onCancel = vi.fn(); host.onAiJobCancel = onCancel;
    const cancel = { kind: "ai.job.cancel" as const, jobId: uuidFor(33), reason: "user_stopped" as const };
    try {
      expect(() => guest.sendAiJobCancel(cancel)).toThrow(/认证/);
      hub.deliver("unauthenticated-peer", hostRoom.hostPeerId, cancel);
      expect(onCancel).not.toHaveBeenCalled();
      await guest.start({ waitForAuthentication: true });
      guest.sendAiJobCancel(cancel);
      expect(onCancel).toHaveBeenCalledWith(expect.objectContaining({ seatId: invite.seatId, peerId: guestRoom.localPeerId }), cancel);
      expect(() => guest.sendAiJobCancel({ ...cancel, requesterSeatId: "forged" } as typeof cancel)).toThrow();
      hub.deliver(guestRoom.localPeerId, hostRoom.hostPeerId, { ...cancel, requesterSeatId: "forged" } as typeof cancel);
      expect(onCancel).toHaveBeenCalledTimes(1);
    } finally { guest.stop(); host.stop(); }
  });

  it("distinguishes unsent offline commands from sent commands with a missing acknowledgement", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-ack", "host", "seat-host-ack");
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository: new MemoryRepository(), transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId) });
    await host.start();
    const invite = await host.issueSeatInvitation("Guest", "seat-ack-guest");
    const guestRoom = playerRoom(invite, "guest-ack");
    const transport = hub.create(participant(guestRoom, "Guest"), hostRoom.hostPeerId);
    const guest = new RoomSessionV2({ room: guestRoom, displayName: "Guest", repository: new MemoryRepository(), seatSecret: invite.seatSecret, transport });
    const proposal = { type: "chat.message" as const, audience: { kind: "room" as const }, payload: { message: "one command", format: "plain" as const } };
    try {
      await guest.start({ waitForAuthentication: true });
      const send = vi.spyOn(transport, "sendToHost");
      const commands = [
        (id: ReturnType<Crypto["randomUUID"]>) => guest.submit(proposal, id),
        (id: ReturnType<Crypto["randomUUID"]>) => guest.submitConfirmed(proposal, id),
        (id: ReturnType<Crypto["randomUUID"]>) => guest.rollDice({ expression: "1d6", reason: "test", bonusDice: 0, penaltyDice: 0 }, { kind: "room" }, id),
        (id: ReturnType<Crypto["randomUUID"]>) => guest.rollDiceConfirmed({ expression: "1d6", reason: "test", bonusDice: 0, penaltyDice: 0 }, { kind: "room" }, id),
      ];
      for (const command of commands) {
        const unsentId = crypto.randomUUID();
        send.mockReturnValueOnce(false);
        await expect(command(unsentId)).rejects.toMatchObject({ kind: "offline", committedUnknown: false, commandId: unsentId });
        const closedId = crypto.randomUUID();
        send.mockImplementationOnce(() => { throw new DOMException("WebSocket is closed", "InvalidStateError"); });
        await expect(command(closedId)).rejects.toMatchObject({ kind: "offline", committedUnknown: false, commandId: closedId });
        const unknownId = crypto.randomUUID();
        send.mockImplementationOnce(() => { throw new Error("transport callback failed"); });
        await expect(command(unknownId)).rejects.toMatchObject({ kind: "ack_timeout", committedUnknown: true, commandId: unknownId });
      }
      send.mockRestore();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      hub.dropOnce = (_from, _to, message) => message.kind === "v2.command.result";
      const timeoutId = crypto.randomUUID();
      const timed = guest.submitConfirmed(proposal, timeoutId, 1_000).catch(error => error);
      await host.whenCommandsIdle();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await timed).toMatchObject({ kind: "ack_timeout", committedUnknown: true, commandId: timeoutId });
      vi.useRealTimers();
      hub.dropOnce = (_from, _to, message) => message.kind === "v2.command.result";
      const disconnectedId = crypto.randomUUID();
      const disconnected = guest.submitConfirmed(proposal, disconnectedId).catch(error => error);
      host.stop();
      expect(await disconnected).toMatchObject({ kind: "ack_timeout", committedUnknown: true, commandId: disconnectedId });
    } finally { vi.useRealTimers(); guest.stop(); host.stop(); }
  });

  it("publishes a stored module's public directory to legacy peers and privately delivers claimed hooks", async () => {
    const hub = new MemoryTransportHub();
    hub.mapMessage = (_from, to, message) => {
      if (message.kind === "v2.sync.request" && message.seat?.seatId === "chargen-bob") {
        const { seat: _seat, ...legacy } = message;
        return legacy;
      }
      if (to === "chargen-bob-peer") {
        const views = message.kind === "v2.event" ? [message.view] : message.kind === "v2.sync.page" ? message.views : [];
        for (const view of views) {
          if (view.view === "full" && view.event.type === "module.switched") {
            z.object({ moduleId: z.string(), revision: z.number().int().positive(), title: z.string() }).strict().parse(view.event.payload);
          }
          if (view.view === "full" && view.event.type === "chat.message") expect(view.event.payload).not.toHaveProperty("pregenClaim");
        }
      }
      return peerMessageSchema.parse(JSON.parse(JSON.stringify(message)));
    };
    const fixture = await chargenFixture(hub);
    const { host, alice, bob, repository } = fixture;
    let replay: RoomSessionV2 | undefined;
    const secretHook = "CLAIMANT_ONLY_HOOK_amber";
    const privateSource = "KEEPER_SOURCE_ONLY_cobalt";
    const serialize = (value: unknown) => JSON.stringify(value, (_key, entry) => entry instanceof Map ? [...entry] : entry);
    try {
      const timestamp = "2026-12-01T00:00:00.000Z";
      const pkg = modulePackageV2Schema.parse({
        schemaVersion: 2, moduleId: "private-pregen-module", revision: 1,
        metadata: { title: "Public module", authors: [], language: "en", summary: "", createdAt: timestamp, updatedAt: timestamp },
        overview: privateSource,
        sourceDocuments: [{ id: "private-source", name: "Private source", mediaType: "text/plain", fileSha256: "a".repeat(64), normalizedTextSha256: "b".repeat(64), utf16Length: privateSource.length }],
        passages: [{ passageId: "private-passage", sourceId: "private-source", utf16Start: 0, utf16End: privateSource.length, headingPath: [], kind: "keeper_note", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
        pregenCharacters: [{ id: "pregen-reporter", name: "Reporter", occupation: "Journalist", characteristics: scenarioCharacter("owner").characteristics, skills: { "Spot Hidden": 60 }, initialItemIds: [], publicBackstory: "Invited to investigate.", secretHook,
          anchors: [{ passageId: "private-passage", sourceId: "private-source", utf16Start: 0, utf16End: privateSource.length, exactQuote: privateSource }] }],
        chapters: [], scenes: [], locations: [], locationEdges: [], items: [], npcs: [], checks: [], clues: [], handouts: [], sentinelRules: [], endings: [], keeperNotes: [],
        diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
        extensions: { era: "1920s", publicIntro: "A public invitation.", originTier: "module" },
      });
      await repository.saveModule({ package: asModulePackageV1View(pkg), sourceText: privateSource });
      await host.switchModule({ moduleId: pkg.moduleId, revision: pkg.revision, title: pkg.metadata.title });
      await eventually(() => alice.world.activeModule?.moduleId === pkg.moduleId && bob.world.activeModule?.moduleId === pkg.moduleId);
      const expected = { moduleId: pkg.moduleId, revision: 1, title: pkg.metadata.title, era: "1920s", publicIntro: "A public invitation.", originTier: "module",
        pregenDirectory: [{ id: "pregen-reporter", name: "Reporter", occupation: "Journalist", characteristics: scenarioCharacter("owner").characteristics, skills: { "Spot Hidden": 60 }, initialItemIds: [], publicBackstory: "Invited to investigate." }] };
      expect(alice.world.activeModule).toEqual(expected);
      expect(bob.world.activeModule).toEqual(expected);
      expect(serialize(expected)).not.toMatch(/secretHook|anchors|private-source/);
      const claim = { moduleId: pkg.moduleId, moduleRevision: 1, pregenId: "pregen-reporter" };
      await expect(alice.claimModulePregen({ ...claim, moduleRevision: 2 })).rejects.toThrow();
      const commandId = crypto.randomUUID();
      vi.spyOn(repository, "getModule").mockResolvedValueOnce(undefined);
      await expect(alice.claimModulePregen(claim, commandId)).rejects.toThrow(/房主缺少/);
      expect((await repository.listAuthorityEventsV2(host.room.id)).some(event => event.type === "chat.message" && event.payload.pregenClaim)).toBe(false);
      await alice.claimModulePregen(claim, commandId);
      await alice.claimModulePregen(claim, commandId);
      const hasHook = (session: RoomSessionV2) => session.projectForSeat(session.localSeat.seatId).views.some(view => view.view === "full" && view.event.type === "system.notice" && serialize(view.event.payload).includes(secretHook));
      await eventually(() => hasHook(alice));
      expect(hasHook(host)).toBe(false);
      expect(hasHook(bob)).toBe(false);
      const events = await repository.listAuthorityEventsV2(host.room.id);
      const claims = events.filter(event => event.type === "chat.message" && event.payload.pregenClaim);
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatchObject({ type: "chat.message", audience: { kind: "room" }, payload: { pregenClaim: claim } });
      const notices = events.filter(event => event.type === "system.notice" && serialize(event.payload).includes(secretHook));
      expect(notices.map(notice => notice.audience)).toEqual([{ kind: "seats", seatIds: [alice.localSeat.seatId] }]);
      expect(serialize(alice.projectForSeat(alice.localSeat.seatId))).not.toContain(privateSource);
      bob.stop();
      replay = new RoomSessionV2({ room: bob.room, displayName: "Legacy replay", repository: new MemoryRepository(), transport: hub.create(participant(bob.room, "Legacy replay"), host.room.hostPeerId) });
      await replay.start();
      await eventually(() => replay!.isAuthenticated && replay!.lastContiguousSequence === host.lastContiguousSequence);
      expect(replay.world.activeModule).toEqual(expected);
      expect(hasHook(replay)).toBe(false);
      expect(hub.messages.some(({ to, message }) => to === bob.room.localPeerId && message.kind === "v2.sync.page")).toBe(true);
      for (const value of [serialize(hub.messages.filter(({ to }) => to === bob.room.localPeerId)), serialize(bob.world), serialize(replay.world), serialize(replay.projectForSeat(replay.localSeat.seatId))]) {
        expect(value).not.toContain(secretHook);
        expect(value).not.toContain(privateSource);
        expect(value).not.toContain("private-passage");
      }
    } finally { replay?.stop(); fixture.stop(); }
  });

  it("strips all secretHook fields from co-KP responses without changing the host blueprint or claimant whisper", async () => {
    const fixture = await chargenFixture();
    const { host, alice, bob, hub, repository } = fixture;
    try {
      hub.mapMessage = (_from, _to, message) => peerMessageSchema.parse(JSON.parse(JSON.stringify(message)));
      const stored = await mountPregens(fixture);
      const blueprint = extractModuleV2Blueprint(stored.package)!;
      stored.sourceText = `序言\n${privateHook}\n尾声`;
      blueprint.pregenCharacters[0]!.anchors[0]!.exactQuote = privateHook;
      blueprint.pregenCharacters[1]!.secretHook = "EditorOnly";
      blueprint.extensions.extra = { nested: [{ pregenCharacters: [{ secretHook: "NestedOnly", name: "保留" }] }] };
      await bob.selectGameRole("keeper");
      // 返回相同引用，防止仓库深拷贝掩盖发送路径对原包的修改。
      vi.spyOn(repository, "getModule").mockResolvedValue(stored);
      const received = await bob.getKeeperModule();
      const remote = extractModuleV2Blueprint(received!.package)!;
      expect(received?.sourceText).toBe("");
      expect(remote.pregenCharacters[0]!.anchors[0]).not.toHaveProperty("exactQuote");
      expect(blueprint.pregenCharacters[0]!.anchors[0]!.exactQuote).toBe(privateHook);
      expect(stored.sourceText).toContain(privateHook);
      expect(remote.pregenCharacters.map(row => row.id)).toEqual(["reporter", "editor"]);
      for (const row of remote.pregenCharacters) expect(row).not.toHaveProperty("secretHook");
      expect(remote.extensions.extra).toEqual({ nested: [{ pregenCharacters: [{ name: "保留" }] }] });
      expect(blueprint.pregenCharacters.map(row => row.secretHook)).toEqual([privateHook, "EditorOnly"]);
      expect(JSON.stringify(blueprint.extensions)).toContain("NestedOnly");
      await alice.claimPregenCharacter("reporter");
      expect(exportEventsV2ToMarkdown(alice.projectForSeat(alice.localSeat.seatId).views)).toContain(privateHook);
      expect(JSON.stringify(hub.messages.filter(row => row.to === bob.room.localPeerId)))
        .not.toMatch(/secretHook|AmberClaimerOnly|EditorOnly|NestedOnly/);
      expect(JSON.stringify(host.projectForSeat(host.localSeat.seatId).views)).not.toContain(privateHook);
    } finally { fixture.stop(); }
  });

  it("scrubs merged multi-paragraph pregen secrets from separate source passages and anchor quotes", async () => {
    const fixture = await chargenFixture();
    const { bob, hub, repository } = fixture;
    try {
      hub.mapMessage = (_from, _to, message) => peerMessageSchema.parse(JSON.parse(JSON.stringify(message)));
      const stored = await mountPregens(fixture);
      const blueprint = extractModuleV2Blueprint(stored.package)!;
      const sentences = ["你曾在地窖签下血契", "现在每夜听见亡者呼唤", "你的兄长藏着祭司面具", "他正等待下一次献祭"];
      const paragraphs = [`${sentences[0]}。${sentences[1]}！`, `${sentences[2]}；${sentences[3]}？`];
      const hook = ` ${paragraphs[0]}\r\n\r\n${paragraphs[1]} `;
      const publicText = "门厅里留着一盏油灯。";
      // 真实来源的两段之间夹有公开原文，整段 hook 从未连续出现在来源中。
      const source = `${paragraphs[0]}\n${publicText}\n${paragraphs[1]}`;
      stored.sourceText = source;
      blueprint.sourceDocuments[0]!.utf16Length = source.length;
      const hookPassages = [paragraphs[0]!, paragraphs[1]!, publicText].map((text, i) => ({
        ...blueprint.passages[0]!, passageId: `merged-passage-${i}`, utf16Start: source.indexOf(text), utf16End: source.indexOf(text) + text.length,
      }));
      blueprint.passages.push(...hookPassages);
      blueprint.pregenCharacters[0]!.secretHook = hook;
      blueprint.pregenCharacters[0]!.anchors = hookPassages.slice(0, 2).map((span, i) => ({
        passageId: span.passageId, sourceId: span.sourceId, utf16Start: span.utf16Start, utf16End: span.utf16End, exactQuote: paragraphs[i],
      }));
      const attachedQuote = "附在密钩旁边的额外引文";
      blueprint.extensions.sourceData = {
        secretHook: { text: "另外一个隐秘动机", anchorIds: ["attached-by-id"], anchors: [{ id: "attached-anchor", sourceId: "public-anchor", quote: attachedQuote }] },
        normalizedText: `${source}\n${sentences.join(`\n${publicText}\n`)}\n${attachedQuote}\n数组编号对应的秘密引文\n${publicText}`,
        sourceAnchors: [...paragraphs.map((quote, i) => ({ id: `secret-anchor-${i}`, quote })),
          { id: "attached-anchor", quote: "仅凭直接关联编号也须隐藏" }, { id: "attached-by-id", quote: "数组编号对应的秘密引文" }, { id: "public-anchor", quote: publicText }],
      };
      const before = JSON.stringify([stored, blueprint]);
      await bob.selectGameRole("keeper");
      vi.spyOn(repository, "getModule").mockResolvedValue(stored);
      const received = await bob.getKeeperModule();
      const remote = extractModuleV2Blueprint(received!.package)!;
      expect(received?.sourceText).toBe("");
      expect(modulePackageV2Schema.safeParse(remote).success).toBe(true);
      const wire = JSON.stringify(hub.messages.filter(row => row.to === bob.room.localPeerId && row.message.kind.startsWith("v2.keeper.module.")));
      expect(wire).toContain("public-anchor");
      for (const secret of sentences) expect(wire).not.toContain(secret);
      expect(wire).not.toContain(attachedQuote);
      expect(wire).not.toContain("attached-anchor");
      expect(wire).not.toContain("仅凭直接关联编号也须隐藏");
      expect(wire).not.toContain("attached-by-id");
      expect(wire).not.toContain("数组编号对应的秘密引文");
      expect(JSON.stringify(remote.extensions.sourceData)).toContain(publicText);
      expect(JSON.stringify(remote.extensions.sourceData)).toContain("public-anchor");
      expect(remote.pregenCharacters[0]!.anchors.every(anchor => anchor.exactQuote === undefined)).toBe(true);
      expect(JSON.stringify([stored, blueprint])).toBe(before);
    } finally { fixture.stop(); }
  });

  it("serializes competing pregen claims, binds the winner's sheet before the hook and restricts release to another KP", async () => {
    const fixture = await chargenFixture();
    const { host, alice, bob, hub, repository, playerRepositories } = fixture;
    try {
      hub.mapMessage = (_from, _to, message) => peerMessageSchema.parse(JSON.parse(JSON.stringify(message)));
      await mountPregens(fixture);
      expect(alice.world.activeModule?.sessionZeroBrief).toEqual({
        eraSetting: "1920s", publicPitch: "寻找记者", contentWarnings: ["失踪"],
      });
      expect(JSON.stringify(alice.world.activeModule)).not.toMatch(/secretHook|anchors|kpPacingNotes|KeeperPacingOnly|CobaltKeeperSource/);
      const aiChair = await host.createEmptyTableSeat("AI 调查员");
      await host.assignAiSeat(aiChair, "investigator", "AI 调查员");
      const results = await Promise.allSettled([alice, bob].map(player =>
        player.claimPregenCharacter("reporter", { name: "林默", gender: "女" })));
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      const [winner, other] = results[0]!.status === "fulfilled" ? [alice, bob] : [bob, alice];
      const owner = winner.localSeat.seatId;
      const claimId = host.authorityWorld.pregenClaimEventIdsBySeat.get(owner)!;
      expect(host.authorityWorld.claimedPregenIdsBySeat).toEqual(new Map([[owner, "reporter"]]));
      expect(host.authorityWorld.deliveredPregenClaimIds).toEqual(new Set([claimId]));
      const seat = [...winner.world.tableSeats.values()].find(row => row.occupantSeatId === owner)!;
      const card = winner.world.latestCharacters.get(seat.characterId!)!;
      expect(card).toMatchObject({ ownerPeerId: owner, name: "林默", occupation: "新闻记者",
        characteristics: scenarioCharacter(owner).characteristics, background: { personalDescription: "收到一封来信。" },
        inventory: [{ id: "letter", name: "信封", description: "邮戳模糊", quantity: 1 }] });
      expect(card.skills).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "侦查", value: 65 }), expect.objectContaining({ name: "聆听", value: 55 }),
      ]));
      expect(readChargenExtension(card)?.identity?.gender).toBe("女");
      expect(JSON.stringify(card)).not.toMatch(/AmberClaimerOnly|CobaltKeeperSource|HiddenItemName|anchors/);
      const events = await repository.listAuthorityEventsV2(host.room.id);
      const start = events.findIndex(event => event.eventId === claimId);
      expect(events.slice(start)).toMatchObject([
        { type: "chat.message" }, { type: "table.seat.character.assigned" },
        { type: "system.notice", causedByCommandId: claimId,
          payload: { message: privateHook, pregenSecret: { kind: "claimer_only", claimEventId: claimId, claimantSeatId: owner } } },
      ]);
      expect(exportEventsV2ToMarkdown(winner.projectForSeat(owner).views)).toContain(privateHook);
      await expect(winner.claimPregenCharacter("editor")).rejects.toThrow(/已领取/);
      await expect(other.releasePregenClaim(owner)).rejects.toThrow(/KP/);
      await other.selectGameRole("keeper");
      await eventually(() => other.canKeep);
      for (const seatId of [host.localSeat.seatId, other.localSeat.seatId, host.getAiSeat(aiChair)!.seatId]) {
        const { views } = host.projectForSeat(seatId);
        expect(JSON.stringify(views)).not.toContain(privateHook);
        expect(exportEventsV2ToMarkdown(views)).not.toContain(privateHook);
        expect(exportEventsV2ToHtml(views)).not.toContain(privateHook);
      }
      expect(JSON.stringify(hub.messages.filter(row => row.to === other.room.localPeerId))).not.toContain(privateHook);
      expect(JSON.stringify(await playerRepositories.get(other.localSeat.seatId)!.listEventViewsV2(host.room.id))).not.toContain(privateHook);
      const archive = projectRoomViewsForSeatV2(await repository.listEventViewsV2(host.room.id), host.localSeat);
      expect(exportEventsV2ToHtml(archive)).not.toContain(privateHook);
      await other.releasePregenClaim(owner);
      expect(host.authorityWorld.pregenClaimEventIdsBySeat.has(owner)).toBe(false);
      expect(host.authorityWorld.tableSeats.get(seat.tableSeatId)?.characterId).toBeUndefined();
      await other.selectGameRole("investigator");
      await other.claimPregenCharacter("reporter");
      expect([...host.authorityWorld.tableSeats.values()].some(row => row.characterId === card.id)).toBe(false);
      expect(host.authorityWorld.claimedPregenIdsBySeat.get(other.localSeat.seatId)).toBe("reporter");
      await winner.claimPregenCharacter("editor");
      expect(host.authorityWorld.claimedPregenIdsBySeat.get(owner)).toBe("editor");
      expect(host.authorityWorld.tableSeats.get(seat.tableSeatId)?.characterId).not.toBe(card.id);
      expect(host.authorityWorld.deliveredPregenClaimIds.size).toBe(2);
    } finally { fixture.stop(); }
  });

  it("rejects a partial sheet at the authority before publishing or reserving the pregen", async () => {
    const fixture = await chargenFixture();
    const { host, alice, repository } = fixture;
    try {
      const stored = pregenModule();
      extractModuleV2Blueprint(stored.package)!.pregenCharacters[0]!.characteristics = { INT: 70 };
      await repository.saveModule(stored, "restore");
      await host.switchModule({ moduleId: stored.package.moduleId, revision: 1, title: "报社来信" });
      await eventually(() => !!alice.world.activeModule);
      expect(alice.world.activeModule?.pregenDirectory).toMatchObject([
        { id: "reporter", claimable: false }, { id: "editor" },
      ]);
      expect(alice.world.activeModule?.pregenDirectory?.[1]?.claimable).not.toBe(false);
      const before = host.lastContiguousSequence;
      await expect(alice.claimPregenCharacter("reporter")).rejects.toThrow("该预设角色卡仍有核心属性待守秘人在备团台补齐，暂不可直接认领。");
      expect(host.authorityWorld.pregenClaimEventIdsBySeat.size).toBe(0);
      expect(await repository.listAuthorityEventsV2(host.room.id, before)).toEqual([]);
    } finally { fixture.stop(); }
  });

  it("rejects a conflicting normalized skill before persisting a claim or publishing any card or hook", async () => {
    const fixture = await chargenFixture();
    const { host, alice, repository, hub } = fixture;
    try {
      const stored = pregenModule();
      const blueprint = extractModuleV2Blueprint(stored.package)!;
      blueprint.pregenCharacters[0]!.skills["偵察"] = 30;
      await repository.saveModule(stored, "restore");
      await host.switchModule({ moduleId: stored.package.moduleId, revision: 1, title: "报社来信" });
      await eventually(() => !!alice.world.activeModule);
      const before = host.lastContiguousSequence;
      await expect(alice.claimPregenCharacter("reporter")).rejects.toThrow(/技能数值冲突/);
      expect(host.authorityWorld.pregenClaimEventIdsBySeat.size).toBe(0);
      expect(await repository.listAuthorityEventsV2(host.room.id, before)).toEqual([]);
      expect(JSON.stringify(hub.messages)).not.toContain(privateHook);
    } finally { fixture.stop(); }
  });

  it("lets an investigating host receive their own hook and rejects KP release after play begins", async () => {
    const fixture = await chargenFixture();
    const { host, alice, hub } = fixture;
    try {
      await mountPregens(fixture);
      await alice.selectGameRole("keeper");
      await host.selectGameRole("investigator");
      await host.claimPregenCharacter("reporter");
      expect(exportEventsV2ToMarkdown(host.projectForSeat(host.localSeat.seatId).views)).toContain(privateHook);
      const stage = await alice.publishPublicEntityProfile({ kind: "location", sourceId: "door", name: "门口" });
      await eventually(() => alice.world.entities.has(stage));
      await alice.focusStage(stage);
      await expect(alice.releasePregenClaim(host.localSeat.seatId)).rejects.toThrow(/开场后/);
      expect(host.authorityWorld.claimedPregenIdsBySeat.get(host.localSeat.seatId)).toBe("reporter");
      expect(JSON.stringify(hub.messages.filter(row => row.to === alice.room.localPeerId))).not.toContain(privateHook);
    } finally { fixture.stop(); }
  });

  it.each(["table.seat.character.assigned", "system.notice"])("immediately retries a transient %s write before acknowledging the claim", async type => {
    const fixture = await chargenFixture();
    const { host, alice, repository, tableSeatId } = fixture;
    try {
      await mountPregens(fixture);
      const save = repository.saveAuthorityEventV2.bind(repository);
      let failed = false;
      vi.spyOn(repository, "saveAuthorityEventV2").mockImplementation(async event => {
        if (!failed && event.type === type) {
          failed = true;
          throw new Error("短暂写入失败");
        }
        return save(event);
      });
      await alice.claimPregenCharacter("reporter", { name: "晚归的记者" });
      expect(failed).toBe(true);
      const cardId = alice.world.tableSeats.get(tableSeatId)!.characterId!;
      expect(alice.world.latestCharacters.get(cardId)?.name).toBe("晚归的记者");
      expect(alice.world.deliveredPregenClaimIds.size).toBe(1);
      const events = await repository.listAuthorityEventsV2(host.room.id);
      expect(events.filter(event => event.type === "table.seat.character.assigned")).toHaveLength(1);
      expect(events.filter(event => event.type === "system.notice" && event.payload.pregenSecret)).toHaveLength(1);
    } finally { fixture.stop(); }
  });

  it("releases an undeliverable claim when card persistence keeps failing", async () => {
    const fixture = await chargenFixture();
    const { host, alice, bob, repository } = fixture;
    try {
      await mountPregens(fixture);
      const save = repository.saveAuthorityEventV2.bind(repository);
      const fault = vi.spyOn(repository, "saveAuthorityEventV2").mockImplementation(async event => {
        if (event.type === "table.seat.character.assigned") throw new Error("无法写入角色卡");
        return save(event);
      });
      const commandId = crypto.randomUUID();
      const claim = { moduleId: "table-v23", moduleRevision: 1, pregenId: "reporter" };
      await expect(alice.claimModulePregen(claim, commandId)).rejects.toThrow(/无法写入角色卡/);
      fault.mockRestore();
      expect(host.authorityWorld.claimedPregenIdsBySeat.size).toBe(0);
      expect(host.authorityWorld.deliveredPregenClaimIds.size).toBe(0);
      await expect(alice.claimModulePregen(claim, commandId)).rejects.toThrow(/已解除/);
      await bob.claimPregenCharacter("reporter");
      expect(host.authorityWorld.claimedPregenIdsBySeat.get(bob.localSeat.seatId)).toBe("reporter");
    } finally { fixture.stop(); }
  });

  it("releases an old pending claim if the original sheet fails validation during recovery", async () => {
    const fixture = await chargenFixture();
    const { host, alice, repository, tableSeatId } = fixture;
    try {
      const stored = await mountPregens(fixture);
      const save = repository.saveAuthorityEventV2.bind(repository);
      const fault = vi.spyOn(repository, "saveAuthorityEventV2").mockImplementation(async event => {
        if (event.type !== "chat.message") throw new Error("存储离线");
        return save(event);
      });
      await expect(alice.claimPregenCharacter("reporter")).rejects.toThrow(/存储离线/);
      fault.mockRestore();
      expect(host.authorityWorld.claimedPregenIdsBySeat.size).toBe(1);
      // 模拟旧版留下的待交付认领，补回的原修订中只有一项可读属性。
      await repository.deleteModule(stored.package.moduleId);
      extractModuleV2Blueprint(stored.package)!.pregenCharacters[0]!.characteristics = { INT: 70 };
      await host.provideKeeperModule(stored);
      expect(host.authorityWorld.claimedPregenIdsBySeat.size).toBe(0);
      expect(host.authorityWorld.tableSeats.get(tableSeatId)?.characterId).toBeUndefined();
      expect(host.authorityWorld.deliveredPregenClaimIds.size).toBe(0);
    } finally { fixture.stop(); }
  });

  it("recovers a failed seat write on reconnect before delivering any secret, once, with the original overrides", async () => {
    const fixture = await chargenFixture();
    const { host, alice, hub, repository, tableSeatId } = fixture;
    let replay: RoomSessionV2 | undefined;
    try {
      const stored = await mountPregens(fixture);
      const save = repository.saveAuthorityEventV2.bind(repository);
      const fault = vi.spyOn(repository, "saveAuthorityEventV2").mockImplementation(async event => {
        // 模拟存储完全离线，连补偿解除也无法落库。
        if (event.type === "table.seat.character.assigned" || (event.type === "system.notice" && event.payload.pregenRelease)) throw new Error("中断绑卡");
        return save(event);
      });
      await expect(alice.claimPregenCharacter("reporter", { name: "晚归的记者" })).rejects.toThrow(/中断绑卡/);
      fault.mockRestore();
      expect(host.authorityWorld.tableSeats.get(tableSeatId)?.characterId).toBeUndefined();
      expect(JSON.stringify(hub.messages)).not.toContain(privateHook);
      expect(host.authorityWorld.deliveredPregenClaimIds.size).toBe(0);
      replay = (await replaySeat(hub, alice, host)).session;
      const cardId = replay.world.tableSeats.get(tableSeatId)!.characterId!;
      expect(replay.world.latestCharacters.get(cardId)).toMatchObject({ name: "晚归的记者", ownerPeerId: alice.localSeat.seatId });
      expect(exportEventsV2ToHtml(replay.projectForSeat(alice.localSeat.seatId).views)).toContain(privateHook);
      await host.provideKeeperModule(stored);
      const events = await repository.listAuthorityEventsV2(host.room.id);
      expect(events.filter(event => event.type === "table.seat.character.assigned")).toHaveLength(1);
      expect(events.filter(event => event.type === "system.notice" && event.payload.pregenSecret)).toHaveLength(1);
    } finally { replay?.stop(); fixture.stop(); }
  });

  it.each(["table.seat.character.assigned", "system.notice"])("recovers a committed %s after a lost storage receipt and host restart without duplicating either delivery", async type => {
    const fixture = await chargenFixture();
    const { host, alice, repository, tableSeatId } = fixture;
    const hub = new MemoryTransportHub();
    const restarted = new RoomSessionV2({ room: host.room, repository, displayName: "Host",
      transport: hub.create(participant(host.room, "Host"), host.room.hostPeerId) });
    let replay: RoomSessionV2 | undefined;
    try {
      await mountPregens(fixture);
      const save = repository.saveAuthorityEventV2.bind(repository);
      const fault = vi.spyOn(repository, "saveAuthorityEventV2").mockImplementation(async event => {
        const saved = await save(event);
        if (event.type === type) throw new Error("写入回执丢失");
        return saved;
      });
      await alice.claimPregenCharacter("reporter");
      fault.mockRestore();
      const cardId = host.authorityWorld.tableSeats.get(tableSeatId)?.characterId;
      expect(cardId).toBeTruthy();
      expect(host.lastContiguousSequence).toBe(host.authorityWorld.lastSequence);
      expect(host.authorityWorld.deliveredPregenClaimIds.size).toBe(1);
      expect(alice.world.tableSeats.get(tableSeatId)?.characterId).toBe(cardId);
      fixture.stop();
      await restarted.start();
      expect(restarted.authorityWorld.deliveredPregenClaimIds.size).toBe(1);
      replay = (await replaySeat(hub, alice, restarted)).session;
      expect(replay.world.tableSeats.get(tableSeatId)?.characterId).toBe(cardId);
      expect(exportEventsV2ToMarkdown(replay.projectForSeat(alice.localSeat.seatId).views)).toContain(privateHook);
      const events = await repository.listAuthorityEventsV2(host.room.id);
      expect(events.filter(event => event.type === "table.seat.character.assigned")).toHaveLength(1);
      expect(events.filter(event => event.type === "system.notice" && event.payload.pregenSecret)).toHaveLength(1);
    } finally { replay?.stop(); restarted.stop(); fixture.stop(); }
  });

  it("never forwards a pending secret to an AI replacement occupying the same chair", async () => {
    const fixture = await chargenFixture();
    const { host, alice, bob, repository, tableSeatId } = fixture;
    try {
      const stored = await mountPregens(fixture);
      const save = repository.saveAuthorityEventV2.bind(repository);
      const fault = vi.spyOn(repository, "saveAuthorityEventV2").mockImplementation(async event => {
        if (event.type === "system.notice" && event.payload.pregenSecret) throw new Error("暂缓交付");
        return save(event);
      });
      await expect(alice.claimPregenCharacter("reporter")).rejects.toThrow(/暂缓/);
      fault.mockRestore();
      const claimId = host.authorityWorld.pregenClaimEventIdsBySeat.get(alice.localSeat.seatId)!;
      const command = createRoomCommandV2(host.room.id, bob.localSeat, { type: "chat.message", audience: { kind: "room" },
        payload: { format: "plain", message: "占用交付编号" } }, claimId);
      fixture.hub.deliver(bob.room.localPeerId, host.room.localPeerId, { kind: "v2.command", command });
      await eventually(() => fixture.hub.messages.some(({ to, message }) => to === bob.room.localPeerId
        && message.kind === "v2.command.result" && message.commandId === claimId && !message.ok));
      await alice.submitConfirmed({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId } });
      await host.assignAiSeat(tableSeatId, "investigator", "新调查员");
      await host.provideKeeperModule(stored);
      expect(host.authorityWorld.deliveredPregenClaimIds.size).toBe(0);
      await host.releasePregenClaim(alice.localSeat.seatId);
      await host.provideKeeperModule(stored);
      expect(JSON.stringify(host.projectForSeat(host.getAiSeat(tableSeatId)!.seatId).views)).not.toContain(privateHook);
      expect(JSON.stringify(await repository.listAuthorityEventsV2(host.room.id))).not.toContain(privateHook);
    } finally { fixture.stop(); }
  });

  it("repairs a lost last secret frame before resolving the claim ACK", async () => {
    const fixture = await chargenFixture();
    const { host, alice, hub, tableSeatId } = fixture;
    try {
      await mountPregens(fixture);
      hub.dropOnce = (_from, to, message) => to === alice.room.localPeerId && message.kind === "v2.event"
        && message.view.view === "full" && message.view.event.type === "system.notice";
      const commandId = await alice.claimPregenCharacter("reporter");
      expect(hub.dropOnce).toBeUndefined();
      expect(alice.lastContiguousSequence).toBe(host.lastContiguousSequence);
      expect(alice.world.tableSeats.get(tableSeatId)?.characterId).toBeTruthy();
      expect(alice.world.deliveredPregenClaimIds.size).toBe(1);
      const ack = hub.messages.find(({ message }) => message.kind === "v2.command.result" && message.commandId === commandId)?.message;
      const last = alice.projectForSeat(alice.localSeat.seatId).views.at(-1);
      expect(last).toMatchObject({ view: "full", event: { type: "system.notice" } });
      if (last?.view === "full") expect(ack).toMatchObject({ eventId: last.event.eventId, sequence: last.event.sequence });
    } finally { fixture.stop(); }
  });

  it("resumes the original secret after remote KP provision without replacing the card or granting other KPs access", async () => {
    const fixture = await chargenFixture();
    const { host, alice, bob, hub, repository, tableSeatId } = fixture;
    let replay: RoomSessionV2 | undefined;
    try {
      const stored = await mountPregens(fixture);
      await bob.selectGameRole("keeper");
      await host.selectGameRole("investigator");
      const save = repository.saveAuthorityEventV2.bind(repository);
      const fault = vi.spyOn(repository, "saveAuthorityEventV2").mockImplementation(async event => {
        if (event.type === "system.notice" && event.payload.pregenSecret) throw new Error("中断发密");
        return save(event);
      });
      await expect(alice.claimPregenCharacter("reporter")).rejects.toThrow(/中断发密/);
      fault.mockRestore();
      const cardId = host.authorityWorld.tableSeats.get(tableSeatId)?.characterId;
      expect(cardId).toBeTruthy();
      await repository.deleteModule(stored.package.moduleId);
      await bob.provideKeeperModule(pregenModule(2));
      await bob.switchModule({ moduleId: stored.package.moduleId, revision: 2, title: "升级版" }, 1);
      expect(host.authorityWorld.deliveredPregenClaimIds.size).toBe(0);
      await bob.provideKeeperModule(stored);
      await bob.provideKeeperModule(stored);
      expect(host.authorityWorld.tableSeats.get(tableSeatId)?.characterId).toBe(cardId);
      const events = await repository.listAuthorityEventsV2(host.room.id);
      expect(events.filter(event => event.type === "system.notice" && event.payload.pregenSecret)).toHaveLength(1);
      expect(JSON.stringify(hub.messages.filter(row => row.to === bob.room.localPeerId))).not.toContain(privateHook);
      expect(JSON.stringify(host.projectForSeat(host.localSeat.seatId).views)).not.toContain(privateHook);
      replay = (await replaySeat(hub, alice, host)).session;
      const transcript = exportEventsV2ToMarkdown(replay.projectForSeat(alice.localSeat.seatId).views);
      expect(transcript).toContain(privateHook);
      expect(transcript).not.toContain("LaterRevisionHook");
      expect(replay.world.tableSeats.get(tableSeatId)?.characterId).toBe(cardId);
    } finally { replay?.stop(); fixture.stop(); }
  });

  it("publishes one NPC event per transition, retries one command and replays quiet updates without refocusing", async () => {
    const fixture = await chargenFixture();
    const { host, hub, alice, bob, repository } = fixture;
    let replay: RoomSessionV2 | undefined;
    try {
      await alice.selectGameRole("keeper");
      const a = await host.publishPublicEntityProfile({ kind: "location", sourceId: "hall", name: "门厅" });
      const b = await host.publishPublicEntityProfile({ kind: "location", sourceId: "lobby", name: "大堂" });
      const empty = { keepNpcIds: [], keepLocationIds: [] };
      await host.focusStage(a, empty);
      await eventually(() => alice.world.activeSceneEntityId === a);
      const before = host.lastContiguousSequence;
      const input = { kind: "npc", sourceId: "coach", name: "车夫", publicDescription: "",
        stagePresence: { inScene: true }, commandId: crypto.randomUUID() } as const;
      const npc = await alice.publishPublicEntityProfile(input);
      expect(await alice.publishPublicEntityProfile(input)).toBe(npc);
      expect(host.lastContiguousSequence).toBe(before + 1);
      expect(host.world.entities.get(npc)).toMatchObject({ description: "", revision: 1 });
      await host.setNpcStagePresence(npc, false);
      expect(host.isNpcOnStage(npc)).toBe(false);
      await host.publishPublicEntityProfile({ ...input, commandId: crypto.randomUUID(), publicDescription: "戴着礼帽", presentation: "silent" });
      await host.publishPublicEntityProfile({ kind: "npc", sourceId: "coach", presentation: "profile", publicDescription: "灰礼帽" });
      const expectedStageRevision = host.world.stageRevision;
      await host.updateStageDescription("quiet", "雨停了");
      await host.updateStageDescription("state_change", "灯熄灭了");
      expect(host.isNpcOnStage(npc)).toBe(true);
      await expect(host.focusStage(b, empty, { expectedStageRevision })).rejects.toThrow(/已变更/);
      const events = (await repository.listAuthorityEventsV2(host.room.id)).filter(event => event.sequence > before);
      expect(events.map(event => event.type)).toEqual(Array(6).fill("entity.upserted"));
      expect(events.slice(0, 4).map(stagePresentationV2)).toEqual(["banner", "silent", "silent", "profile"]);
      expect(events.slice(4).map(event => event.type === "entity.upserted" && event.payload.updateMode)).toEqual(["description", "state_change"]);
      replay = (await replaySeat(hub, bob, host)).session;
      expect(replay.world.entities.get(a)?.description).toBe("灯熄灭了");
      expect(replay.isNpcOnStage(npc)).toBe(true);
      expect(replay.world.entities.get(npc)?.description).toBe("灰礼帽");
      await host.focusStage(b, empty);
      await host.focusStage(a, empty);
      await eventually(() => replay!.lastContiguousSequence === host.lastContiguousSequence);
      expect(replay.isNpcOnStage(npc)).toBe(false);
    } finally { replay?.stop(); fixture.stop(); }
  });

  it("updates a shared location in place with the requested broadcast mode", async () => {
    const fixture = await chargenFixture();
    const { host, alice, repository } = fixture;
    try {
      const location = { locationId: "site", name: "车站", position: { x: 12, y: 34 }, sourceLocationId: "station" };
      await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: {
        action: { ...location, kind: "activity.location.publish", text: "站台" },
      } });
      await host.focusStage("site", { keepNpcIds: [], keepLocationIds: [] });
      await host.updateStageDescription("state_change", "火车到站");
      await eventually(() => alice.world.tableActivities.locations.site?.text === "火车到站");
      expect(alice.world.entities.has("site")).toBe(false);
      expect(alice.world.tableActivities.locations.site).toEqual({ ...location, text: "火车到站" });
      expect((await repository.listAuthorityEventsV2(host.room.id)).at(-1)).toMatchObject({
        type: "table.action", payload: { updateMode: "state_change" },
      });
      for (const mode of ["description", "state_change"] as const) {
        for (const length of [8_001, 20_000]) {
          const text = (mode === "description" ? "雨" : "雪").repeat(length);
          await host.updateStageDescription(mode, text);
          await eventually(() => alice.world.tableActivities.locations.site?.text === text);
          expect((await repository.listAuthorityEventsV2(host.room.id)).at(-1)?.payload).toMatchObject({ updateMode: mode });
        }
        const before = host.world.stageRevision;
        await expect(host.updateStageDescription(mode, "风".repeat(20_001))).rejects.toThrow();
        expect(host.world.stageRevision).toBe(before);
      }
    } finally { fixture.stop(); }
  });

  it("requires the stage capability even for a Slice 1 client replaying an existing room", async () => {
    const fixture = await chargenFixture();
    const { host, hub, bob } = fixture;
    let replay: RoomSessionV2 | undefined;
    try {
      const a = await host.publishPublicEntityProfile({ kind: "location", sourceId: "hall", name: "门厅" });
      await host.focusStage(a, { keepNpcIds: [], keepLocationIds: [] });
      await eventually(() => bob.world.activeSceneEntityId === a);
      bob.stop();
      hub.mapMessage = (from, _to, message) => {
        if (from === bob.room.localPeerId && message.kind === "v2.sync.request" && message.seat) {
          const extensions = { ...message.seat.extensions };
          delete extensions[ROOM_STAGE_V231_CAPABILITY];
          return { ...message, seat: { ...message.seat, extensions } };
        }
        return message;
      };
      replay = new RoomSessionV2({ room: bob.room, displayName: "Legacy", repository: new MemoryRepository(),
        transport: hub.create(participant(bob.room, "Legacy"), host.room.hostPeerId) });
      const errors: string[] = [];
      replay.onError = message => errors.push(message);
      const boundary = hub.messages.length;
      await replay.start();
      await eventually(() => errors.some(message => message.includes("新版舞台操作")));
      expect(hub.messages.slice(boundary).some(row => row.to === bob.room.localPeerId && row.message.kind === "v2.sync.page")).toBe(false);
      expect(replay.isAuthenticated).toBe(false);
    } finally { replay?.stop(); fixture.stop(); }
  });

  it("blocks extended operations before writing to a mixed-version room, retaining legacy focus", async () => {
    const hub = new MemoryTransportHub();
    hub.mapMessage = (_from, _to, message) => {
      if ((message.kind === "v2.auth.result" || message.kind === "v2.sync.request") && message.seat) {
        const extensions = { ...message.seat.extensions };
        delete extensions[ROOM_STAGE_V231_CAPABILITY];
        return { ...message, seat: { ...message.seat, extensions } };
      }
      return message;
    };
    const fixture = await chargenFixture(hub);
    const { host, alice } = fixture;
    try {
      const a = await host.publishPublicEntityProfile({ kind: "location", sourceId: "hall", name: "门厅" });
      const before = host.lastContiguousSequence;
      const empty = { keepNpcIds: [], keepLocationIds: [] };
      await expect(host.focusStage(a, empty)).rejects.toThrow(/客户端版本/);
      await expect(alice.focusStage(a, empty)).rejects.toThrow(/房主版本/);
      expect(host.lastContiguousSequence).toBe(before);
      await host.focusStage(a);
      await eventually(() => alice.world.activeSceneEntityId === a);
    } finally { fixture.stop(); }
  });

  it("preserves live focus and public profiles on upgrade, but resets the stage when changing or unmounting modules", async () => {
    const fixture = await chargenFixture();
    const { host, alice, repository } = fixture;
    try {
      const stored = await mountPregens(fixture);
      const a = await host.publishPublicEntityProfile({ kind: "location", sourceId: "hall", name: "门厅", description: "门锁完好" });
      const b = await host.publishPublicEntityProfile({ kind: "location", sourceId: "office", name: "办公室" });
      const npc = await host.publishPublicEntityProfile({ kind: "npc", sourceId: "porter", name: "门卫", description: "戴灰帽" });
      await host.focusStage(a);
      await host.setNpcStagePresence(npc, true);
      expect(host.isNpcOnStage(npc)).toBe(true);
      expect(await host.publishPublicEntityProfile({ kind: "location", sourceId: "hall", description: "门锁已撬开" })).toBe(a);
      await host.focusStage(b);
      expect(host.isNpcOnStage(npc)).toBe(false);
      expect(host.getPublicEntityProfile("npc", "porter")?.description).toBe("戴灰帽");
      expect(await host.publishPublicEntityProfile({ kind: "npc", sourceId: "porter", description: "帽檐沾雨" })).toBe(npc);
      await host.focusStage(a);
      expect(host.world.visitedLocationIds).toEqual(new Set([a, b]));
      expect(host.isNpcOnStage(npc)).toBe(true);
      expect(host.getPublicEntityProfile("location", "hall")).toMatchObject({ roomEntityId: a, name: "门厅", description: "门锁已撬开" });
      await host.setNpcStagePresence(npc, false);
      await host.focusStage(b);
      await host.focusStage(a);
      await repository.saveModule(pregenModule(2), "restore");
      const sessionId = host.world.sessionId;
      await host.switchModule({ moduleId: stored.package.moduleId, revision: 2, title: "新版" }, 1);
      await eventually(() => alice.world.activeModule?.revision === 2);
      expect(alice.world).toMatchObject({ sessionId, sessionPhase: "playing", activeSceneEntityId: a });
      expect(alice.getPublicEntityProfile("npc", "porter")).toMatchObject({ roomEntityId: npc, name: "门卫", description: "帽檐沾雨" });
      expect(alice.world.stageAppearanceHistory.get(a)?.has(npc)).toBe(true);
      expect(alice.isNpcOnStage(npc)).toBe(false);
      await host.switchModule({ moduleId: "other-module", revision: 1, title: "另一桌故事" });
      await eventually(() => alice.world.activeModule?.moduleId === "other-module");
      expect(alice.world.sessionId).not.toBe(sessionId);
      expect(alice.world.sessionPhase).toBe("pre_game");
      expect(alice.world.activeSceneEntityId).toBeUndefined();
      expect(alice.world.visitedLocationIds.size).toBe(0);
      expect(alice.getPublicEntityProfile("npc", "porter")).toBeUndefined();
      const other = await host.publishPublicEntityProfile({ kind: "location", sourceId: "hall", name: "旅店门厅" });
      expect(other).not.toBe(a);
      await host.focusStage(other);
      await host.switchModule(null);
      await eventually(() => alice.world.activeModule === undefined);
      expect(alice.world.sessionPhase).toBe("pre_game");
      expect(alice.world.activeSceneEntityId).toBeUndefined();
      expect(alice.world.publicEntityProfiles.size).toBe(0);
    } finally { fixture.stop(); }
  });

  it("matches legacy clue cards by creation in the current mount, never by a later edit or a stale hash", async () => {
    const fixture = await chargenFixture();
    const { host } = fixture;
    const a = { ...miniModule, moduleId: "module-a", revision: 1, title: "甲" };
    const b = { ...a, moduleId: "module-b", title: "乙" };
    const audience = { kind: "room" } as const;
    const legacy = (artifactId: string, revision = 1) => host.submitConfirmed({
      type: "artifact.upserted", audience, payload: { artifact: {
        schemaVersion: 2, artifactId, revision, kind: "clue", sourceEntityId: "clue-door",
        title: "门", body: "旧版线索", description: "", attachments: [], audience, locked: true, archived: false, extensions: {},
      } },
    });
    try {
      await host.switchModule(a);
      await legacy("old");
      expect(publishedCards(host.world, a, new Map()).get("clue-door")?.artifactId).toBe("old");
      await host.switchModule(b);
      await legacy("old", 2);
      expect(publishedCards(host.world, b, new Map([["clue-door", "old"]])).has("clue-door")).toBe(false);
      await legacy("new");
      expect(publishedCards(host.world, b, new Map()).get("clue-door")?.artifactId).toBe("new");
      await host.switchModule(null);
      await host.switchModule(b);
      expect(publishedCards(host.world, b, new Map()).has("clue-door")).toBe(false);
    } finally { fixture.stop(); }
  });

  it("keeps whisper text and attachments off other seats' wires, sync pages and exports after public re-issue", async () => {
    const fixture = await chargenFixture();
    const { host, alice, bob, hub, tableSeatId, repository, playerRepositories } = fixture;
    const privateBody = "PrivateEnvelopeOnly";
    const asset = { schemaVersion: 1 as const, assetId: `sha256:${"c".repeat(64)}` as const, mediaType: "image/png", byteLength: 4096 };
    const input = { clueId: "letter", title: "信封", content: privateBody, attachments: [asset] };
    const replayed: RoomSessionV2[] = [];
    try {
      hub.mapMessage = (_from, _to, message) => peerMessageSchema.parse(JSON.parse(JSON.stringify(message)));
      await expect(host.deliverClueV2({ ...input, targetSeatIds: [] })).rejects.toThrow();
      await expect(host.deliverClueV2({ ...input, targetSeatIds: [tableSeatId] })).rejects.toThrow(/调查员/);
      const secretId = await host.deliverClueV2({ ...input, targetSeatIds: [alice.localSeat.seatId] });
      await eventually(() => alice.world.artifacts.has(secretId) && bob.lastContiguousSequence === host.lastContiguousSequence);
      expect(alice.world.artifacts.get(secretId)).toMatchObject({ body: privateBody, attachments: [asset], revision: 1 });
      expect(host.world.artifacts.get(secretId)?.body).toBe(privateBody);
      expect(bob.world.artifacts.has(secretId)).toBe(false);
      expect(await repository.hasAssetGrantV2(host.room.id, alice.localSeat.seatId, asset)).toBe(true);
      expect(await repository.hasAssetGrantV2(host.room.id, bob.localSeat.seatId, asset)).toBe(false);
      await expect(host.submitConfirmed({ type: "audience.expanded", audience: { kind: "room" },
        payload: { target: { kind: "artifact", artifactId: secretId }, audience: { kind: "room" } } })).rejects.toThrow();
      const publicId = await host.deliverClueV2({ clueId: input.clueId, title: input.title, content: "公开邮戳" });
      expect(publicId).not.toBe(secretId);
      await eventually(() => bob.world.artifacts.has(publicId));
      expect(bob.world.artifacts.get(publicId)).toMatchObject({ body: "公开邮戳", attachments: [], revision: 1, sourceEntityId: "letter" });
      const aliceReplay = await replaySeat(hub, alice, host);
      replayed.push(aliceReplay.session);
      const bobReplay = await replaySeat(hub, bob, host);
      replayed.push(bobReplay.session);
      expect(aliceReplay.session.world.artifacts.get(secretId)?.body).toBe(privateBody);
      expect(aliceReplay.session.world.artifacts.has(publicId)).toBe(true);
      expect(bobReplay.session.world.artifacts.has(secretId)).toBe(false);
      expect(bobReplay.session.world.artifacts.get(publicId)?.body).toBe("公开邮戳");
      const bobFrames = hub.messages.filter(row => [bob.room.localPeerId, bobReplay.session.room.localPeerId].includes(row.to));
      expect(bobFrames.some(row => row.message.kind === "v2.sync.page")).toBe(true);
      for (const repo of [playerRepositories.get(bob.localSeat.seatId)!, bobReplay.repository]) {
        const views = await repo.listEventViewsV2(host.room.id);
        expect(exportEventsV2ToMarkdown(views)).toContain("公开邮戳");
        for (const value of [JSON.stringify(bobFrames), JSON.stringify(views), exportEventsV2ToHtml(views)]) {
          expect(value).not.toContain(privateBody);
          expect(value).not.toContain(asset.assetId);
        }
      }
    } finally { for (const player of replayed) player.stop(); fixture.stop(); }
  });

  it("binds checks to the original public action and serializes two KPs' approval and no-roll decisions", async () => {
    const fixture = await chargenFixture();
    const { host, alice, bob, tableSeatId } = fixture;
    try {
      await bob.selectGameRole("keeper");
      const character = scenarioCharacter(alice.localSeat.seatId);
      await alice.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character } });
      await alice.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "我检查邮戳。", format: "plain" } });
      const [sourceMessageId] = host.world.publicActionAuthors.keys();
      expect(sourceMessageId).toBeTruthy();
      const action = { sourceMessageId, actionCorrelationId: "stamp-action" };
      const request = { characterId: character.id, skillName: "侦查", reason: "辨认邮戳" };
      const requestId = await alice.requestCheck({ ...request, ...action });
      await eventually(() => bob.world.checkRequests.has(requestId));
      await expect(host.requestCheck({ ...request, sourceMessageId })).rejects.toThrow(/已有检定/);
      await expect(bob.requestCheck({ ...request, actionCorrelationId: action.actionCorrelationId })).rejects.toThrow(/已有检定/);
      await expect(host.resolveCheckWithoutDice({ requestId, actionCorrelationId: "other", note: "忽略" })).rejects.toThrow(/不符/);
      await expect(bob.approveCheck({ requestId, target: 60, sourceMessageId: crypto.randomUUID() })).rejects.toThrow(/不符/);
      const results = await Promise.allSettled([
        host.approveCheck({ requestId, target: 60, ...action }),
        bob.approveCheck({ requestId, target: 50 }),
      ]);
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(host.world.checkAuthorizations.get(requestId)).toMatchObject(action);
      await expect(bob.resolveCheckWithoutDice({ requestId, ...action, note: "无需再投" })).rejects.toThrow();
      const next = await alice.requestCheck({ ...request, actionCorrelationId: "spoken-action" });
      await eventually(() => bob.world.checkRequests.has(next));
      await bob.resolveCheckWithoutDice({ requestId: next, actionCorrelationId: "spoken-action", note: "可以直接看清" });
      expect(host.world.checkClosures.get(next)?.outcome).toBe("no-roll");
      await expect(host.approveCheck({ requestId: next, target: 60 })).rejects.toThrow(/closed/);
      await expect(host.requestCheck({ ...request, actionCorrelationId: "spoken-action" })).rejects.toThrow(/已有检定/);
    } finally { fixture.stop(); }
  });

  it("restarts the same preview draft at seq 1 after clear while rejecting earlier frames", async () => {
    const fixture = await chargenFixture();
    const { hub, host, alice, bob, tableSeatId } = fixture;
    try {
      const preview = { seatId: alice.localSeat.seatId, draftId: "restarted-draft", seq: 8, mode: "guided", stepIndex: 1, stepLabel: "Before clear" };
      alice.sendChargenPreview(tableSeatId, preview);
      const source = hub.messages.filter(item => item.from === alice.room.localPeerId && item.message.kind === "chargen.preview").at(-1)!.message;
      const delivered = hub.messages.filter(item => item.to === bob.room.localPeerId && item.message.kind === "chargen.preview").at(-1)!.message;
      alice.clearChargenPreview(tableSeatId);
      const clear = hub.messages.filter(item => item.from === alice.room.localPeerId && item.message.kind === "chargen.preview").at(-1)!.message;
      const deliveredClear = hub.messages.filter(item => item.to === bob.room.localPeerId && item.message.kind === "chargen.preview").at(-1)!.message;
      alice.sendChargenPreview(tableSeatId, { ...preview, seq: 1, stepIndex: 2, stepLabel: "Restarted" });
      expect(host.chargenPreviews.get(alice.localSeat.seatId)?.preview).toMatchObject({ seq: 1, stepLabel: "年龄调整" });
      expect(bob.chargenPreviews.get(alice.localSeat.seatId)?.preview).toMatchObject({ seq: 1, stepLabel: "年龄调整" });
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, source);
      hub.deliver(host.room.localPeerId, bob.room.localPeerId, delivered);
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, clear);
      hub.deliver(host.room.localPeerId, bob.room.localPeerId, deliveredClear);
      expect(host.chargenPreviews.get(alice.localSeat.seatId)?.preview?.seq).toBe(1);
      expect(bob.chargenPreviews.get(alice.localSeat.seatId)?.preview?.seq).toBe(1);
    } finally { fixture.stop(); }
  });

  it("sends strict legacy character commands to old hosts without write guards", async () => {
    const hub = new MemoryTransportHub();
    hub.mapMessage = (from, to, message) => {
      if (message.kind === "v2.auth.result" && message.ok && message.seat && to === "chargen-alice-peer") return { ...message, seat: { ...message.seat, extensions: {} } };
      if (from === "chargen-alice-peer" && message.kind === "v2.command") {
        const command = message.command.type === "event.submit" ? message.command.proposal : undefined;
        if (!command) return message;
        if (command.type === "character.updated") z.object({ character: z.unknown() }).strict().parse(command.payload);
        if (command.type === "table.seat.character.assigned") z.object({ tableSeatId: z.string(), character: z.unknown(), portrait: z.unknown().optional() }).strict().parse(command.payload);
      }
      return message;
    };
    const fixture = await chargenFixture(hub);
    try {
      const { host, alice, tableSeatId } = fixture;
      const character = scenarioCharacter(alice.localSeat.seatId);
      await alice.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character, expectedCharacterId: character.id, expectedCharacterRevision: 0, expectedSeatEpoch: 0 } });
      await alice.submit({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character, expectedCharacterId: null, expectedCharacterRevision: host.world.characterRevisions.get(character.id), expectedSeatEpoch: host.world.seatEpochs.get(tableSeatId) } });
      await eventually(() => host.world.tableSeats.get(tableSeatId)?.characterId === character.id);
    } finally { fixture.stop(); }
  });

  it.each([true, false])("rejects stale card identity, revision, epoch and delayed unconditional clears at new authority (shared table: %s)", async sharedTable => {
    const fixture = await chargenFixture(undefined, undefined, undefined, sharedTable);
    const { hub, host, alice, tableSeatId } = fixture;
    try {
      const character = scenarioCharacter(alice.localSeat.seatId);
      const legacyAssignment = createRoomCommandV2(host.room.id, alice.localSeat, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character } });
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, { kind: "v2.command", command: legacyAssignment });
      await eventually(() => alice.world.tableSeats.get(tableSeatId)?.characterId === character.id);
      const legacyUpdate = createRoomCommandV2(host.room.id, alice.localSeat, { type: "character.updated", audience: { kind: "room" }, payload: { character: { ...character, name: "Legacy edit" } } });
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, { kind: "v2.command", command: legacyUpdate });
      await eventually(() => host.world.latestCharacters.get(character.id)?.name === "Legacy edit");
      const conditions = { expectedCharacterId: character.id, expectedCharacterRevision: host.world.characterRevisions.get(character.id)!, expectedSeatEpoch: host.world.seatEpochs.get(tableSeatId)! };
      const replacement = { ...character, id: "replacement-card", name: "Replacement" };
      await alice.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character: replacement, ...conditions } });
      const current = { expectedCharacterId: replacement.id, expectedCharacterRevision: host.world.characterRevisions.get(replacement.id)!, expectedSeatEpoch: host.world.seatEpochs.get(tableSeatId)! };
      for (const character of [null, { ...replacement, id: "another-card" }]) {
        for (const stale of [conditions, { ...current, expectedCharacterId: "old-card" }, { ...current, expectedCharacterRevision: current.expectedCharacterRevision - 1 }, { ...current, expectedSeatEpoch: current.expectedSeatEpoch - 1 }]) {
          await expect(alice.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character, ...stale } })).rejects.toBeInstanceOf(RoomCommandRejectedError);
          expect(host.world.tableSeats.get(tableSeatId)?.characterId).toBe(replacement.id);
        }
      }
      // Bypass the new client's guard preparation to model an already delayed old command.
      const command = createRoomCommandV2(host.room.id, alice.localSeat, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character: null } });
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, { kind: "v2.command", command });
      await eventually(() => hub.messages.some(({ message }) => message.kind === "v2.command.result" && message.commandId === command.commandId && !message.ok));
      expect(host.world.tableSeats.get(tableSeatId)?.characterId).toBe(replacement.id);
      await alice.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character: null, ...current } });
      expect(host.world.tableSeats.get(tableSeatId)?.characterId).toBeUndefined();
    } finally { fixture.stop(); }
  });

  it("losslessly projects every new chargen event field into strict legacy relay views", () => {
    const character = scenarioCharacter("seat-owner");
    let checkDie = 0;
    const percentile = rollDice("1d100", { target: 60, rng: () => checkDie++ === 0 ? 1 : 0 });
    const effect = { characterId: character.id, skillId: "skill-spot-hidden", skillName: "侦查", sessionId: "session-one", highestDegree: "critical" };
    const participant = { seatId: "seat-owner", characterId: character.id, characterName: character.name, skillId: "skill-spot-hidden", weaponInstanceId: "weapon-one", target: 60, difficulty: "regular", bonusDice: 0, penaltyDice: 0 };
    const cases: Array<{ type: RoomEventV2["type"]; payload: unknown }> = [
      { type: "dice.result", payload: { result: percentile, reason: "normal skill", characterEffect: effect } },
      { type: "dice.result", payload: { result: percentile, reason: "weapon", characterEffect: { ...effect, weaponAttack: { instanceId: "weapon-one", ammoAfter: 2, malfunctioned: false } } } },
      { type: "dice.result", payload: { result: rollDice("1d8+1d4+2", { rng: () => 0 }), reason: "compound damage" } },
      { type: "dice.result", payload: { result: rollDice(Array.from({ length: 21 }, () => "d2").join("+"), { rng: () => 0 }), reason: "expanded canonical compound" } },
      { type: "character.updated", payload: { character, expectedCharacterId: character.id, expectedCharacterRevision: 3, expectedSeatEpoch: 4 } },
      { type: "table.seat.character.assigned", payload: { tableSeatId: "table-one", character, expectedCharacterId: null, expectedCharacterRevision: 3, expectedSeatEpoch: 4 } },
      { type: "check.requested", payload: { requestId: "request-one", characterId: character.id, characterName: character.name, skillName: "侦查", skillId: "skill-spot-hidden", weaponInstanceId: "weapon-one", reason: "aim" } },
      { type: "check.authorized", payload: { requestId: "request-one", skillName: "侦查", skillId: "skill-spot-hidden", weaponInstanceId: "weapon-one", target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "roll" } },
      { type: "table.action", payload: { action: { kind: "checkTable.create", id: "table-check-one", skill: "侦查", reason: "aim", participants: [participant], orderSelection: "direct" } } },
      { type: "room.settings.updated", payload: { defaultVisibility: "public", characterBriefing: { text: "public guidance", recommendedSkills: ["侦查"], moduleRevision: 2, enforceLimits: false, allowAttributeRerolls: -1, allowAttributeSwap: true } } },
    ];
    for (const [index, value] of cases.entries()) {
      const original: RoomEventViewV2 = { view: "full", event: roomEventV2Schema.parse({ protocolVersion: 2, roomId: "legacy-wire-room", eventId: uuidFor(20_000 + index), sequence: index + 1,
        sender: { seatId: "seat-owner", role: "player", gameRole: "investigator", displayName: "Owner", extensions: { otherNamespace: { keep: "intact" } } },
        occurredAt: "2026-12-01T00:00:00.000Z", audience: { kind: "seats", seatIds: ["seat-owner"] }, ...value }) };
      const snapshot = structuredClone(original);
      const legacy = encodeLegacyChargenViewV2(original);
      assertLegacyChargenView(legacy);
      const wire = relayClientEnvelopeSchema.parse(JSON.parse(JSON.stringify({ kind: "relay", targetPeerId: "legacy-peer", payload: { kind: "v2.event", view: legacy } })));
      if (wire.kind !== "relay" || wire.payload.kind !== "v2.event") throw new Error("wrong relay envelope");
      expect(normalizeLegacyChargenViewV2(wire.payload.view)).toEqual(original);
      expect(encodeLegacyChargenViewV2(legacy)).toEqual(legacy);
      expect(original).toEqual(snapshot);
      if (legacy.view === "full") {
        expect(legacy.event.sender.gameRole).toBe("investigator");
        expect(legacy.event.audience).toEqual(original.event.audience);
        const metadata = JSON.stringify(legacy.event.sender.extensions[LEGACY_CHARGEN_VIEW_EXTENSION]);
        expect(metadata).not.toContain('"character":');
        expect(metadata).not.toContain('"audience":');
      }
    }
    const redacted = roomEventViewV2Schema.parse({ view: "redacted", protocolVersion: 2, roomId: "legacy-wire-room", eventId: uuidFor(30_000), sequence: 1, occurredAt: "2026-12-01T00:00:00.000Z" });
    expect(encodeLegacyChargenViewV2(redacted)).toEqual(redacted);
    expect(normalizeLegacyChargenViewV2(redacted)).toEqual(redacted);
  });

  it("keeps a legacy peer live through normal skills, weapon checks, guarded cards and compound sync, then restores its stored views", async () => {
    const hub = new MemoryTransportHub();
    hub.mapMessage = (_from, to, message) => {
      if (message.kind === "v2.sync.request" && message.seat?.seatId === "chargen-bob") {
        const { seat: _seat, ...legacy } = message;
        return legacy;
      }
      if (to === "chargen-bob-peer") {
        assertLegacyChargenBoundary(message);
        if (message.kind === "v2.event") assertLegacyChargenView(message.view);
        if (message.kind === "v2.sync.page") message.views.forEach(assertLegacyChargenView);
      }
      return peerMessageSchema.parse(JSON.parse(JSON.stringify(message)));
    };
    const fixture = await chargenFixture(hub);
    const { host, alice, bob, tableSeatId, repository } = fixture;
    let upgraded: RoomSessionV2 | undefined;
    let legacyReplay: RoomSessionV2 | undefined;
    try {
      const character = writeChargenExtension(scenarioCharacter(alice.localSeat.seatId), () => ({ version: 1, weapons: [{ instanceId: "weapon-one", snapshot: {
        name: "Revolver", category: "firearm", skillKey: "skill-spot-hidden", skillId: "skill-spot-hidden", damage: "1d8+1d4", range: "15m", attacksPerRound: "1", capacity: 3, ammo: 3, malfunction: 100, era: "universal",
      } }] }));
      await alice.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character, expectedSeatEpoch: host.world.seatEpochs.get(tableSeatId) } });
      for (const [index, weaponInstanceId] of [undefined, "weapon-one"].entries()) {
        const requestId = `legacy-live-check-${index}`;
        await alice.submitConfirmed({ type: "check.requested", audience: { kind: "room" }, payload: { requestId, characterId: character.id, characterName: character.name, skillName: "侦查", skillId: "skill-spot-hidden", ...(weaponInstanceId ? { weaponInstanceId } : {}), reason: "legacy compatibility" } });
        await host.submitConfirmed({ type: "check.authorized", audience: { kind: "room" }, payload: { requestId, skillName: "侦查", skillId: "skill-spot-hidden", ...(weaponInstanceId ? { weaponInstanceId } : {}), target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "roll" } });
        await alice.rollDiceConfirmed({ expression: "1d100", reason: "legacy compatibility", target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, checkRequestId: requestId });
      }
      await host.rollDiceConfirmed({ expression: "1d8+1d4+2", reason: "compound damage", bonusDice: 0, penaltyDice: 0 });
      const latest = host.world.latestCharacters.get(character.id)!;
      await alice.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: latest, expectedCharacterRevision: host.world.characterRevisions.get(character.id), expectedSeatEpoch: host.world.seatEpochs.get(tableSeatId) } });
      await host.submitConfirmed({ type: "room.settings.updated", audience: { kind: "room" }, payload: { defaultVisibility: "public", characterBriefing: { text: "guidance", recommendedSkills: [], enforceLimits: false, allowAttributeRerolls: 1, allowAttributeSwap: true, moduleRevision: 2 } } });
      await eventually(() => bob.lastContiguousSequence === host.lastContiguousSequence);
      const dice = (await repository.listAuthorityEventsV2(host.room.id)).filter(event => event.type === "dice.result");
      expect(dice).toHaveLength(3);
      expect(dice[0]!.payload).toHaveProperty("characterEffect.highestDegree", "critical");
      expect(dice[1]!.payload).toHaveProperty("characterEffect.weaponAttack.ammoAfter", 2);
      expect(readChargenExtension(bob.world.latestCharacters.get(character.id)!)?.weapons?.[0]?.snapshot.ammo).toBe(2);
      // Rejoin with a zero cursor so the actual sync pages include all new fields.
      bob.stop();
      legacyReplay = new RoomSessionV2({ room: bob.room, displayName: "Legacy replay", repository: new MemoryRepository(), transport: hub.create(participant(bob.room, "Legacy replay"), host.room.hostPeerId) });
      await legacyReplay.start();
      await eventually(() => legacyReplay!.isAuthenticated && legacyReplay!.lastContiguousSequence === host.lastContiguousSequence);
      legacyReplay.stop();
      const legacyRepository = new MemoryRepository();
      const replayRoom = { ...bob.room, localPeerId: "legacy-upgrade-peer" };
      await legacyRepository.saveRoom(replayRoom);
      upgraded = new RoomSessionV2({ room: replayRoom, displayName: "Upgrade", repository: legacyRepository, transport: hub.create(participant(replayRoom, "Upgrade"), host.room.hostPeerId) });
      // Capture exactly what an old client persisted, before upgraded normalization.
      for (const { to, message } of hub.messages) {
        if (to !== bob.room.localPeerId) continue;
        if (message.kind === "v2.event") await legacyRepository.saveEventViewV2(message.view);
        if (message.kind === "v2.sync.page") for (const view of message.views) await legacyRepository.saveEventViewV2(view);
      }
      await upgraded.start();
      expect(readChargenExtension(upgraded.world.latestCharacters.get(character.id)!)?.weapons?.[0]?.snapshot.ammo).toBe(2);
      await eventually(() => upgraded!.isAuthenticated && upgraded!.lastContiguousSequence === host.lastContiguousSequence);
      expect(upgraded.world.latestCharacters.get(character.id)).toEqual(host.world.latestCharacters.get(character.id));
    } finally { upgraded?.stop(); legacyReplay?.stop(); fixture.stop(); }
  });

  it("authenticates chargen authors, whitelists public data and orders ephemeral cancellation without persisting it", async () => {
    const fixture = await chargenFixture();
    const { hub, host, alice, bob, tableSeatId, repository } = fixture;
    try {
      const id = await alice.rollDiceConfirmed({ expression: "3d6", reason: "Witnessed STR", bonusDice: 0, penaltyDice: 0,
        chargenMeta: { characteristic: "str", rollSetNumber: 2 } });
      await eventually(() => alice.lastContiguousSequence === host.lastContiguousSequence);
      const before = await repository.listAuthorityEventsV2(host.room.id);
      const result = before.find(event => event.causedByCommandId === id);
      if (result?.type !== "dice.result" || result.payload.result.kind !== "standard") throw new Error("Missing witness");
      const strength = result.payload.result.total * 5;
      const dto = { rollSetNumber: 2, displayName: "draft nickname", occupation: "draft occupation", age: 86,
        publicBackstory: "draft background", weapons: [{ name: "draft weapon" }], seatId: alice.localSeat.seatId, draftId: "draft-live", seq: 1, mode: "guided", stepIndex: 2, stepLabel: "Attributes", name: "Public name", characteristics: { str: strength, siz: 40, secretHook: "nested-secret" }, privateNotes: "private-secret", secretHook: "pregen-secret" };
      expect(alice.sendChargenPreview(tableSeatId, dto)).toBe(true);
      expect(host.chargenPreviews.get(alice.localSeat.seatId)?.preview?.displayName).toBe("alice");
      expect(bob.chargenPreviews.get(alice.localSeat.seatId)?.preview).toEqual({ seatId: alice.localSeat.seatId, draftId: "draft-live", seq: 1, mode: "guided", stepIndex: 2, stepLabel: "年龄调整", rollSetNumber: 2, displayName: "alice", characteristics: { str: strength } });
      const messages = hub.messages.filter(item => item.message.kind === "chargen.preview");
      expect(JSON.stringify(messages)).not.toMatch(/private-secret|pregen-secret|nested-secret|privateNotes|secretHook|Public name|draft nickname|draft occupation|draft background|draft weapon|"age"/);
      const source = messages.find(item => item.from === alice.room.localPeerId)!.message;
      if (source.kind !== "chargen.preview") throw new Error("missing preview");
      expect(chargenPreviewMessageSchema.safeParse({ ...source, privateNotes: "bad" }).success).toBe(false);
      // Direct peers never get to impersonate the host, even with a valid DTO.
      const delivered = messages.find(item => item.to === bob.room.localPeerId)!.message;
      hub.deliver(alice.room.localPeerId, bob.room.localPeerId, { ...delivered, revision: 999 } as RoomWireMessage);
      expect(bob.chargenPreviews.get(alice.localSeat.seatId)?.revision).not.toBe(999);
      // Authenticated Alice cannot preview Bob's table seat or identity.
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, { ...source, seatId: bob.localSeat.seatId, preview: { ...source.preview!, seatId: bob.localSeat.seatId }, revision: 998 });
      hub.deliver("unauthed-preview-peer", host.room.localPeerId, { ...source, revision: 999 });
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, { ...source, revision: 999, preview: { ...source.preview!, privateNotes: "bad" } } as unknown as RoomWireMessage);
      expect(host.chargenPreviews.size).toBe(1);
      expect(host.chargenPreviews.get(alice.localSeat.seatId)?.preview?.seq).toBe(1);
      // A credentialed client can bypass its own sanitizer, but the authority still binds the name and verifies the dice.
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, { ...source, revision: 2,
        preview: { ...source.preview!, seq: 2, displayName: "spoof", characteristics: { str: strength, edu: 90 } } });
      expect(bob.chargenPreviews.get(alice.localSeat.seatId)?.preview).toMatchObject({ displayName: "alice", characteristics: { str: strength } });
      expect(bob.chargenPreviews.get(alice.localSeat.seatId)?.preview?.characteristics).not.toHaveProperty("edu");
      // A newer transport frame with a stale draft sequence is also rejected.
      alice.sendChargenPreview(tableSeatId, { ...dto, seq: 0, name: "stale" });
      expect(host.chargenPreviews.get(alice.localSeat.seatId)?.preview?.displayName).toBe("alice");
      expect(alice.clearChargenPreview(tableSeatId)).toBe(true);
      expect(host.chargenPreviews.size).toBe(0);
      expect(bob.chargenPreviews.size).toBe(0);
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, source);
      hub.deliver(host.room.localPeerId, bob.room.localPeerId, delivered);
      expect(host.chargenPreviews.size).toBe(0);
      expect(bob.chargenPreviews.size).toBe(0);
      expect(await repository.listAuthorityEventsV2(host.room.id)).toEqual(before);
      const copy = alice.chargenPreviews as Map<string, unknown>;
      copy.set("forged", {});
      expect(alice.chargenPreviews.has("forged")).toBe(false);
    } finally { fixture.stop(); }
  });

  it("negotiates inside existing seats and sends zero incompatible frames to legacy hosts and players", async () => {
    const hub = new MemoryTransportHub();
    // Alice sees the auth result a legacy host would send; Bob sends the
    // original strict sync request a legacy player would send.
    hub.mapMessage = (_from, to, message) => {
      if (message.kind === "v2.auth.result" && message.ok && message.seat && to === "chargen-alice-peer") {
        return { ...message, seat: { ...message.seat, extensions: {} } };
      }
      if (message.kind === "v2.sync.request" && message.seat?.seatId === "chargen-bob") {
        const { seat: _seat, ...legacy } = message;
        return legacy;
      }
      if (_from === "chargen-alice-peer" || to === "chargen-bob-peer") assertLegacyChargenBoundary(message);
      return message;
    };
    const fixture = await chargenFixture(hub);
    const { host, alice, bob } = fixture;
    try {
      const dto = { seatId: alice.localSeat.seatId, draftId: "legacy-draft", seq: 0, mode: "manual", stepIndex: 0, stepLabel: "Start" };
      expect(alice.sendChargenPreview(fixture.tableSeatId, dto)).toBe(false);
      const aliceSync = hub.messages.find(item => item.from === alice.room.localPeerId && item.message.kind === "v2.sync.request")!.message;
      expect(Object.keys(aliceSync).sort()).toEqual(["kind", "lastSequence", "requestId"]);
      for (const { message } of hub.messages.filter(item => ["v2.auth.hello", "v2.auth.challenge", "v2.auth.proof"].includes(item.message.kind))) {
        expect(peerMessageSchema.safeParse(message).success).toBe(true);
        expect(message).not.toHaveProperty("seat");
        expect(message).not.toHaveProperty("extensions");
      }
      const hostTableSeatId = [...host.world.tableSeats.values()].find(seat => seat.occupantSeatId === host.localSeat.seatId)!.tableSeatId;
      expect(host.sendChargenPreview(hostTableSeatId, { ...dto, seatId: host.localSeat.seatId })).toBe(true);
      expect(hub.messages.filter(item => item.message.kind === "chargen.preview")).toHaveLength(0);
      expect(alice.chargenPreviews.size).toBe(0);
      expect(bob.chargenPreviews.size).toBe(0);
      const advert = hub.messages.find(item => item.to === bob.room.localPeerId && item.message.kind === "v2.auth.result")!.message;
      expect(advert.kind === "v2.auth.result" && advert.seat?.extensions[CHARGEN_PREVIEW_CAPABILITY]).toMatchObject({ version: 2 });
    } finally { fixture.stop(); }
  });

  it("blocks Slice 1 commands and dice-only previews to a preview-v1 host before sending", async () => {
    const hub = new MemoryTransportHub();
    hub.mapMessage = (_from, to, message) => {
      if (to === "chargen-alice-peer" && message.kind === "v2.auth.result" && message.ok && message.seat) {
        const extensions = { ...message.seat.extensions };
        delete extensions[ROOM_SLICE1_CAPABILITY];
        extensions[CHARGEN_PREVIEW_CAPABILITY] = { ...(extensions[CHARGEN_PREVIEW_CAPABILITY] as object), version: 1 };
        return { ...message, seat: { ...message.seat, extensions } };
      }
      return message;
    };
    const fixture = await chargenFixture(hub);
    const { alice } = fixture;
    try {
      const sent = hub.messages.filter(item => item.from === alice.room.localPeerId && item.message.kind === "v2.command").length;
      await expect(alice.submitConfirmed({ type: "module.unmounted", audience: { kind: "room" }, payload: {} })).rejects.toThrow("房主版本不支持");
      await expect(alice.submitConfirmed({ type: "room.settings.updated", audience: { kind: "room" }, payload: {
        defaultVisibility: "public", characterBriefing: { text: "House rules", recommendedSkills: [], allowFullSetRerolls: 1 },
      } })).rejects.toThrow("房主版本不支持");
      await expect(alice.rollDiceConfirmed({ expression: "3d6", reason: "chargen", bonusDice: 0, penaltyDice: 0, chargenMeta: { rollSetNumber: 1, characteristic: "STR" } })).rejects.toThrow("房主版本不支持");
      expect(hub.messages.filter(item => item.from === alice.room.localPeerId && item.message.kind === "v2.command")).toHaveLength(sent);
      expect(alice.sendChargenPreview(fixture.tableSeatId, { seatId: alice.localSeat.seatId, draftId: "old-host", seq: 0, mode: "manual", stepIndex: 0, stepLabel: "Start" })).toBe(false);
      expect(hub.messages.filter(item => item.from === alice.room.localPeerId && item.message.kind === "chargen.preview")).toHaveLength(0);
    } finally { fixture.stop(); }
  });

  it("revokes legacy readers before incompatible live events and stops sync retries", async () => {
    const hub = new MemoryTransportHub();
    hub.mapMessage = (_from, _to, message) => {
      if (message.kind === "v2.sync.request" && message.seat?.seatId === "chargen-bob") {
        const { seat: _seat, ...legacy } = message;
        return legacy;
      }
      return message;
    };
    const fixture = await chargenFixture(hub);
    const { host, alice, bob } = fixture;
    const errors: string[] = [];
    bob.onError = message => errors.push(message);
    try {
      const empty = await host.createEmptyTableSeat("Remove me");
      await host.removeTableSeat(empty);
      await eventually(() => !bob.isAuthenticated && alice.lastContiguousSequence === host.lastContiguousSequence);
      expect(errors.some(message => message.includes("客户端版本不支持本桌的移除座位"))).toBe(true);
      expect(hub.messages.filter(item => item.to === bob.room.localPeerId && item.message.kind === "v2.event" && item.message.view.view === "full" && item.message.view.event.type === "table.seat.removed")).toHaveLength(0);
      const requests = hub.messages.filter(item => item.from === bob.room.localPeerId && item.message.kind === "v2.sync.request").length;
      await new Promise(resolve => setTimeout(resolve, 80));
      expect(hub.messages.filter(item => item.from === bob.room.localPeerId && item.message.kind === "v2.sync.request")).toHaveLength(requests);
    } finally { fixture.stop(); }
  });

  it("rejects incompatible legacy replay before sending sync pages even with a current cursor", async () => {
    const fixture = await chargenFixture();
    const { hub, host, bob } = fixture;
    const errors: string[] = [];
    bob.onError = message => errors.push(message);
    try {
      const empty = await host.createEmptyTableSeat("Remove before reconnect");
      await host.removeTableSeat(empty);
      await eventually(() => bob.lastContiguousSequence === host.lastContiguousSequence);
      bob.stop();
      const boundary = hub.messages.length;
      hub.mapMessage = (_from, _to, message) => {
        if (message.kind === "v2.sync.request" && message.seat?.seatId === bob.localSeat.seatId) {
          const { seat: _seat, ...legacy } = message;
          return legacy;
        }
        return message;
      };
      await bob.start();
      await eventually(() => errors.some(message => message.includes("客户端版本不支持本桌的移除座位")));
      expect(bob.isAuthenticated).toBe(false);
      expect(hub.messages.slice(boundary).filter(item => item.to === bob.room.localPeerId && item.message.kind === "v2.sync.page")).toHaveLength(0);
    } finally { fixture.stop(); }
  });

  it("retries a dropped protocol-update notice on the next sync request and clears it on reconnect", async () => {
    const fixture = await chargenFixture();
    const { hub, host, bob } = fixture;
    let replay: RoomSessionV2 | undefined;
    try {
      const empty = await host.createEmptyTableSeat("Remove before legacy replay");
      await host.removeTableSeat(empty);
      await eventually(() => bob.lastContiguousSequence === host.lastContiguousSequence);
      bob.stop();
      hub.mapMessage = (from, _to, message) => {
        if (from === bob.room.localPeerId && message.kind === "v2.sync.request") {
          const { seat: _seat, ...legacy } = message;
          return legacy;
        }
        return message;
      };
      let droppedNotice = false;
      hub.dropOnce = (_from, to, message) => {
        if (to !== bob.room.localPeerId || message.kind !== "v2.auth.result" || message.ok) return false;
        droppedNotice = true;
        return true;
      };
      replay = new RoomSessionV2({ room: bob.room, displayName: "Legacy retry", repository: new MemoryRepository(),
        transport: hub.create(participant(bob.room, "Legacy retry"), host.room.hostPeerId), syncPageTimeoutMs: 20 });
      const states: string[] = [];
      const errors: string[] = [];
      replay.onAuthenticationState = state => states.push(state);
      replay.onError = message => errors.push(message);
      const boundary = hub.messages.length;
      await replay.start();
      await eventually(() => states.includes("failed"));
      const traffic = hub.messages.slice(boundary);
      expect(droppedNotice).toBe(true);
      expect(traffic.filter(item => item.from === bob.room.localPeerId && item.message.kind === "v2.sync.request").length).toBeGreaterThanOrEqual(2);
      expect(traffic.filter(item => item.to === bob.room.localPeerId && item.message.kind === "v2.auth.result" && !item.message.ok)).toHaveLength(2);
      expect(traffic.filter(item => item.to === bob.room.localPeerId && item.message.kind === "v2.sync.page")).toHaveLength(0);
      expect(errors.some(message => message.includes("客户端版本不支持本桌的移除座位"))).toBe(true);
      expect(replay.isAuthenticated).toBe(false);
      const requests = hub.messages.filter(item => item.from === bob.room.localPeerId && item.message.kind === "v2.sync.request").length;
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(hub.messages.filter(item => item.from === bob.room.localPeerId && item.message.kind === "v2.sync.request")).toHaveLength(requests);

      replay.stop();
      const disconnectedBoundary = hub.messages.length;
      hub.deliver(bob.room.localPeerId, host.room.localPeerId, { kind: "v2.sync.request", requestId: crypto.randomUUID(), lastSequence: 0 });
      expect(hub.messages.slice(disconnectedBoundary).filter(item => item.to === bob.room.localPeerId && item.message.kind === "v2.auth.result")).toHaveLength(0);
      hub.mapMessage = undefined;
      const reconnectedBoundary = hub.messages.length;
      await replay.start();
      await eventually(() => replay!.isAuthenticated && replay!.lastContiguousSequence === host.lastContiguousSequence);
      expect(hub.messages.slice(reconnectedBoundary).filter(item => item.to === bob.room.localPeerId && item.message.kind === "v2.auth.result" && !item.message.ok)).toHaveLength(0);
    } finally { replay?.stop(); fixture.stop(); }
  });

  it("clears chargen on card assignment, role changes, seat leave and disconnect, rejecting delayed frames across lifecycle epochs", async () => {
    const fixture = await chargenFixture();
    const { hub, host, alice, bob, tableSeatId } = fixture;
    let seq = 0;
    const send = () => alice.sendChargenPreview(tableSeatId, { seatId: alice.localSeat.seatId, draftId: "lifecycle", seq: ++seq, mode: "guided", stepIndex: 1, stepLabel: "Name" });
    try {
      send();
      const oldFrame = hub.messages.filter(item => item.from === alice.room.localPeerId && item.message.kind === "chargen.preview").at(-1)!.message;
      await alice.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character: scenarioCharacter(alice.localSeat.seatId) } });
      expect(host.chargenPreviews.size).toBe(0);
      await eventually(() => bob.chargenPreviews.size === 0);
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, { ...oldFrame, revision: 1000 } as RoomWireMessage);
      expect(host.chargenPreviews.size).toBe(0);
      await eventually(() => alice.world.seatEpochs.get(tableSeatId) === host.world.seatEpochs.get(tableSeatId));
      send();
      expect(host.chargenPreviews.size).toBe(1);
      await alice.selectGameRole("keeper");
      expect(host.chargenPreviews.size).toBe(0);
      await eventually(() => alice.world.seatEpochs.get(tableSeatId) === host.world.seatEpochs.get(tableSeatId));
      send();
      expect(host.chargenPreviews.size).toBe(1);
      await host.submitConfirmed({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId } });
      expect(host.chargenPreviews.size).toBe(0);
      await eventually(() => bob.chargenPreviews.size === 0);
      await alice.submitConfirmed({ type: "table.seat.claimed", audience: { kind: "room" }, payload: { tableSeatId } });
      await eventually(() => alice.world.seatEpochs.get(tableSeatId) === host.world.seatEpochs.get(tableSeatId));
      send();
      expect(host.chargenPreviews.size).toBe(1);
      const oldConnectionFrame = hub.messages.filter(item => item.from === alice.room.localPeerId && item.message.kind === "chargen.preview").at(-1)!.message;
      const oldRecipientFrame = hub.messages.filter(item => item.to === bob.room.localPeerId && item.message.kind === "chargen.preview").at(-1)!.message;
      bob.stop();
      await bob.start();
      await eventually(() => bob.isAuthenticated && bob.chargenPreviews.size === 1);
      const replayRevision = bob.chargenPreviews.get(alice.localSeat.seatId)!.revision;
      hub.deliver(host.room.localPeerId, bob.room.localPeerId, { ...oldRecipientFrame, revision: 999 } as RoomWireMessage);
      expect(bob.chargenPreviews.get(alice.localSeat.seatId)!.revision).toBe(replayRevision);
      alice.stop();
      expect(host.chargenPreviews.size).toBe(0);
      expect(bob.chargenPreviews.size).toBe(0);
      await alice.start();
      await eventually(() => alice.isAuthenticated);
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, { ...oldConnectionFrame, revision: 2000 } as RoomWireMessage);
      expect(host.chargenPreviews.size).toBe(0);
    } finally { fixture.stop(); }
  });

  it("expires chargen automatically and rejects expired or delayed preview frames", async () => {
    let now = Date.now();
    const fixture = await chargenFixture(undefined, () => new Date(now));
    const { hub, host, alice, bob, tableSeatId } = fixture;
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      alice.sendChargenPreview(tableSeatId, { seatId: alice.localSeat.seatId, draftId: "expires", seq: 1, mode: "guided", stepIndex: 1, stepLabel: "Name" });
      const frame = hub.messages.filter(item => item.from === alice.room.localPeerId && item.message.kind === "chargen.preview").at(-1)!.message;
      expect(host.chargenPreviews.size).toBe(1);
      now += CHARGEN_PREVIEW_TTL_MS;
      await vi.advanceTimersByTimeAsync(CHARGEN_PREVIEW_TTL_MS);
      expect(host.chargenPreviews.size).toBe(0);
      expect(bob.chargenPreviews.size).toBe(0);
      hub.deliver(alice.room.localPeerId, host.room.localPeerId, { ...frame, revision: 999 } as RoomWireMessage);
      expect(host.chargenPreviews.size).toBe(0);
    } finally { fixture.stop(); vi.useRealTimers(); }
  });

  it("uses the authenticated host clock for preview expiry across skewed player clocks", async () => {
    const now = Date.now();
    const fixture = await chargenFixture(undefined, () => new Date(now), name => new Date(now + (name === "alice" ? 86_400_000 : -86_400_000)));
    try {
      expect(fixture.alice.sendChargenPreview(fixture.tableSeatId, { seatId: fixture.alice.localSeat.seatId, draftId: "clock-skew", seq: 1, mode: "guided", stepIndex: 0, stepLabel: "Start" })).toBe(true);
      const cached = fixture.bob.chargenPreviews.get(fixture.alice.localSeat.seatId);
      expect(cached?.preview?.draftId).toBe("clock-skew");
      expect(cached?.expiresAt).toBe(new Date(now + CHARGEN_PREVIEW_TTL_MS).toISOString());
      expect(fixture.host.chargenPreviews.size).toBe(1);
    } finally { fixture.stop(); }
  });

  it("uploads shared seat media once, grants other members access and rejects forged MIME and stale uploads", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("seat-media-host", "host", "seat-host");
    const repository = new MemoryRepository();
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository, transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId) });
    await host.start();
    await host.initializeSharedTable();
    await host.selectGameRole("keeper");
    const aliceInvite = await host.issueSeatInvitation("Alice", "seat-media-alice");
    const bobInvite = await host.issueSeatInvitation("Bob", "seat-media-bob");
    await saveLocalSeatSecret(hostRoom.id, aliceInvite.seatId, aliceInvite.seatSecret);
    await saveLocalSeatSecret(hostRoom.id, bobInvite.seatId, bobInvite.seatSecret);
    const aliceRoom = playerRoom(aliceInvite, "seat-media-alice-peer");
    const bobRoom = playerRoom(bobInvite, "seat-media-bob-peer");
    const alice = new RoomSessionV2({ room: aliceRoom, displayName: "Alice", repository: new MemoryRepository(), transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId) });
    const bob = new RoomSessionV2({ room: bobRoom, displayName: "Bob", repository: new MemoryRepository(), transport: hub.create(participant(bobRoom, "Bob"), hostRoom.hostPeerId) });
    try {
      await alice.start(); await bob.start();
      await eventually(() => alice.isAuthenticated && bob.isAuthenticated && alice.world.members.has(aliceInvite.seatId));
      await alice.selectGameRole("investigator");
      const tableSeatId = [...alice.world.tableSeats.values()].find(seat => seat.occupantSeatId === aliceInvite.seatId)!.tableSeatId;
      const imageBytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII="), value => value.charCodeAt(0));
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", imageBytes)), value => value.toString(16).padStart(2, "0")).join("");
      const image = { schemaVersion: 1 as const, assetId: `sha256:${hash}`, mediaType: "image/png", byteLength: imageBytes.byteLength };
      const hostFiles = new Map<string, Uint8Array>();
      let waitForUpload: Promise<void> | undefined;
      let uploading = false;
      host.enableAssetTransfers({
        hasLocalAsset: async asset => hostFiles.has(asset.assetId),
        readLocalChunk: async ({ asset, offset, length }) => hostFiles.get(asset.assetId)!.slice(offset, offset + length),
        finalizeReceivedAsset: async ({ asset, chunks }) => { uploading = true; if (waitForUpload) await waitForUpload; hostFiles.set(asset.assetId, concatChunks(chunks)); },
      });
      let reads = 0;
      let source = imageBytes;
      alice.enableAssetTransfers({ readLocalChunk: async ({ offset, length }) => { reads++; return source.slice(offset, offset + length); }, finalizeReceivedAsset: async () => undefined });
      let received: Uint8Array | undefined;
      bob.enableAssetTransfers({ readLocalChunk: async () => new Uint8Array(), finalizeReceivedAsset: async ({ chunks }) => { received = concatChunks(chunks); } });
      const proposal = { type: "table.seat.image.updated", audience: { kind: "room" }, payload: { tableSeatId, occupantSeatId: aliceInvite.seatId, slot: "avatar", asset: image } } as const;
      await alice.submitConfirmed(proposal);
      expect(hostFiles.get(image.assetId)).toEqual(imageBytes);
      const uploadReads = reads;
      await alice.submitConfirmed({ ...proposal, payload: { ...proposal.payload, slot: "cover" } });
      expect(reads).toBe(uploadReads);
      const portraitBytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), value => value.charCodeAt(0));
      const portraitHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", portraitBytes)), value => value.toString(16).padStart(2, "0")).join("");
      const portrait = { ...image, assetId: `sha256:${portraitHash}`, byteLength: portraitBytes.length };
      source = portraitBytes;
      await alice.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character: scenarioCharacter(aliceInvite.seatId), portrait } });
      expect(hostFiles.get(portrait.assetId)).toEqual(portraitBytes);
      expect(reads).toBeGreaterThan(uploadReads);
      await eventually(() => bob.world.tableSeats.get(tableSeatId)?.portrait?.assetId === portrait.assetId);
      expect(bob.world.tableSeats.get(tableSeatId)).toMatchObject({ avatar: image, cover: image, portrait });
      expect(await repository.hasAssetGrantV2(hostRoom.id, bobInvite.seatId, image)).toBe(true);
      expect(await repository.hasAssetGrantV2(hostRoom.id, bobInvite.seatId, portrait)).toBe(true);
      bob.requestAssetFromHost(image);
      await eventually(() => !!received);
      expect(received).toEqual(imageBytes);
      await expect(bob.submitConfirmed(proposal)).rejects.toThrow(/human occupant/);
      await expect(host.submitConfirmed(proposal)).rejects.toThrow(/human occupant/);

      source = new TextEncoder().encode("audio bytes pretending to be a PNG image");
      const forgedHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", source)), value => value.toString(16).padStart(2, "0")).join("");
      const forged = { ...image, assetId: `sha256:${forgedHash}`, byteLength: source.length };
      const beforeBadMime = host.lastContiguousSequence;
      await expect(alice.submitConfirmed({ ...proposal, payload: { ...proposal.payload, asset: forged } })).rejects.toThrow(/MIME/);
      expect(host.lastContiguousSequence).toBe(beforeBadMime);
      expect(await repository.hasAssetGrantV2(hostRoom.id, bobInvite.seatId, forged)).toBe(false);
      hostFiles.delete(image.assetId);
      source = imageBytes;
      uploading = false;
      let finish!: () => void;
      waitForUpload = new Promise(resolve => { finish = resolve; });
      const pending = alice.submitConfirmed(proposal).then(() => "accepted", error => String(error));
      await eventually(() => uploading);
      await host.submitConfirmed({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId } });
      finish();
      expect(await pending).toMatch(/changed|empty/);
      expect(host.world.tableSeats.get(tableSeatId)).not.toHaveProperty("avatar");
      expect(host.world.tableSeats.get(tableSeatId)).not.toHaveProperty("cover");
      expect(host.world.tableSeats.get(tableSeatId)).not.toHaveProperty("portrait");
      const saved = await repository.listAuthorityEventsV2(hostRoom.id);
      expect(saved.filter(event => event.type === "table.seat.image.updated")).toHaveLength(2);
    } finally { alice.stop(); bob.stop(); host.stop(); }
  });

  it("forwards the transport ingress and clears it on disconnect", async () => {
    const hub = new MemoryTransportHub();
    const room = roomRecord("host-peer-v2", "host", "seat-host");
    const transport = hub.create(participant(room, "KP"), room.hostPeerId);
    const session = new RoomSessionV2({ room, displayName: "KP", repository: new MemoryRepository(), transport });
    const relayState = vi.fn();
    session.onRelayStateChange = relayState;
    await session.start();
    transport.onRelayStateChange?.(true, "china-gateway");
    session.stop();
    expect(relayState.mock.calls).toEqual([[true, undefined], [true, "china-gateway"], [false, undefined]]);
  });

  it("authenticates independent seats before data and keeps a secret payload out of the other SQLite view", async () => {
    const hub = new MemoryTransportHub();
    const hostRepository = new MemoryRepository();
    const hostRoom = roomRecord("host-peer-v2", "host", "seat-host");
    const hostTransport = hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId);
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: hostRepository,
      transport: hostTransport,
    });
    await host.start();
    const aliceInvite = await host.issueSeatInvitation("Alice", "seat-alice");
    const bobInvite = await host.issueSeatInvitation("Bob", "seat-bob");

    const aliceRepository = new MemoryRepository();
    const aliceRoom = playerRoom(aliceInvite, "alice-peer-v2");
    await saveLocalSeatSecret(aliceRoom.id, aliceInvite.seatId, aliceInvite.seatSecret);
    const aliceTransport = hub.create(participant(aliceRoom, "Untrusted Alice name"), hostRoom.hostPeerId);
    const alice = new RoomSessionV2({
      room: aliceRoom,
      displayName: "Alice local",
      repository: aliceRepository,
      transport: aliceTransport,
    });
    const authErrors: string[] = [];
    alice.onError = (message) => authErrors.push(`alice:${message}`);
    await alice.start();

    const bobRepository = new MemoryRepository();
    const bobRoom = playerRoom(bobInvite, "bob-peer-v2");
    await saveLocalSeatSecret(bobRoom.id, bobInvite.seatId, bobInvite.seatSecret);
    const bobTransport = hub.create(participant(bobRoom, "Bob relay"), hostRoom.hostPeerId);
    const bob = new RoomSessionV2({
      room: bobRoom,
      displayName: "Bob local",
      repository: bobRepository,
      transport: bobTransport,
    });
    bob.onError = (message) => authErrors.push(`bob:${message}`);
    await bob.start();
    try {
      await eventually(() => alice.isAuthenticated && bob.isAuthenticated);
    } catch {
      throw new Error(JSON.stringify({
        alice: alice.isAuthenticated,
        bob: bob.isAuthenticated,
        authErrors,
        messages: hub.messages.map(({ from, to, message }) => `${from}->${to}:${message.kind}`),
      }));
    }

    await host.submit({
      type: "chat.message",
      audience: { kind: "seats", seatIds: [aliceInvite.seatId] },
      payload: { message: "诱饵秘密：银钥匙在钟内", format: "plain" },
    });
    await eventually(() => alice.lastContiguousSequence === 1 && bob.lastContiguousSequence === 1);

    expect((await aliceRepository.listEventViewsV2(hostRoom.id))[0]?.view).toBe("full");
    expect((await bobRepository.listEventViewsV2(hostRoom.id))[0]).toMatchObject({
      view: "redacted",
      sequence: 1,
    });
    const bobDiskProjection = JSON.stringify(await bobRepository.listEventViewsV2(hostRoom.id));
    expect(bobDiskProjection).not.toContain("chat.message");
    expect(bobDiskProjection).not.toContain("银钥匙");

    const outboundToAlice = hub.messages.filter(({ from, to }) => from === hostRoom.hostPeerId && to === aliceRoom.localPeerId);
    const authResultIndex = outboundToAlice.findIndex(({ message }) => message.kind === "v2.auth.result" && message.ok);
    const firstRoomDataIndex = outboundToAlice.findIndex(({ message }) =>
      message.kind === "v2.event" || message.kind === "v2.sync.page",
    );
    expect(authResultIndex).toBeGreaterThanOrEqual(0);
    expect(firstRoomDataIndex).toBeGreaterThan(authResultIndex);

    alice.stop();
    bob.stop();
    host.stop();
  });

  it("lets an editor submit wait through the authentication handshake instead of failing", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-peer-authwait", "host", "seat-host");
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: new MemoryRepository(),
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    await host.start();
    const invite = await host.issueSeatInvitation("Alice", "seat-alice");
    const aliceRoom = playerRoom(invite, "alice-peer-authwait");
    await saveLocalSeatSecret(aliceRoom.id, invite.seatId, invite.seatSecret);
    const alice = new RoomSessionV2({
      room: aliceRoom,
      displayName: "Alice",
      repository: new MemoryRepository(),
      transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId),
    });
    await alice.start();

    // Submit immediately: the handshake has not settled yet, but a player who
    // just clicked 带入房间 should be carried through it, not bounced.
    const submitted = alice.submitConfirmed({
      type: "chat.message",
      audience: { kind: "room" },
      payload: { message: "认证完成前提交的内容", format: "plain" },
    });
    await expect(submitted).resolves.toBeTruthy();
    expect(alice.isAuthenticated).toBe(true);
    alice.stop();
    host.stop();
  });

  it("keeps issued seats visible while offline and refreshes presence after invitation changes", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-seat-roster-v2", "host", "seat-host-roster");
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: new MemoryRepository(),
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    const snapshots: SeatV2[][] = [];
    host.onPresence = (seats) => snapshots.push(structuredClone(seats));
    await host.start();

    const invitation = await host.issueSeatInvitation("尚未加入的 Alice", "seat-offline-alice");
    expect(invitation.roomName).toBe(hostRoom.name);
    expect(snapshots.at(-1)).toEqual(expect.arrayContaining([
      expect.objectContaining({ seatId: hostRoom.hostSeatId, role: "host", peerId: hostRoom.localPeerId }),
      expect.objectContaining({ seatId: invitation.seatId, role: "player", displayName: "尚未加入的 Alice" }),
    ]));
    expect(snapshots.at(-1)?.find(({ seatId }) => seatId === invitation.seatId)?.peerId).toBeUndefined();

    await saveLocalSeatSecret(invitation.roomId, invitation.seatId, invitation.seatSecret);
    const aliceRoom = playerRoom(invitation, "alice-roster-peer");
    const alice = new RoomSessionV2({
      room: aliceRoom,
      displayName: "Alice",
      repository: new MemoryRepository(),
      transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId),
    });
    await alice.start();
    await eventually(() => snapshots.at(-1)?.some(({ seatId, peerId }) => (
      seatId === invitation.seatId && peerId === aliceRoom.localPeerId
    )) === true);

    alice.stop();
    await eventually(() => {
      const seat = snapshots.at(-1)?.find(({ seatId }) => seatId === invitation.seatId);
      return seat !== undefined && seat.peerId === undefined;
    });

    const rotated = await host.rotateSeatInvitation(invitation.seatId);
    expect(rotated.credentialVersion).toBe(2);
    expect(rotated.roomName).toBe(hostRoom.name);
    expect(snapshots.at(-1)?.some(({ seatId }) => seatId === invitation.seatId)).toBe(true);

    await host.disableSeat(invitation.seatId);
    expect(snapshots.at(-1)?.some(({ seatId }) => seatId === invitation.seatId)).toBe(false);
    host.stop();
  });

  it("kicks a connected player's live session when the KP rotates their invitation", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-rotate-kick-v2", "host", "seat-host-rotate-kick");
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: new MemoryRepository(),
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    const rosterSnapshots: SeatV2[][] = [];
    host.onPresence = (seats) => rosterSnapshots.push(structuredClone(seats));
    await host.start();
    const invitation = await host.issueSeatInvitation("Alice", "seat-rotate-kick-alice");
    await saveLocalSeatSecret(invitation.roomId, invitation.seatId, invitation.seatSecret);
    const aliceRoom = playerRoom(invitation, "rotate-kick-alice-peer");
    const alice = new RoomSessionV2({
      room: aliceRoom,
      displayName: "Alice",
      repository: new MemoryRepository(),
      transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId),
    });
    const authStates: string[] = [];
    alice.onAuthenticationState = (state) => authStates.push(state);
    const errors: string[] = [];
    alice.onError = (message) => errors.push(message);
    await alice.start();
    await eventually(() => alice.isAuthenticated);

    await host.rotateSeatInvitation(invitation.seatId);
    await eventually(() => !alice.isAuthenticated);
    expect(authStates.at(-1)).toBe("failed");
    expect(errors.some((message) => message.includes("邀请可能已轮换"))).toBe(true);
    expect(hub.messages.some(({ from, to, message }) => (
      from === hostRoom.hostPeerId && to === aliceRoom.localPeerId
      && message.kind === "v2.auth.result" && !message.ok
    ))).toBe(true);
    expect(rosterSnapshots.at(-1)?.find(({ seatId }) => seatId === invitation.seatId)?.peerId).toBeUndefined();
    await expect(alice.submit({
      type: "chat.message",
      audience: { kind: "room" },
      payload: { message: "zombie", format: "plain" },
    })).rejects.toThrow(/席位认证完成前/);

    alice.stop();
    host.stop();
  });

  it("reconnects a stable seat from a new peer and resumes at its contiguous cursor", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-reconnect-v2", "host", "seat-host-reconnect");
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: new MemoryRepository(),
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    await host.start();
    const invitation = await host.issueSeatInvitation("Stable Alice", "seat-stable-alice");
    await saveLocalSeatSecret(invitation.roomId, invitation.seatId, invitation.seatSecret);
    const playerRepository = new MemoryRepository();
    const firstRoom = playerRoom(invitation, "alice-old-peer");
    const first = new RoomSessionV2({
      room: firstRoom,
      displayName: "Alice",
      repository: playerRepository,
      transport: hub.create(participant(firstRoom, "Alice"), hostRoom.hostPeerId),
    });
    await first.start();
    await eventually(() => first.isAuthenticated);
    await host.submit({
      type: "chat.message",
      audience: { kind: "room" },
      payload: { message: "before reconnect", format: "plain" },
    });
    await eventually(() => first.lastContiguousSequence === 1);
    first.stop();

    const secondRoom = { ...firstRoom, localPeerId: "alice-new-peer", updatedAt: new Date().toISOString() };
    const second = new RoomSessionV2({
      room: secondRoom,
      displayName: "Alice renamed locally",
      repository: playerRepository,
      transport: hub.create(participant(secondRoom, "Alice renamed in relay"), hostRoom.hostPeerId),
    });
    await second.start();
    await eventually(() => second.isAuthenticated);
    expect(second.lastContiguousSequence).toBe(1);

    await host.submit({
      type: "chat.message",
      audience: { kind: "room" },
      payload: { message: "after reconnect", format: "plain" },
    });
    await eventually(() => second.lastContiguousSequence === 2);
    expect((await playerRepository.listEventViewsV2(hostRoom.id))).toHaveLength(2);

    second.stop();
    host.stop();
  });

  it("reauthenticates the same live session after the relay connection returns", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-live-reauth-v2", "host", "seat-host-live-reauth");
    const hostTransport = hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId);
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: new MemoryRepository(),
      transport: hostTransport,
    });
    await host.start();
    const invitation = await host.issueSeatInvitation("Alice", "seat-live-reauth-alice");
    await saveLocalSeatSecret(invitation.roomId, invitation.seatId, invitation.seatSecret);
    const playerRoomRecord = playerRoom(invitation, "alice-live-reauth-peer");
    const player = new RoomSessionV2({
      room: playerRoomRecord,
      displayName: "Alice",
      repository: new MemoryRepository(),
      transport: hub.create(participant(playerRoomRecord, "Alice"), hostRoom.hostPeerId),
    });
    await player.start();
    await eventually(() => player.isAuthenticated);

    hostTransport.stop();
    await eventually(() => !player.isAuthenticated);
    await hostTransport.start();
    await eventually(() => player.isAuthenticated);

    await host.submit({
      type: "chat.message",
      audience: { kind: "room" },
      payload: { message: "reauthenticated", format: "plain" },
    });
    await eventually(() => player.lastContiguousSequence === 1);
    expect(player.world.lastSequence).toBe(1);

    player.stop();
    host.stop();
  });

  it.each(["host", "player", "both"])("continues authenticated play when only the %s relay socket is lost and direct reachability survives", async (disconnected) => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord(`direct-survival-host-${disconnected}`, "host", `direct-survival-seat-${disconnected}`);
    const hostTransport = hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId);
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository: new MemoryRepository(), transport: hostTransport });
    const playerRepository = new MemoryRepository();
    let player: RoomSessionV2 | undefined;
    try {
      await host.start();
      const invitation = await host.issueSeatInvitation("Alice", `direct-player-seat-${disconnected}`);
      await saveLocalSeatSecret(invitation.roomId, invitation.seatId, invitation.seatSecret);
      const joinedRoom = playerRoom(invitation, `direct-player-peer-${disconnected}`);
      const playerTransport = hub.create(participant(joinedRoom, "Alice"), hostRoom.hostPeerId);
      player = new RoomSessionV2({ room: joinedRoom, displayName: "Alice", repository: playerRepository, transport: playerTransport });
      await player.start();
      await eventually(() => player!.isAuthenticated);
      const handshakes = () => hub.messages.filter(({ message }) => message.kind === "v2.auth.hello").length;
      const before = handshakes();
      // This is the transport's surviving-DataChannel contract: relay state
      // changes, but the authenticated peer remains reachable in presence.
      if (disconnected !== "player") hostTransport.onRelayStateChange?.(false);
      if (disconnected !== "host") playerTransport.onRelayStateChange?.(false);
      hub.presence();
      expect(player.isAuthenticated).toBe(true);
      expect(handshakes()).toBe(before);
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "The scene continues over the surviving path", format: "plain" } });
      await eventually(() => player!.lastContiguousSequence === 1);
      await player.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "The investigator can still act", format: "plain" } });
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "host" }, payload: { message: "DIRECT_SURVIVAL_KEEPER_SECRET", format: "plain" } });
      await eventually(() => player!.lastContiguousSequence === 3);
      expect(JSON.stringify(await playerRepository.listEventViewsV2(hostRoom.id))).not.toContain("DIRECT_SURVIVAL_KEEPER_SECRET");
      // Losing the remaining path must still pause and later authenticate again.
      playerTransport.stop();
      hostTransport.onPresence?.([participant(hostRoom, "KP")]);
      playerTransport.onPresence?.([participant(joinedRoom, "Alice")]);
      expect(player.isAuthenticated).toBe(false);
      await playerTransport.start();
      await eventually(() => player!.isAuthenticated);
      await player.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "Reconnected", format: "plain" } });
      expect(host.world.lastSequence).toBe(4);
    } finally { player?.stop(); host.stop(); }
  });

  it("paginates at 500 events and enforces the 4 MiB page ceiling", () => {
    const views = Array.from({ length: 501 }, (_, index): RoomEventViewV2 => ({
      view: "redacted",
      protocolVersion: 2,
      roomId: "room_v2_pagination",
      eventId: uuidFor(index + 1),
      sequence: index + 1,
      occurredAt: "2026-01-01T00:00:00.000Z",
    }));
    const pages = paginateRoomEventViewsV2(views);
    expect(pages.map((page) => page.length)).toEqual([500, 1]);
    for (const page of pages) {
      const envelope = { kind: "v2.sync.page", requestId: "00000000-0000-4000-8000-000000000000", pageIndex: 99_999, pageCount: 100_000, views: page };
      expect(new TextEncoder().encode(JSON.stringify(envelope)).byteLength).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
  });

  it("retries only the unacknowledged sync page and accepts a duplicate-page ACK", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-sync-retry-v2", "host", "seat-host-sync");
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository: new MemoryRepository(), transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId), syncPageTimeoutMs: 20 });
    await host.start();
    await host.submit({ type: "chat.message", audience: { kind: "room" }, payload: { message: "history", format: "plain" } });
    const invite = await host.issueSeatInvitation("Alice", "seat-sync-retry");
    await saveLocalSeatSecret(hostRoom.id, invite.seatId, invite.seatSecret);
    const aliceRoom = playerRoom(invite, "sync-retry-peer");
    const alice = new RoomSessionV2({ room: aliceRoom, displayName: "Alice", repository: new MemoryRepository(), transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId), syncPageTimeoutMs: 20 });
    hub.dropOnce = (from, _to, message) => from === aliceRoom.localPeerId && message.kind === "v2.sync.ack";
    await alice.start();
    await eventually(() => alice.lastContiguousSequence === 1);
    await eventually(() => hub.messages.filter(({ from, to, message }) => from === hostRoom.hostPeerId && to === aliceRoom.localPeerId && message.kind === "v2.sync.page" && message.pageIndex === 0).length >= 2);
    const pages = hub.messages.filter(({ from, to, message }) => from === hostRoom.hostPeerId && to === aliceRoom.localPeerId && message.kind === "v2.sync.page");
    expect(pages.every(({ message }) => message.kind === "v2.sync.page" && message.pageIndex === 0)).toBe(true);
    expect(hub.messages.filter(({ from, message }) => from === aliceRoom.localPeerId && message.kind === "v2.sync.request")).toHaveLength(1);
    alice.stop(); host.stop();
  });

  it("serves an asset only after that seat received a full referencing event", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-peer-v2", "host", "seat-host");
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: new MemoryRepository(),
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    await host.start();
    const aliceInvite = await host.issueSeatInvitation("Alice", "seat-asset-alice");
    const bobInvite = await host.issueSeatInvitation("Bob", "seat-asset-bob");
    const aliceRoom = playerRoom(aliceInvite, "asset-alice-peer");
    const bobRoom = playerRoom(bobInvite, "asset-bob-peer");
    await saveLocalSeatSecret(hostRoom.id, aliceInvite.seatId, aliceInvite.seatSecret);
    await saveLocalSeatSecret(hostRoom.id, bobInvite.seatId, bobInvite.seatSecret);
    const alice = new RoomSessionV2({ room: aliceRoom, displayName: "Alice", repository: new MemoryRepository(), transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId) });
    const bob = new RoomSessionV2({ room: bobRoom, displayName: "Bob", repository: new MemoryRepository(), transport: hub.create(participant(bobRoom, "Bob"), hostRoom.hostPeerId) });
    await alice.start();
    await bob.start();
    await eventually(() => alice.isAuthenticated && bob.isAuthenticated);

    const bytes = new TextEncoder().encode("authorized audio bytes");
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (value) => value.toString(16).padStart(2, "0")).join("");
    const asset = { schemaVersion: 1 as const, assetId: `sha256:${hash}` as const, mediaType: "audio/mpeg", byteLength: bytes.byteLength };
    host.enableAssetTransfers({
      readLocalChunk: async ({ offset, length }) => bytes.slice(offset, offset + length),
      finalizeReceivedAsset: async () => { throw new Error("host must not receive its own asset"); },
    });
    let aliceReceived = "";
    const bobErrors: string[] = [];
    alice.enableAssetTransfers({
      readLocalChunk: async () => new Uint8Array(),
      finalizeReceivedAsset: async ({ chunks }) => { aliceReceived = new TextDecoder().decode(concatChunks(chunks)); },
    });
    bob.enableAssetTransfers({
      readLocalChunk: async () => new Uint8Array(),
      finalizeReceivedAsset: async () => { throw new Error("unauthorized asset finalized"); },
      onEvent: (event) => { if (event.kind === "error") bobErrors.push(event.code); },
    });

    await host.submit({
      type: "artifact.upserted",
      audience: { kind: "seats", seatIds: [aliceInvite.seatId] },
      payload: {
        artifact: {
          schemaVersion: 2,
          artifactId: "artifact-audio-secret",
          revision: 1,
          kind: "ambience-audio",
          title: "Alice audio",
          description: "",
          body: "",
          attachments: [asset],
          audience: { kind: "seats", seatIds: [aliceInvite.seatId] },
          locked: true,
          archived: false,
          extensions: {},
        },
      },
    });
    await eventually(() => alice.lastContiguousSequence === 1 && bob.lastContiguousSequence === 1);
    alice.requestAssetFromHost(asset);
    bob.requestAssetFromHost(asset);
    await eventually(() => aliceReceived.length > 0 && bobErrors.length > 0);
    expect(aliceReceived).toBe("authorized audio bytes");
    expect(bobErrors).toContain("FORBIDDEN");

    alice.stop();
    bob.stop();
    host.stop();
  });

  it("waits for every online audience seat to confirm an exact prefetched asset", async () => {
    const hub = new MemoryTransportHub();
    const hostRepository = new MemoryRepository();
    const hostRoom = roomRecord("host-audio-ready", "host", "seat-host-audio-ready");
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: hostRepository,
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    await host.start();
    const aliceInvite = await host.issueSeatInvitation("Alice", "seat-audio-ready-alice");
    const bobInvite = await host.issueSeatInvitation("Bob", "seat-audio-ready-bob");
    await saveLocalSeatSecret(hostRoom.id, aliceInvite.seatId, aliceInvite.seatSecret);
    await saveLocalSeatSecret(hostRoom.id, bobInvite.seatId, bobInvite.seatSecret);
    const aliceRoom = playerRoom(aliceInvite, "audio-ready-alice-peer");
    const bobRoom = playerRoom(bobInvite, "audio-ready-bob-peer");
    const alice = new RoomSessionV2({ room: aliceRoom, displayName: "Alice", repository: new MemoryRepository(), transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId) });
    const bob = new RoomSessionV2({ room: bobRoom, displayName: "Bob", repository: new MemoryRepository(), transport: hub.create(participant(bobRoom, "Bob"), hostRoom.hostPeerId) });
    await alice.start();
    await bob.start();
    await eventually(() => alice.isAuthenticated && bob.isAuthenticated);

    const asset = {
      schemaVersion: 1 as const,
      assetId: `sha256:${"c".repeat(64)}` as const,
      mediaType: "audio/ogg",
      byteLength: 1_024,
    };
    await host.submit({
      type: "artifact.upserted",
      audience: { kind: "room" },
      payload: {
        artifact: {
          schemaVersion: 2,
          artifactId: "artifact-audio-ready",
          revision: 1,
          kind: "ambience-audio",
          title: "Ready audio",
          description: "",
          body: "",
          attachments: [asset],
          audience: { kind: "room" },
          locked: true,
          archived: false,
          extensions: {},
        },
      },
    });
    await eventually(() => alice.lastContiguousSequence === 1 && bob.lastContiguousSequence === 1);

    let settled = false;
    const ready = host.waitForAssetReady(asset, { kind: "room" }, 5_000)
      .then(() => { settled = true; });
    expect(alice.announceAssetReady(asset)).toBe(true);
    await eventually(() => hub.messages.some(({ from, message }) => from === aliceRoom.localPeerId && message.kind === "asset.ready"));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(bob.announceAssetReady(asset)).toBe(true);
    await ready;
    expect(settled).toBe(true);

    alice.stop();
    bob.stop();
    host.stop();
  });

  it("keeps exact seat asset grants across a host session restart", async () => {
    const hub = new MemoryTransportHub();
    const hostRepository = new MemoryRepository();
    const hostRoom = roomRecord("host-restart-assets", "host", "seat-host-restart-assets");
    const firstHost = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: hostRepository,
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    await firstHost.start();
    const invitation = await firstHost.issueSeatInvitation("Alice", "seat-restart-asset-alice");
    await saveLocalSeatSecret(hostRoom.id, invitation.seatId, invitation.seatSecret);
    const aliceRoom = playerRoom(invitation, "restart-asset-alice-peer");
    const alice = new RoomSessionV2({
      room: aliceRoom,
      displayName: "Alice",
      repository: new MemoryRepository(),
      transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId),
    });
    await alice.start();
    await eventually(() => alice.isAuthenticated);

    const bytes = new TextEncoder().encode("restart-persistent asset grant");
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (value) => value.toString(16).padStart(2, "0")).join("");
    const asset = { schemaVersion: 1 as const, assetId: `sha256:${hash}` as const, mediaType: "audio/mpeg" as const, byteLength: bytes.byteLength };
    await firstHost.submit({
      type: "artifact.upserted",
      audience: { kind: "seats", seatIds: [invitation.seatId] },
      payload: { artifact: { schemaVersion: 2, artifactId: "restart-grant-artifact", revision: 1, kind: "file", title: "Restart grant", description: "", body: "", attachments: [asset], audience: { kind: "seats", seatIds: [invitation.seatId] }, locked: false, archived: false, extensions: {} } },
    });
    await eventually(() => alice.lastContiguousSequence === 1);
    firstHost.stop();
    await eventually(() => !alice.isAuthenticated);

    const restartedHost = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: hostRepository,
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    restartedHost.enableAssetTransfers({
      readLocalChunk: async ({ offset, length }) => bytes.slice(offset, offset + length),
      finalizeReceivedAsset: async () => { throw new Error("host should only serve this asset"); },
    });
    let received = "";
    const errors: string[] = [];
    alice.enableAssetTransfers({
      readLocalChunk: async () => new Uint8Array(),
      finalizeReceivedAsset: async ({ chunks }) => { received = new TextDecoder().decode(concatChunks(chunks)); },
      onEvent: (event) => { if (event.kind === "error") errors.push(event.code); },
    });
    await restartedHost.start();
    await eventually(() => alice.isAuthenticated);
    alice.requestAssetFromHost(asset);
    await eventually(() => received.length > 0);
    expect(received).toBe("restart-persistent asset grant");

    alice.requestAssetFromHost({ ...asset, mediaType: "audio/ogg" });
    await eventually(() => errors.includes("FORBIDDEN"));
    alice.stop();
    restartedHost.stop();
  });

  it("pulls a player attachment into the host before sequencing and then serves it to another seat", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-upload-v2", "host", "seat-host");
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository: new MemoryRepository(), transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId) });
    await host.start();
    const aliceInvite = await host.issueSeatInvitation("Alice", "seat-upload-alice");
    const bobInvite = await host.issueSeatInvitation("Bob", "seat-upload-bob");
    await saveLocalSeatSecret(hostRoom.id, aliceInvite.seatId, aliceInvite.seatSecret);
    await saveLocalSeatSecret(hostRoom.id, bobInvite.seatId, bobInvite.seatSecret);
    const aliceRoom = playerRoom(aliceInvite, "upload-alice-peer");
    const bobRoom = playerRoom(bobInvite, "upload-bob-peer");
    const alice = new RoomSessionV2({ room: aliceRoom, displayName: "Alice", repository: new MemoryRepository(), transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId) });
    const bob = new RoomSessionV2({ room: bobRoom, displayName: "Bob", repository: new MemoryRepository(), transport: hub.create(participant(bobRoom, "Bob"), hostRoom.hostPeerId) });
    await alice.start(); await bob.start();
    await eventually(() => alice.isAuthenticated && bob.isAuthenticated);

    const bytes = new TextEncoder().encode("player-owned attachment");
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (value) => value.toString(16).padStart(2, "0")).join("");
    const asset = { schemaVersion: 1 as const, assetId: `sha256:${hash}` as const, mediaType: "audio/mpeg", byteLength: bytes.byteLength };
    let hostBytes: Uint8Array | undefined;
    host.enableAssetTransfers({
      hasLocalAsset: async () => hostBytes !== undefined,
      readLocalChunk: async ({ offset, length }) => hostBytes!.slice(offset, offset + length),
      finalizeReceivedAsset: async ({ chunks }) => { hostBytes = concatChunks(chunks); },
    });
    let aliceReads = 0;
    alice.enableAssetTransfers({ readLocalChunk: async ({ offset, length }) => { aliceReads += 1; return bytes.slice(offset, offset + length); }, finalizeReceivedAsset: async () => undefined, hasLocalAsset: async () => true });
    let bobReceived = "";
    bob.enableAssetTransfers({ readLocalChunk: async () => new Uint8Array(), finalizeReceivedAsset: async ({ chunks }) => { bobReceived = new TextDecoder().decode(concatChunks(chunks)); } });

    await alice.submitConfirmed({ type: "artifact.upserted", audience: { kind: "room" }, payload: { artifact: { schemaVersion: 2, artifactId: "player-upload-artifact", revision: 1, kind: "file", title: "Player file", description: "", body: "", attachments: [asset], audience: { kind: "room" }, locked: false, archived: false, extensions: {} } } });
    expect(new TextDecoder().decode(hostBytes)).toBe("player-owned attachment");
    expect(host.world.artifacts.has("player-upload-artifact")).toBe(true);
    const readsAfterUpload = aliceReads;
    await alice.submitConfirmed({ type: "artifact.upserted", audience: { kind: "room" }, payload: { artifact: { ...host.world.artifacts.get("player-upload-artifact")!, revision: 2, title: "Player file edited" } } });
    expect(aliceReads).toBe(readsAfterUpload);
    await eventually(() => bob.world.artifacts.has("player-upload-artifact"));
    bob.requestAssetFromHost(asset);
    await eventually(() => bobReceived.length > 0);
    expect(bobReceived).toBe("player-owned attachment");
    alice.stop(); bob.stop(); host.stop();
  });

  it("rejects a player attachment whose bytes fail the exact descriptor without sequencing an event", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-bad-upload-v2", "host", "seat-host");
    const host = new RoomSessionV2({ room: hostRoom, displayName: "KP", repository: new MemoryRepository(), transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId) });
    await host.start();
    const invite = await host.issueSeatInvitation("Alice", "seat-bad-upload");
    await saveLocalSeatSecret(hostRoom.id, invite.seatId, invite.seatSecret);
    const aliceRoom = playerRoom(invite, "bad-upload-peer");
    const alice = new RoomSessionV2({ room: aliceRoom, displayName: "Alice", repository: new MemoryRepository(), transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId) });
    await alice.start(); await eventually(() => alice.isAuthenticated);
    const expected = new TextEncoder().encode("expected bytes");
    const corrupted = new TextEncoder().encode("corruptd bytes");
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", expected)), (value) => value.toString(16).padStart(2, "0")).join("");
    const asset = { schemaVersion: 1 as const, assetId: `sha256:${hash}` as const, mediaType: "audio/mpeg", byteLength: expected.byteLength };
    host.enableAssetTransfers({ hasLocalAsset: async () => false, readLocalChunk: async () => new Uint8Array(), finalizeReceivedAsset: async () => { throw new Error("hash failure must precede finalize"); } });
    alice.enableAssetTransfers({ readLocalChunk: async ({ offset, length }) => corrupted.slice(offset, offset + length), finalizeReceivedAsset: async () => undefined, hasLocalAsset: async () => true });
    await expect(alice.submitConfirmed({ type: "artifact.upserted", audience: { kind: "room" }, payload: { artifact: { schemaVersion: 2, artifactId: "bad-player-upload", revision: 1, kind: "file", title: "Bad", description: "", body: "", attachments: [asset], audience: { kind: "room" }, locked: false, archived: false, extensions: {} } } })).rejects.toThrow();
    expect(host.world.artifacts.has("bad-player-upload")).toBe(false);
    expect(host.lastContiguousSequence).toBe(0);
    hub.deliver(hostRoom.hostPeerId, aliceRoom.localPeerId, { kind: "asset.request", transferId: "post-command-abuse", asset });
    await eventually(() => hub.messages.some(({ from, to, message }) => from === aliceRoom.localPeerId && to === hostRoom.hostPeerId && message.kind === "asset.error" && message.transferId === "post-command-abuse"));
    expect(hub.messages.some(({ message }) => message.kind === "asset.error" && message.transferId === "post-command-abuse" && message.code === "FORBIDDEN")).toBe(true);
    alice.stop(); host.stop();
  });

  it("waits for authoritative confirmation and exposes revision conflicts to editors", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-peer-v2", "host", "seat-host");
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: new MemoryRepository(),
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    await host.start();
    const invitation = await host.issueSeatInvitation("Alice", "seat-confirmed-alice");
    await saveLocalSeatSecret(invitation.roomId, invitation.seatId, invitation.seatSecret);
    const aliceRoom = playerRoom(invitation, "confirmed-alice-peer");
    const alice = new RoomSessionV2({
      room: aliceRoom,
      displayName: "Alice",
      repository: new MemoryRepository(),
      transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId),
    });
    await alice.start();
    await eventually(() => alice.isAuthenticated);

    const artifact = {
      schemaVersion: 2 as const,
      artifactId: "artifact-confirmed-edit",
      revision: 1,
      kind: "clue" as const,
      title: "初始标题",
      description: "",
      body: "初始正文",
      attachments: [],
      audience: { kind: "room" as const },
      locked: false,
      archived: false,
      extensions: {},
    };
    await host.submit({ type: "artifact.upserted", audience: artifact.audience, payload: { artifact } });
    await eventually(() => alice.world.artifacts.get(artifact.artifactId)?.revision === 1);

    await host.submit({
      type: "artifact.upserted",
      audience: artifact.audience,
      payload: { artifact: { ...artifact, revision: 2, body: "KP 已保存的正文" } },
    });
    await eventually(() => alice.world.artifacts.get(artifact.artifactId)?.revision === 2);

    const rejected = alice.submitConfirmed({
      type: "artifact.upserted",
      audience: artifact.audience,
      payload: { artifact: { ...artifact, revision: 2, body: "Alice 的并发正文" } },
    });
    await expect(rejected).rejects.toMatchObject({
      name: "RoomCommandRejectedError",
      code: "CONFLICT",
    } satisfies Partial<RoomCommandRejectedError>);

    alice.stop();
    host.stop();
  });

  it("returns FORBIDDEN for paused or closed NPC panels and requires a new session after close", async () => {
    const hub = new MemoryTransportHub();
    const hostRoom = roomRecord("host-peer-v2", "host", "seat-host");
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: new MemoryRepository(),
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
    });
    await host.start();
    const invitation = await host.issueSeatInvitation("Alice", "seat-npc-alice");
    await saveLocalSeatSecret(invitation.roomId, invitation.seatId, invitation.seatSecret);
    const aliceRoom = playerRoom(invitation, "npc-alice-peer");
    const alice = new RoomSessionV2({
      room: aliceRoom,
      displayName: "Alice",
      repository: new MemoryRepository(),
      transport: hub.create(participant(aliceRoom, "Alice"), hostRoom.hostPeerId),
    });
    await alice.start();
    await eventually(() => alice.isAuthenticated);

    const audience = { kind: "seats" as const, seatIds: [invitation.seatId] };
    const npc = {
      schemaVersion: 2 as const,
      entityId: "npc-doorkeeper-lifecycle",
      revision: 1,
      kind: "npc" as const,
      name: "守门人",
      description: "脸色苍白。",
      artifactIds: [],
      audience: { kind: "room" as const },
      data: {},
      extensions: {},
    };
    const active = {
      schemaVersion: 1 as const,
      sessionId: "npc-session-lifecycle",
      revision: 1,
      npcEntityId: npc.entityId,
      title: "与守门人交谈",
      description: "定向交谈",
      status: "active" as const,
      audience,
      provider: "codex" as const,
      model: "",
      autoReply: false,
      mode: "shadow" as const,
      pinnedContext: [],
      startedAt: "2026-08-29T12:00:00.000Z",
      extensions: {},
    };
    await host.submitConfirmed({ type: "entity.upserted", audience: npc.audience, payload: { entity: npc } });
    await host.submitConfirmed({ type: "npc.session.upserted", audience, payload: { session: active } });
    await eventually(() => alice.world.npcSessions.get(active.sessionId)?.status === "active");

    const paused = { ...active, revision: 2, status: "paused" as const };
    await host.submitConfirmed({ type: "npc.session.upserted", audience, payload: { session: paused } });
    await eventually(() => alice.world.npcSessions.get(active.sessionId)?.status === "paused");
    const sequenceWhilePaused = host.lastContiguousSequence;
    await expect(alice.submitConfirmed({
      type: "npc.session.message",
      audience,
      payload: { sessionId: active.sessionId, messageId: uuidFor(901), role: "human", speakerSeatId: invitation.seatId, spokenText: "暂停期间的问题" },
    })).rejects.toMatchObject({ name: "RoomCommandRejectedError", code: "FORBIDDEN" } satisfies Partial<RoomCommandRejectedError>);
    expect(host.lastContiguousSequence).toBe(sequenceWhilePaused);
    expect(host.world.npcMessages.get(active.sessionId)).toBeUndefined();

    const resumed = { ...paused, revision: 3, status: "active" as const };
    await host.submitConfirmed({ type: "npc.session.upserted", audience, payload: { session: resumed } });
    await alice.submitConfirmed({
      type: "npc.session.message",
      audience,
      payload: { sessionId: active.sessionId, messageId: uuidFor(902), role: "human", speakerSeatId: invitation.seatId, spokenText: "恢复后的问题" },
    });
    await eventually(() => host.world.npcMessages.get(active.sessionId)?.length === 1);

    const closed = {
      ...resumed,
      revision: 4,
      status: "closed" as const,
      autoReply: false,
      endedAt: "2026-08-29T12:05:00.000Z",
    };
    await host.submitConfirmed({ type: "npc.session.upserted", audience, payload: { session: closed } });
    await eventually(() => alice.world.npcSessions.get(active.sessionId)?.status === "closed");
    const sequenceAfterClose = host.lastContiguousSequence;
    await expect(alice.submitConfirmed({
      type: "npc.session.message",
      audience,
      payload: { sessionId: active.sessionId, messageId: uuidFor(903), role: "human", speakerSeatId: invitation.seatId, spokenText: "结束后的问题" },
    })).rejects.toMatchObject({ name: "RoomCommandRejectedError", code: "FORBIDDEN" } satisfies Partial<RoomCommandRejectedError>);
    expect(host.lastContiguousSequence).toBe(sequenceAfterClose);
    expect(host.world.npcMessages.get(active.sessionId)).toHaveLength(1);

    await expect(host.submitConfirmed({
      type: "npc.session.upserted",
      audience,
      payload: { session: { ...resumed, revision: 5 } },
    })).rejects.toThrow(/closed NPC session .* cannot be updated/i);
    const replacement = { ...active, sessionId: "npc-session-replacement", title: "新的定向交谈" };
    await host.submitConfirmed({ type: "npc.session.upserted", audience, payload: { session: replacement } });
    await alice.submitConfirmed({
      type: "npc.session.message",
      audience,
      payload: { sessionId: replacement.sessionId, messageId: uuidFor(904), role: "human", speakerSeatId: invitation.seatId, spokenText: "新会话的问题" },
    });
    await eventually(() => host.world.npcMessages.get(replacement.sessionId)?.length === 1);
    expect(host.world.npcSessions.get(active.sessionId)?.status).toBe("closed");
    expect(host.world.npcSessions.get(replacement.sessionId)?.status).toBe("active");

    alice.stop();
    host.stop();
  });

  it("runs a complete KP/player investigation from map staging through an authorized check and shared clue", async () => {
    const hub = new MemoryTransportHub();
    const hostRepository = new MemoryRepository();
    const playerRepository = new MemoryRepository();
    const hostRoom = roomRecord("host-full-session", "host", "seat-host-full-session");
    const rngValues = [4, 2]; // 24 on 1d100
    const host = new RoomSessionV2({
      room: hostRoom,
      displayName: "KP",
      repository: hostRepository,
      transport: hub.create(participant(hostRoom, "KP"), hostRoom.hostPeerId),
      rng: () => rngValues.shift() ?? 0,
    });
    await host.start();
    const invitation = await host.issueSeatInvitation("记者玩家", "seat-investigator");
    await saveLocalSeatSecret(invitation.roomId, invitation.seatId, invitation.seatSecret);
    const joinedRoom = playerRoom(invitation, "peer-investigator");
    const player = new RoomSessionV2({
      room: joinedRoom,
      displayName: "记者玩家",
      repository: playerRepository,
      transport: hub.create(participant(joinedRoom, "记者玩家"), hostRoom.hostPeerId),
    });
    await player.start();
    await eventually(() => player.isAuthenticated);

    const roomAudience = { kind: "room" as const };
    const character = scenarioCharacter(invitation.seatId);
    await player.submitConfirmed({ type: "character.updated", audience: roomAudience, payload: { character } });
    await host.submitConfirmed({ type: "module.switched", audience: roomAudience, payload: { moduleId: "module-terminal-opus", revision: 1, title: "通往天国的终幕曲" } });
    const background = { schemaVersion: 1 as const, assetId: `sha256:${"b".repeat(64)}` as const, mediaType: "image/webp", byteLength: 1_024, width: 1_600, height: 900 };
    await host.submitConfirmed({ type: "artifact.upserted", audience: roomAudience, payload: { artifact: { schemaVersion: 2, artifactId: "artifact-map-background", revision: 1, kind: "map-background", title: "剧院地图", description: "", body: "", attachments: [], asset: background, audience: roomAudience, locked: true, archived: false, extensions: {} } } });
    await host.submitConfirmed({ type: "board.created", audience: roomAudience, payload: { board: { schemaVersion: 1, boardId: "board-theater-map", revision: 1, kind: "map", name: "终幕剧院", description: "", audience: roomAudience, logicalSize: { width: 1_600, height: 900 }, backgroundArtifactId: "artifact-map-background", archived: false, items: [], edges: [], extensions: {} } } });

    const scene = { schemaVersion: 2 as const, entityId: "scene-backstage", revision: 1, kind: "scene" as const, name: "后台唱片室", description: "", artifactIds: [], audience: roomAudience, data: { sourceRef: { moduleId: "module-terminal-opus", revision: 1, kind: "scene", id: "scene-source-backstage" } }, extensions: {} };
    const investigator = { schemaVersion: 2 as const, entityId: "entity-investigator", revision: 1, kind: "character" as const, name: character.name, description: character.occupation, artifactIds: [], audience: roomAudience, data: { characterId: character.id, ownerSeatId: invitation.seatId, roomRole: "character-token" }, extensions: {} };
    await host.submitConfirmed({ type: "entity.upserted", audience: roomAudience, payload: { entity: scene } });
    await host.submitConfirmed({ type: "board.item.upserted", audience: roomAudience, payload: { boardId: "board-theater-map", boardRevision: 2, item: boardEntityItem("item-scene", scene.entityId, scene.name, { x: 900, y: 430 }, true, { width: 420, height: 260 }) } });
    await host.submitConfirmed({ type: "entity.upserted", audience: roomAudience, payload: { entity: investigator } });
    await host.submitConfirmed({ type: "board.item.upserted", audience: roomAudience, payload: { boardId: "board-theater-map", boardRevision: 3, item: boardEntityItem("item-investigator", investigator.entityId, investigator.name, { x: 180, y: 720 }, false, { width: 130, height: 130 }) } });
    await player.submitConfirmed({ type: "board.item.upserted", audience: roomAudience, payload: { boardId: "board-theater-map", boardRevision: 4, item: boardEntityItem("item-investigator", investigator.entityId, investigator.name, { x: 900, y: 430 }, false, { width: 130, height: 130 }) } });

    await host.submitConfirmed({ type: "entity.upserted", audience: roomAudience, payload: { entity: { schemaVersion: 2, entityId: "location-record-room", revision: 1, kind: "location", name: "后台唱片室", description: "积灰的唱片机仍在缓慢旋转，墙上贴着褪色的演出表。", artifactIds: [], audience: roomAudience, data: { sourceRef: { moduleId: "module-terminal-opus", revision: 1, kind: "location", id: "location-source-record-room" } }, extensions: {} } } });
    const npc = { schemaVersion: 2 as const, entityId: "npc-stagehand", revision: 1, kind: "npc" as const, name: "年迈场务", description: "一名不愿直视唱片机的老场务。", artifactIds: [], audience: roomAudience, data: { sourceRef: { moduleId: "module-terminal-opus", revision: 1, kind: "npc", id: "npc-source-stagehand" } }, extensions: {} };
    await host.submitConfirmed({ type: "entity.upserted", audience: roomAudience, payload: { entity: npc } });
    await host.submitConfirmed({ type: "board.item.upserted", audience: roomAudience, payload: { boardId: "board-theater-map", boardRevision: 5, item: boardEntityItem("item-stagehand", npc.entityId, npc.name, { x: 1_020, y: 510 }, false, { width: 150, height: 150 }) } });

    await player.submitConfirmed({ type: "check.requested", audience: roomAudience, payload: { requestId: "check-spot-hidden", characterId: character.id, characterName: character.name, skillName: "侦查", proposedTarget: 60, reason: "检查唱片机内部是否藏有夹层" } });
    await host.submitConfirmed({ type: "check.authorized", audience: roomAudience, payload: { requestId: "check-spot-hidden", target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "可以，进行一次普通侦查检定。" } });
    await player.rollDice({ expression: "1d100", reason: "侦查：检查唱片机夹层", bonusDice: 0, penaltyDice: 0, target: 60, requiredDifficulty: "regular", checkRequestId: "check-spot-hidden" });
    await eventually(() => host.world.checkAuthorizations.get("check-spot-hidden")?.resolvedByEventId !== undefined);
    await host.submitConfirmed({ type: "chat.message", audience: roomAudience, payload: { message: "你拆下唱针底座，发现一张写有倒放曲序的便笺。", format: "plain" } });
    await host.submitConfirmed({ type: "artifact.upserted", audience: roomAudience, payload: { artifact: { schemaVersion: 2, artifactId: "clue-reversed-score", revision: 1, kind: "clue", title: "倒放的曲序", description: "唱片机夹层中的便笺", body: "曲目必须从终幕向序曲倒放。", attachments: [], audience: roomAudience, locked: true, archived: false, extensions: { sourceRef: { moduleId: "module-terminal-opus", revision: 1, kind: "clue", id: "clue-source-reversed-score" } } } } });
    await player.submitConfirmed({ type: "clue.claimed", audience: roomAudience, payload: { artifactId: "clue-reversed-score", characterId: character.id, characterName: character.name } });
    await host.submitConfirmed({ type: "board.created", audience: roomAudience, payload: { board: { schemaVersion: 1, boardId: "board-public-clues", revision: 1, kind: "evidence", name: "公开线索板", description: "", audience: roomAudience, logicalSize: { width: 1_600, height: 900 }, archived: false, items: [], edges: [], extensions: {} } } });
    await host.submitConfirmed({ type: "board.item.upserted", audience: roomAudience, payload: { boardId: "board-public-clues", boardRevision: 2, item: { schemaVersion: 1, itemId: "item-reversed-score", reference: { kind: "artifact", artifactId: "clue-reversed-score" }, label: "倒放的曲序", position: { x: 400, y: 280 }, size: { width: 310, height: 180 }, rotationDegrees: 0, scale: 1, zIndex: 0, locked: false, audience: roomAudience, extensions: { roomRole: "clue-card" } } } });

    await eventually(() => player.lastContiguousSequence === host.lastContiguousSequence);
    const playerViews = await playerRepository.listEventViewsV2(hostRoom.id);
    expect(playerViews.every(({ view }) => view === "full")).toBe(true);
    expect(player.world.boards.get("board-theater-map")?.items.find(({ itemId }) => itemId === "item-investigator")?.position).toEqual({ x: 900, y: 430 });
    expect(player.world.entities.get("location-record-room")?.description).toContain("唱片机");
    expect(player.world.entities.get("npc-stagehand")?.description).toContain("老场务");
    const roll = playerViews.flatMap((view) => view.view === "full" && view.event.type === "dice.result" ? [view.event] : [])[0];
    expect(roll?.payload.result).toMatchObject({ total: 24, check: { success: true, target: 60 } });
    expect(player.world.clueClaims.get("clue-reversed-score")?.map(({ characterName }) => characterName)).toEqual([character.name]);
    expect(player.world.boards.get("board-public-clues")?.items[0]?.reference).toEqual({ kind: "artifact", artifactId: "clue-reversed-score" });
    expect(JSON.stringify(playerViews)).not.toContain("keeperNotes");

    player.stop();
    host.stop();
  });
});

it("keeps a creator investigating at A outside a present-only reveal at B while peers and authority retain it", async () => {
  const hub = new MemoryTransportHub();
  const repository = new MemoryRepository();
  const room = roomRecord("private-reveal-host", "host", "private-reveal-creator");
  const host = new RoomSessionV2({ room, displayName: "Creator", repository, transport: hub.create(participant(room, "Creator"), room.hostPeerId) });
  const keeperRepository = new MemoryRepository();
  const presentRepository = new MemoryRepository();
  const secret = "B 地点参与者专属密文";
  const clueId = "private-reveal-clue";
  const activityId = "private-reveal-investigation";
  const emittedHostViews: RoomEventViewV2[][] = [];
  const emittedHostWorlds: string[] = [];
  host.onViews = views => emittedHostViews.push(views);
  host.onWorld = world => emittedHostWorlds.push(JSON.stringify({ activities: world.tableActivities, facts: [...world.tableStory.facts] }));
  let keeper: RoomSessionV2 | undefined;
  let present: RoomSessionV2 | undefined;
  try {
    await host.start();
    await host.initializeSharedTable();
    await host.selectGameRole("investigator");
    const keeperInvite = await host.issueSeatInvitation("Peer KP", "private-reveal-keeper");
    const presentInvite = await host.issueSeatInvitation("Present investigator", "private-reveal-present");
    await saveLocalSeatSecret(room.id, keeperInvite.seatId, keeperInvite.seatSecret);
    await saveLocalSeatSecret(room.id, presentInvite.seatId, presentInvite.seatSecret);
    const keeperRoom = playerRoom(keeperInvite, "private-reveal-keeper-peer");
    const presentRoom = playerRoom(presentInvite, "private-reveal-present-peer");
    keeper = new RoomSessionV2({ room: keeperRoom, displayName: "Peer KP", repository: keeperRepository, transport: hub.create(participant(keeperRoom, "Peer KP"), room.hostPeerId) });
    present = new RoomSessionV2({ room: presentRoom, displayName: "Present investigator", repository: presentRepository, transport: hub.create(participant(presentRoom, "Present investigator"), room.hostPeerId) });
    await keeper.start();
    await present.start();
    await eventually(() => keeper!.isAuthenticated && present!.isAuthenticated && present!.world.members.has(presentInvite.seatId));
    await keeper.selectGameRole("keeper");
    await present.selectGameRole("investigator");
    const creatorSeatId = [...host.authorityWorld.tableSeats.values()].find(seat => seat.occupantSeatId === host.localSeat.seatId)!.tableSeatId;
    const presentSeatId = [...host.authorityWorld.tableSeats.values()].find(seat => seat.occupantSeatId === presentInvite.seatId)!.tableSeatId;
    const creatorCharacter = { ...scenarioCharacter(host.localSeat.seatId), id: "private-reveal-creator-card" };
    const presentCharacter = { ...scenarioCharacter(presentInvite.seatId), id: "private-reveal-present-card" };
    await host.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: creatorSeatId, character: creatorCharacter } });
    await present.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: presentSeatId, character: presentCharacter } });
    const act = (session: RoomSessionV2, action: ActivityAction) => session.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action } });
    for (const locationId of ["A", "B"]) await act(keeper, { kind: "activity.location.publish", locationId, name: locationId, text: `公开地点 ${locationId}`, position: { x: 0, y: 0 } });
    await act(keeper, { kind: "activity.entry.open", activityId: "private-reveal-entry", tableSeatIds: [creatorSeatId, presentSeatId] });
    await act(host, { kind: "activity.entry.ready", activityId: "private-reveal-entry", tableSeatId: creatorSeatId, ready: true });
    await act(present, { kind: "activity.entry.ready", activityId: "private-reveal-entry", tableSeatId: presentSeatId, ready: true });
    await act(keeper, { kind: "activity.entry.selection.open", activityId: "private-reveal-entry" });
    await act(host, { kind: "activity.entry.choose", activityId: "private-reveal-entry", tableSeatId: creatorSeatId, locationId: "A" });
    await act(present, { kind: "activity.entry.choose", activityId: "private-reveal-entry", tableSeatId: presentSeatId, locationId: "B" });
    await act(keeper, { kind: "activity.entry.start", activityId: "private-reveal-entry" });
    await act(keeper, { kind: "activity.investigation.open", activityId, locationId: "B", tableSeatIds: [creatorSeatId, presentSeatId] });
    await act(keeper, { kind: "activity.investigation.start", activityId, force: true });
    const expectedAudience = { kind: "seats", seatIds: [keeperInvite.seatId, presentInvite.seatId].sort() };
    expect(investigationRevealAudience(host.authorityWorld, activityId)).toEqual(expectedAudience);
    await act(keeper, { kind: "activity.investigation.reveal", activityId, text: secret, clueIds: [clueId], audience: "present_only" });
    await eventually(() => keeper!.lastContiguousSequence === host.lastContiguousSequence && present!.lastContiguousSequence === host.lastContiguousSequence);
    const authority = await repository.listAuthorityEventsV2(room.id);
    const reveal = authority.at(-1)!;
    expect(reveal.audience).toEqual(expectedAudience);
    const expectedRevelation = { text: secret, clueIds: [clueId], audience: "present_only" };
    expect(host.authorityWorld.tableActivities.investigations[activityId]?.revelation).toEqual(expectedRevelation);
    expect(JSON.stringify(authority)).toContain(secret);
    const safeStub = { view: "redacted", protocolVersion: 2, roomId: room.id, eventId: reveal.eventId, sequence: reveal.sequence, occurredAt: reveal.occurredAt, investigationRevealed: { activityId } };
    const assertCreatorProjection = () => {
      const projection = host.projectForSeat(host.localSeat.seatId);
      expect(projection.views.at(-1)).toEqual(safeStub);
      expect(projection.world.tableActivities.investigations[activityId]).toMatchObject({ status: "revealed", completedAt: reveal.occurredAt });
      expect(projection.world.tableActivities.investigations[activityId]?.revelation).toBeUndefined();
      expect(host.world.tableActivities.investigations[activityId]?.revelation).toBeUndefined();
      for (const value of [JSON.stringify(projection.views), JSON.stringify(projection.world.tableActivities), JSON.stringify([...projection.world.tableStory.facts])]) {
        expect(value).not.toContain(secret);
        expect(value).not.toContain(clueId);
      }
    };
    assertCreatorProjection();
    expect(emittedHostViews.at(-1)?.at(-1)).toEqual(safeStub);
    expect(JSON.stringify(emittedHostViews)).not.toContain(secret);
    expect(JSON.stringify(emittedHostViews)).not.toContain(clueId);
    expect(emittedHostWorlds.join("\n")).not.toContain(secret);
    expect(emittedHostWorlds.join("\n")).not.toContain(clueId);
    for (const [peer, peerRepository] of [[keeper, keeperRepository], [present, presentRepository]] as const) {
      const projection = peer.projectForSeat(peer.localSeat.seatId);
      expect(projection.views.at(-1)).toEqual({ view: "full", event: reveal });
      expect(projection.world.tableActivities.investigations[activityId]?.revelation).toEqual(expectedRevelation);
      expect(peer.world.tableActivities.investigations[activityId]?.revelation).toEqual(expectedRevelation);
      expect(host.projectForSeat(peer.localSeat.seatId).views.at(-1)).toEqual({ view: "full", event: reveal });
      expect((await peerRepository.listEventViewsV2(room.id)).at(-1)).toEqual({ view: "full", event: reveal });
      expect(hub.messages.some(({ to, message }) => to === peer.room.localPeerId && message.kind === "v2.event" && message.view.view === "full" && message.view.event.eventId === reveal.eventId)).toBe(true);
    }
    // A fresh replica receives the same full reveal through paged catchup.
    present.stop();
    present = new RoomSessionV2({ room: presentRoom, displayName: "Present investigator", repository: new MemoryRepository(), transport: hub.create(participant(presentRoom, "Present investigator"), room.hostPeerId) });
    await present.start();
    await eventually(() => present!.isAuthenticated && present!.lastContiguousSequence === host.lastContiguousSequence);
    expect(present.projectForSeat(presentInvite.seatId).views.at(-1)).toEqual({ view: "full", event: reveal });
    expect(present.world.tableActivities.investigations[activityId]?.revelation).toEqual(expectedRevelation);
    expect(hub.messages.some(({ to, message }) => to === presentRoom.localPeerId && message.kind === "v2.sync.page" && message.views.some(view => view.view === "full" && view.event.eventId === reveal.eventId))).toBe(true);
    // A host reloading stored full authority views must also project while the
    // authority log is still loading, before its sequencer becomes available.
    host.stop();
    const restored = new RoomSessionV2({ room, displayName: "Creator", repository, transport: hub.create(participant(room, "Creator"), room.hostPeerId) });
    const listAuthority = repository.listAuthorityEventsV2.bind(repository);
    let releaseAuthority: (() => void) | undefined;
    let loadingAuthority = false;
    const authorityGate = new Promise<void>(resolve => { releaseAuthority = resolve; });
    const authorityRead = vi.spyOn(repository, "listAuthorityEventsV2").mockImplementation(async roomId => {
      loadingAuthority = true;
      await authorityGate;
      return listAuthority(roomId);
    });
    const starting = restored.start();
    try {
      await eventually(() => loadingAuthority);
      expect(restored.projectForSeat(restored.localSeat.seatId).views.at(-1)).toEqual(safeStub);
      expect(restored.world.tableActivities.investigations[activityId]?.revelation).toBeUndefined();
    } finally {
      releaseAuthority!();
      authorityRead.mockRestore();
      await starting;
    }
    try {
      expect(restored.projectForSeat(restored.localSeat.seatId).views.at(-1)).toEqual(safeStub);
      expect(restored.authorityWorld.tableActivities.investigations[activityId]?.revelation).toEqual(expectedRevelation);
      expect(restored.world.tableActivities.investigations[activityId]?.revelation).toBeUndefined();
    } finally { restored.stop(); }
  } finally { present?.stop(); keeper?.stop(); host.stop(); }
});

it.each([
  ["ASCII at former character limit", "a", 4_000_000, true],
  ["ASCII above former character limit", "a", 4_000_001, true],
  ["ASCII at byte limit", "a", 6_000_000, true],
  ["ASCII above byte limit", "a", 6_000_001, false],
  ["Chinese at byte limit", "密", 2_000_000, true],
  ["Chinese above byte limit", "密", 2_000_001, false],
  ["JSON escape cap", "\u0000", 1_500_000, false],
] as const)("bounds KP private offers and results by UTF-8 bytes: %s", async (_name, character, length, includeSource) => {
  const hub = new MemoryTransportHub();
  const repository = new MemoryRepository();
  const room = roomRecord("host-peer-v2", "host", "seat-host");
  const host = new RoomSessionV2({ room, displayName: "Creator", repository, transport: hub.create(participant(room, "Creator"), room.hostPeerId) });
  await host.start();
  await host.initializeSharedTable();
  await host.selectGameRole("keeper");
  const invite = await host.issueSeatInvitation("Remote KP", "seat-wire-kp");
  const guestRoom = playerRoom(invite, "wire-kp-peer-v2");
  const guestRepository = new MemoryRepository();
  await saveLocalSeatSecret(room.id, invite.seatId, invite.seatSecret);
  const guest = new RoomSessionV2({ room: guestRoom, displayName: "Remote KP", repository: guestRepository, transport: hub.create(participant(guestRoom, "Remote KP"), room.hostPeerId) });
  try {
    await guest.start();
    await eventually(() => guest.isAuthenticated && guest.world.members.has(invite.seatId));
    await guest.selectGameRole("keeper");
    // 仿真实传输的序列化与容量限制；中文按字符数判断会越过 8 MiB 网络上限。
    hub.mapMessage = (_from, _to, message) => {
      if (!message.kind.startsWith("v2.keeper.module.")) return message;
      const wire = JSON.stringify(message);
      expect(new TextEncoder().encode(wire).byteLength).toBeLessThan(8 * 1024 * 1024);
      return peerMessageSchema.parse(JSON.parse(wire));
    };
    const sourceText = character.repeat(length);
    const offered = { package: { ...miniModule, moduleId: "wire-size-offer" }, sourceText };
    await guestRepository.saveModule(offered);
    await guest.provideKeeperModule(offered);
    const offer = hub.messages.find(({ message }) => message.kind === "v2.keeper.module.offer")?.message;
    expect(offer?.kind).toBe("v2.keeper.module.offer");
    if (offer?.kind !== "v2.keeper.module.offer") throw new Error("missing private offer");
    expect(offer.module.sourceText).toBe(includeSource ? sourceText : undefined);
    expect((await repository.getModule(offered.package.moduleId, offered.package.revision))?.sourceText).toBe(includeSource ? sourceText : "");
    expect((await guestRepository.getModule(offered.package.moduleId, offered.package.revision))?.sourceText).toBe(sourceText);
    expect(offered.sourceText).toBe(sourceText);
    // 返回方向使用房主保存的另一份完整包，确认只省略发包副本。
    const authoritative = { package: { ...miniModule, moduleId: "wire-size-result" }, sourceText };
    await repository.saveModule(authoritative);
    await guest.provideKeeperModule(authoritative);
    expect((await repository.getModule(authoritative.package.moduleId, authoritative.package.revision))?.sourceText).toBe(sourceText);
    await host.switchModule({ moduleId: authoritative.package.moduleId, revision: authoritative.package.revision, title: authoritative.package.metadata.title });
    await eventually(() => guest.world.activeModule?.moduleId === authoritative.package.moduleId);
    const received = await guest.getKeeperModule();
    expect(received?.sourceText).toBe(includeSource ? sourceText : "");
    expect(received?.package).toEqual(authoritative.package);
    expect((await host.getKeeperModule())?.sourceText).toBe(sourceText);
    expect((await repository.getModule(authoritative.package.moduleId, authoritative.package.revision))?.sourceText).toBe(sourceText);
    expect(JSON.stringify(host.authorityWorld.activeModule)).not.toContain(sourceText.slice(0, 100));
    if (_name === "JSON escape cap") {
      const oversized = { package: { ...miniModule, moduleId: "oversized-private-package", extensions: { oversized: "x".repeat(8 * 1024 * 1024) } }, sourceText: "" };
      await expect(guest.provideKeeperModule(oversized)).rejects.toThrow("主持模组包超过网络容量");
      expect(hub.messages.some(({ message }) => message.kind === "v2.keeper.module.offer" && message.module.package.moduleId === oversized.package.moduleId)).toBe(false);
      await repository.saveModule(oversized);
      await host.switchModule({ moduleId: oversized.package.moduleId, revision: oversized.package.revision, title: oversized.package.metadata.title });
      await eventually(() => guest.world.activeModule?.moduleId === oversized.package.moduleId);
      await expect(guest.getKeeperModule()).rejects.toThrow("主持模组包超过网络容量");
      expect((await repository.getModule(oversized.package.moduleId, oversized.package.revision))?.package).toEqual(oversized.package);
    }
  } finally { guest.stop(); host.stop(); }
});

it("separates room authority from multiple chosen keeper roles, revokes capabilities, and persists AI seats", async () => {
  const hub = new MemoryTransportHub();
  const repository = new MemoryRepository();
  const room = roomRecord("host-peer-v2", "host", "seat-host");
  const host = new RoomSessionV2({ room, displayName: "Creator", repository, transport: hub.create(participant(room, "Creator"), room.hostPeerId) });
  await host.start();
  await host.initializeSharedTable();
  expect(host.isHost).toBe(true);
  expect(host.gameRole).toBe("unassigned");
  expect(host.world.tableSeats.size).toBe(1);
  await host.selectGameRole("keeper");
  const invite = await host.issueSeatInvitation("Co KP", "seat-cokp");
  const guestRoom = playerRoom(invite, "cokp-peer-v2");
  const guestRepository = new MemoryRepository();
  await saveLocalSeatSecret(room.id, invite.seatId, invite.seatSecret);
  const guestTransport = hub.create(participant(guestRoom, "Co KP"), room.hostPeerId);
  const guest = new RoomSessionV2({ room: guestRoom, displayName: "Co KP", repository: guestRepository, transport: guestTransport });
  await guest.start();
  try {
    await eventually(() => guest.isAuthenticated && guest.world.members.has(invite.seatId));
    expect(guest.gameRole).toBe("unassigned");
    expect(host.authorityWorld.tableSeats.size).toBe(2);
    await host.submitConfirmed({ type: "chat.message", audience: { kind: "host" }, payload: { message: "keeper secret", format: "plain" } });
    await eventually(() => guest.lastContiguousSequence === host.lastContiguousSequence);
    expect(JSON.stringify(guest.projectForSeat(invite.seatId).views)).not.toContain("keeper secret");
    await guest.selectGameRole("keeper");
    expect(guest.isHost).toBe(false);
    expect(guest.canKeep).toBe(true);
    expect(host.canKeep).toBe(true);
    await eventually(() => JSON.stringify(guest.projectForSeat(invite.seatId).views).includes("keeper secret"));
    const reservedChair = await host.createEmptyTableSeat("Reserved");
    const friend = await host.issueSeatInvitation("Friend", { reservedTableSeatId: reservedChair });
    await expect(guest.assignAiSeat(reservedChair, "investigator", "AI investigator")).rejects.toThrow(
      "该席位已为受邀朋友预留，请先撤销邀请或改选其他空座");
    expect(host.authorityWorld.tableSeats.get(reservedChair)?.occupantSeatId).toBeUndefined();
    await host.disableSeat(friend.seatId);
    await guest.assignAiSeat(reservedChair, "investigator", "AI investigator");
    expect(host.authorityWorld.tableSeats.get(reservedChair)?.occupantKind).toBe("ai");
    await host.removeTableSeat(reservedChair);
    const module = {
      package: {
        schemaVersion: 1, moduleId: "keeper-module", revision: 1,
        metadata: { title: "Pinned module", authors: [], language: "zh", summary: "", createdAt: room.createdAt, updatedAt: room.updatedAt },
        overview: "Private scenario truth", sourceDocuments: [], chapters: [], scenes: [], locations: [], npcs: [], clues: [], handouts: [], suggestedChecks: [], keeperNotes: [], relations: [], extensions: {},
      } satisfies ModulePackageV1,
      sourceText: "Private original source",
    };
    const selection = { moduleId: module.package.moduleId, revision: 1, title: "Remote title", era: "1920s", publicIntro: "Meet at the station." };
    await guest.switchModule(selection);
    expect(host.authorityWorld.activeModule).toEqual(selection);
    module.package.extensions = { era: "1890s", publicIntro: "Visit the museum." };
    await guest.provideKeeperModule(module);
    await guest.switchModule(selection);
    expect(host.authorityWorld.activeModule).toMatchObject({ title: module.package.metadata.title, ...module.package.extensions });
    expect(await host.getKeeperModule()).toEqual(module);
    expect(await guest.getKeeperModule()).toEqual(module);
    expect(await guestRepository.getModule(module.package.moduleId, 1)).toBeUndefined();
    const sourceText = "密室中的脚印";
    const span = { passageId: "p1", sourceId: "doc", utf16Start: 0, utf16End: sourceText.length };
    const blueprint = modulePackageV2Schema.parse({
      schemaVersion: 2, moduleId: selection.moduleId, revision: 2, metadata: module.package.metadata,
      overview: "KP", extensions: { private: { secret: true } },
      sourceDocuments: [{ id: "doc", name: "密室.md", mediaType: "text/markdown", fileSha256: "a".repeat(64),
        normalizedTextSha256: "b".repeat(64), utf16Length: sourceText.length }],
      passages: [{ ...span, headingPath: [], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
      locations: [{ id: "hall", trueName: "密室", safePublicName: "门厅", keeperOverview: "", aliases: [],
        conditionalVariants: [], anchors: [{ ...span, exactQuote: sourceText }] }],
      chapters: [], scenes: [], locationEdges: [], items: [], npcs: [], checks: [], clues: [], handouts: [],
      pregenCharacters: [], sentinelRules: [], endings: [], keeperNotes: [],
      diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
    });
    const upgraded = { package: asModulePackageV1View(blueprint), sourceText };
    hub.mapMessage = (_from, _to, message) => message.kind.startsWith("v2.keeper.module.")
      ? peerMessageSchema.parse(JSON.parse(JSON.stringify(message))) : message;
    await guest.provideKeeperModule(upgraded);
    await guest.provideKeeperModule(upgraded);
    await host.provideKeeperModule(upgraded);
    await expect(guest.provideKeeperModule({ ...upgraded, sourceText: "不同内容" })).rejects.toThrow();
    await guest.switchModule({ ...selection, revision: 2 }, 1);
    // 模拟两位 KP 从同一旧版发起升级，后到者不得覆盖已经生效的版本。
    for (const keeper of [guest, host]) {
      await expect(keeper.switchModule({ ...selection, revision: 3 }, 1)).rejects.toThrow(/版本或 KP 身份已变更/);
    }
    expect(host.authorityWorld.activeModule?.revision).toBe(2);
    for (const session of [host, guest]) {
      const received = await session.getKeeperModule();
      expect(received?.sourceText).toBe(sourceText);
      expect(extractModuleV2Blueprint(received!.package)).toEqual(blueprint);
    }
    expect(JSON.stringify(host.authorityWorld.activeModule)).not.toContain(sourceText);
    hub.mapMessage = undefined;
    await guest.submitConfirmed({ type: "system.notice", audience: { kind: "host" }, payload: { message: "co keeper authored", level: "info" } });
    await expect(guest.issueSeatInvitation("Forbidden admin")).rejects.toThrow();
    await guest.selectGameRole("investigator");
    await expect(guest.getKeeperModule()).rejects.toThrow();
    const materialRequest = globalThis.crypto.randomUUID();
    guestTransport.sendToHost({ kind: "v2.keeper.module.request", requestId: materialRequest });
    await eventually(() => hub.messages.some(({ message }) => message.kind === "v2.keeper.module.result" && message.requestId === materialRequest && !message.ok && !message.module));
    expect(guest.canKeep).toBe(false);
    expect(JSON.stringify(guest.projectForSeat(invite.seatId).views)).not.toContain("keeper secret");
    await expect(guest.submitConfirmed({ type: "system.notice", audience: { kind: "room" }, payload: { message: "forbidden keeper action", level: "info" } })).rejects.toThrow();
    const spoofId = globalThis.crypto.randomUUID();
    const spoof = createRoomCommandV2(room.id, { ...guest.localSeat, gameRole: "keeper" }, { type: "system.notice", audience: { kind: "room" }, payload: { message: "spoofed", level: "info" } }, spoofId);
    guestTransport.sendToHost({ kind: "v2.command", command: spoof });
    await eventually(() => hub.messages.some(({ message }) => message.kind === "v2.command.result" && message.commandId === spoofId && !message.ok));
    await host.selectGameRole("investigator");
    expect(host.isHost).toBe(true);
    expect(host.canKeep).toBe(false);
    expect(JSON.stringify(host.projectForSeat(host.localSeat.seatId).views)).not.toContain("keeper secret");
    const empty = await host.createEmptyTableSeat("AI Keeper");
    await host.assignAiSeat(empty, "keeper", "AI Keeper");
    const ai = host.getAiSeat(empty)!;
    expect(ai.role).toBe("player");
    expect(ai.gameRole).toBe("keeper");
    await host.submitAsAiSeat(empty, { type: "system.notice", audience: { kind: "room" }, payload: { message: "AI keeper authored", level: "info" } });
    const character = scenarioCharacter(host.localSeat.seatId);
    const humanSeat = [...host.world.tableSeats.values()].find(seat => seat.occupantSeatId === host.localSeat.seatId)!;
    await host.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: humanSeat.tableSeatId, character } });
    const guestCharacter = { ...scenarioCharacter(invite.seatId), id: "guest-investigator" };
    const guestSeat = [...host.world.tableSeats.values()].find(seat => seat.occupantSeatId === invite.seatId)!;
    await guest.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: guestSeat.tableSeatId, character: guestCharacter } });
    await host.submitAsAiSeat(empty, { type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.create", id: "shared-rules-check", skill: "侦查", reason: "rule timer", participants: [
      { seatId: host.localSeat.seatId, characterId: character.id, characterName: character.name, target: 50, difficulty: "regular", bonusDice: 0, penaltyDice: 0 },
      { seatId: invite.seatId, characterId: guestCharacter.id, characterName: guestCharacter.name, target: 50, difficulty: "regular", bonusDice: 0, penaltyDice: 0 },
    ] } } });
    expect(host.world.tableChecks.checks.get("shared-rules-check")).toMatchObject({
      phase: "choosing", readySeatIds: [host.localSeat.seatId, invite.seatId],
    });
    await eventually(() => guest.world.tableChecks.checks.get("shared-rules-check")?.phase === "choosing");
    await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.choose", id: "shared-rules-check", position: 1 } } });
    await guest.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.choose", id: "shared-rules-check", position: 2 } } });
    await eventually(() => host.world.tableChecks.checks.get("shared-rules-check")?.phase === "rolling");
    expect((await repository.listAuthorityEventsV2(room.id)).some(event => event.sender.seatId === "system:table")).toBe(true);
    expect(host.gameRole).toBe("investigator");
    await host.rollDiceConfirmed({ expression: "1d100", reason: "rule timer", target: 50, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, tableCheckId: "shared-rules-check" });
    await guest.rollDiceConfirmed({ expression: "1d100", reason: "rule timer", target: 50, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, tableCheckId: "shared-rules-check" });
    const archive = projectRoomViewsForSeatV2(await repository.listEventViewsV2(room.id), { seatId: host.localSeat.seatId, role: "host" });
    expect(JSON.stringify(archive)).not.toContain("keeper secret");
    expect((await repository.listAuthorityEventsV2(room.id)).some(event => event.sender.seatId === ai.seatId)).toBe(true);
    await host.submitConfirmed({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId: empty } });
    await expect(host.submitAsAiSeat(empty, { type: "chat.message", audience: { kind: "room" }, payload: { message: "removed AI", format: "plain" } })).rejects.toThrow();
    guest.stop();
    await guest.start();
    await eventually(() => guest.isAuthenticated);
    expect(host.authorityWorld.members.size).toBe(2);
    expect(host.authorityWorld.tableSeats.size).toBe(3);
    expect(guest.gameRole).toBe("investigator");
  } finally { guest.stop(); host.stop(); }
});

it("converts legacy seats without replacing occupied cards and defers incompatible active play", async () => {
  const hub = new MemoryTransportHub();
  const repository = new MemoryRepository();
  const room = roomRecord("host-peer-v2", "host", "seat-host");
  const host = new RoomSessionV2({ room, displayName: "Keeper", repository, transport: hub.create(participant(room, "Keeper"), room.hostPeerId) });
  await host.start();
  const invite = await host.issueSeatInvitation("Old player", "legacy-player");
  await saveLocalSeatSecret(room.id, invite.seatId, invite.seatSecret);
  const joined = playerRoom(invite, "legacy-player-peer");
  const player = new RoomSessionV2({ room: joined, displayName: "Old player", repository: new MemoryRepository(), transport: hub.create(participant(joined, "Old player"), room.hostPeerId) });
  let newcomer: RoomSessionV2 | undefined;
  try {
    for (let index = 0; index < 7; index++) await host.submitConfirmed({ type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId: `legacy-slot-${index}`, name: `Original ${index}` } });
    await expect(host.createEmptyTableSeat("Eighth legacy slot")).rejects.toThrow("7");
    await player.start();
    await eventually(() => player.isAuthenticated);
    await player.submitConfirmed({ type: "table.seat.claimed", audience: { kind: "room" }, payload: { tableSeatId: "legacy-slot-0" } });
    const oldCharacter = scenarioCharacter(invite.seatId);
    await player.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: "legacy-slot-0", character: oldCharacter } });
    const staged = { ...scenarioCharacter(host.localSeat.seatId), id: "staged-newcomer" };
    await host.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: "legacy-slot-2", character: staged } });
    await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.create", id: "old-pending", skill: "侦查", reason: "legacy", participants: [{ seatId: invite.seatId, characterId: oldCharacter.id, characterName: oldCharacter.name, target: 50, difficulty: "regular", bonusDice: 0, penaltyDice: 0 }] } } });
    const beforePending = host.lastContiguousSequence;
    await expect(host.initializeSharedTable()).rejects.toThrow("未完成的检定");
    expect(host.lastContiguousSequence).toBe(beforePending);
    expect(host.authorityWorld.sharedTable).toBe(false);
    expect(host.world.tableChecks.checks.get("old-pending")?.phase).toBe("rolling");
    await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.cancel", id: "old-pending" } } });
    await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.entry.open", activityId: "old-entry", tableSeatIds: ["legacy-slot-0"] } } });
    const beforeActivity = host.lastContiguousSequence;
    await expect(host.initializeSharedTable()).rejects.toThrow("未完成的入场或调查活动");
    expect(host.lastContiguousSequence).toBe(beforeActivity);
    expect(host.authorityWorld.sharedTable).toBe(false);
    await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.entry.cancel", activityId: "old-entry" } } });
    const overflow = new Map(Array.from({ length: 7 }, (_, index) => [`occupied-${index}`, { tableSeatId: `occupied-${index}`, name: "Occupied", keeperSeatId: host.localSeat.seatId, occupantSeatId: `offline-${index}` }] as const));
    expect(() => assertSharedTableCanOpenV2({ ...host.authorityWorld, tableSeats: overflow }, [host.localSeat.seatId, "newcomer"])).toThrow("超过 8");
    player.stop();
    await host.initializeSharedTable();
    expect(host.authorityWorld.tableSeats.size).toBe(7);
    expect(host.authorityWorld.tableSeats.get("legacy-slot-0")).toMatchObject({ name: "Original 0", occupantSeatId: invite.seatId, characterId: oldCharacter.id, gameRole: "unassigned" });
    expect(host.authorityWorld.latestCharacters.get(oldCharacter.id)).toEqual(oldCharacter);
    expect(host.authorityWorld.members.has(invite.seatId)).toBe(true);
    await player.start();
    await eventually(() => player.isAuthenticated && player.world.sharedTable);
    expect([...host.authorityWorld.tableSeats.values()].filter(seat => seat.occupantSeatId === invite.seatId)).toHaveLength(1);
    const newInvite = await host.issueSeatInvitation("New player", "new-player");
    await saveLocalSeatSecret(room.id, newInvite.seatId, newInvite.seatSecret);
    const newRoom = playerRoom(newInvite, "new-player-peer");
    newcomer = new RoomSessionV2({ room: newRoom, displayName: "New player", repository: new MemoryRepository(), transport: hub.create(participant(newRoom, "New player"), room.hostPeerId) });
    await newcomer.start();
    await eventually(() => newcomer!.isAuthenticated && newcomer!.world.members.has(newInvite.seatId));
    expect(host.authorityWorld.tableSeats.size).toBe(7);
    expect(host.authorityWorld.tableSeats.get("legacy-slot-2")).toMatchObject({ occupantSeatId: newInvite.seatId, characterId: staged.id });
    expect(host.authorityWorld.latestCharacters.get(staged.id)?.ownerPeerId).toBe(newInvite.seatId);
    await host.createEmptyTableSeat("Eighth shared slot");
    await expect(host.createEmptyTableSeat("Ninth shared slot")).rejects.toThrow("8");
  } finally { newcomer?.stop(); player.stop(); host.stop(); }
});

const privateHook = "AmberClaimerOnly";
const privateSource = "CobaltKeeperSource";

function pregenModule(revision = 1) {
  const timestamp = "2026-12-01T00:00:00.000Z";
  const span = { passageId: "passage-private", sourceId: "source-private", utf16Start: 0, utf16End: privateSource.length };
  const anchors = [{ ...span, exactQuote: privateSource }];
  const pkg = modulePackageV2Schema.parse({
    schemaVersion: 2, moduleId: "table-v23", revision,
    metadata: { title: "报社来信", authors: [], language: "zh", summary: "", createdAt: timestamp, updatedAt: timestamp },
    overview: privateSource,
    sourceDocuments: [{ id: span.sourceId, name: "内部原文", mediaType: "text/plain", fileSha256: "a".repeat(64),
      normalizedTextSha256: "b".repeat(64), utf16Length: privateSource.length }],
    passages: [{ ...span, headingPath: [], kind: "keeper_note", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
    items: [{ id: "letter", trueName: "HiddenItemName", publicName: "信封", publicAppearance: "邮戳模糊",
      keeperTruth: privateSource, portable: true, initialHolder: { kind: "unplaced" }, anchors }],
    pregenCharacters: [{
      id: "reporter", name: "记者", occupation: "新闻记者", characteristics: scenarioCharacter("owner").characteristics,
      skills: { "Spot Hidden": 65, 聆聽: 55 }, initialItemIds: ["letter"], publicBackstory: "收到一封来信。",
      secretHook: revision === 1 ? privateHook : "LaterRevisionHook", anchors,
    }, {
      id: "editor", name: "编辑", occupation: "编辑", characteristics: scenarioCharacter("owner").characteristics, skills: {},
      initialItemIds: [], publicBackstory: "负责校对。", anchors,
    }],
    chapters: [], scenes: [], locations: [], locationEdges: [], npcs: [], checks: [], clues: [], handouts: [],
    sentinelRules: [], endings: [], keeperNotes: [], diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
    extensions: buildSessionZeroExtension({ eraSetting: "1920s", publicPitch: "寻找记者", contentWarnings: ["失踪"],
      kpPacingNotes: ["KeeperPacingOnly"] }),
  });
  return { package: asModulePackageV1View(pkg), sourceText: privateSource };
}

async function mountPregens({ host, repository, alice, bob }: Awaited<ReturnType<typeof chargenFixture>>) {
  const stored = pregenModule();
  await repository.saveModule(stored, "restore");
  await host.switchModule({ moduleId: stored.package.moduleId, revision: 1, title: "本地旧标题" });
  await eventually(() => [alice, bob].every(player => player.world.activeModule?.revision === 1));
  return stored;
}

// 用新连接和空缓存回放，避免本地残留视图掩盖同步遗漏。
async function replaySeat(hub: MemoryTransportHub, player: RoomSessionV2, host: RoomSessionV2) {
  player.stop();
  const room = { ...player.room, localPeerId: `${player.room.localPeerId}-replay` };
  const repository = new MemoryRepository();
  const session = new RoomSessionV2({ room, displayName: player.localSeat.displayName, repository,
    transport: hub.create(participant(room, player.localSeat.displayName), room.hostPeerId) });
  await session.start();
  await eventually(() => session.isAuthenticated && session.lastContiguousSequence === host.lastContiguousSequence);
  return { session, repository };
}

async function chargenFixture(hub = new MemoryTransportHub(), clock?: () => Date, playerClock?: (name: string) => Date, sharedTable = true) {
  const hostRoom = roomRecord("chargen-host-peer", "host", "chargen-host");
  const repository = new MemoryRepository();
  let randomCall = 0;
  const host = new RoomSessionV2({ room: hostRoom, displayName: "Host", repository, transport: hub.create(participant(hostRoom, "Host"), hostRoom.hostPeerId), clock, rng: max => max === 10 ? randomCall++ % 2 === 0 ? 1 : 0 : 0 });
  await host.start();
  if (sharedTable) {
    await host.initializeSharedTable();
    await host.selectGameRole("keeper");
  }
  const players: RoomSessionV2[] = [];
  const playerRepositories = new Map<string, MemoryRepository>();
  for (const name of ["alice", "bob"]) {
    const invitation = await host.issueSeatInvitation(name, `chargen-${name}`);
    await saveLocalSeatSecret(hostRoom.id, invitation.seatId, invitation.seatSecret);
    const room = playerRoom(invitation, `chargen-${name}-peer`);
    const playerRepository = new MemoryRepository();
    playerRepositories.set(room.localSeatId!, playerRepository);
    const player = new RoomSessionV2({ room, displayName: name, repository: playerRepository, transport: hub.create(participant(room, name), hostRoom.hostPeerId), clock: playerClock ? () => playerClock(name) : clock });
    players.push(player);
    await player.start();
    await eventually(() => player.isAuthenticated && (!sharedTable || player.world.members.has(player.localSeat.seatId)));
    if (sharedTable) await player.selectGameRole("investigator");
  }
  const [alice, bob] = players as [RoomSessionV2, RoomSessionV2];
  if (!sharedTable) {
    const tableSeatId = await host.createEmptyTableSeat("Legacy investigator");
    await alice.submitConfirmed({ type: "table.seat.claimed", audience: { kind: "room" }, payload: { tableSeatId } });
  }
  const tableSeatId = [...host.world.tableSeats.values()].find(seat => seat.occupantSeatId === alice.localSeat.seatId)!.tableSeatId;
  await eventually(() => alice.world.seatEpochs.get(tableSeatId) === host.world.seatEpochs.get(tableSeatId)
    && bob.world.seatEpochs.get(tableSeatId) === host.world.seatEpochs.get(tableSeatId));
  return { hub, host, alice, bob, repository, playerRepositories, tableSeatId, stop: () => { alice.stop(); bob.stop(); host.stop(); } };
}

/** Frozen auth/sync envelopes inspected from commit 4f9cacb. */
function assertLegacyChargenBoundary(message: RoomWireMessage): void {
  const seatId = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/);
  const nonce = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
  const legacy = z.union([
    z.object({ kind: z.literal("v2.auth.hello"), protocolVersion: z.literal(2), seatId, credentialVersion: z.number().int().positive() }).strict(),
    z.object({ kind: z.literal("v2.auth.challenge"), protocolVersion: z.literal(2), seatId, nonce }).strict(),
    z.object({ kind: z.literal("v2.auth.proof"), protocolVersion: z.literal(2), seatId, nonce, proof: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
    z.object({ kind: z.literal("v2.auth.result"), protocolVersion: z.literal(2), ok: z.boolean(), seat: seatV2Schema.optional(), message: z.string().max(500).optional() }).strict(),
    z.object({ kind: z.literal("v2.sync.request"), requestId: z.string().uuid(), lastSequence: z.number().int().nonnegative() }).strict(),
  ]);
  expect(message.kind).not.toBe("chargen.preview");
  if (message.kind.startsWith("v2.auth.") || message.kind === "v2.sync.request") legacy.parse(message);
}

/** Frozen added-field boundaries from 4f9cacb, combined with current value validation. */
function assertLegacyChargenView(view: RoomEventViewV2): void {
  roomEventViewV2Schema.parse(view);
  if (view.view !== "full") return;
  const payload = view.event.payload;
  const onlyKeys = (value: unknown, keys: string[]) => z.object(Object.fromEntries(keys.map(key => [key, z.unknown().optional()]))).strict().parse(value);
  switch (view.event.type) {
    case "dice.result": {
      onlyKeys(payload, ["result", "reason", "checkRequestId", "npcAuthorizationId", "tableCheckId"]);
      const result = view.event.payload.result;
      if (result.kind === "standard") {
        z.object({ kind: z.literal("standard"), expression: z.string(), count: z.number().int().min(1).max(100), sides: z.number().int().min(2).max(1000), modifier: z.number().int().min(-100_000).max(100_000),
          rolls: z.array(z.number().int().positive()).min(1).max(100), total: z.number().int(),
        }).strict().superRefine((dice, context) => {
          if (dice.count !== dice.rolls.length || dice.rolls.some(roll => roll > dice.sides) || dice.total !== dice.rolls.reduce((sum, roll) => sum + roll, dice.modifier)) context.addIssue({ code: z.ZodIssueCode.custom, message: "invalid legacy dice result" });
        }).parse(result);
      }
      break;
    }
    case "character.updated": onlyKeys(payload, ["character"]); break;
    case "table.seat.character.assigned": onlyKeys(payload, ["tableSeatId", "character", "portrait"]); break;
    case "check.requested": onlyKeys(payload, ["requestId", "characterId", "characterName", "skillName", "targetItemId", "targetItemName", "proposedTarget", "suggestedDifficulty", "goal", "approach", "suggestedSkillName", "reason", "pushOfRequestId"]); break;
    case "check.authorized": onlyKeys(payload, ["requestId", "skillName", "target", "requiredDifficulty", "bonusDice", "penaltyDice", "note", "failureConsequence"]); break;
    case "table.action":
      if (view.event.payload.action.kind === "checkTable.create") for (const participant of view.event.payload.action.participants) onlyKeys(participant, ["seatId", "characterId", "characterName", "target", "difficulty", "bonusDice", "penaltyDice"]);
      break;
    case "room.settings.updated":
      if (view.event.payload.characterBriefing) onlyKeys(view.event.payload.characterBriefing, ["moduleId", "text", "characteristicBudget", "characteristicMin", "characteristicMax", "skillBudget", "skillMax", "skillPointMode", "occupationBudget", "interestBudget", "allowMythos", "recommendedSkills"]);
      break;
  }
}

function roomRecord(peerId: string, role: "host" | "player", seatId: string): RoomRecord {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: "room_v2_integration",
    name: "V2 integration",
    localRole: role,
    localPeerId: peerId,
    hostPeerId: role === "host" ? peerId : "host-peer-v2",
    inviteToken: role === "host" ? "host-token-12345678901234567890" : "join-token-12345678901234567890",
    ...(role === "host" ? { joinToken: "join-token-12345678901234567890" } : {}),
    relayUrl: "wss://relay.example.test/v1/rooms/ws",
    lastSeq: 0,
    createdAt: now,
    updatedAt: now,
    protocolVersion: 2,
    localSeatId: seatId,
    hostSeatId: role === "host" ? seatId : "seat-host",
    seatCredentialVersion: 1,
  };
}

function playerRoom(
  invitation: Awaited<ReturnType<RoomSessionV2["issueSeatInvitation"]>>,
  peerId: string,
): RoomRecord {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: invitation.roomId,
    name: "Joined V2 room",
    localRole: "player",
    localPeerId: peerId,
    hostPeerId: invitation.hostPeerId,
    inviteToken: invitation.relayToken,
    relayUrl: invitation.relayUrl,
    lastSeq: 0,
    createdAt: now,
    updatedAt: now,
    protocolVersion: 2,
    localSeatId: invitation.seatId,
    hostSeatId: invitation.hostSeatId,
    seatCredentialVersion: invitation.credentialVersion,
  };
}

function participant(room: RoomRecord, displayName: string): ParticipantV1 {
  return {
    peerId: room.localPeerId,
    displayName,
    role: room.localRole,
  };
}

async function eventually(predicate: () => boolean, attempts = 100): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
  }
  throw new Error("condition was not reached");
}

function uuidFor(value: number): string {
  return `00000000-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function scenarioCharacter(ownerSeatId: string): Coc7Character {
  return {
    schemaVersion: 1,
    id: "character-reporter",
    ownerPeerId: ownerSeatId,
    name: "林默",
    playerName: "记者玩家",
    occupation: "调查记者",
    age: 29,
    residence: "东京",
    birthplace: "横滨",
    characteristics: { str: 45, con: 55, siz: 50, dex: 60, app: 55, int: 70, pow: 60, edu: 65, luck: 50 },
    derived: { hitPoints: 10, maxHitPoints: 10, magicPoints: 12, maxMagicPoints: 12, sanity: 60, maxSanity: 99, movementRate: 8, build: 0, damageBonus: "0" },
    skills: [{ id: "skill-spot-hidden", name: "侦查", baseValue: 25, value: 60, checked: false }],
    status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false },
    inventory: [],
    background: { personalDescription: "", ideologyAndBeliefs: "", significantPeople: "", meaningfulLocations: "", treasuredPossessions: "", traits: "", injuriesAndScars: "", phobiasAndManias: "", arcaneTomesSpellsAndArtifacts: "", encountersWithStrangeEntities: "" },
    notes: "",
    updatedAt: "2026-08-29T00:00:00.000Z",
    extensions: {},
  };
}

function boardEntityItem(
  itemId: string,
  entityId: string,
  label: string,
  position: { x: number; y: number },
  locked: boolean,
  size: { width: number; height: number },
) {
  return {
    schemaVersion: 1 as const,
    itemId,
    reference: { kind: "entity" as const, entityId },
    label,
    position,
    size,
    rotationDegrees: 0,
    scale: 1,
    zIndex: 0,
    locked,
    audience: { kind: "room" as const },
    extensions: {},
  };
}
