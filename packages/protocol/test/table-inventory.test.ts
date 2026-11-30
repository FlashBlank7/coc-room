import { describe, expect, it } from "vitest";
import { HostEventSequencerV2, createRoomCommandV2 } from "../src/event-log-v2.js";
import { createRoomWorldStateV2, type RoomWorldStateV2 } from "../src/room-world-v2.js";
import { inventoryActionSchema, applyInventoryAction, createInventoryState, type InventoryAction, type InventoryContext, type InventoryState } from "../src/table-inventory.js";
import type { RoomEventProposalV2, SeatV2, TableSeatV2 } from "../src/schemas/room-v2.js";
import type { TableAction } from "../src/table-action.js";
import { CHARACTER } from "./fixtures.js";

const now = "2026-11-29T00:00:00.000Z";
const later = "2026-11-29T00:01:00.000Z";
function table(sharedTable = true) {
  const initial = createRoomWorldStateV2();
  const world = {
    ...initial, sharedTable,
    latestCharacters: new Map([[CHARACTER.id, CHARACTER], ["second", { ...CHARACTER, id: "second", ownerPeerId: "other" }]]),
    tableSeats: new Map<string, TableSeatV2>([
      ["seat1", { tableSeatId: "seat1", name: "第一席", keeperSeatId: "host", occupantSeatId: CHARACTER.ownerPeerId, gameRole: "investigator", characterId: CHARACTER.id }],
      ["seat2", { tableSeatId: "seat2", name: "第二席", keeperSeatId: "host", occupantSeatId: "other", gameRole: "investigator", characterId: "second" }],
    ]),
    tableStory: { ...initial.tableStory, viewpoint: { ...initial.tableStory.viewpoint, locationsBySeat: new Map<string, string>() } },
    tableActivities: { ...initial.tableActivities, locations: { library: { locationId: "library", name: "图书馆", text: "", position: { x: 0, y: 0 } }, outside: { locationId: "outside", name: "外面", text: "", position: { x: 1, y: 0 } } }, characterLocations: { [CHARACTER.id]: "library", second: "library" } as Record<string, string> },
  };
  const host: InventoryContext = { world, role: "host", seatId: "host", occurredAt: now };
  const player: InventoryContext = { ...host, role: "player", seatId: CHARACTER.ownerPeerId };
  const other: InventoryContext = { ...player, seatId: "other" };
  let state = createInventoryState();
  return { world, host, player, other, get state() { return state; }, act(action: InventoryAction, context = host) { state = applyInventoryAction(state, action, context); return state; } };
}
const publish: InventoryAction = { kind: "inventory.item.publish", itemId: "key", name: "  铜钥匙  ", holder: { kind: "seat", tableSeatId: "seat1" } };
const offer: InventoryAction = { kind: "inventory.handoff.offer", handoffId: "handoff", itemId: "key", fromTableSeatId: "seat1", toTableSeatId: "seat2" };
const respond: InventoryAction = { kind: "inventory.handoff.respond", handoffId: "handoff", accept: true };

