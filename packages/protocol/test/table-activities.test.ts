import { describe, expect, it } from "vitest";
import { createRoomWorldStateV2, deriveRoomWorldStateFromViewsV2, projectRoomViewsForSeatV2, reduceRoomWorldStateV2 } from "../src/room-world-v2.js";
import { projectRoomEventV2, roomEventViewV2Schema, type RoomEventProposalV2, type SeatV2, type TableSeatV2 } from "../src/schemas/room-v2.js";
import { EventViewReplicaV2, HostEventSequencerV2 } from "../src/event-log-v2.js";
import { activityActionSchema, applyActivityAction, createActivityState, evaluateActivityClueCondition, investigationRevealAudience, isActivityTimelineAction, type ActivityAction, type ActivityContext, type ActivityState } from "../src/table-activities.js";
import { CHARACTER } from "./fixtures.js";

function table(sharedTable = false) {
  const world = { ...createRoomWorldStateV2(), sharedTable, latestCharacters: new Map([[CHARACTER.id, CHARACTER], ["second", { ...CHARACTER, id: "second", name: "第二调查员", ownerPeerId: "other" }]]), tableSeats: new Map<string, TableSeatV2>([
    ["seat1", { tableSeatId: "seat1", name: "第一席", keeperSeatId: "host", occupantSeatId: CHARACTER.ownerPeerId, characterId: CHARACTER.id, ...(sharedTable ? { gameRole: "investigator" as const } : {}) }],
    ["seat2", { tableSeatId: "seat2", name: "第二席", keeperSeatId: "host", occupantSeatId: "other", characterId: "second", ...(sharedTable ? { gameRole: "investigator" as const } : {}) }],
  ]) };
  const host: ActivityContext = { world, role: "host", seatId: "host", occurredAt: "2026-11-27T00:00:00.000Z" };
  const player: ActivityContext = { ...host, role: "player", seatId: CHARACTER.ownerPeerId };
  const other: ActivityContext = { ...player, seatId: "other" };
  let state = createActivityState();
  return { world, host, player, other, get state() { return state; }, act(action: ActivityAction, context = host) { state = applyActivityAction(state, action, context); return state; } };
}
const publish: Extract<ActivityAction, { kind: "activity.location.publish" }> = { kind: "activity.location.publish", locationId: "library", name: "图书馆", text: "一栋亮着灯的建筑。", position: { x: 200, y: 200 } };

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
    expect(t.state.investigations.investigate?.revelation?.audience).toBe("all");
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

