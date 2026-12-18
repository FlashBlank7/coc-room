import { z } from "zod";
import type { RoomWorldStateV2 } from "./room-world-v2.js";
import type { AudienceV2 } from "./schemas/room-v2.js";

const id = z.string().trim().min(1).max(160).refine((value) => value !== "__proto__" && !Object.hasOwn(Object.prototype, value), "unsafe record key");
const point = z.object({ x: z.number().finite().min(0).max(1000), y: z.number().finite().min(0).max(600) }).strict();
const activityId = { activityId: id };
export const investigationCompletionSchema = z.object(activityId).strict();
const targets = z.array(id).min(1).max(7);
// 画布地点与普通舞台名片共用导演台的描述编辑器。
export const STAGE_DESCRIPTION_MAX_LENGTH = 20_000;
export const activityActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("activity.location.publish"), locationId: id, name: z.string().trim().min(1).max(240), text: z.string().max(STAGE_DESCRIPTION_MAX_LENGTH), position: point, sourceLocationId: id.optional(), sourceModuleId: id.optional(), sourceRevision: z.number().int().positive().optional(), connectedLocationIds: z.array(id).max(16).optional() }).strict(),
  z.object({ kind: z.literal("activity.location.edge.add"), edgeId: id, fromLocationId: id, toLocationId: id, label: z.string().max(120).optional() }).strict(),
  z.object({ kind: z.literal("activity.location.edge.remove"), edgeId: id }).strict(),
  z.object({ kind: z.literal("activity.location.move"), locationId: id, position: point }).strict(),
  z.object({ kind: z.literal("activity.character.move"), characterId: id, position: point }).strict(),
  z.object({ kind: z.literal("activity.entry.open"), ...activityId, tableSeatIds: targets }).strict(),
  z.object({ kind: z.literal("activity.entry.ready"), ...activityId, tableSeatId: id, ready: z.boolean() }).strict(),
  z.object({ kind: z.literal("activity.entry.selection.open"), ...activityId }).strict(),
  z.object({ kind: z.literal("activity.entry.choose"), ...activityId, tableSeatId: id, locationId: id }).strict(),
  z.object({ kind: z.literal("activity.entry.start"), ...activityId }).strict(),
  z.object({ kind: z.literal("activity.entry.cancel"), ...activityId }).strict(),
  z.object({ kind: z.literal("activity.investigation.open"), ...activityId, locationId: id, tableSeatIds: targets }).strict(),
  z.object({ kind: z.literal("activity.investigation.ready"), ...activityId, tableSeatId: id, ready: z.boolean() }).strict(),
  z.object({ kind: z.literal("activity.investigation.start"), ...activityId, force: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal("activity.investigation.reveal"), ...activityId, text: z.string().trim().min(1).max(16000), clueIds: z.array(id).max(100), audience: z.enum(["present_only", "all"]).optional() }).strict(),
  z.object({ kind: z.literal("activity.investigation.cancel"), ...activityId }).strict(),
  z.object({ kind: z.literal("activity.canvas.stroke.add"), strokeId: id, color: z.enum(["#d6b77b", "#e5e7eb", "#ef4444", "#60a5fa", "#4ade80"]), width: z.number().min(1).max(12), points: z.array(point).min(2).max(1200) }).strict(),
  z.object({ kind: z.literal("activity.canvas.stroke.remove"), strokeId: id }).strict(),
  z.object({ kind: z.literal("activity.canvas.clear") }).strict(),
  z.object({ kind: z.literal("activity.day.set"), day: z.number().int().min(1).max(100000), causeEventId: z.string().uuid().optional() }).strict(),
]);
export type ActivityAction = z.infer<typeof activityActionSchema>;
export interface ActivityParticipant { readonly tableSeatId: string; readonly characterId: string; readonly name: string }
export interface ActivityLocation { readonly locationId: string; readonly name: string; readonly text: string; readonly position: { x: number; y: number }; readonly sourceLocationId?: string; readonly sourceModuleId?: string; readonly sourceRevision?: number }
export interface ActivityLocationEdge { readonly edgeId: string; readonly fromLocationId: string; readonly toLocationId: string; readonly label?: string }
export interface EntryActivity { readonly activityId: string; readonly participants: readonly ActivityParticipant[]; readonly status: "preparing" | "selecting" | "entered" | "cancelled"; readonly ready: Readonly<Record<string, boolean>>; readonly choices: Readonly<Record<string, string>>; readonly openedAt: string; readonly completedAt?: string }
export interface InvestigationActivity { readonly activityId: string; readonly participants: readonly ActivityParticipant[]; readonly locationId: string; readonly locationName: string; readonly status: "preparing" | "active" | "revealed" | "cancelled"; readonly ready: Readonly<Record<string, boolean>>; readonly openedAt: string; readonly completedAt?: string; readonly revealedByEventId?: string; readonly revelation?: { readonly text: string; readonly clueIds: readonly string[]; readonly audience: "present_only" | "all" } }
export interface ActivityStroke { readonly strokeId: string; readonly authorSeatId: string; readonly color: string; readonly width: number; readonly points: readonly { x: number; y: number }[] }
export interface ActivityState {
  readonly locations: Readonly<Record<string, ActivityLocation>>;
  readonly edges: Readonly<Record<string, ActivityLocationEdge>>;
  readonly entries: Readonly<Record<string, EntryActivity>>;
  readonly investigations: Readonly<Record<string, InvestigationActivity>>;
  readonly characterLocations: Readonly<Record<string, string>>;
  readonly characterPositions: Readonly<Record<string, { x: number; y: number }>>;
  readonly strokes: Readonly<Record<string, ActivityStroke>>;
  readonly day: number;
}
export interface ActivityContext { readonly seatId: string; readonly role: "host" | "player"; readonly occurredAt: string; readonly world: RoomWorldStateV2 }
export function createActivityState(): ActivityState { return { locations: {}, edges: {}, entries: {}, investigations: {}, characterLocations: {}, characterPositions: {}, strokes: {}, day: 1 }; }
export function isActivityTimelineAction(action: { kind: string }): boolean {
  return ["activity.location.publish", "activity.entry.open", "activity.entry.start", "activity.entry.cancel", "activity.investigation.open", "activity.investigation.start", "activity.investigation.reveal", "activity.investigation.cancel"].includes(action.kind);
}