describe("inventory schema and publication", () => {
  it("normalizes names and descriptions and rejects extra fields and unsafe record keys", () => {
    expect(inventoryActionSchema.parse(publish)).toMatchObject({ name: "铜钥匙", description: "" });
    for (const field of ["itemId", "sourceItemId", "sourceModuleId"]) for (const value of ["__proto__", "constructor", "toString"]) {
      expect(inventoryActionSchema.safeParse({ ...publish, [field]: value }).success).toBe(false);
    }
    for (const invalid of [
      { ...publish, name: " " }, { ...publish, name: "a".repeat(241) }, { ...publish, description: "a".repeat(8001) },
      { ...publish, extra: true }, { ...publish, sourceRevision: 0 }, { ...publish, sourceRevision: 1.5 },
      { ...publish, holder: { kind: "seat", tableSeatId: "seat1", locationId: "library" } },
      { ...publish, holder: { kind: "seat", tableSeatId: "__proto__" } },
      { ...offer, handoffId: "constructor" }, { ...offer, toTableSeatId: "toString" },
      { ...respond, accept: "yes" },
    ]) expect(inventoryActionSchema.safeParse(invalid).success).toBe(false);
  });
  it("uses protocol entity identifier limits and syntax for every inventory identifier", () => {
    const identifiers = [
      { action: publish, path: "itemId" }, { action: publish, path: "sourceItemId" }, { action: publish, path: "sourceModuleId" },
      { action: { ...publish, holder: { kind: "seat", tableSeatId: "seat1" } }, path: "holder.tableSeatId" },
      { action: { ...publish, holder: { kind: "location", locationId: "library" } }, path: "holder.locationId" },
      { action: { kind: "inventory.item.pickup", itemId: "key", tableSeatId: "seat1" }, path: "itemId" },
      { action: { kind: "inventory.item.pickup", itemId: "key", tableSeatId: "seat1" }, path: "tableSeatId" },
      ...["handoffId", "itemId", "fromTableSeatId", "toTableSeatId"].map((path) => ({ action: offer, path })),
      { action: respond, path: "handoffId" }, { action: { kind: "inventory.handoff.intercept", handoffId: "handoff" }, path: "handoffId" },
    ];
    for (const { action, path } of identifiers) {
      for (const value of ["", " ", " padded ", "has space", "道具", "a/b", "a".repeat(129), "__proto__", "constructor", "toString"]) {
        const candidate = path.startsWith("holder.")
          ? { ...action, holder: { ...("holder" in action ? action.holder : {}), [path.slice(7)]: value } }
          : { ...action, [path]: value };
        expect(inventoryActionSchema.safeParse(candidate).success, `${path}: ${value}`).toBe(false);
      }
      const value = `_${"a".repeat(127)}`;
      const candidate = path.startsWith("holder.")
        ? { ...action, holder: { ...("holder" in action ? action.holder : {}), [path.slice(7)]: value } }
        : { ...action, [path]: value };
      expect(inventoryActionSchema.safeParse(candidate).success, path).toBe(true);
    }
  });
  it("requires KP publication and a valid public destination", () => {
    const t = table();
    expect(() => t.act(publish, t.player)).toThrow("只有 KP");
    expect(() => t.act({ ...publish, holder: { kind: "seat", tableSeatId: "missing" } })).toThrow("座位不存在");
    expect(() => t.act({ ...publish, holder: { kind: "location", locationId: "secret" } })).toThrow("已经公开");
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole: "keeper" });
    expect(() => t.act(publish)).toThrow("调查员");
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole: "investigator", occupantSeatId: undefined });
    t.act(publish);
    t.act({ ...publish, holder: { kind: "location", locationId: "library" } });
    expect(t.state.items.key).toMatchObject({ name: "铜钥匙", description: "", holder: { kind: "location", locationId: "library" } });
  });
  it("preserves provenance while allowing public edits and independent instances", () => {
    const t = table(); const sourced = { ...publish, sourceItemId: "module-source", sourceModuleId: "module", sourceRevision: 1 };
    t.act(sourced); t.act({ ...sourced, itemId: "copy" }); t.act({ ...sourced, name: "新名称", description: "公开描述" });
    for (const changed of [{ sourceItemId: "changed" }, { sourceModuleId: "changed" }, { sourceRevision: 2 }, { sourceItemId: undefined }, { sourceModuleId: undefined }, { sourceRevision: undefined }]) {
      expect(() => t.act({ ...sourced, ...changed })).toThrow("不能改变物品的模组身份");
    }
    expect(() => t.act({ ...sourced, sourceItemId: `module-item-${"a".repeat(64)}` })).toThrow("不能改变物品的模组身份");
    expect(t.state.items.key?.sourceItemId).toBe("module-source");
    expect(() => t.act({ ...sourced, sourceItemId: `module-item-${"b".repeat(64)}` })).toThrow("不能改变");
    expect(Object.keys(t.state.items)).toEqual(["key", "copy"]);
  });
  it("rejects adding previously absent provenance on republication", () => {
    const t = table(); t.act(publish);
    for (const changed of [{ sourceItemId: "source" }, { sourceModuleId: "module" }, { sourceRevision: 1 }]) {
      expect(() => t.act({ ...publish, ...changed })).toThrow("不能改变物品的模组身份");
    }
    expect(t.state.items.key).not.toHaveProperty("sourceModuleId");
  });
  it("reports changed provenance before validating a republished destination", () => {
    const t = table(); t.act(publish);
    expect(() => t.act({ ...publish, sourceModuleId: "module", holder: { kind: "seat", tableSeatId: "missing" } })).toThrow("不能改变物品的模组身份");
    expect(() => t.act({ ...publish, sourceRevision: 1, holder: { kind: "location", locationId: "missing" } })).toThrow("不能改变物品的模组身份");
  });
  it("rejects explicit keeper publication in legacy tables but permits role-less legacy seats", () => {
    const t = table(false);
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole: "keeper" });
    expect(() => t.act(publish)).toThrow("调查员");
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole: undefined });
    t.act(publish);
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole: "unassigned" });
    t.act(publish);
    t.world.sharedTable = true;
    expect(() => t.act(publish)).toThrow("调查员");
  });
});

