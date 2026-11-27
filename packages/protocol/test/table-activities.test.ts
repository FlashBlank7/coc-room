import { describe, expect, it } from "vitest";
import { createRoomWorldStateV2 } from "../src/room-world-v2.js";
import { activityActionSchema, applyActivityAction, createActivityState, evaluateActivityClueCondition, isActivityTimelineAction, type ActivityAction, type ActivityContext, type ActivityState } from "../src/table-activities.js";
import { CHARACTER } from "./fixtures.js";

function table() {
  const world = { ...createRoomWorldStateV2(), latestCharacters: new Map([[CHARACTER.id, CHARACTER], ["second", { ...CHARACTER, id: "second", name: "第二调查员", ownerPeerId: "other" }]]), tableSeats: new Map([
    ["seat1", { tableSeatId: "seat1", name: "第一席", keeperSeatId: "host", occupantSeatId: CHARACTER.ownerPeerId, characterId: CHARACTER.id }],
    ["seat2", { tableSeatId: "seat2", name: "第二席", keeperSeatId: "host", occupantSeatId: "other", characterId: "second" }],
  ]) };
  const host: ActivityContext = { world, role: "host", seatId: "host", occurredAt: "2026-11-27T00:00:00.000Z" };
  const player: ActivityContext = { ...host, role: "player", seatId: CHARACTER.ownerPeerId };
  const other: ActivityContext = { ...player, seatId: "other" };
  let state = createActivityState();
  return { world, host, player, other, get state() { return state; }, act(action: ActivityAction, context = host) { state = applyActivityAction(state, action, context); return state; } };
}
const publish: ActivityAction = { kind: "activity.location.publish", locationId: "library", name: "图书馆", text: "一栋亮着灯的建筑。", position: { x: 200, y: 200 } };

describe("真实入场", () => {
  it("requires KP opening, all preparations, KP selection gate, every destination and final KP entry", () => {
    const t = table(); t.act(publish);
    const open: ActivityAction = { kind: "activity.entry.open", activityId: "entry", tableSeatIds: ["seat1", "seat2"] };
    expect(() => t.act(open, t.player)).toThrow("只有 KP"); t.act(open);
    expect(() => t.act({ kind: "activity.entry.choose", activityId: "entry", tableSeatId: "seat1", locationId: "library" }, t.player)).toThrow("等待 KP");
    expect(() => t.act({ kind: "activity.entry.selection.open", activityId: "entry" })).toThrow("所有目标");
    t.act({ kind: "activity.entry.ready", activityId: "entry", tableSeatId: "seat1", ready: true }, t.player);
    expect(() => t.act({ kind: "activity.entry.ready", activityId: "entry", tableSeatId: "seat2", ready: true }, t.player)).toThrow("自己座位");
    t.act({ kind: "activity.entry.ready", activityId: "entry", tableSeatId: "seat2", ready: true }, t.other);
    t.act({ kind: "activity.entry.selection.open", activityId: "entry" });
    expect(() => t.act({ kind: "activity.entry.choose", activityId: "entry", tableSeatId: "seat1", locationId: "secret" }, t.player)).toThrow("公开");
    t.act({ kind: "activity.entry.choose", activityId: "entry", tableSeatId: "seat1", locationId: "library" }, t.player);
    expect(() => t.act({ kind: "activity.entry.start", activityId: "entry" })).toThrow("每位");
    t.act({ kind: "activity.entry.choose", activityId: "entry", tableSeatId: "seat2", locationId: "library" }, t.other);
    expect(t.state.characterLocations).toEqual({});
    t.act({ kind: "activity.entry.start", activityId: "entry" });
    expect(t.state.characterLocations).toEqual({ [CHARACTER.id]: "library", second: "library" });
    expect(() => t.act({ kind: "activity.entry.start", activityId: "entry" })).toThrow("已经结束");
  });
  it("invalidates a changed target character and prevents overlapping activities", () => {
    const t = table(); t.act(publish); t.act({ kind: "activity.entry.open", activityId: "entry", tableSeatIds: ["seat1"] });
    expect(() => t.act({ kind: "activity.investigation.open", activityId: "investigate", locationId: "library", tableSeatIds: ["seat1"] })).toThrow("尚未完成");
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, characterId: "second" });
    expect(() => t.act({ kind: "activity.entry.ready", activityId: "entry", tableSeatId: "seat1", ready: true }, t.player)).toThrow("变更");
    t.act({ kind: "activity.entry.cancel", activityId: "entry" });
    expect(t.state.entries.entry?.status).toBe("cancelled");
  });
});