describe("调查揭示投递与回放", () => {
  const roomId = "investigation-audience";
  const secret = "只有当地参与者知道的密文";
  const clueId = "secret-clue-needle";
  const actors = ["creator", "keeper", "present", "absent", "bystander"].map((seatId): SeatV2 => ({
    seatId, role: seatId === "creator" ? "host" : "player", displayName: seatId, extensions: {},
  }));
  const [creator, keeper, present, absent, bystander] = actors as [SeatV2, SeatV2, SeatV2, SeatV2, SeatV2];
  const uuid = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
  function session() {
    let eventId = 1; let commandId = 1000;
    const seq = new HostEventSequencerV2(roomId, { createEventId: () => uuid(eventId++), clock: () => new Date("2026-11-29T00:00:00.000Z") });
    const commit = (sender: SeatV2, proposal: RoomEventProposalV2) => seq.commitCommand({ protocolVersion: 2, roomId, commandId: uuid(commandId++), sender, sentAt: "2026-11-29T00:00:00.000Z", type: "event.submit", proposal }, sender).event;
    const act = (sender: SeatV2, action: ActivityAction) => commit(sender, { type: "table.action", audience: { kind: "room" }, payload: { action } });
    commit(creator, { type: "table.opened", audience: { kind: "room" }, payload: {} });
    for (const actor of actors) {
      commit(creator, { type: "table.member.joined", audience: { kind: "room" }, payload: { seatId: actor.seatId, displayName: actor.displayName, gameRole: "unassigned" } });
      commit(actor, { type: "table.member.updated", audience: { kind: "room" }, payload: { seatId: actor.seatId, gameRole: actor === keeper ? "keeper" : "investigator" } });
      if (actor !== keeper) commit(actor, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: `human:${actor.seatId}`, character: { ...CHARACTER, id: `card:${actor.seatId}`, ownerPeerId: actor.seatId } } });
    }
    act(keeper, publish); act(keeper, { ...publish, locationId: "outside", name: "室外" });
    const participants = actors.filter(actor => actor !== keeper);
    act(keeper, { kind: "activity.entry.open", activityId: "entry", tableSeatIds: participants.map(actor => `human:${actor.seatId}`) });
    for (const actor of participants) act(actor, { kind: "activity.entry.ready", activityId: "entry", tableSeatId: `human:${actor.seatId}`, ready: true });
    act(keeper, { kind: "activity.entry.selection.open", activityId: "entry" });
    for (const actor of participants) act(actor, { kind: "activity.entry.choose", activityId: "entry", tableSeatId: `human:${actor.seatId}`, locationId: actor === present || actor === bystander ? "library" : "outside" });
    act(keeper, { kind: "activity.entry.start", activityId: "entry" });
    act(keeper, { kind: "activity.investigation.open", activityId: "investigate", locationId: "library", tableSeatIds: ["human:present", "human:absent"] });
    act(keeper, { kind: "activity.investigation.start", activityId: "investigate", force: true });
    return { seq, act, commit };
  }
  const reveal = (audience?: "all" | "present_only"): ActivityAction => ({ kind: "activity.investigation.reveal", activityId: "investigate", text: secret, clueIds: [clueId], ...(audience === undefined ? {} : { audience }) });

  it("freezes private recipients and hides secret content in live broadcast, catchup, archives and projected state", () => {
    const { seq, act, commit } = session();
    const event = act(keeper, reveal("present_only"));
    expect(event.audience).toEqual({ kind: "seats", seatIds: ["keeper", "present"] });
    expect(seq.world.tableActivities.investigations.investigate?.revelation).toEqual({ text: secret, clueIds: [clueId], audience: "present_only" });
    expect(investigationRevealAudience(seq.world, "investigate")).toEqual({ kind: "seats", seatIds: ["keeper", "present"] });
    for (const actor of [{ ...keeper, gameRole: "keeper" as const }, present]) {
      expect(projectRoomEventV2(event, actor, seq.world.eventAudiences.get(event.eventId)).view).toBe("full");
      expect(deriveRoomWorldStateFromViewsV2(seq.viewsAfter(actor, 0)).tableActivities.investigations.investigate?.revelation?.text).toBe(secret);
    }
    for (const actor of [{ ...creator, gameRole: "investigator" as const }, absent, bystander]) {
      const live = projectRoomEventV2(event, actor, seq.world.eventAudiences.get(event.eventId));
      expect(live).toMatchObject({ view: "redacted", investigationRevealed: { activityId: "investigate" } });
      expect(projectRoomEventV2(event, actor, { kind: "room" })).toEqual(live);
      expect(JSON.stringify(live)).not.toContain(secret); expect(JSON.stringify(live)).not.toContain(clueId);
      const views = seq.viewsAfter(actor, 0).map(view => roomEventViewV2Schema.parse(JSON.parse(JSON.stringify(view))));
      expect(views.at(-1)).toEqual(live);
      const replica = new EventViewReplicaV2(roomId);
      for (const view of views) replica.apply(view);
      const state = replica.deriveWorld();
      expect(state.lastSequence).toBe(seq.lastSequence);
      expect(state.tableActivities.investigations.investigate).toMatchObject({ status: "revealed", completedAt: event.occurredAt });
      expect(state.tableActivities.investigations.investigate?.revelation).toBeUndefined();
      expect(JSON.stringify([...state.tableStory.facts])).not.toContain(secret);
      expect(JSON.stringify(state.tableActivities)).not.toContain(secret); expect(JSON.stringify(state.tableActivities)).not.toContain(clueId);
      expect(projectRoomViewsForSeatV2(seq.viewsAfter({ ...keeper, gameRole: "keeper" }, 0), actor)).toEqual(views);
      expect(replica.apply({ view: "full", event })).toBe("upgraded");
      expect(replica.deriveWorld().tableActivities.investigations.investigate?.revelation?.text).toBe(secret);
      expect(replica.apply({ view: "full", event })).toBe("duplicate");
    }
    const creatorViews = seq.viewsAfter(creator, 0);
    expect(creatorViews.at(-1)).toMatchObject({ view: "redacted", investigationRevealed: { activityId: "investigate" } });
    expect(JSON.stringify(creatorViews)).not.toContain(secret);
    expect(JSON.stringify(creatorViews)).not.toContain(clueId);
    expect(deriveRoomWorldStateFromViewsV2(creatorViews).tableActivities.investigations.investigate?.revelation).toBeUndefined();
    const restored = new HostEventSequencerV2(roomId, { initialEvents: seq.eventsAfter(0) });
    expect(restored.viewsAfter(absent, 0)).toEqual(seq.viewsAfter(absent, 0));
    expect(restored.world.tableActivities).toEqual(seq.world.tableActivities);
    const expansion: RoomEventProposalV2 = { type: "audience.expanded", audience: { kind: "room" }, payload: {
      target: { kind: "event", eventId: event.eventId }, audience: { kind: "room" },
    } };
    const lastSequence = seq.lastSequence;
    expect(() => commit(keeper, expansion)).toThrow("调查揭示不能");
    expect(seq.lastSequence).toBe(lastSequence);
    const projectedState = deriveRoomWorldStateFromViewsV2(seq.viewsAfter(absent, 0));
    expect(() => reduceRoomWorldStateV2(projectedState, { ...event, eventId: uuid(998), sequence: lastSequence + 1, ...expansion })).toThrow("调查揭示不能");
    const beforeReveal = new HostEventSequencerV2(roomId, { initialEvents: seq.eventsAfter(0).slice(0, -1) }).world;
    expect(() => reduceRoomWorldStateV2(beforeReveal, { ...event, audience: { kind: "room" } })).toThrow("在场席位");
    // Completing a private activity frees participants for another public activity.
    act(keeper, { kind: "activity.investigation.open", activityId: "next", locationId: "library", tableSeatIds: ["human:absent"] });
    expect(deriveRoomWorldStateFromViewsV2(seq.viewsAfter(absent, 0)).tableActivities.investigations.next?.status).toBe("preparing");
  });

  it("uses explicit game roles for host/seats audiences and retains the legacy host default", () => {
    const { act, commit } = session();
    const privateReveal = act(keeper, reveal("present_only"));
    const keeperOnly = commit(keeper, { type: "chat.message", audience: { kind: "host" }, payload: { message: secret, format: "plain" } });
    for (const gameRole of ["investigator", "unassigned"] as const) {
      const member = { ...creator, gameRole };
      expect(projectRoomEventV2(privateReveal, member).view).toBe("redacted");
      expect(projectRoomEventV2(keeperOnly, member).view).toBe("redacted");
    }
    for (const member of [creator, { ...keeper, gameRole: "keeper" as const }]) {
      expect(projectRoomEventV2(privateReveal, member).view).toBe("full");
      expect(projectRoomEventV2(keeperOnly, member).view).toBe("full");
      expect(projectRoomEventV2({ ...privateReveal, audience: { kind: "seats", seatIds: [present.seatId] } }, member).view).toBe("full");
    }
    expect(projectRoomEventV2({ ...privateReveal, audience: { kind: "seats", seatIds: [creator.seatId] } }, { ...creator, gameRole: "investigator" }).view).toBe("full");
  });

  it.each([undefined, "all"] as const)("keeps historical/default/all audience %s public during live delivery and replay", (audience) => {
    const { seq, act } = session(); const event = act(keeper, reveal(audience));
    expect(event.audience).toEqual({ kind: "room" });
    const restored = new HostEventSequencerV2(roomId, { initialEvents: seq.eventsAfter(0) });
    for (const actor of actors) {
      expect(seq.viewsAfter(actor, event.sequence - 1)[0]?.view).toBe("full");
      expect(deriveRoomWorldStateFromViewsV2(restored.viewsAfter(actor, 0)).tableActivities.investigations.investigate?.revelation).toEqual({ text: secret, clueIds: [clueId], audience: "all" });
    }
  });

  it("excludes stale/released participant mappings and validates exact completion marker shape", () => {
    const { seq } = session();
    const seats = new Map(seq.world.tableSeats);
    // The keeper who originally configured a seat may now be an absent player.
    for (const [id, seat] of seats) seats.set(id, { ...seat, keeperSeatId: absent.seatId });
    seats.set("human:present", { ...seats.get("human:present")!, characterId: "replacement" });
    expect(investigationRevealAudience({ ...seq.world, tableSeats: seats }, "investigate")).toEqual({ kind: "seats", seatIds: ["keeper"] });
    seats.set("human:present", { ...seats.get("human:present")!, characterId: "card:present", occupantSeatId: undefined });
    expect(investigationRevealAudience({ ...seq.world, tableSeats: seats }, "investigate")).toEqual({ kind: "seats", seatIds: ["keeper"] });
    const header = { view: "redacted", protocolVersion: 2, roomId, eventId: uuid(999), sequence: seq.lastSequence + 1, occurredAt: "2026-11-29T00:00:00.000Z" };
    expect(roomEventViewV2Schema.safeParse(header).success).toBe(true);
    for (const activityId of ["", "__proto__", "constructor"]) expect(roomEventViewV2Schema.safeParse({ ...header, investigationRevealed: { activityId } }).success).toBe(false);
    expect(roomEventViewV2Schema.safeParse({ ...header, investigationRevealed: { activityId: "investigate", text: secret } }).success).toBe(false);
    const unknownMarker = roomEventViewV2Schema.parse({ ...header, investigationRevealed: { activityId: "unknown" } });
    expect(() => deriveRoomWorldStateFromViewsV2([...seq.viewsAfter(absent, 0), unknownMarker])).toThrow("正在进行");
    for (const audience of ["local", "", null, 1]) expect(activityActionSchema.safeParse({ ...reveal(), audience }).success).toBe(false);
  });

  it("keeps a private reveal host-only when no participating investigator is physically present", () => {
    const { seq, act } = session();
    // The only local investigator is not a participant; everyone selected is remote.
    const world = { ...seq.world, tableActivities: { ...seq.world.tableActivities, characterLocations: {
      ...seq.world.tableActivities.characterLocations, "card:present": "outside",
    } } };
    expect(investigationRevealAudience(world, "investigate")).toEqual({ kind: "seats", seatIds: ["keeper"] });
    const legacy = table(); legacy.act(publish);
    legacy.act({ kind: "activity.investigation.open", activityId: "remote", locationId: "library", tableSeatIds: ["seat1"] });
    expect(investigationRevealAudience({ ...legacy.world, tableActivities: legacy.state }, "remote")).toEqual({ kind: "host" });
    expect(() => act(present, reveal("present_only"))).toThrow("只有 KP");
    expect(seq.world.tableActivities.investigations.investigate?.status).toBe("active");
  });
});