/** Freeze recipients from actual entry positions and current participant mappings.
 * Historical keeperSeatId values are not authority: their owners may be demoted.
 * The projection contract separately includes authenticated hosts and keepers. */
export function investigationRevealAudience(world: RoomWorldStateV2, activityId: string): AudienceV2 {
  const activity = world.tableActivities.investigations[activityId];
  if (!activity) throw new Error("调查活动不存在");
  const targetLocation = world.tableActivities.locations[activity.locationId];
  const seatIds = new Set<string>();
  for (const seat of world.tableSeats.values()) {
    if (seat.gameRole === "keeper" && seat.occupantSeatId) seatIds.add(seat.occupantSeatId);
  }
  for (const participant of activity.participants) {
    const seat = world.tableSeats.get(participant.tableSeatId);
    if (seat?.characterId !== participant.characterId || !seat.occupantSeatId
      || (world.sharedTable && seat.gameRole !== "investigator")
      || world.tableActivities.characterLocations[participant.characterId] !== activity.locationId) continue;
    const viewpoint = world.tableStory.viewpoint.locationsBySeat.get(seat.occupantSeatId);
    if (viewpoint !== undefined && targetLocation
      && viewpoint !== activity.locationId
      && viewpoint !== targetLocation.name
      && viewpoint !== `${targetLocation.name}（${activity.locationId}）`) continue;
    seatIds.add(seat.occupantSeatId);
  }
  return seatIds.size ? { kind: "seats", seatIds: [...seatIds].sort() } : { kind: "host" };
}

function locationEdgeEndpoints(fromLocationId: string, toLocationId: string): readonly [string, string] {
  return fromLocationId < toLocationId ? [fromLocationId, toLocationId] : [toLocationId, fromLocationId];
}

function hasLocationEdge(edges: ActivityState["edges"], fromLocationId: string, toLocationId: string): boolean {
  return Object.values(edges).some((edge) => (edge.fromLocationId === fromLocationId && edge.toLocationId === toLocationId) || (edge.fromLocationId === toLocationId && edge.toLocationId === fromLocationId));
}

