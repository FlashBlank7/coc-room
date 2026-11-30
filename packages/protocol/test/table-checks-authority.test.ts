import { describe, expect, it } from "vitest";
import { EventViewReplicaV2, HostEventSequencerV2, createRoomCommandV2, roomCommandV2Schema, roomEventV2Schema, rollPercentile, type CheckTableAction, type RoomEventV2, type Coc7Character, type RoomEventProposalV2, type SeatV2 } from "../src/index.js";
const host: SeatV2 = { seatId: "kp", role: "host", displayName: "KP", peerId: "kp-peer", extensions: {} };
const players = ["a", "b"].map((id): SeatV2 => ({ seatId: id, role: "player", displayName: id, peerId: `${id}-peer`, extensions: {} }));
const room = { kind: "room" } as const;
function card(ownerPeerId: string): Coc7Character {
  return { schemaVersion: 1, id: `card-${ownerPeerId}`, ownerPeerId, name: `调查员${ownerPeerId}`, playerName: ownerPeerId, occupation: "Reporter", age: 28, residence: "Arkham", birthplace: "Boston",
    characteristics: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 60, pow: 50, edu: 60, luck: 50 },
    derived: { hitPoints: 10, maxHitPoints: 10, magicPoints: 10, maxMagicPoints: 10, sanity: 50, maxSanity: 99, movementRate: 8, build: 0, damageBonus: "0" }, skills: [],
    status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false }, inventory: [],
    background: { personalDescription: "", ideologyAndBeliefs: "", significantPeople: "", meaningfulLocations: "", treasuredPossessions: "", traits: "", injuriesAndScars: "", phobiasAndManias: "", arcaneTomesSpellsAndArtifacts: "", encountersWithStrangeEntities: "" }, notes: "", updatedAt: "2026-11-27T00:00:00.000Z", extensions: {} };
}

function historicalLog() {
  const events: RoomEventV2[] = [];
  const at = (seconds: number) => new Date(Date.UTC(2026, 10, 27, 0, 0, seconds)).toISOString();
  const append = (sender: SeatV2, proposal: RoomEventProposalV2, seconds = 0) => {
    const sequence = events.length + 1;
    events.push(roomEventV2Schema.parse({ protocolVersion: 2, roomId: "table-legacy", eventId: `30000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`, sequence, sender, occurredAt: at(seconds), ...proposal }));
  };
  players.forEach((player) => append(player, { type: "character.updated", audience: room, payload: { character: card(player.seatId) } }));
  const action = (value: CheckTableAction, seconds = 0, sender = host) => append(sender, { type: "table.action", audience: room, payload: { action: value } }, seconds);
  const create = (id = "legacy", seconds = 0) => action({ kind: "checkTable.create", id, skill: "Knowledge", reason: "Legacy log", participants: players.map((player) => ({ seatId: player.seatId, characterId: `card-${player.seatId}`, characterName: card(player.seatId).name, target: 60, difficulty: "regular", bonusDice: 0, penaltyDice: 0 })) }, seconds);
  const replay = () => {
    // Exercise wire serialization, not an injected check-table snapshot.
    const restored = new HostEventSequencerV2("table-legacy", { initialEvents: JSON.parse(JSON.stringify(events)) as RoomEventV2[] });
    for (const player of players) {
      const replica = new EventViewReplicaV2("table-legacy");
      restored.viewsAfter(player, 0).forEach((view) => replica.apply(JSON.parse(JSON.stringify(view))));
      expect(replica.deriveWorld().tableChecks).toEqual(restored.world.tableChecks);
    }
    return restored.world.tableChecks;
  };
  const result = (sender: SeatV2, seconds: number) => append(sender, { type: "dice.result", audience: room, payload: { tableCheckId: "legacy", reason: "Legacy percentile check", result: rollPercentile({ target: 60, requiredDifficulty: "regular", rng: () => 4 }) } }, seconds);
  return { action, create, replay, at, result };
}