describe("调查与条件", () => {
  it("permits remote participants at a public location, then readiness, host start and edited reveal", () => {
    const t = table();
    expect(() => t.act({ kind: "activity.investigation.open", activityId: "investigate", locationId: "secret", tableSeatIds: ["seat1"] })).toThrow("公开");
    t.act(publish); t.act({ kind: "activity.investigation.open", activityId: "investigate", locationId: "library", tableSeatIds: ["seat1"] });
    expect(() => t.act({ kind: "activity.investigation.reveal", activityId: "investigate", text: "揭示", clueIds: [] })).toThrow("正式开始");
    expect(() => t.act({ kind: "activity.investigation.start", activityId: "investigate" })).toThrow("准备");
    t.act({ kind: "activity.investigation.ready", activityId: "investigate", tableSeatId: "seat1", ready: true }, t.player);
    t.act({ kind: "activity.investigation.start", activityId: "investigate" });
    expect(() => t.act({ kind: "activity.investigation.reveal", activityId: "investigate", text: "揭示", clueIds: [] }, t.player)).toThrow("只有 KP");
    t.act({ kind: "activity.investigation.reveal", activityId: "investigate", text: "经 KP 编辑的公开文字", clueIds: ["clue"] });
    expect(t.state.investigations.investigate?.revelation?.text).toBe("经 KP 编辑的公开文字");
    expect(t.state.investigations.investigate).not.toHaveProperty("day");
  });
  it("combines matching IDs across local/all/specified holders and private day bounds", () => {
    const state: ActivityState = { ...createActivityState(), day: 3, characterLocations: { a: "library", b: "library", c: "outside" } };
    const holdings = { a: ["A"], b: ["B"], c: ["C"] };
    const condition = { clueIds: ["A", "B"], scope: "local" as const, minDay: 3, maxDay: 4 };
    expect(evaluateActivityClueCondition(condition, state, "library", holdings)).toBe(true);
    expect(evaluateActivityClueCondition({ ...condition, clueIds: ["C"] }, state, "library", holdings)).toBe(false);
    expect(evaluateActivityClueCondition({ ...condition, clueIds: ["A", "C"], scope: "all" }, state, "library", holdings)).toBe(true);
    expect(evaluateActivityClueCondition({ ...condition, scope: "characters", characterIds: ["a"] }, state, "library", holdings)).toBe(false);
    expect(evaluateActivityClueCondition({ ...condition, scope: "characters", characterIds: ["a", "b"] }, state, "outside", holdings)).toBe(true);
    expect(evaluateActivityClueCondition({ ...condition, minDay: 4 }, state, "library", holdings)).toBe(false);
  });
});

describe("共享画布与私密天数", () => {
  it("reuses a published module location identity and rejects creating a second identity for the same source", () => {
    const t = table(); const sourced = { ...publish, sourceLocationId: "source-location", sourceModuleId: "module", sourceRevision: 1 } as const;
    t.act(sourced);
    expect(() => t.act({ ...sourced, locationId: "duplicate" })).toThrow("已经公开");
    t.act({ ...sourced, name: "重新确认的公开名称", text: "经 KP 改写的描述" });
    expect(Object.keys(t.state.locations)).toEqual(["library"]);
    expect(t.state.locations.library?.name).toBe("重新确认的公开名称");
    expect(() => t.act({ ...sourced, sourceModuleId: "another-module" })).toThrow("不能改变");
    t.act({ ...sourced, sourceLocationId: `module-location-${"a".repeat(64)}` });
    expect(Object.keys(t.state.locations)).toEqual(["library"]);
    expect(t.state.locations.library?.sourceLocationId).toBe(`module-location-${"a".repeat(64)}`);
  });
  it("keeps simultaneous different-author strokes, enforces undo ownership, and preserves immutable snapshots", () => {
    const t = table(); const original = t.state;
    const stroke = (strokeId: string): ActivityAction => ({ kind: "activity.canvas.stroke.add", strokeId, color: "#d6b77b", width: 3, points: [{ x: 0, y: 0 }, { x: 20, y: 20 }] });
    t.act(stroke("a"), t.player); const first = t.state;
    t.act(stroke("b"), t.other);
    expect(Object.keys(t.state.strokes)).toEqual(["a", "b"]); expect(original.strokes).toEqual({}); expect(Object.keys(first.strokes)).toEqual(["a"]);
    expect(() => t.act({ kind: "activity.canvas.stroke.remove", strokeId: "b" }, t.player)).toThrow("自己");
    t.act({ kind: "activity.canvas.stroke.remove", strokeId: "a" }, t.player); expect(Object.keys(t.state.strokes)).toEqual(["b"]);
    expect(() => t.act({ kind: "activity.canvas.clear" }, t.player)).toThrow("只有 KP");
    t.act({ kind: "activity.canvas.clear" }); expect(t.state.strokes).toEqual({});
  });
  it("rejects hostile record keys and only host may set a day with an existing event cause", () => {
    for (const locationId of ["__proto__", "constructor", "toString"]) expect(activityActionSchema.safeParse({ ...publish, locationId }).success).toBe(false);
    const t = table(); expect(() => t.act({ kind: "activity.day.set", day: 4 }, t.player)).toThrow("只有 KP");
    expect(() => t.act({ kind: "activity.day.set", day: 4, causeEventId: "00000000-0000-4000-8000-000000000000" })).toThrow("已发生");
    t.act({ kind: "activity.day.set", day: 4 }); expect(t.state.day).toBe(4);
    expect(isActivityTimelineAction({ kind: "activity.canvas.stroke.add" })).toBe(false);
    expect(isActivityTimelineAction({ kind: "activity.location.publish" })).toBe(true);
  });
});
