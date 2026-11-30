import { z } from "zod";
import type { RoomWorldStateV2 } from "./room-world-v2.js";
import { entityIdSchema } from "./schemas/common.js";
import type { TableSeatV2 } from "./schemas/room-v2.js";
import { DEFAULT_TABLE_LOCATION } from "./table-story.js";

const id = entityIdSchema.refine((value) => value !== "__proto__" && !Object.hasOwn(Object.prototype, value), "unsafe record key");
export const inventoryHolderSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("seat"), tableSeatId: id }).strict(),
  z.object({ kind: z.literal("location"), locationId: id }).strict(),
]);
export const inventoryActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("inventory.item.publish"), itemId: id, name: z.string().trim().min(1).max(240), description: z.string().max(8000).default(""), holder: inventoryHolderSchema, sourceItemId: id.optional(), sourceModuleId: id.optional(), sourceRevision: z.number().int().positive().optional() }).strict(),
  z.object({ kind: z.literal("inventory.item.pickup"), itemId: id, tableSeatId: id }).strict(),
  z.object({ kind: z.literal("inventory.handoff.offer"), handoffId: id, itemId: id, fromTableSeatId: id, toTableSeatId: id }).strict(),
  z.object({ kind: z.literal("inventory.handoff.respond"), handoffId: id, accept: z.boolean() }).strict(),
  z.object({ kind: z.literal("inventory.handoff.intercept"), handoffId: id, note: z.string().optional() }).strict(),
]);
export type InventoryAction = z.input<typeof inventoryActionSchema>;
export type InventoryHolder = Readonly<z.infer<typeof inventoryHolderSchema>>;
export interface InventoryItem {
  readonly itemId: string;
  readonly name: string;
  readonly description: string;
  readonly holder: InventoryHolder;
  readonly sourceItemId?: string;
  readonly sourceModuleId?: string;
  readonly sourceRevision?: number;
}
interface InventoryHandoffBase {
  readonly handoffId: string;
  readonly itemId: string;
  readonly fromTableSeatId: string;
  readonly toTableSeatId: string;
  readonly createdAt: string;
}
export type InventoryHandoff = InventoryHandoffBase & (
  | { readonly status: "pending"; readonly resolvedAt?: never; readonly note?: never }
  | { readonly status: "accepted" | "declined"; readonly resolvedAt: string; readonly note?: never }
  | { readonly status: "intercepted"; readonly resolvedAt: string; readonly note?: string }
);
export interface InventoryState {
  readonly items: Readonly<Record<string, InventoryItem>>;
  readonly handoffs: Readonly<Record<string, InventoryHandoff>>;
}
export interface InventoryContext {
  readonly seatId: string;
  readonly role: "host" | "player";
  readonly occurredAt: string;
  readonly world: RoomWorldStateV2;
  /** Historical logs may contain transfers before either investigator was placed. */
  readonly replay?: boolean;
}
export function createInventoryState(): InventoryState { return { items: {}, handoffs: {} }; }

type CharacterSeat = TableSeatV2 & { readonly characterId: string };

function assertInvestigatorSeat(value: TableSeatV2, context: InventoryContext): void {
  if (value.gameRole !== "investigator" && (context.world.sharedTable || value.gameRole !== undefined)) throw new Error("只能选择调查员座位");
}

function characterLocation(characterId: string, context: InventoryContext): string | undefined {
  const locations = context.world.tableActivities.characterLocations;
  return Object.hasOwn(locations, characterId) ? locations[characterId] : undefined;
}

function canonicalViewpoint(viewpoint: string | undefined, locationId: string, locationName: string): string {
  if (viewpoint === undefined) return DEFAULT_TABLE_LOCATION;
  if (viewpoint === locationId || viewpoint === locationName || viewpoint === `${locationName}（${locationId}）`) return locationId;
  return viewpoint;
}

function assertSameInvestigatorLocation(from: CharacterSeat, to: CharacterSeat, context: InventoryContext): void {
  const fromLocation = characterLocation(from.characterId, context);
  const toLocation = characterLocation(to.characterId, context);
  const locations = context.world.tableActivities.locations;
  const legacyUnplaced = context.replay === true && fromLocation === undefined && toLocation === undefined;
  if (!fromLocation || !toLocation) {
    if (!legacyUnplaced) throw new Error("请先将双方调查员放置到同一已公开地点，再递交道具");
  } else if (!Object.hasOwn(locations, fromLocation) || !Object.hasOwn(locations, toLocation)) {
    throw new Error("调查员所在地点已失效，请重新放置到已公开地点");
  }
  const fromViewpoint = context.world.tableStory.viewpoint.locationsBySeat.get(from.occupantSeatId ?? "");
  const toViewpoint = context.world.tableStory.viewpoint.locationsBySeat.get(to.occupantSeatId ?? "");
  if (fromLocation !== toLocation) {
    throw new Error("不在同一地点，无法直接递交道具");
  }
  if (legacyUnplaced) {
    if ((fromViewpoint ?? DEFAULT_TABLE_LOCATION) !== (toViewpoint ?? DEFAULT_TABLE_LOCATION)) {
      throw new Error("不在同一地点，无法直接递交道具");
    }
    return;
  }
  const location = locations[fromLocation!]!;
  if (canonicalViewpoint(fromViewpoint, fromLocation!, location.name) !== canonicalViewpoint(toViewpoint, toLocation!, location.name)) {
    throw new Error("不在同一地点，无法直接递交道具");
  }
}