/** A bounded replay-stable ID; collisions are checked before inserting an edge. */
function locationEdgeId(fromLocationId: string, toLocationId: string): string {
  const pair = JSON.stringify(locationEdgeEndpoints(fromLocationId, toLocationId));
  // FNV-1a 128, in 16-bit words (least significant first) for older WebViews.
  let words = [0xc58d, 0x6295, 0x2175, 0x62b8, 0x0142, 0x07bb, 0x272e, 0x6c62];
  let next = Array<number>(8);
  for (let index = 0; index < pair.length; index++) {
    words[0] = words[0]! ^ pair.charCodeAt(index);
    let carry = 0;
    for (let i = 0; i < words.length; i++) {
      // Multiply by 2^88 + 0x13b, truncating the result to 128 bits.
      const shifted = i >= 5 ? words[i - 5]! * 256 : 0;
      const product = words[i]! * 0x13b + shifted + carry;
      next[i] = product & 0xffff;
      carry = product >>> 16;
    }
    [words, next] = [next, words];
  }
  return "location-edge-" + words.reverse().map((word) => word.toString(16).padStart(4, "0")).join("");
}

/** Authoritative pure transition. Private module prose and reveal conditions never enter this state. */
export function applyActivityAction(state: ActivityState, candidate: ActivityAction, context: ActivityContext): ActivityState {
  const action = activityActionSchema.parse(candidate);
  const host = () => { if (context.role !== "host") throw new Error("只有 KP 可以执行这个操作"); };
  const location = (locationId: string) => { const value = state.locations[locationId]; if (!value) throw new Error("只能选择已经公开的地点"); return value; };
  const control = (participant: ActivityParticipant) => {
    const seat = context.world.tableSeats.get(participant.tableSeatId);
    if (!seat || seat.characterId !== participant.characterId) throw new Error("座位角色已经变更，请取消并重新发起活动");
    if ((seat.occupantSeatId ?? seat.keeperSeatId) !== context.seatId) throw new Error("只能操作自己座位的调查员");
  };
  const participants = (tableSeatIds: readonly string[]) => {
    if (new Set(tableSeatIds).size !== tableSeatIds.length) throw new Error("不能重复选择座位");
    return tableSeatIds.map((tableSeatId): ActivityParticipant => {
      const seat = context.world.tableSeats.get(tableSeatId);
      if (context.world.sharedTable && (!seat?.occupantSeatId || seat.gameRole !== "investigator")) throw new Error("活动只能选择已入座的调查员");
      const character = seat?.characterId ? context.world.latestCharacters.get(seat.characterId) : undefined;
      if (!seat || !character) throw new Error("请先为所有目标座位放置角色卡");
      id.parse(character.id);
      for (const activity of [...Object.values(state.entries), ...Object.values(state.investigations)]) {
        if (["preparing", "selecting", "active"].includes(activity.status) && activity.participants.some((item) => item.characterId === character.id)) throw new Error("该调查员仍有尚未完成的活动");
      }
      return { tableSeatId, characterId: character.id, name: character.name };
    });
  };
  const fresh = (activityId: string) => { if (state.entries[activityId] || state.investigations[activityId]) throw new Error("活动编号已经使用"); };
  const stillSeated = (items: readonly ActivityParticipant[]) => {
    for (const item of items) {
      const seat = context.world.tableSeats.get(item.tableSeatId);
      if (seat?.characterId !== item.characterId || (context.world.sharedTable && !Boolean(seat?.occupantSeatId && seat.gameRole === "investigator"))) throw new Error("座位角色已经变更，请重新发起活动");
    }
  };
  switch (action.kind) {
    case "activity.location.publish": {
      host(); const existing = state.locations[action.locationId];
      const opaqueMigration = existing && existing.sourceLocationId !== undefined && !/^module-location-[a-f0-9]{64}$/.test(existing.sourceLocationId) && /^module-location-[a-f0-9]{64}$/.test(action.sourceLocationId ?? "");
      if (existing && ((existing.sourceLocationId !== action.sourceLocationId && !opaqueMigration) || (existing.sourceModuleId !== undefined && existing.sourceModuleId !== action.sourceModuleId) || (existing.sourceRevision !== undefined && existing.sourceRevision !== action.sourceRevision))) throw new Error("不能改变地点的模组身份");
      const edges = { ...state.edges };
      for (const connectedLocationId of action.connectedLocationIds ?? []) {
        if (connectedLocationId === action.locationId) throw new Error("地点不能连接自身");
        location(connectedLocationId);
        const [fromLocationId, toLocationId] = locationEdgeEndpoints(action.locationId, connectedLocationId);
        if (hasLocationEdge(edges, fromLocationId, toLocationId)) continue;
        const edgeId = locationEdgeId(fromLocationId, toLocationId);
        if (edges[edgeId]) throw new Error("连线编号已经使用");
        edges[edgeId] = { edgeId, fromLocationId, toLocationId };
      }
      const { kind: _kind, connectedLocationIds: _connectedLocationIds, ...value } = action;
      return { ...state, locations: { ...state.locations, [action.locationId]: value }, edges };
    }
    case "activity.location.edge.add": {
      host(); location(action.fromLocationId); location(action.toLocationId);
      if (action.fromLocationId === action.toLocationId) throw new Error("地点不能连接自身");
      if (state.edges[action.edgeId]) throw new Error("连线编号已经使用");
      const [fromLocationId, toLocationId] = locationEdgeEndpoints(action.fromLocationId, action.toLocationId);
      if (hasLocationEdge(state.edges, fromLocationId, toLocationId)) throw new Error("这两个地点已经连接");
      const { kind: _kind, ...edge } = action;
      return { ...state, edges: { ...state.edges, [action.edgeId]: edge } };
    }
    case "activity.location.edge.remove": {
      host(); if (!state.edges[action.edgeId]) throw new Error("地点连线不存在");
      const edges = { ...state.edges }; delete edges[action.edgeId]; return { ...state, edges };
    }
    case "activity.location.move": { host(); const current = location(action.locationId); return { ...state, locations: { ...state.locations, [action.locationId]: { ...current, position: action.position } } }; }
    case "activity.character.move": {
      const seat = [...context.world.tableSeats.values()].find((item) => item.characterId === action.characterId);
      if (!seat) throw new Error("只能移动桌上调查员");
      if (context.role !== "host") control({ tableSeatId: seat.tableSeatId, characterId: action.characterId, name: "" });
      return { ...state, characterPositions: { ...state.characterPositions, [action.characterId]: action.position } };
    }
    case "activity.entry.open": {
      host(); fresh(action.activityId); const items = participants(action.tableSeatIds);
      return { ...state, entries: { ...state.entries, [action.activityId]: { activityId: action.activityId, participants: items, status: "preparing", ready: {}, choices: {}, openedAt: context.occurredAt } } };
    }
    case "activity.entry.ready": case "activity.entry.selection.open": case "activity.entry.choose": case "activity.entry.start": case "activity.entry.cancel": {
      const current = state.entries[action.activityId]; if (!current) throw new Error("入场活动不存在");
      if (current.status === "entered" || current.status === "cancelled") throw new Error("入场活动已经结束");
      let next: EntryActivity = current;
      if (action.kind === "activity.entry.ready") {
        if (current.status !== "preparing") throw new Error("已经开放选点，不能再修改准备状态");
        const item = current.participants.find((value) => value.tableSeatId === action.tableSeatId); if (!item) throw new Error("不在本次入场名单"); control(item);
        next = { ...current, ready: { ...current.ready, [item.tableSeatId]: action.ready } };
      } else if (action.kind === "activity.entry.choose") {
        if (current.status !== "selecting") throw new Error("请等待 KP 开放选点");
        location(action.locationId); const item = current.participants.find((value) => value.tableSeatId === action.tableSeatId); if (!item) throw new Error("不在本次入场名单"); control(item);
        next = { ...current, choices: { ...current.choices, [item.tableSeatId]: action.locationId } };
      } else {
        host();
        if (action.kind === "activity.entry.cancel") next = { ...current, status: "cancelled", completedAt: context.occurredAt };
        else if (action.kind === "activity.entry.selection.open") {
          if (current.status !== "preparing" || !current.participants.every((item) => current.ready[item.tableSeatId])) throw new Error("请等待所有目标调查员准备");
          stillSeated(current.participants); if (!Object.keys(state.locations).length) throw new Error("请先公开至少一个地点"); next = { ...current, status: "selecting" };
        } else {
          if (current.status !== "selecting" || !current.participants.every((item) => current.choices[item.tableSeatId])) throw new Error("请等待每位调查员确认地点");
          stillSeated(current.participants); const assignments = { ...state.characterLocations };
          for (const item of current.participants) { location(current.choices[item.tableSeatId]!); assignments[item.characterId] = current.choices[item.tableSeatId]!; }
          return { ...state, characterLocations: assignments, entries: { ...state.entries, [action.activityId]: { ...current, status: "entered", completedAt: context.occurredAt } } };
        }
      }
      return { ...state, entries: { ...state.entries, [action.activityId]: next } };
    }
    case "activity.investigation.open": {
      host(); fresh(action.activityId); const place = location(action.locationId); const items = participants(action.tableSeatIds);
      return { ...state, investigations: { ...state.investigations, [action.activityId]: { activityId: action.activityId, participants: items, locationId: place.locationId, locationName: place.name, status: "preparing", ready: {}, openedAt: context.occurredAt } } };
    }
    case "activity.investigation.ready": case "activity.investigation.start": case "activity.investigation.reveal": case "activity.investigation.cancel": {
      const current = state.investigations[action.activityId]; if (!current) throw new Error("调查活动不存在");
      if (current.status === "revealed" || current.status === "cancelled") throw new Error("调查活动已经结束");
      let next: InvestigationActivity = current;
      if (action.kind === "activity.investigation.ready") {
        if (current.status !== "preparing") throw new Error("调查已经开始");
        const item = current.participants.find((value) => value.tableSeatId === action.tableSeatId); if (!item) throw new Error("不在本次调查名单"); control(item);
        next = { ...current, ready: { ...current.ready, [item.tableSeatId]: action.ready } };
      } else {
        host();
        if (action.kind === "activity.investigation.cancel") next = { ...current, status: "cancelled", completedAt: context.occurredAt };
        else if (action.kind === "activity.investigation.start") {
          if (current.status !== "preparing" || (!action.force && !current.participants.every((item) => current.ready[item.tableSeatId]))) throw new Error("请等待所有目标调查员准备");
          stillSeated(current.participants); next = { ...current, status: "active" };
        } else {
          if (current.status !== "active") throw new Error("KP 需要先正式开始调查");
          next = { ...current, status: "revealed", revelation: { text: action.text, clueIds: action.clueIds, audience: action.audience ?? "all" }, completedAt: context.occurredAt };
        }
      }
      return { ...state, investigations: { ...state.investigations, [action.activityId]: next } };
    }
    case "activity.canvas.stroke.add": {
      if (state.strokes[action.strokeId]) throw new Error("笔迹编号已经使用");
      if (Object.keys(state.strokes).length >= 2000) throw new Error("画布笔迹已满，请由 KP 清理");
      const { kind: _kind, ...stroke } = action;
      return { ...state, strokes: { ...state.strokes, [action.strokeId]: { ...stroke, authorSeatId: context.seatId } } };
    }
    case "activity.canvas.stroke.remove": {
      const stroke = state.strokes[action.strokeId]; if (!stroke) throw new Error("笔迹不存在");
      if (context.role !== "host" && stroke.authorSeatId !== context.seatId) throw new Error("只能撤销自己的笔迹");
      const strokes = { ...state.strokes }; delete strokes[action.strokeId]; return { ...state, strokes };
    }
    case "activity.canvas.clear": host(); return { ...state, strokes: {} };
    case "activity.day.set": host(); if (action.causeEventId && !context.world.eventAudiences.has(action.causeEventId)) throw new Error("请选择已发生的事件调整天数"); return { ...state, day: action.day };
  }
}

/** Keeper-local condition evaluation. All required IDs must be present in the selected holder pool. */
export function evaluateActivityClueCondition(input: {
  readonly clueIds: readonly string[]; readonly scope: "local" | "all" | "characters"; readonly characterIds?: readonly string[];
  readonly minDay?: number; readonly maxDay?: number;
}, state: ActivityState, locationId: string, holdings: Readonly<Record<string, readonly string[]>>): boolean {
  if ((input.minDay !== undefined && state.day < input.minDay) || (input.maxDay !== undefined && state.day > input.maxDay)) return false;
  const owners = input.scope === "characters" ? input.characterIds ?? [] : Object.keys(holdings).filter((characterId) => input.scope === "all" || state.characterLocations[characterId] === locationId);
  const present = new Set(owners.flatMap((characterId) => holdings[characterId] ?? []));
  return input.clueIds.every((clueId) => present.has(clueId));
}