describe("inventory pickup", () => {
  it.each([undefined, "outside", "图书馆（outside）", "外面（library）", "图书馆（library）外面"])("checks pickup after shared-table entry and viewpoint change to %s", (viewpoint) => {
    const roomId = "inventory-entry";
    const sequencer = new HostEventSequencerV2(roomId);
    const host: SeatV2 = { seatId: "host", peerId: "host", role: "host", displayName: "KP", extensions: {} };
    const player: SeatV2 = { seatId: CHARACTER.ownerPeerId, peerId: CHARACTER.ownerPeerId, role: "player", displayName: "调查员", extensions: {} };
    let nextCommand = 0;
    const commit = (sender: SeatV2, proposal: RoomEventProposalV2) => sequencer.commitCommand(createRoomCommandV2(
      roomId, sender, proposal, `40000000-0000-4000-8000-${String(++nextCommand).padStart(12, "0")}`,
    ), sender);
    const act = (sender: SeatV2, action: TableAction) => commit(sender, { type: "table.action", audience: { kind: "room" }, payload: { action } });
    commit(host, { type: "table.opened", audience: { kind: "room" }, payload: {} });
    for (const member of [host, player]) {
      commit(host, { type: "table.member.joined", audience: { kind: "room" }, payload: { seatId: member.seatId, displayName: member.displayName, gameRole: "unassigned" } });
      commit(member, { type: "table.member.updated", audience: { kind: "room" }, payload: { seatId: member.seatId, gameRole: member === host ? "keeper" : "investigator" } });
    }
    const tableSeatId = `human:${player.seatId}`;
    commit(player, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character: CHARACTER } });
    act(host, { kind: "activity.location.publish", locationId: "library", name: "图书馆", text: "", position: { x: 0, y: 0 } });
    act(host, { ...publish, holder: { kind: "location", locationId: "library" } });
    act(host, { kind: "activity.entry.open", activityId: "entry", tableSeatIds: [tableSeatId] });
    act(player, { kind: "activity.entry.ready", activityId: "entry", tableSeatId, ready: true });
    act(host, { kind: "activity.entry.selection.open", activityId: "entry" });
    act(player, { kind: "activity.entry.choose", activityId: "entry", tableSeatId, locationId: "library" });
    act(host, { kind: "activity.entry.start", activityId: "entry" });
    expect(sequencer.world.tableActivities.characterLocations[CHARACTER.id]).toBe("library");
    expect(sequencer.world.tableStory.viewpoint.locationsBySeat.get(player.seatId)).toBe("图书馆（library）");
    const entered = sequencer.world;
    const pickup: InventoryAction = { kind: "inventory.item.pickup", itemId: "key", tableSeatId };
    if (viewpoint === undefined) {
      act(player, pickup);
      expect(sequencer.world.tableInventory.items.key?.holder).toEqual({ kind: "seat", tableSeatId });
      expect(entered.tableInventory.items.key?.holder).toEqual({ kind: "location", locationId: "library" });
    } else {
      act(host, { kind: "story.viewpoint", location: viewpoint, tableSeatIds: [tableSeatId] });
      const before = sequencer.world;
      expect(() => act(player, pickup)).toThrow("只能拾取当前所在公开地点的物品");
      expect(sequencer.world).toBe(before);
      expect(sequencer.world.tableInventory.items.key?.holder).toEqual({ kind: "location", locationId: "library" });
    }
  });
  it("requires a controlled character at the exact published activity location", () => {
    const t = table(); t.act({ ...publish, holder: { kind: "location", locationId: "library" } });
    delete t.world.tableActivities.characterLocations[CHARACTER.id];
    const pickup: InventoryAction = { kind: "inventory.item.pickup", itemId: "key", tableSeatId: "seat1" };
    expect(() => t.act(pickup, t.other)).toThrow("自己座位");
    expect(() => t.act(pickup, t.player)).toThrow("只能拾取当前所在公开地点的物品");
    t.world.tableActivities.characterLocations[CHARACTER.id] = "outside";
    expect(() => t.act(pickup, t.player)).toThrow("只能拾取当前所在公开地点的物品");
    t.world.tableActivities.characterLocations[CHARACTER.id] = "library";
    const before = t.state; t.act(pickup, t.player);
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
    expect(before.items.key?.holder.kind).toBe("location");
    expect(() => t.act(pickup, t.player)).toThrow("只能拾取公开地点");
  });
  it("allows host location/control bypass but still requires an existing character and item", () => {
    const t = table(); t.act({ ...publish, holder: { kind: "location", locationId: "library" } });
    expect(() => t.act({ kind: "inventory.item.pickup", itemId: "missing", tableSeatId: "seat1" })).toThrow("物品不存在");
    t.world.latestCharacters.delete(CHARACTER.id);
    expect(() => t.act({ kind: "inventory.item.pickup", itemId: "key", tableSeatId: "seat1" })).toThrow("角色卡");
    t.world.latestCharacters.set(CHARACTER.id, CHARACTER);
    t.act({ kind: "inventory.item.pickup", itemId: "key", tableSeatId: "seat1" });
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
  });
  it("checks explicit pickup viewpoints against both the published location ID and name", () => {
    for (const viewpoint of [undefined, "library", "图书馆", "outside"]) {
      const t = table(); t.act({ ...publish, holder: { kind: "location", locationId: "library" } });
      t.world.tableActivities.characterLocations[CHARACTER.id] = "library";
      if (viewpoint !== undefined) t.world.tableStory.viewpoint.locationsBySeat.set(CHARACTER.ownerPeerId, viewpoint);
      const pickup: InventoryAction = { kind: "inventory.item.pickup", itemId: "key", tableSeatId: "seat1" };
      if (viewpoint === "outside") {
        expect(() => t.act(pickup, t.player)).toThrow("只能拾取当前所在公开地点的物品");
        expect(t.state.items.key?.holder.kind).toBe("location");
        t.act(pickup);
      } else t.act(pickup, t.player);
      expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
    }
  });
});