describe("table check host authority and replica integration", () => {
  it("overrides submitted order, forbids proxy/results, sequences both personal difficulties and replays identically", () => {
    let seq = 0; let commandCounter = 0; let now = new Date("2026-11-27T00:00:00.000Z");
    const uuid = () => `20000000-0000-4000-8000-${String(++commandCounter).padStart(12, "0")}`;
    const authority = new HostEventSequencerV2("table-authority", { clock: () => now, rng: (max) => max === 2 ? 0 : 4, createEventId: () => `10000000-0000-4000-8000-${String(++seq).padStart(12, "0")}` });
    const commit = (sender: SeatV2, proposal: RoomEventProposalV2) => authority.commitCommand(createRoomCommandV2("table-authority", sender, proposal, uuid()), sender);
    players.forEach((player) => commit(player, { type: "character.updated", audience: room, payload: { character: card(player.seatId) } }));
    const participants = players.map((player, index) => ({ seatId: player.seatId, characterId: `card-${player.seatId}`, characterName: card(player.seatId).name, target: 60, difficulty: index ? "hard" as const : "regular" as const, bonusDice: 0, penaltyDice: 0 }));
    const created = commit(host, { type: "table.action", audience: room, payload: { action: { kind: "checkTable.create", id: "group", skill: "博学", reason: "一起阅读碑文", participants } } }).event;
    expect(created).toMatchObject({ payload: { action: { orderSelection: "direct" } } });
    expect(authority.world.tableChecks.checks.get("group")).toMatchObject({ phase: "choosing", readySeatIds: ["a", "b"], deadline: "2026-11-27T00:00:20.000Z" });
    for (const player of players) commit(player, { type: "table.action", audience: room, payload: { action: { kind: "checkTable.choose", id: "group", position: 1 } } });
    // Use a bounded RNG for the actual shuffle and deterministic 44 for dice.
    const restored = new HostEventSequencerV2("table-authority", { initialEvents: authority.eventsAfter(0), clock: () => now, rng: (max) => max === 2 ? 0 : 4, createEventId: () => `10000000-0000-4000-8000-${String(++seq).padStart(12, "0")}` });
    const advanceCommand = createRoomCommandV2("table-authority", host, { type: "table.action", audience: room, payload: { action: { kind: "checkTable.advance", id: "group", lottery: ["a", "b"] } } }, uuid());
    restored.preflightCommand(advanceCommand, host);
    const allocation = restored.commitCommand(advanceCommand, host).event;
    expect(allocation).toMatchObject({ type: "table.action", payload: { action: { lottery: ["b", "a"] } } });
    const roll = (sender: SeatV2, difficulty: "regular" | "hard") => restored.commitCommand(roomCommandV2Schema.parse({ protocolVersion: 2, roomId: "table-authority", commandId: uuid(), sender, sentAt: "2000-01-01T00:00:00.000Z", type: "dice.roll", audience: room, payload: { expression: "1d100", reason: "碑文", target: 60, requiredDifficulty: difficulty, bonusDice: 0, penaltyDice: 0, tableCheckId: "group" } }), sender);
    expect(() => roll(host, "hard")).toThrow("本人"); expect(() => roll(players[0]!, "regular")).toThrow("本人");
    expect(() => restored.commitCommand(createRoomCommandV2("table-authority", players[1]!, { type: "dice.result", audience: room, payload: { reason: "伪造", result: { kind: "standard", expression: "1d6", count: 1, sides: 6, modifier: 0, rolls: [1], total: 1 } } }, uuid()), players[1]!)).toThrow("房主");
    roll(players[1]!, "hard"); expect(() => roll(players[1]!, "hard")).toThrow("本人"); roll(players[0]!, "regular");
    const check = restored.world.tableChecks.checks.get("group")!; expect(check.phase).toBe("complete"); expect(check.rolls.map((result) => result.success)).toEqual([false, true]);
    const replica = new EventViewReplicaV2("table-authority"); restored.viewsAfter(players[0]!, 0).forEach((view) => replica.apply(view));
    expect(replica.deriveWorld().tableChecks).toEqual(restored.world.tableChecks);
    now = new Date("2026-11-27T00:10:00.000Z");
    const reopened = new HostEventSequencerV2("table-authority", { initialEvents: restored.eventsAfter(0) }); expect(reopened.world.tableChecks).toEqual(restored.world.tableChecks);
  });
  it("normalizes a host timeout lottery and preserves every participant without any choices", () => {
    let counter = 0; let now = new Date("2026-11-27T00:00:00.000Z");
    const authority = new HostEventSequencerV2("table-timeout", { clock: () => now, rng: () => 0, createEventId: () => `40000000-0000-4000-8000-${String(++counter).padStart(12, "0")}` });
    const commit = (sender: SeatV2, proposal: RoomEventProposalV2) => authority.commitCommand(createRoomCommandV2("table-timeout", sender, proposal, `50000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`), sender);
    players.forEach((player) => commit(player, { type: "character.updated", audience: room, payload: { character: card(player.seatId) } }));
    const participants = players.map((player) => ({ seatId: player.seatId, characterId: `card-${player.seatId}`, characterName: card(player.seatId).name, target: 60, difficulty: "regular" as const, bonusDice: 0, penaltyDice: 0 }));
    commit(host, { type: "table.action", audience: room, payload: { action: { kind: "checkTable.create", id: "timeout", skill: "Knowledge", reason: "Timeout", participants } } });
    const advance: RoomEventProposalV2 = { type: "table.action", audience: room, payload: { action: { kind: "checkTable.advance", id: "timeout", lottery: ["a"] } } };
    expect(() => commit(host, advance)).toThrow();
    now = new Date("2026-11-27T00:00:20.000Z");
    const allocated = commit(host, advance).event;
    expect(allocated).toMatchObject({ payload: { action: { lottery: ["b", "a"] } } });
    expect(authority.world.tableChecks.checks.get("timeout")).toMatchObject({ phase: "rolling", readySeatIds: ["a", "b"], choices: {}, order: ["b", "a"] });
    const restored = new HostEventSequencerV2("table-timeout", { initialEvents: JSON.parse(JSON.stringify(authority.eventsAfter(0))) as RoomEventV2[] });
    expect(restored.world.tableChecks).toEqual(authority.world.tableChecks);
    const replica = new EventViewReplicaV2("table-timeout"); authority.viewsAfter(players[0]!, 0).forEach((view) => replica.apply(view));
    expect(replica.deriveWorld().tableChecks).toEqual(authority.world.tableChecks);
  });
  it("replays serialized legacy create, ready, choice and roll completion through authority and seat views", () => {
    const log = historicalLog(); log.create();
    expect(log.replay().checks.get("legacy")).toMatchObject({ phase: "ready", readySeatIds: [], deadline: log.at(15) });
    log.action({ kind: "checkTable.ready", id: "legacy" }, 1, players[0]!);
    expect(log.replay().checks.get("legacy")!.readySeatIds).toEqual(["a"]);
    log.action({ kind: "checkTable.ready", id: "legacy" }, 2, players[1]!);
    log.action({ kind: "checkTable.advance", id: "legacy", lottery: ["a", "b"] }, 3);
    expect(log.replay().checks.get("legacy")).toMatchObject({ phase: "choosing", deadline: log.at(23) });
    log.action({ kind: "checkTable.choose", id: "legacy", position: 2 }, 4, players[0]!);
    log.action({ kind: "checkTable.advance", id: "legacy", lottery: ["a", "b"] }, 23);
    expect(log.replay().checks.get("legacy")).toMatchObject({ phase: "rolling", order: ["b", "a"] });
    log.result(players[1]!, 24);
    log.result(players[0]!, 25);
    expect(log.replay().checks.get("legacy")!.phase).toBe("complete");
  });
  it.each([false, true])("replays a legacy ready timeout with partial readiness %s", (partial) => {
    const log = historicalLog(); log.create();
    if (partial) log.action({ kind: "checkTable.ready", id: "legacy" }, 1, players[0]!);
    log.action({ kind: "checkTable.advance", id: "legacy", lottery: ["a", "b"] }, 15);
    expect(log.replay().checks.get("legacy")).toMatchObject({ phase: "cancelled", rolls: [] });
  });
  it("retains the legacy activation rule when a serialized queued group starts later", () => {
    const log = historicalLog(); log.create("first"); log.create("queued", 1);
    expect(log.replay().checks.get("queued")!.phase).toBe("queued");
    log.action({ kind: "checkTable.advance", id: "first", lottery: ["a", "b"] }, 15);
    expect(log.replay().checks.get("queued")).toMatchObject({ phase: "ready", readySeatIds: [], deadline: log.at(30) });
    log.action({ kind: "checkTable.ready", id: "queued" }, 16, players[0]!);
    log.action({ kind: "checkTable.ready", id: "queued" }, 17, players[1]!);
    log.action({ kind: "checkTable.advance", id: "queued", lottery: ["a", "b"] }, 18);
    expect(log.replay().checks.get("queued")).toMatchObject({ phase: "choosing", deadline: log.at(38) });
  });
});
