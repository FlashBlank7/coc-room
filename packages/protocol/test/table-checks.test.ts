import { describe, expect, it } from "vitest";
import type { Coc7Character } from "../src/schemas/character.js";
import { CHARACTER, HOST, PLAYER } from "./fixtures.js";
import { createRoomWorldStateV2 } from "../src/room-world-v2.js";
import { rollPercentile } from "../src/dice.js";
import { EventViewReplicaV2, HostEventSequencerV2, createRoomCommandV2, roomCommandV2Schema, type RoomEventProposalV2, type RoomEventV2, type SeatV2 } from "../src/index.js";
import { applyCheckTableAction, applyTableCheckDiceResult, checkTableActionSchema, createCheckTableState, currentTableCheckParticipant, validateTableCheckRoll, type CheckTableAction, type CheckTableContext, type CheckTableState, type TableCheckParticipant } from "../src/table-checks.js";

const at = (seconds: number) => new Date(Date.UTC(2026, 10, 27, 0, 0, seconds)).toISOString();
const base = createRoomWorldStateV2("room-checks");
function fixture(count = 2, seatIds?: readonly string[]) {
  // The reducer reads identity, ownership, skills and attributes only.
  const cards = Array.from({ length: count }, (_, index) => ({ id: `c${index}`, name: `调查员${index}`, ownerPeerId: seatIds?.[index] ?? `s${index}`, skills: [{ name: "侦查", value: 50 + index * 10 }], characteristics: { int: 50 } }));
  const world = { ...base, latestCharacters: new Map(cards.map((card) => [card.id, card as unknown as Coc7Character])) };
  const participants: TableCheckParticipant[] = cards.map((card, index) => ({ seatId: card.ownerPeerId, characterId: card.id, characterName: card.name, target: Math.min(100, 50 + index * 10), difficulty: index ? "hard" : "regular", bonusDice: 0, penaltyDice: 0 }));
  const context = (seconds = 0, seatId = "kp", role: "host" | "player" = "host"): CheckTableContext => ({ seatId, role, occurredAt: at(seconds), world });
  const create = (id = "check"): CheckTableAction => ({ kind: "checkTable.create", id, skill: "侦查", reason: "看清房间", participants });
  const apply = (state: CheckTableState, action: CheckTableAction, seconds = 0, seatId = "kp", role: "host" | "player" = "host") => applyCheckTableAction(state, action, context(seconds, seatId, role));
  return { world, participants, context, create, apply };
}
describe("authoritative table checks", () => {
  it("defaults to ten checks and keeps player autonomy off", () => {
    const state = createCheckTableState(); expect(state.queueLimit).toBe(10); expect(state.autonomousChecks).toBe(false); expect(state.effects[0]!.durationSeconds).toBe(2);
    const f = fixture(1); expect(() => f.apply(state, f.create(), 0, "s0", "player")).toThrow("自主检定");
  });
  it("defaults bubble duration to fifteen seconds, accepts bounds and retains omitted updates", () => {
    const f = fixture(); let state = createCheckTableState();
    expect(state.bubbleDurationSeconds).toBe(15);
    const configure = { kind: "checkTable.configure", queueLimit: 10, autonomousChecks: false, effects: [] } as const;
    for (const bubbleDurationSeconds of [5, 15, 60]) {
      state = f.apply(state, { ...configure, effects: [], bubbleDurationSeconds });
      expect(state.bubbleDurationSeconds).toBe(bubbleDurationSeconds);
    }
    state = f.apply(state, { ...configure, effects: [] });
    expect(state.bubbleDurationSeconds).toBe(60);
    for (const bubbleDurationSeconds of [4, 61, 5.5, NaN, Infinity, "15", null]) {
      expect(checkTableActionSchema.safeParse({ ...configure, bubbleDurationSeconds }).success).toBe(false);
    }
    expect(() => f.apply(state, { ...configure, effects: [], bubbleDurationSeconds: 5 }, 0, "s0", "player")).toThrow("只有 KP");
  });
  it("uses independent overflow permutations for all 36 collision allocations", () => {
    const f = fixture(3); let state = f.apply(createCheckTableState(), f.create());
    for (const seatId of ["s0", "s1"]) state = f.apply(state, { kind: "checkTable.choose", id: "check", position: 1 }, 1, seatId, "player");
    const permutations = [["s0", "s1", "s2"], ["s0", "s2", "s1"], ["s1", "s0", "s2"], ["s1", "s2", "s0"], ["s2", "s0", "s1"], ["s2", "s1", "s0"]];
    const margins = { s0: [0, 0, 0], s1: [0, 0, 0], s2: [0, 0, 0] };
    const orders = new Map<string, number>();
    for (const lottery of permutations) for (const overflowLottery of permutations) {
      const next = f.apply(state, { kind: "checkTable.advance", id: "check", lottery, overflowLottery }, 30);
      const order = next.checks.get("check")!.order;
      expect(new Set(order)).toEqual(new Set(["s0", "s1", "s2"]));
      order.forEach((seatId, position) => { margins[seatId as keyof typeof margins][position]!++; });
      orders.set(order.join(","), (orders.get(order.join(",")) ?? 0) + 1);
    }
    expect(margins).toEqual({ s0: [18, 9, 9], s1: [18, 9, 9], s2: [0, 18, 18] });
    expect(orders).toEqual(new Map([["s0,s1,s2", 9], ["s0,s2,s1", 9], ["s1,s0,s2", 9], ["s1,s2,s0", 9]]));
  });
  it("requires both allocation permutations to contain each ready seat exactly once", () => {
    const f = fixture(3); const state = f.apply(createCheckTableState(), f.create());
    for (const invalid of [[], ["s0"], ["s0", "s1", "s1"], ["s0", "s1", "unknown"], ["s0", "s1", "s2", "s3"]]) {
      expect(() => f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s0", "s1", "s2"], overflowLottery: invalid }, 30)).toThrow("补位抽签");
      expect(() => f.apply(state, { kind: "checkTable.advance", id: "check", lottery: invalid, overflowLottery: ["s0", "s1", "s2"] }, 30)).toThrow("顺序抽签");
    }
    expect(state.checks.get("check")!.phase).toBe("choosing");
  });
  it("validates explicit overflow in legacy ready and other phases while preserving historical omission", () => {
    const f = fixture(); let legacy = applyCheckTableAction(createCheckTableState(), f.create(), { ...f.context(), legacyReady: true });
    legacy = f.apply(legacy, { kind: "checkTable.ready", id: "check" }, 1, "s0", "player");
    for (const overflowLottery of [[], ["s1"], ["s0", "s0"], ["s0", "s1"]]) {
      expect(() => f.apply(legacy, { kind: "checkTable.advance", id: "check", lottery: ["s0", "s1"], overflowLottery }, 15)).toThrow("补位抽签");
    }
    for (const overflowLottery of [undefined, ["s0"]]) {
      const advanced = f.apply(legacy, { kind: "checkTable.advance", id: "check", lottery: ["s0", "s1"], ...(overflowLottery === undefined ? {} : { overflowLottery }) }, 15);
      expect(advanced.checks.get("check")!.phase).toBe("cancelled");
    }
    const single = fixture(1); const rolling = single.apply(createCheckTableState(), single.create());
    const complete = single.apply(rolling, { kind: "checkTable.skip", id: "check", note: "离线" });
    const cancelled = single.apply(rolling, { kind: "checkTable.cancel", id: "check" });
    for (const state of [rolling, complete, cancelled]) {
      expect(() => single.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s0"], overflowLottery: [] })).toThrow("补位抽签");
    }
    const queued = single.apply(rolling, single.create("queued"));
    expect(() => single.apply(queued, { kind: "checkTable.advance", id: "queued", lottery: ["s0"], overflowLottery: ["s0"] })).toThrow("补位抽签");
  });
  it("records two independently generated host permutations and replays historical missing overflow", () => {
    const f = fixture(3); let counter = 0; let seconds = 0;
    const host: SeatV2 = { seatId: "kp", role: "host", displayName: "KP", peerId: "kp-peer", extensions: {} };
    const players = f.participants.map((participant): SeatV2 => ({ seatId: participant.seatId, role: "player", displayName: participant.characterName, peerId: `${participant.seatId}-peer`, extensions: {} }));
    const draws = [1, 1, 0, 0]; const bounds: number[] = [];
    const uuid = () => `70000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
    const authority = new HostEventSequencerV2("table-independent", { clock: () => new Date(at(seconds)), createEventId: uuid, rng: (max) => { bounds.push(max); return draws.shift()!; } });
    const commit = (sender: SeatV2, proposal: RoomEventProposalV2) => authority.commitCommand(createRoomCommandV2("table-independent", sender, proposal, uuid()), sender);
    for (const player of players) {
      const participant = f.participants.find((entry) => entry.seatId === player.seatId)!;
      const character: Coc7Character = { ...CHARACTER, id: participant.characterId, ownerPeerId: player.seatId, name: participant.characterName, playerName: player.displayName };
      commit(player, { type: "character.updated", audience: { kind: "room" }, payload: { character } });
    }
    commit(host, { type: "table.action", audience: { kind: "room" }, payload: { action: f.create() } });
    for (const player of players.slice(0, 2)) commit(player, { type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.choose", id: "check", position: 1 } } });
    seconds = 30;
    const command = createRoomCommandV2("table-independent", host, { type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.advance", id: "check", lottery: [], overflowLottery: [] } } }, uuid());
    authority.preflightCommand(command, host);
    expect(bounds).toEqual([]);
    const allocation = authority.commitCommand(command, host).event;
    expect(bounds).toEqual([3, 2, 3, 2]);
    expect(allocation).toMatchObject({ payload: { action: { lottery: ["s0", "s2", "s1"], overflowLottery: ["s1", "s2", "s0"] } } });
    expect(authority.world.tableChecks.checks.get("check")!.order).toEqual(["s0", "s1", "s2"]);
    expect(authority.commitCommand(command, host).duplicate).toBe(true);
    expect(bounds).toHaveLength(4);
    const events = JSON.parse(JSON.stringify(authority.eventsAfter(0))) as RoomEventV2[];
    const restored = new HostEventSequencerV2("table-independent", { initialEvents: events, rng: () => { throw new Error("Replay must not draw randomness"); } });
    expect(restored.world.tableChecks).toEqual(authority.world.tableChecks);
    const replica = new EventViewReplicaV2("table-independent");
    authority.viewsAfter(players[0]!, 0).forEach((view) => replica.apply(JSON.parse(JSON.stringify(view))));
    expect(replica.deriveWorld().tableChecks).toEqual(authority.world.tableChecks);
    const historicalEvents = events.map((event) => {
      if (event.type !== "table.action" || event.payload.action.kind !== "checkTable.advance") return event;
      const { overflowLottery: _overflowLottery, ...action } = event.payload.action;
      return { ...event, payload: { action } };
    });
    const historical = new HostEventSequencerV2("table-independent", { initialEvents: historicalEvents });
    expect(historical.world.tableChecks.checks.get("check")!.order).toEqual(["s0", "s2", "s1"]);
    for (const invalidDraw of [-1, 3, 0.5, NaN, Infinity]) {
      const invalidAuthority = new HostEventSequencerV2("table-independent", { initialEvents: events.slice(0, -1), clock: () => new Date(at(30)), createEventId: uuid, rng: () => invalidDraw });
      expect(() => invalidAuthority.commitCommand(command, host)).toThrow(RangeError);
      expect(invalidAuthority.lastSequence).toBe(events.length - 1);
    }
  });
  it.each([2, 3, 6, 7])("starts %i investigators directly in choosing with everyone eligible", (count) => {
    const f = fixture(count); const state = f.apply(createCheckTableState(), f.create());
    expect(state.checks.get("check")).toMatchObject({ phase: "choosing", readySeatIds: f.participants.map((entry) => entry.seatId), choices: {}, order: [], deadline: at(Math.min(60, count * 10)) });
    expect(() => f.apply(state, { kind: "checkTable.ready", id: "check" }, 1, "s0", "player")).toThrow();
    expect(() => f.apply(state, { kind: "checkTable.choose", id: "check", position: 1 }, 1, "kp")).toThrow();
  });
  it("keeps all investigators on timeout and assigns every unchosen position by lottery", () => {
    const f = fixture(3); let state = f.apply(createCheckTableState(), f.create());
    state = f.apply(state, { kind: "checkTable.choose", id: "check", position: 2 }, 1, "s0", "player");
    expect(() => f.apply(state, { kind: "checkTable.choose", id: "check", position: 1 }, 2, "s0", "player")).toThrow();
    expect(() => f.apply(state, { kind: "checkTable.choose", id: "check", position: 4 }, 2, "s1", "player")).toThrow();
    expect(() => f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s2", "s0", "s1"] }, 29)).toThrow();
    expect(() => f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s2", "s0", "s1"] }, 30, "s1", "player")).toThrow();
    expect(() => f.apply(state, { kind: "checkTable.choose", id: "check", position: 1 }, 30, "s1", "player")).toThrow();
    for (const lottery of [["s0"], ["s0", "s0", "s1"], ["s0", "s1", "unknown"]]) {
      expect(() => f.apply(state, { kind: "checkTable.advance", id: "check", lottery }, 30)).toThrow();
    }
    state = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s2", "s0", "s1"] }, 30);
    expect(state.checks.get("check")).toMatchObject({ phase: "rolling", readySeatIds: ["s0", "s1", "s2"], order: ["s2", "s0", "s1"], rolls: [] });
    expect(state.checks.get("check")!.deadline).toBeUndefined();
  });
  it("uses the complete lottery when nobody chooses before the deadline", () => {
    const f = fixture(); const state = f.apply(createCheckTableState(), f.create());
    const next = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s1", "s0"] }, 20);
    expect(next.checks.get("check")).toMatchObject({ phase: "rolling", order: ["s1", "s0"] });
  });
  it.each(["constructor", "toString"])("lets seat %s choose once and honors its position in the lottery", (seatId) => {
    const f = fixture(2, [seatId, "s1"]); let state = f.apply(createCheckTableState(), f.create());
    state = f.apply(state, { kind: "checkTable.choose", id: "check", position: 2 }, 1, seatId, "player");
    expect(Object.hasOwn(state.checks.get("check")!.choices, seatId)).toBe(true);
    expect(() => f.apply(state, { kind: "checkTable.choose", id: "check", position: 1 }, 2, seatId, "player")).toThrow("已经选择顺序");
    state = f.apply(state, { kind: "checkTable.choose", id: "check", position: 1 }, 2, "s1", "player");
    state = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: [seatId, "s1"] }, 3);
    expect(state.checks.get("check")).toMatchObject({ phase: "rolling", order: ["s1", seatId] });
  });
  it("assigns unchosen constructor and toString seats through the timeout lottery", () => {
    const f = fixture(3, ["constructor", "toString", "s2"]); let state = f.apply(createCheckTableState(), f.create());
    state = f.apply(state, { kind: "checkTable.choose", id: "check", position: 2 }, 1, "s2", "player");
    state = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["constructor", "s2", "toString"] }, 30);
    expect(state.checks.get("check")).toMatchObject({ phase: "rolling", order: ["constructor", "s2", "toString"] });
  });
  it("preserves legacy ready timeout and all-ready transitions", () => {
    const f = fixture(); const legacy = applyCheckTableAction(createCheckTableState(), f.create(), { ...f.context(), legacyReady: true });
    expect(legacy.checks.get("check")).toMatchObject({ phase: "ready", readySeatIds: [], deadline: at(15) });
    let partial = f.apply(legacy, { kind: "checkTable.ready", id: "check" }, 1, "s0", "player");
    expect(() => f.apply(partial, { kind: "checkTable.ready", id: "check" }, 2, "s0", "player")).toThrow();
    expect(() => f.apply(partial, { kind: "checkTable.advance", id: "check", lottery: ["s0"] }, 14)).toThrow();
    expect(() => f.apply(partial, { kind: "checkTable.ready", id: "check" }, 15, "s1", "player")).toThrow();
    const cancelled = f.apply(partial, { kind: "checkTable.advance", id: "check", lottery: ["s0"] }, 15);
    expect(cancelled.checks.get("check")).toMatchObject({ phase: "cancelled", rolls: [] });
    partial = f.apply(partial, { kind: "checkTable.ready", id: "check" }, 2, "s1", "player");
    const choosing = f.apply(partial, { kind: "checkTable.advance", id: "check", lottery: ["s1", "s0"] }, 3);
    expect(choosing.checks.get("check")).toMatchObject({ phase: "choosing", deadline: at(23), readySeatIds: ["s0", "s1"] });
  });
  it("skips group stages for one investigator and rejects proxies and altered targets", () => {
    const f = fixture(1); const state = f.apply(createCheckTableState(), f.create());
    expect(state.checks.get("check")!.phase).toBe("rolling");
    const payload = { expression: "1d100", target: 50, requiredDifficulty: "regular" as const, bonusDice: 0, penaltyDice: 0 };
    expect(() => validateTableCheckRoll(state, "check", "kp", payload)).toThrow("本人");
    expect(() => validateTableCheckRoll(state, "check", "s0", { ...payload, target: 100 })).toThrow("个人设置");
    expect(() => validateTableCheckRoll(state, "check", "s0", { ...payload, checkRequestId: "legacy" })).toThrow();
  });
  it("resolves collisions equally from the authority permutation and uses each person's difficulty", () => {
    const f = fixture(); let state = f.apply(createCheckTableState(), f.create());
    expect(state.checks.get("check")!.deadline).toBe(at(20));
    for (const seat of ["s0", "s1"]) state = f.apply(state, { kind: "checkTable.choose", id: "check", position: 1 }, 3, seat, "player");
    const inverse = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s1", "s0"] }, 4);
    state = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s0", "s1"] }, 4);
    expect(state.checks.get("check")!.order).toEqual(["s0", "s1"]); expect(inverse.checks.get("check")!.order).toEqual(["s1", "s0"]);
    const fifty = rollPercentile({ target: 50, requiredDifficulty: "regular", rng: () => 4 });
    state = applyTableCheckDiceResult(state, "check", "s0", fifty, "roll-a", at(5));
    expect(currentTableCheckParticipant(state.checks.get("check")!)!.seatId).toBe("s1");
    expect(() => applyTableCheckDiceResult(state, "check", "s0", fifty, "duplicate", at(5))).toThrow("本人");
    const harder = rollPercentile({ target: 60, requiredDifficulty: "hard", rng: () => 4 });
    state = applyTableCheckDiceResult(state, "check", "s1", harder, "roll-b", at(6));
    expect(state.checks.get("check")!.rolls.map((roll) => roll.success)).toEqual([true, false]);
    expect(state.checks.get("check")!.phase).toBe("complete");
  });
  it("caps selection time at sixty seconds and fills empty positions", () => {
    const f = fixture(7); let state = f.apply(createCheckTableState(), f.create());
    expect(state.checks.get("check")!.deadline).toBe(at(60));
    state = f.apply(state, { kind: "checkTable.choose", id: "check", position: 3 }, 3, "s2", "player");
    state = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: f.participants.map((entry) => entry.seatId).reverse() }, 60);
    expect(state.checks.get("check")!.order[2]).toBe("s2"); expect(new Set(state.checks.get("check")!.order).size).toBe(7);
  });
  it("keeps the queue sequential and permits a host to recover from an offline roller", () => {
    const f = fixture(1); let state = f.apply(createCheckTableState(), f.create("first")); state = f.apply(state, f.create("next"));
    expect(state.checks.get("next")!.phase).toBe("queued");
    state = f.apply(state, { kind: "checkTable.skip", id: "first", note: "已断线" }, 20);
    expect(state.checks.get("first")!.rolls[0]!.skipped).toBe(true); expect(state.checks.get("next")!.phase).toBe("rolling");
  });
  it("starts a queued direct group deadline only after the prior check finishes", () => {
    const f = fixture(); let state = f.apply(createCheckTableState(), f.create("first"));
    state = f.apply(state, f.create("next"), 5);
    expect(state.checks.get("next")).toMatchObject({ phase: "queued", readySeatIds: [] });
    expect(state.checks.get("next")!.deadline).toBeUndefined();
    state = f.apply(state, { kind: "checkTable.cancel", id: "first" }, 50);
    expect(state.checks.get("next")).toMatchObject({ phase: "choosing", readySeatIds: ["s0", "s1"], deadline: at(70) });
  });
  it("rejects result self-reporting, duplicate people and unsafe configuration", () => {
    expect(checkTableActionSchema.safeParse({ kind: "checkTable.result", total: 1 }).success).toBe(false);
    const f = fixture(); expect(() => f.apply(createCheckTableState(), { ...f.create(), participants: [f.participants[0]!, f.participants[0]!] } as CheckTableAction)).toThrow("每人");
    expect(() => f.apply(createCheckTableState(), { kind: "checkTable.configure", queueLimit: 101, autonomousChecks: false, effects: [] })).toThrow();
    expect(() => f.apply(createCheckTableState(), { kind: "checkTable.configure", queueLimit: 100, autonomousChecks: true, effects: [{ id: "bad", label: "bad", enabled: true, text: "", durationSeconds: 6 }] })).toThrow();
  });
});

describe("action-only check requests", () => {
  it.each([false, true])("only withdraws a pending replacement when keeper approval arrived first = %s", (approved) => {
    const log = new HostEventSequencerV2("replacement-check");
    const keeper = { ...HOST, seatId: HOST.peerId, extensions: {} };
    const player = { ...PLAYER, seatId: CHARACTER.ownerPeerId, extensions: {} };
    const audience = { kind: "room" } as const;
    const submit = (seat: SeatV2, proposal: RoomEventProposalV2) =>
      log.commitCommand(createRoomCommandV2(log.roomId, seat, proposal), seat);

    submit(player, { type: "character.updated", audience, payload: { character: CHARACTER } });
    const request = { requestId: "old", characterId: CHARACTER.id, characterName: CHARACTER.name, reason: "查看铁盒", skillName: "侦查" };
    submit(player, { type: "check.requested", audience, payload: request });
    submit(player, { type: "check.requested", audience, payload: { ...request, requestId: "new" } });
    const withdraw = () => submit(player, { type: "check.closed", audience, payload: {
      requestId: "old", outcome: "cancelled", note: "已由新申请替换", onlyIfPending: true,
    } });

    if (approved) {
      submit(keeper, { type: "check.authorized", audience, payload: {
        requestId: "old", target: 50, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "",
      } });
      const sequence = log.lastSequence;
      expect(withdraw).toThrow("该检定申请已被 KP 批准，无法作为待批替换撤回");
      expect(log.lastSequence).toBe(sequence);
      expect(log.world.checkAuthorizations.get("old")).toMatchObject({ skillName: "侦查", target: 50 });
      expect(log.world.checkClosures.has("old")).toBe(false);
    } else {
      withdraw();
      expect(log.world.checkClosures.get("old")?.outcome).toBe("cancelled");
    }
    expect(log.world.checkRequests.has("new")).toBe(true);
    expect(log.world.checkClosures.has("new")).toBe(false);
  });

  it.each([
    { skillName: undefined, item: false },
    { skillName: "", item: true },
    { skillName: " \t ", item: true },
  ])("keeps a request pending until the keeper names a skill (%o)", ({ skillName, item }) => {
    const log = new HostEventSequencerV2("action-check");
    const keeper = { ...HOST, seatId: HOST.peerId, extensions: {} };
    const player = { ...PLAYER, seatId: CHARACTER.ownerPeerId, extensions: {} };
    const audience = { kind: "room" } as const;
    const submit = (seat: SeatV2, proposal: RoomEventProposalV2) =>
      log.commitCommand(createRoomCommandV2(log.roomId, seat, proposal), seat);
    submit(player, { type: "character.updated", audience, payload: { character: CHARACTER } });
    submit(keeper, { type: "table.action", audience, payload: {
      action: { kind: "checkTable.configure", queueLimit: 10, autonomousChecks: true, effects: [] },
    } });

    const request = {
      requestId: "request", characterId: CHARACTER.id, characterName: CHARACTER.name,
      reason: "我想砸开铁盒，请 KP 定", ...(skillName === undefined ? {} : { skillName }),
      ...(item ? { targetItemId: "iron-box", targetItemName: "铁盒" } : {}),
    };
    expect(() => submit(player, { type: "check.requested", audience, payload: { ...request, reason: "  " } })).toThrow();
    const { event } = submit(player, { type: "check.requested", audience, payload: request });
    expect(event.payload).toEqual({ ...request, skillName: "" });
    const restored = new HostEventSequencerV2(log.roomId, { initialEvents: JSON.parse(JSON.stringify(log.eventsAfter(0))) });
    expect(restored.world.checkRequests.get("request")).toEqual(log.world.checkRequests.get("request"));
    expect(restored.world.checkRequests.get("request")).toMatchObject(event.payload);
    expect(restored.world.tableChecks.inbox).toContain("request");

    const ruling = { requestId: "request", target: 50, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "" } as const;
    const roll = roomCommandV2Schema.parse({
      protocolVersion: 2, roomId: log.roomId, commandId: crypto.randomUUID(), sentAt: at(0),
      sender: player, type: "dice.roll", audience, payload: {
        expression: "1d100", checkRequestId: "request", reason: request.reason, target: 50,
        requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0,
      },
    });
    expect(() => log.commitCommand(roll, player)).toThrow("not authorized");
    expect(() => submit(player, { type: "check.authorized", audience, payload: { ...ruling, skillName: "力量" } })).toThrow();
    expect(() => submit(keeper, { type: "check.authorized", audience, payload: ruling })).toThrow();
    expect(() => submit(keeper, { type: "check.authorized", audience, payload: { ...ruling, skillName: "  " } })).toThrow();
    expect(log.world.checkAuthorizations.size).toBe(0);
    submit(keeper, { type: "check.authorized", audience, payload: { ...ruling, skillName: " 力量 " } });
    expect(log.world.checkAuthorizations.get("request")?.skillName).toBe("力量");
    expect(log.commitCommand(roll, player).event.type).toBe("dice.result");
  });
});