describe("inventory handoff consent and interception", () => {
  it("requires source control, distinct seated characters, ownership and one pending offer per item", () => {
    const t = table(); t.act(publish);
    expect(() => t.act(offer, t.other)).toThrow("自己座位");
    expect(() => t.act({ ...offer, toTableSeatId: "seat1" }, t.player)).toThrow("不同");
    t.world.latestCharacters.delete("second"); expect(() => t.act(offer, t.player)).toThrow("角色卡");
    t.world.latestCharacters.set("second", { ...CHARACTER, id: "second" });
    expect(() => t.act({ ...offer, fromTableSeatId: "seat2", toTableSeatId: "seat1" }, t.other)).toThrow("不在递交者手中");
    t.act(offer, t.player);
    expect(t.state.handoffs.handoff).toMatchObject({ status: "pending", createdAt: now });
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
    expect(() => t.act(offer, t.player)).toThrow("编号已经使用");
    expect(() => t.act({ ...offer, handoffId: "another" }, t.player)).toThrow("等待回应");
  });
  it("keeps consent with the recipient even for KP and moves only after acceptance", () => {
    const t = table(); const empty = t.state; t.act(publish); const published = t.state; t.act(offer, t.player); const offered = t.state;
    expect(() => t.act(respond)).toThrow("自己座位");
    expect(() => t.act(respond, t.player)).toThrow("自己座位");
    t.act(respond, { ...t.other, occurredAt: later });
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat2" });
    expect(t.state.handoffs.handoff).toMatchObject({ status: "accepted", createdAt: now, resolvedAt: later });
    expect(empty).toEqual({ items: {}, handoffs: {} }); expect(published.handoffs).toEqual({});
    expect(offered.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" }); expect(offered.handoffs.handoff?.status).toBe("pending");
    expect(() => t.act(respond, t.other)).toThrow("已经结束");
    expect(() => t.act({ ...offer, handoffId: "new" }, t.player)).toThrow("不在递交者手中");
  });
  it("allows KP consent only when KP actually controls the recipient", () => {
    const t = table(false); t.act(publish); t.act(offer, t.player);
    t.world.tableSeats.set("seat2", { ...t.world.tableSeats.get("seat2")!, occupantSeatId: undefined });
    t.act(respond); expect(t.state.handoffs.handoff?.status).toBe("accepted");
  });
  it("declines or intercepts without moving the item and resolves only pending offers", () => {
    const t = table(); t.act(publish); t.act(offer, t.player);
    t.act({ ...respond, accept: false }, { ...t.other, occurredAt: later });
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
    expect(t.state.handoffs.handoff).toMatchObject({ status: "declined", resolvedAt: later });
    expect(() => t.act(offer, t.player)).toThrow("编号已经使用");
    t.act({ ...offer, handoffId: "second" }, t.player);
    const intercept: InventoryAction = { kind: "inventory.handoff.intercept", handoffId: "second", note: "  被人打断  " };
    expect(() => t.act(intercept, t.player)).toThrow("只有 KP"); t.act(intercept, { ...t.host, occurredAt: later });
    expect(t.state.handoffs.second).toMatchObject({ status: "intercepted", note: "  被人打断  ", resolvedAt: later });
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
    expect(() => t.act(intercept)).toThrow("已经结束");
    expect(() => t.act({ ...respond, handoffId: "missing" }, t.other)).toThrow("不存在");
  });
  it("invalidates pending offers when KP republishes the item", () => {
    const t = table(); t.act(publish); t.act(offer, t.player); const offered = t.state;
    t.act({ ...publish, holder: { kind: "location", locationId: "library" } }, { ...t.host, occurredAt: later });
    expect(t.state.handoffs.handoff).toMatchObject({ status: "intercepted", resolvedAt: later });
    expect(offered.handoffs.handoff?.status).toBe("pending");
    expect(() => t.act(respond, t.other)).toThrow("已经结束");
  });
  it("checks that an offered item remains held by its source before either response", () => {
    const t = table(); t.act(publish); t.act(offer, t.player);
    const changed: InventoryState = { ...t.state, items: { key: { ...t.state.items.key!, holder: { kind: "location", locationId: "library" } } } };
    for (const accept of [true, false]) expect(() => applyInventoryAction(changed, { ...respond, accept }, t.other)).toThrow("不在递交者手中");
  });
});

describe("inventory handoff locations", () => {
  it("replays offers and acceptance before either placement without changing older snapshots", () => {
    const t = table(); t.act(publish); const published = t.state;
    delete t.world.tableActivities.characterLocations[CHARACTER.id];
    delete t.world.tableActivities.characterLocations.second;
    t.act(offer, { ...t.player, replay: true }); const offered = t.state;
    t.act(respond, { ...t.other, replay: true, occurredAt: later });
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat2" });
    expect(t.state.handoffs.handoff).toMatchObject({ status: "accepted", createdAt: now, resolvedAt: later });
    expect(published.handoffs).toEqual({});
    expect(offered.handoffs.handoff?.status).toBe("pending");
    expect(offered.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
  });
  it.each(["offer", "accept"] as const)("keeps all other transfer invariants when replaying an unplaced %s", (phase) => {
    for (const change of ["source control", "recipient control", "ownership", "source seat", "recipient seat", "source card", "recipient card", "source role", "recipient role", "one placement", "different locations", "stale locations", "empty locations", "viewpoints"] as const) {
      if ((phase === "offer" && change === "recipient control") || (phase === "accept" && change === "source control")) continue;
      const t = table(); t.act(publish);
      if (phase === "accept") t.act(offer, t.player);
      delete t.world.tableActivities.characterLocations[CHARACTER.id];
      delete t.world.tableActivities.characterLocations.second;
      let state = t.state;
      if (change === "ownership") state = { ...state, items: { key: { ...state.items.key!, holder: { kind: "seat", tableSeatId: "seat2" } } } };
      if (change === "source seat") t.world.tableSeats.delete("seat1");
      if (change === "recipient seat") t.world.tableSeats.delete("seat2");
      if (change === "source card") t.world.latestCharacters.delete(CHARACTER.id);
      if (change === "recipient card") t.world.latestCharacters.delete("second");
      if (change === "source role") t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole: "keeper" });
      if (change === "recipient role") t.world.tableSeats.set("seat2", { ...t.world.tableSeats.get("seat2")!, gameRole: "keeper" });
      if (change === "one placement") t.world.tableActivities.characterLocations.second = "library";
      if (["different locations", "stale locations", "empty locations"].includes(change)) {
        t.world.tableActivities.characterLocations[CHARACTER.id] = change === "stale locations" ? "removed" : change === "empty locations" ? "" : "library";
        t.world.tableActivities.characterLocations.second = change === "stale locations" ? "removed" : change === "empty locations" ? "" : "outside";
      }
      if (change === "viewpoints") t.world.tableStory.viewpoint.locationsBySeat.set("other", "outside");
      const context = { ...(phase === "offer" ? t.player : t.other), replay: true };
      if (change === "source control" || change === "recipient control") context.seatId = "stranger";
      expect(() => applyInventoryAction(state, phase === "offer" ? offer : respond, context), `${phase}: ${change}`).toThrow();
      expect(t.state.handoffs.handoff?.status).toBe(phase === "offer" ? undefined : "pending");
      expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
    }
  });
  it.each([undefined, ""])("rejects offers and acceptance when both placements are %s", (locationId) => {
    const t = table(); t.act(publish); t.act(offer, t.player); const offered = t.state;
    for (const characterId of [CHARACTER.id, "second"]) {
      if (locationId === undefined) delete t.world.tableActivities.characterLocations[characterId];
      else t.world.tableActivities.characterLocations[characterId] = locationId;
    }
    expect(() => t.act(respond, t.other)).toThrow("请先将双方调查员放置到同一已公开地点");
    expect(t.state).toBe(offered);
    t.act({ ...respond, accept: false }, t.other);
    for (const context of [t.host, t.player]) expect(() => t.act({ ...offer, handoffId: "unplaced" }, context)).toThrow("请先将双方调查员放置到同一已公开地点");
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
  });
  it.each(["removed", "constructor", "toString"])("rejects the same stale or inherited location ID %s on offer and acceptance", (locationId) => {
    const t = table(); t.act(publish); t.act(offer, t.player); const offered = t.state;
    t.world.tableActivities.characterLocations[CHARACTER.id] = locationId;
    t.world.tableActivities.characterLocations.second = locationId;
    expect(() => t.act(respond, t.other)).toThrow("调查员所在地点已失效");
    expect(t.state).toBe(offered);
    t.act({ ...respond, accept: false }, t.other);
    for (const context of [t.host, t.player]) expect(() => t.act({ ...offer, handoffId: "stale" }, context)).toThrow("调查员所在地点已失效");
  });
  it("rechecks that the offered location remains published before acceptance", () => {
    const t = table(); t.act(publish); t.act(offer, t.player); const offered = t.state;
    const locations = { outside: t.world.tableActivities.locations.outside };
    const world = { ...t.world, tableActivities: { ...t.world.tableActivities, locations } };
    expect(() => t.act(respond, { ...t.other, world })).toThrow("调查员所在地点已失效");
    expect(t.state).toBe(offered);
  });
  it.each(["constructor", "toString"])("ignores inherited activity-location entries for character %s", (characterId) => {
    const t = table(); t.act(publish);
    t.world.tableSeats.set("seat2", { ...t.world.tableSeats.get("seat2")!, characterId });
    t.world.latestCharacters.set(characterId, { ...CHARACTER, id: characterId, ownerPeerId: "other" });
    expect(() => t.act(offer, t.player)).toThrow("请先将双方调查员放置到同一已公开地点");
    expect(t.state.handoffs.handoff).toBeUndefined();
  });
  it("uses the shared default viewpoint and rejects mismatched viewpoint locations", () => {
    const t = table(); t.act(publish);
    const locations = new Map([[CHARACTER.ownerPeerId, "图书馆"]]);
    const world: RoomWorldStateV2 = { ...t.world, tableStory: { ...t.world.tableStory, viewpoint: { location: "图书馆", locationsBySeat: locations } } };
    expect(() => t.act(offer, { ...t.player, world })).toThrow("不在同一地点，无法直接递交道具");
    locations.set("other", "图书馆"); t.act(offer, { ...t.player, world });
    expect(t.state.handoffs.handoff?.status).toBe("pending");
  });
  it("requires both activity locations to match when either exists, regardless of viewpoint", () => {
    const t = table(); t.act(publish);
    t.world.tableActivities.characterLocations[CHARACTER.id] = "library";
    delete t.world.tableActivities.characterLocations.second;
    expect(() => t.act(offer, t.player)).toThrow("请先将双方调查员放置到同一已公开地点");
    t.world.tableActivities.characterLocations.second = "outside";
    expect(() => t.act(offer, t.player)).toThrow("不在同一地点，无法直接递交道具");
    t.world.tableActivities.characterLocations.second = "library";
    t.act(offer, t.player); expect(t.state.handoffs.handoff?.status).toBe("pending");
  });
  it("requires the same published location for KP offers and rechecks it before acceptance", () => {
    const t = table(); t.act(publish); t.world.tableActivities.characterLocations[CHARACTER.id] = "library";
    t.world.tableActivities.characterLocations.second = "outside";
    expect(() => t.act(offer)).toThrow("不在同一地点，无法直接递交道具");
    t.world.tableActivities.characterLocations.second = "library"; t.act(offer);
    t.world.tableActivities.characterLocations.second = "outside";
    expect(() => t.act(respond)).toThrow("自己座位");
    expect(() => t.act(respond, t.other)).toThrow("不在同一地点，无法直接递交道具");
    t.world.tableActivities.characterLocations.second = "library"; t.act(respond, t.other);
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat2" });
  });
  it("compares published instance IDs even when both locations have the same display name", () => {
    const t = table(); t.act(publish);
    const locations = { ...t.world.tableActivities.locations, outside: { ...t.world.tableActivities.locations.outside, name: "图书馆" } };
    const world = { ...t.world, tableActivities: { ...t.world.tableActivities, locations } };
    t.world.tableActivities.characterLocations.second = "outside";
    expect(() => t.act(offer, { ...t.player, world })).toThrow("不在同一地点，无法直接递交道具");
    t.world.tableActivities.characterLocations.second = "library";
    t.act(offer, { ...t.player, world });
    t.world.tableActivities.characterLocations.second = "outside";
    expect(() => t.act(respond, { ...t.other, world })).toThrow("不在同一地点，无法直接递交道具");
    t.world.tableActivities.characterLocations.second = "library";
    t.act(respond, { ...t.other, world });
    expect(t.state.handoffs.handoff?.status).toBe("accepted");
  });
  it("also compares explicit viewpoints when both character locations match", () => {
    const t = table(); t.act(publish);
    t.world.tableActivities.characterLocations[CHARACTER.id] = "library";
    t.world.tableActivities.characterLocations.second = "library";
    t.world.tableStory.viewpoint.locationsBySeat.set(CHARACTER.ownerPeerId, "图书馆");
    expect(() => t.act(offer, t.player)).toThrow("不在同一地点，无法直接递交道具");
    t.world.tableStory.viewpoint.locationsBySeat.set("other", "外面");
    expect(() => t.act(offer, t.player)).toThrow("不在同一地点，无法直接递交道具");
    t.world.tableStory.viewpoint.locationsBySeat.set("other", "图书馆");
    t.act(offer, t.player);
  });
  it.each(["activity missing", "activity different", "viewpoint missing", "viewpoint different"])("rechecks %s on acceptance while allowing decline", (change) => {
    const t = table(); t.act(publish);
    t.world.tableActivities.characterLocations[CHARACTER.id] = "library";
    t.world.tableActivities.characterLocations.second = "library";
    for (const seat of [CHARACTER.ownerPeerId, "other"]) t.world.tableStory.viewpoint.locationsBySeat.set(seat, "图书馆");
    t.act(offer, t.player); const offered = t.state;
    if (change === "activity missing") delete t.world.tableActivities.characterLocations.second;
    if (change === "activity different") t.world.tableActivities.characterLocations.second = "outside";
    if (change === "viewpoint missing") t.world.tableStory.viewpoint.locationsBySeat.delete("other");
    if (change === "viewpoint different") t.world.tableStory.viewpoint.locationsBySeat.set("other", "外面");
    expect(() => t.act(respond, t.other)).toThrow(change === "activity missing" ? "请先将双方调查员放置到同一已公开地点" : "不在同一地点，无法直接递交道具");
    expect(t.state).toBe(offered);
    t.act({ ...respond, accept: false }, t.other);
    expect(t.state.handoffs.handoff?.status).toBe("declined");
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
  });
});