/** Public physical items and explicit recipient consent, replayed without mutating earlier snapshots. */
export function applyInventoryAction(state: InventoryState, candidate: InventoryAction, context: InventoryContext): InventoryState {
  const action = inventoryActionSchema.parse(candidate);
  const host = () => { if (context.role !== "host") throw new Error("只有 KP 可以执行这个操作"); };
  const seat = (tableSeatId: string): TableSeatV2 => {
    const value = context.world.tableSeats.get(tableSeatId);
    if (!value) throw new Error("座位不存在，请等待 KP 设置座位");
    return value;
  };
  const characterSeat = (tableSeatId: string): CharacterSeat => {
    const value = seat(tableSeatId);
    const characterId = value.characterId;
    if (!characterId || !context.world.latestCharacters.has(characterId)) throw new Error("请先为目标座位放置角色卡");
    return { ...value, characterId };
  };
  const control = (value: TableSeatV2) => {
    if ((value.occupantSeatId ?? value.keeperSeatId) !== context.seatId) throw new Error("只能操作自己座位的调查员");
  };
  const item = (itemId: string): InventoryItem => {
    const value = state.items[itemId];
    if (!value) throw new Error("物品不存在，请等待 KP 公开");
    return value;
  };
  const pending = (handoffId: string): Extract<InventoryHandoff, { status: "pending" }> => {
    const value = state.handoffs[handoffId];
    if (!value) throw new Error("道具递交不存在");
    if (value.status !== "pending") throw new Error("道具递交已经结束");
    return value;
  };
  const heldBy = (value: InventoryItem, tableSeatId: string) => {
    if (value.holder.kind !== "seat" || value.holder.tableSeatId !== tableSeatId) throw new Error("道具已不在递交者手中");
  };
  switch (action.kind) {
    case "inventory.item.publish": {
      host();
      const existing = state.items[action.itemId];
      if (existing && (existing.sourceItemId !== action.sourceItemId || existing.sourceModuleId !== action.sourceModuleId || existing.sourceRevision !== action.sourceRevision)) throw new Error("不能改变物品的模组身份");
      if (action.holder.kind === "seat") {
        const recipient = seat(action.holder.tableSeatId);
        if (recipient.gameRole === "keeper" || (context.world.sharedTable && recipient.gameRole !== "investigator")) throw new Error("只能选择调查员座位");
      }
      else if (!context.world.tableActivities.locations[action.holder.locationId]) throw new Error("只能选择已经公开的地点");
      const { kind: _kind, ...value } = action;
      const handoffs = { ...state.handoffs };
      for (const [handoffId, handoff] of Object.entries(handoffs)) if (handoff.itemId === action.itemId && handoff.status === "pending") {
        handoffs[handoffId] = { ...handoff, status: "intercepted", resolvedAt: context.occurredAt };
      }
      return { ...state, items: { ...state.items, [action.itemId]: value }, handoffs };
    }
    case "inventory.item.pickup": {
      const current = item(action.itemId);
      const recipient = characterSeat(action.tableSeatId);
      if (current.holder.kind !== "location") throw new Error("只能拾取公开地点的物品");
      const location = context.world.tableActivities.locations[current.holder.locationId];
      if (!location) throw new Error("只能选择已经公开的地点");
      if (context.role !== "host") {
        control(recipient);
        const viewpoint = context.world.tableStory.viewpoint.locationsBySeat.get(recipient.occupantSeatId ?? "");
        if (characterLocation(recipient.characterId, context) !== current.holder.locationId ||
            (viewpoint !== undefined && viewpoint !== current.holder.locationId && viewpoint !== location.name &&
             viewpoint !== `${location.name}（${location.locationId}）`)) throw new Error("只能拾取当前所在公开地点的物品");
      }
      return { ...state, items: { ...state.items, [action.itemId]: { ...current, holder: { kind: "seat", tableSeatId: action.tableSeatId } } } };
    }
    case "inventory.handoff.offer": {
      if (state.handoffs[action.handoffId]) throw new Error("道具递交编号已经使用");
      if (action.fromTableSeatId === action.toTableSeatId) throw new Error("请选择不同的调查员座位");
      const from = characterSeat(action.fromTableSeatId);
      const to = characterSeat(action.toTableSeatId);
      for (const participant of [from, to]) assertInvestigatorSeat(participant, context);
      if (context.role !== "host") control(from);
      heldBy(item(action.itemId), action.fromTableSeatId);
      if (Object.values(state.handoffs).some((value) => value.itemId === action.itemId && value.status === "pending")) throw new Error("该物品仍有等待回应的递交");
      assertSameInvestigatorLocation(from, to, context);
      const { kind: _kind, ...value } = action;
      return { ...state, handoffs: { ...state.handoffs, [action.handoffId]: { ...value, status: "pending", createdAt: context.occurredAt } } };
    }
    case "inventory.handoff.respond": {
      const current = pending(action.handoffId);
      control(seat(current.toTableSeatId));
      const currentItem = item(current.itemId);
      heldBy(currentItem, current.fromTableSeatId);
      if (action.accept) {
        const from = characterSeat(current.fromTableSeatId);
        const to = characterSeat(current.toTableSeatId);
        for (const participant of [from, to]) assertInvestigatorSeat(participant, context);
        assertSameInvestigatorLocation(from, to, context);
      }
      return {
        ...state,
        items: action.accept ? { ...state.items, [current.itemId]: { ...currentItem, holder: { kind: "seat", tableSeatId: current.toTableSeatId } } } : state.items,
        handoffs: { ...state.handoffs, [action.handoffId]: { ...current, status: action.accept ? "accepted" : "declined", resolvedAt: context.occurredAt } },
      };
    }
    case "inventory.handoff.intercept": {
      host();
      const current = pending(action.handoffId);
      return { ...state, handoffs: { ...state.handoffs, [action.handoffId]: { ...current, status: "intercepted", ...(action.note !== undefined ? { note: action.note } : {}), resolvedAt: context.occurredAt } } };
    }
  }
}