describe("共享画布与私密天数", () => {
  it("allows independent site instances sharing a template while preserving each instance identity", () => {
    const t = table(); const sourced = { ...publish, sourceLocationId: "source-location", sourceModuleId: "module", sourceRevision: 1 } as const;
    t.act(sourced);
    t.act({ ...sourced, locationId: "duplicate" });
    t.act({ ...sourced, name: "重新确认的公开名称", text: "经 KP 改写的描述" });
    expect(Object.keys(t.state.locations)).toEqual(["library", "duplicate"]);
    expect(t.state.locations.library?.name).toBe("重新确认的公开名称");
    expect(() => t.act({ ...sourced, sourceModuleId: "another-module" })).toThrow("不能改变");
    t.act({ ...sourced, sourceLocationId: `module-location-${"a".repeat(64)}` });
    expect(Object.keys(t.state.locations)).toEqual(["library", "duplicate"]);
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


describe("公开地点连线", () => {
  const place = (locationId: string, connectedLocationIds?: string[]): ActivityAction => ({ ...publish, locationId, ...(connectedLocationIds === undefined ? {} : { connectedLocationIds }) });
  const edge: ActivityAction = { kind: "activity.location.edge.add", edgeId: "path", fromLocationId: "library", toLocationId: "park", label: "林间小路" };

  it("starts without edges and publishes deterministic undirected connections without duplicates", () => {
    const first = table(); const original = first.state;
    expect(original.edges).toEqual({});
    first.act(place("library")); const beforeConnection = first.state;
    first.act(place("park", ["library", "library"]));
    const second = table(); second.act(place("park")); second.act(place("library", ["park"]));
    expect(first.state.edges).toEqual(second.state.edges);
    const [connection] = Object.values(first.state.edges);
    expect(connection).toMatchObject({ fromLocationId: "library", toLocationId: "park" });
    expect(Object.keys(first.state.edges)).toEqual([connection!.edgeId]);
    expect(connection!.edgeId.length).toBeLessThanOrEqual(160);
    expect(first.state.locations.park).not.toHaveProperty("connectedLocationIds");
    expect(original.edges).toEqual({}); expect(beforeConnection.edges).toEqual({});
    const savedEdges = first.state.edges;
    first.act(place("park", ["library"])); first.act(place("library", ["park"]));
    expect(first.state.edges).toEqual(savedEdges);
    first.act(place("park")); expect(first.state.edges).toEqual(savedEdges);
    expect(Object.values(first.state.edges)).toHaveLength(1);
  });

  it("preserves existing manual links and labels when a location is republished", () => {
    const t = table(); t.act(place("library")); t.act(place("park")); t.act(edge);
    const linked = t.state;
    t.act(place("park", ["library", "library"]));
    expect(t.state.edges).toEqual({ path: { edgeId: "path", fromLocationId: "library", toLocationId: "park", label: "林间小路" } });
    t.act({ kind: "activity.location.move", locationId: "library", position: { x: 5, y: 5 } });
    expect(t.state.edges).toEqual(linked.edges);
  });

  it("requires host authority and valid distinct endpoints for all connection changes", () => {
    const t = table(); t.act(place("library")); t.act(place("park"));
    expect(() => t.act(place("outside", ["library"]), t.player)).toThrow("只有 KP");
    expect(() => t.act(edge, t.player)).toThrow("只有 KP");
    expect(() => t.act({ ...edge, toLocationId: "secret" })).toThrow("公开");
    expect(() => t.act({ ...edge, fromLocationId: "secret" })).toThrow("公开");
    expect(() => t.act({ ...edge, toLocationId: "library" })).toThrow("自身");
    const before = t.state;
    expect(() => t.act(place("outside", ["library", "secret"]))).toThrow("公开");
    expect(t.state).toBe(before); expect(t.state.locations.outside).toBeUndefined();
    expect(() => t.act(place("outside", ["outside"]))).toThrow("自身");
    expect(() => t.act(place("library", ["library"]))).toThrow("自身");
    expect(t.state).toBe(before);
    t.act(edge);
    expect(() => t.act({ kind: "activity.location.edge.remove", edgeId: "path" }, t.player)).toThrow("只有 KP");
    expect(() => t.act({ kind: "activity.location.edge.remove", edgeId: "missing" })).toThrow("不存在");
    const linked = t.state;
    t.act({ kind: "activity.location.edge.remove", edgeId: "path" });
    expect(t.state.edges).toEqual({}); expect(linked.edges.path?.label).toBe("林间小路");
    t.act({ ...edge, fromLocationId: "park", toLocationId: "library" });
    expect(t.state.edges.path).toMatchObject({ fromLocationId: "park", toLocationId: "library" });
  });

  it("rejects duplicate pairs in either direction and prevents explicit ID overwrite", () => {
    const t = table(); t.act(place("library")); t.act(place("park")); t.act(place("outside")); t.act(edge);
    const before = t.state;
    expect(() => t.act(edge)).toThrow("编号已经使用");
    expect(() => t.act({ ...edge, toLocationId: "outside" })).toThrow("编号已经使用");
    expect(() => t.act({ ...edge, edgeId: "other" })).toThrow("已经连接");
    expect(() => t.act({ ...edge, edgeId: "other", fromLocationId: "park", toLocationId: "library" })).toThrow("已经连接");
    expect(t.state).toBe(before);
    t.act(place("outside", ["park"]));
    const autoEdge = Object.values(t.state.edges).find((value) => value.edgeId !== "path")!;
    expect(() => t.act({ ...edge, edgeId: "other", fromLocationId: autoEdge.toLocationId, toLocationId: autoEdge.fromLocationId })).toThrow("已经连接");
  });

  it("detects generated-ID collisions instead of replacing a different pair", () => {
    const sample = table(); sample.act(place("library")); sample.act(place("park", ["library"]));
    const generatedId = Object.keys(sample.state.edges)[0]!;
    const t = table(); t.act(place("library")); t.act(place("park")); t.act(place("outside"));
    t.act({ ...edge, edgeId: generatedId, toLocationId: "outside" }); const before = t.state;
    expect(() => t.act(place("park", ["library"]))).toThrow("编号已经使用");
    expect(t.state).toBe(before); expect(t.state.edges[generatedId]?.toLocationId).toBe("outside");
  });

  it("supports the full connection limit and keeps generated IDs bounded for long location IDs", () => {
    const t = table();
    const targets = Array.from({ length: 16 }, (_, index) => String(index).padStart(160, "x"));
    for (const target of targets) t.act(place(target));
    const destination = "y".repeat(160); t.act(place(destination, targets));
    expect(Object.values(t.state.edges)).toHaveLength(16);
    for (const connection of Object.values(t.state.edges)) {
      expect(connection.edgeId.length).toBeLessThanOrEqual(160);
      expect(activityActionSchema.safeParse({ kind: "activity.location.edge.remove", edgeId: connection.edgeId }).success).toBe(true);
    }
  });

  it("enforces connection schemas, safe keys, string labels, and strict action shapes", () => {
    expect(activityActionSchema.safeParse(place("outside", Array(16).fill("library"))).success).toBe(true);
    expect(activityActionSchema.safeParse(place("outside", Array(17).fill("library"))).success).toBe(false);
    expect(activityActionSchema.safeParse({ ...edge, label: "x".repeat(120) }).success).toBe(true);
    expect(activityActionSchema.safeParse({ ...edge, label: "x".repeat(121) }).success).toBe(false);
    expect(activityActionSchema.safeParse({ ...edge, label: 1 }).success).toBe(false);
    expect(activityActionSchema.safeParse({ ...edge, privateText: "secret" }).success).toBe(false);
    expect(activityActionSchema.safeParse({ kind: "activity.location.edge.remove", edgeId: "path", label: "extra" }).success).toBe(false);
    for (const unsafe of ["", "__proto__", "constructor", "toString"]) {
      for (const key of ["edgeId", "fromLocationId", "toLocationId"]) expect(activityActionSchema.safeParse({ ...edge, [key]: unsafe }).success).toBe(false);
      expect(activityActionSchema.safeParse(place("outside", [unsafe])).success).toBe(false);
      expect(activityActionSchema.safeParse({ kind: "activity.location.edge.remove", edgeId: unsafe }).success).toBe(false);
    }
  });
});

describe("主持人强制开始调查", () => {
  const start = { kind: "activity.investigation.start", activityId: "investigate" } as const;
  const open = { kind: "activity.investigation.open", activityId: "investigate", locationId: "library", tableSeatIds: ["seat1", "seat2"] } as const;
  it.each([false, true])("allows host force with partial readiness %s and keeps ordinary readiness checks", (partialReady) => {
    const t = table(); t.act(publish); t.act({ ...open, tableSeatIds: [...open.tableSeatIds] });
    if (partialReady) t.act({ kind: "activity.investigation.ready", activityId: "investigate", tableSeatId: "seat1", ready: true }, t.player);
    const before = t.state;
    expect(() => t.act(start)).toThrow("准备");
    expect(() => t.act({ ...start, force: false })).toThrow("准备");
    expect(() => t.act({ ...start, force: true }, t.player)).toThrow("只有 KP");
    expect(t.state).toBe(before);
    t.act({ ...start, force: true });
    expect(t.state.investigations.investigate?.status).toBe("active");
    expect(t.state.investigations.investigate?.ready).toEqual(before.investigations.investigate?.ready);
    expect(before.investigations.investigate?.status).toBe("preparing");
    expect(() => t.act({ ...start, force: true })).toThrow("准备");
    expect(t.state.investigations.investigate?.status).toBe("active");
    expect(() => t.act({ kind: "activity.investigation.ready", activityId: "investigate", tableSeatId: "seat2", ready: true }, t.other)).toThrow("已经开始");
    t.act({ kind: "activity.investigation.reveal", activityId: "investigate", text: "公开信息", clueIds: [] });
    expect(() => t.act({ ...start, force: true })).toThrow("已经结束");
  });

  it("does not bypass cancelled, missing, or stale-seat activity safeguards", () => {
    const t = table(); t.act(publish);
    expect(() => t.act({ ...start, force: true })).toThrow("不存在");
    t.act({ ...open, tableSeatIds: [...open.tableSeatIds] });
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, characterId: "second" });
    expect(() => t.act({ ...start, force: true })).toThrow("变更");
    expect(t.state.investigations.investigate?.status).toBe("preparing");
    t.act({ kind: "activity.investigation.cancel", activityId: "investigate" });
    expect(() => t.act({ ...start, force: true })).toThrow("已经结束");
  });

  it("accepts only boolean force on investigation start", () => {
    expect(activityActionSchema.safeParse(start).success).toBe(true);
    for (const force of [true, false]) expect(activityActionSchema.safeParse({ ...start, force }).success).toBe(true);
    for (const force of [1, "true", null]) expect(activityActionSchema.safeParse({ ...start, force }).success).toBe(false);
    expect(activityActionSchema.safeParse({ kind: "activity.entry.start", activityId: "entry", force: true }).success).toBe(false);
  });

  it.each([undefined, false, true])("rejects a released shared seat retaining its character before start with force %s", (force) => {
    const t = table(true); t.act(publish); t.act({ ...open, tableSeatIds: [...open.tableSeatIds] });
    t.act({ kind: "activity.investigation.ready", activityId: "investigate", tableSeatId: "seat1", ready: true }, t.player);
    t.act({ kind: "activity.investigation.ready", activityId: "investigate", tableSeatId: "seat2", ready: true }, t.other);
    const occupied = t.world.tableSeats.get("seat1")!;
    const { occupantSeatId: _occupantSeatId, ...released } = occupied;
    t.world.tableSeats.set("seat1", { ...released, occupantKind: "empty", gameRole: "unassigned" });
    const before = t.state;
    const action: ActivityAction = { ...start, ...(force === undefined ? {} : { force }) };
    expect(() => t.act(action)).toThrow("变更");
    expect(t.state).toBe(before);
    expect(t.state.investigations.investigate?.status).toBe("preparing");
    t.world.tableSeats.set("seat1", occupied);
    t.act(action);
    expect(t.state.investigations.investigate?.status).toBe("active");
  });

  it("rejects a shared investigator seat without an occupant even when its role is retained", () => {
    const t = table(true); t.act(publish); t.act({ ...open, tableSeatIds: [...open.tableSeatIds] });
    const { occupantSeatId: _occupantSeatId, ...vacant } = t.world.tableSeats.get("seat1")!;
    t.world.tableSeats.set("seat1", vacant);
    const before = t.state;
    expect(() => t.act({ ...start, force: true })).toThrow("变更");
    expect(t.state).toBe(before);
  });

  it.each(["keeper", "unassigned", undefined] as const)("rejects a shared participant whose role changed to %s", (gameRole) => {
    const t = table(true); t.act(publish); t.act({ ...open, tableSeatIds: [...open.tableSeatIds] });
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole });
    const before = t.state;
    expect(() => t.act({ ...start, force: true })).toThrow("变更");
    expect(t.state).toBe(before);
  });
});