describe("inventory seat permissions", () => {
  it("permits pickup at any assigned controlled seat without imposing investigator role", () => {
    const t = table(); t.act({ ...publish, holder: { kind: "location", locationId: "library" } });
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole: "keeper" });
    t.world.tableActivities.characterLocations[CHARACTER.id] = "library";
    t.act({ kind: "inventory.item.pickup", itemId: "key", tableSeatId: "seat1" }, t.player);
    expect(t.state.items.key?.holder).toEqual({ kind: "seat", tableSeatId: "seat1" });
  });
  it("respects role-less legacy seats but rejects explicitly non-investigator offers", () => {
    const t = table(false); t.act(publish);
    for (const [id, seat] of t.world.tableSeats) t.world.tableSeats.set(id, { ...seat, gameRole: undefined });
    t.act(offer, t.player); t.act({ ...respond, accept: false }, t.other);
    t.world.tableSeats.set("seat2", { ...t.world.tableSeats.get("seat2")!, gameRole: "keeper" });
    expect(() => t.act({ ...offer, handoffId: "second" }, t.player)).toThrow("调查员");
  });
  it("allows decline after recipient character and role changes", () => {
    const t = table(); t.act(publish); t.act(offer, t.player);
    t.world.tableSeats.set("seat2", { ...t.world.tableSeats.get("seat2")!, characterId: undefined, gameRole: "keeper" });
    t.world.latestCharacters.delete("second");
    t.act({ ...respond, accept: false }, t.other); expect(t.state.handoffs.handoff?.status).toBe("declined");
  });
  it.each(["seat1", "seat2"])("rechecks the character and investigator role of %s on acceptance", (tableSeatId) => {
    for (const change of ["missing seat", "missing character", "removed character", "keeper", "no role"] as const) {
      const t = table(); t.act(publish); t.act(offer, t.player); const offered = t.state;
      const seat = t.world.tableSeats.get(tableSeatId)!;
      if (change === "missing seat") t.world.tableSeats.delete(tableSeatId);
      if (change === "missing character") t.world.tableSeats.set(tableSeatId, { ...seat, characterId: undefined });
      if (change === "removed character") t.world.latestCharacters.delete(seat.characterId!);
      if (change === "keeper") t.world.tableSeats.set(tableSeatId, { ...seat, gameRole: "keeper" });
      if (change === "no role") t.world.tableSeats.set(tableSeatId, { ...seat, gameRole: undefined });
      expect(() => t.act(respond, t.other), `${tableSeatId}: ${change}`).toThrow(change === "missing seat" ? "座位不存在" : change.includes("character") ? "角色卡" : "调查员");
      expect(t.state).toBe(offered);
    }
  });
  it("accepts with role-less legacy seats but rejects a newly explicit keeper", () => {
    const t = table(false); t.act(publish); t.act(offer, t.player);
    for (const [id, seat] of t.world.tableSeats) t.world.tableSeats.set(id, { ...seat, gameRole: undefined });
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole: "keeper" });
    expect(() => t.act(respond, t.other)).toThrow("调查员");
    t.world.tableSeats.set("seat1", { ...t.world.tableSeats.get("seat1")!, gameRole: undefined });
    t.act(respond, t.other); expect(t.state.handoffs.handoff?.status).toBe("accepted");
  });
});
