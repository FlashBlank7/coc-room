import { describe, expect, it } from "vitest";
import type { Coc7Character } from "../src/schemas/character.js";
import { createRoomWorldStateV2 } from "../src/room-world-v2.js";
import { rollPercentile } from "../src/dice.js";
import { applyCheckTableAction, applyTableCheckDiceResult, checkTableActionSchema, createCheckTableState, currentTableCheckParticipant, validateTableCheckRoll, type CheckTableAction, type CheckTableContext, type CheckTableState, type TableCheckParticipant } from "../src/table-checks.js";

const at = (seconds: number) => new Date(Date.UTC(2026, 10, 27, 0, 0, seconds)).toISOString();
const base = createRoomWorldStateV2("room-checks");
function fixture(count = 2) {
  // The reducer reads identity, ownership, skills and attributes only.
  const cards = Array.from({ length: count }, (_, index) => ({ id: `c${index}`, name: `调查员${index}`, ownerPeerId: `s${index}`, skills: [{ name: "侦查", value: 50 + index * 10 }], characteristics: { int: 50 } }));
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
  it("cancels the entire check if one player misses the 15 second deadline", () => {
    const f = fixture(); let state = f.apply(createCheckTableState(), f.create());
    state = f.apply(state, { kind: "checkTable.ready", id: "check" }, 1, "s0", "player");
    expect(() => f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s0"] }, 14)).toThrow("等待");
    expect(() => f.apply(state, { kind: "checkTable.ready", id: "check" }, 15, "s1", "player")).toThrow("时间已结束");
    state = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s0"] }, 15);
    expect(state.checks.get("check")!.phase).toBe("cancelled"); expect(state.checks.get("check")!.rolls).toEqual([]);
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
    for (const seat of ["s0", "s1"]) state = f.apply(state, { kind: "checkTable.ready", id: "check" }, 1, seat, "player");
    state = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: ["s0", "s1"] }, 2);
    expect(state.checks.get("check")!.deadline).toBe(at(22));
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
    for (const entry of f.participants) state = f.apply(state, { kind: "checkTable.ready", id: "check" }, 1, entry.seatId, "player");
    state = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: f.participants.map((entry) => entry.seatId) }, 2);
    expect(state.checks.get("check")!.deadline).toBe(at(62));
    state = f.apply(state, { kind: "checkTable.choose", id: "check", position: 3 }, 3, "s2", "player");
    state = f.apply(state, { kind: "checkTable.advance", id: "check", lottery: f.participants.map((entry) => entry.seatId).reverse() }, 62);
    expect(state.checks.get("check")!.order[2]).toBe("s2"); expect(new Set(state.checks.get("check")!.order).size).toBe(7);
  });
  it("keeps the queue sequential and permits a host to recover from an offline roller", () => {
    const f = fixture(1); let state = f.apply(createCheckTableState(), f.create("first")); state = f.apply(state, f.create("next"));
    expect(state.checks.get("next")!.phase).toBe("queued");
    state = f.apply(state, { kind: "checkTable.skip", id: "first", note: "已断线" }, 20);
    expect(state.checks.get("first")!.rolls[0]!.skipped).toBe(true); expect(state.checks.get("next")!.phase).toBe("rolling");
  });
  it("rejects result self-reporting, duplicate people and unsafe configuration", () => {
    expect(checkTableActionSchema.safeParse({ kind: "checkTable.result", total: 1 }).success).toBe(false);
    const f = fixture(); expect(() => f.apply(createCheckTableState(), { ...f.create(), participants: [f.participants[0]!, f.participants[0]!] } as CheckTableAction)).toThrow("每人");
    expect(() => f.apply(createCheckTableState(), { kind: "checkTable.configure", queueLimit: 101, autonomousChecks: false, effects: [] })).toThrow();
    expect(() => f.apply(createCheckTableState(), { kind: "checkTable.configure", queueLimit: 100, autonomousChecks: true, effects: [{ id: "bad", label: "bad", enabled: true, text: "", durationSeconds: 6 }] })).toThrow();
  });
});
