import { z } from "zod";

import type { RoomWorldStateV2 } from "./room-world-v2.js";
import { isKeeperV2, type RoomArtifactV2, type RoomEventV2 } from "./schemas/room-v2.js";
import { entityIdSchema } from "./schemas/common.js";
import type { HearingAuthorizationV2 } from "./table-hearing.js";
import { npcRollAuthorizationSchemaV2, validateNpcRollGrantV2, type RegisteredNpcRollAuthorizationV2, type NpcRollReceiptV2, type NpcRollBasisV2 } from "./npc-opposition.js";

const clueSourceRefSchema = z.object({
  moduleId: entityIdSchema, revision: z.number().int().positive(), clueHash: z.string().regex(/^module-clue-[a-f0-9]{64}$/),
}).strict();

export const storyActionSchema = z.discriminatedUnion("kind", [
  npcRollAuthorizationSchemaV2.extend({ kind: z.literal("story.npcRoll.authorize") }),
  z.object({ kind: z.literal("story.viewpoint"), location: z.string().trim().min(1).max(500), tableSeatIds: z.array(entityIdSchema).max(8), basisEventIds: z.array(z.string().uuid()).max(8).optional() }).strict(),
  z.object({ kind: z.literal("story.clue.publish"), artifactId: entityIdSchema, title: z.string().trim().min(1).max(240), body: z.string().max(50000), characterIds: z.array(entityIdSchema).max(32), sourceRef: clueSourceRefSchema.optional() }).strict(),
  z.object({ kind: z.literal("story.clue.give"), artifactId: entityIdSchema, characterIds: z.array(entityIdSchema).min(1).max(32), fromCharacterId: entityIdSchema.optional(), sourceModuleId: entityIdSchema.optional() }).strict(),
  z.object({ kind: z.literal("story.incident"), text: z.string().trim().min(1).max(4000) }).strict(),
  z.object({ kind: z.literal("story.ending"), causeEventId: z.string().uuid(), title: z.string().trim().min(1).max(240), text: z.string().trim().min(1).max(8000) }).strict(),
  z.object({ kind: z.literal("story.npc.place"), npcId: entityIdSchema, locationId: entityIdSchema.nullable() }).strict(),
]);
export type StoryAction = z.infer<typeof storyActionSchema>;
export const DEFAULT_TABLE_LOCATION = "同桌";
export interface StoryViewpoint {
  readonly location: string;
  readonly locationsBySeat: ReadonlyMap<string, string>;
}
export interface StoryState {
  readonly npcRollAuthorizations: ReadonlyMap<string, RegisteredNpcRollAuthorizationV2>;
  readonly npcRollReceipts: ReadonlyMap<string, NpcRollReceiptV2>;
  readonly npcRollBasisEvents: ReadonlyMap<string, NpcRollBasisV2>;
  readonly hearingAuthorizations: ReadonlyMap<string, HearingAuthorizationV2>;
  readonly viewpoint: StoryViewpoint;
  /** Only restricted events need entries. IDs refer to witnesses at the event's sequence. */
  readonly witnessesByEvent: ReadonlyMap<string, readonly string[]>;
  readonly departureSpeakers: ReadonlyMap<string, readonly string[]>;
  readonly holders: ReadonlyMap<string, ReadonlySet<string>>;
  /** 按事件序列维护本次挂载以来创建的公开卡，旧卡升版不改变归属。 */
  readonly currentMountCardIds: ReadonlySet<string>;
  readonly facts: ReadonlyMap<string, string>;
  readonly endings: ReadonlyMap<string, string>;
  readonly npcLocations: ReadonlyMap<string, string>;
}
export function createStoryState(): StoryState {
  return { npcRollAuthorizations: new Map(), npcRollReceipts: new Map(), npcRollBasisEvents: new Map(), hearingAuthorizations: new Map(), holders: new Map(), facts: new Map(), endings: new Map(), npcLocations: new Map(),
    currentMountCardIds: new Set(), viewpoint: { location: DEFAULT_TABLE_LOCATION, locationsBySeat: new Map() }, witnessesByEvent: new Map(), departureSpeakers: new Map() };
}

export function applyStoryAction(state: StoryState, action: StoryAction, context: {
  seatId: string; role: "host" | "player"; world: RoomWorldStateV2; isRoomCreator?: boolean;
}): StoryState {
  if (action.kind === "story.viewpoint") {
    if (!context.world.sharedTable || (context.role !== "host" && !context.isRoomCreator)) throw new Error("只有共享桌的 KP 或房间创建者可调整分组");
    if (new Set(action.tableSeatIds).size !== action.tableSeatIds.length) throw new Error("分组名单不能重复");
    const locationsBySeat = new Map(state.viewpoint.locationsBySeat);
    const moved: string[] = [];
    for (const id of action.tableSeatIds) {
      const seat = context.world.tableSeats.get(id);
      if (!seat?.occupantSeatId || seat.gameRole !== "investigator") throw new Error("请选择已经入座的调查员");
      if ((locationsBySeat.get(seat.occupantSeatId) ?? DEFAULT_TABLE_LOCATION) !== action.location) moved.push(seat.occupantSeatId);
      locationsBySeat.set(seat.occupantSeatId, action.location);
    }
    let departureSpeakers = state.departureSpeakers;
    if (moved.length && action.basisEventIds?.length) {
      const speakers = new Map(departureSpeakers);
      for (const id of action.basisEventIds) {
        if (context.world.eventAudiences.get(id)?.kind !== "room") throw new Error("分组依据必须是已经发生的公开事件");
        speakers.set(id, [...new Set([...(speakers.get(id) ?? []), ...moved])]);
      }
      departureSpeakers = speakers;
    }
    return { ...state, departureSpeakers, viewpoint: { location: action.location, locationsBySeat } };
  }
  if (action.kind !== "story.clue.give" && context.role !== "host") throw new Error("只有 KP 能裁定剧情");
  switch (action.kind) {
    case "story.npcRoll.authorize": {
      validateNpcRollGrantV2(context.world, action);
      if (state.npcRollAuthorizations.has(action.authorizationId)) throw new Error("这组NPC对抗已经获得授权，请沿用原授权");
      const { kind: _kind, ...grant } = action;
      return { ...state, npcRollAuthorizations: new Map(state.npcRollAuthorizations).set(action.authorizationId, { ...grant, authorizedSequence: context.world.lastSequence + 1 }) };
    }
    case "story.clue.publish": {
      if (action.sourceRef && (action.sourceRef.moduleId !== context.world.activeModule?.moduleId
        || action.sourceRef.revision !== context.world.activeModule.revision)) throw new Error("线索来源与当前模组不符");
      if (context.world.artifacts.has(action.artifactId)) throw new Error("这张线索卡已经存在，请用原卡分享");
      if (action.characterIds.some(id => !context.world.latestCharacters.has(id))) throw new Error("获发线索的调查员不在本团");
      return { ...state, holders: new Map(state.holders).set(action.artifactId, new Set(action.characterIds)) };
    }
    case "story.clue.give": {
      const clue = context.world.artifacts.get(action.artifactId);
      if (!clue || clue.kind !== "clue" || clue.archived || clue.audience.kind !== "room") throw new Error("请先公开这条线索");
      // 仅导演台按模组补记时绑定来源，旧日志和调查员之间按卡分享保持原语义。
      if (action.sourceModuleId !== undefined && !isCurrentModuleCard(context.world, clue, action.sourceModuleId)) {
        throw new Error("线索来源与当前模组不符");
      }
      const holders = new Set(state.holders.get(action.artifactId));
      if (context.role !== "host" || action.fromCharacterId !== undefined) {
        const from = action.fromCharacterId && context.world.latestCharacters.get(action.fromCharacterId);
        if (!from || !holders.has(from.id) || from.ownerPeerId !== context.seatId) throw new Error("只能分享自己角色已经获得的线索");
      }
      for (const id of action.characterIds) {
        if (!context.world.latestCharacters.has(id)) throw new Error("持有线索的角色不在本团");
        holders.add(id);
      }
      return { ...state, holders: new Map(state.holders).set(action.artifactId, holders) };
    }
    case "story.ending":
      if (!state.facts.has(action.causeEventId)) throw new Error("请选择已实际发生的剧情事件");
      if (state.endings.has(action.causeEventId)) throw new Error("该事件的结局已经公布");
      return { ...state, endings: new Map(state.endings).set(action.causeEventId, action.title) };
    case "story.npc.place": {
      const npc = context.world.entities.get(action.npcId);
      if (!npc || npc.kind !== "npc" || npc.audience.kind !== "room") throw new Error("请选择已登场的人物");
      if (action.locationId && !context.world.tableActivities.locations[action.locationId]) throw new Error("请选择已揭示地点");
      const npcLocations = new Map(state.npcLocations);
      if (action.locationId) npcLocations.set(npc.entityId, action.locationId);
      else npcLocations.delete(npc.entityId);
      return { ...state, npcLocations };
    }
    case "story.incident": return state;
  }
}

export function isCurrentModuleCard(world: RoomWorldStateV2, card: RoomArtifactV2, moduleId: string): boolean {
  if (world.activeModule?.moduleId !== moduleId) return false;
  const { sourceModuleId, sourceRef } = card.extensions;
  if (sourceModuleId !== undefined && sourceModuleId !== moduleId) return false;
  if (sourceRef !== undefined) {
    return !!sourceRef && typeof sourceRef === "object" && "moduleId" in sourceRef && sourceRef.moduleId === moduleId
      && "revision" in sourceRef && sourceRef.revision === world.activeModule.revision;
  }
  return sourceModuleId !== undefined || world.tableStory.currentMountCardIds.has(card.artifactId);
}

export function publishedTableClue(action: Extract<StoryAction, { kind: "story.clue.publish" }>): RoomArtifactV2 {
  const extensions = action.sourceRef ? { sourceModuleId: action.sourceRef.moduleId, sourceClueHash: action.sourceRef.clueHash } : {};
  return { schemaVersion: 2, artifactId: action.artifactId, revision: 1, kind: "clue", title: action.title, description: "", body: action.body, attachments: [], audience: { kind: "room" }, locked: true, archived: false, extensions };
}

/** Only public play outcomes may anchor a published ending, so every seat can replay it. */
export function recordStoryFact(state: StoryState, event: RoomEventV2, world: RoomWorldStateV2): StoryState {
  // 换模组和卸载会重置 sessionId，同模组原位升级则继续沿用本团记录。
  if ((event.type === "module.switched" || event.type === "module.unmounted") && world.sessionId === event.eventId) {
    return { ...state, currentMountCardIds: new Set() };
  }
  if (event.audience.kind !== "room") return state;
  const artifact = event.type === "artifact.upserted" ? event.payload.artifact : undefined;
  if (artifact?.revision === 1 && (artifact.kind === "clue" || artifact.kind === "handout")) {
    state = { ...state, currentMountCardIds: new Set(state.currentMountCardIds).add(artifact.artifactId) };
  }
  let description: string | undefined;
  if (event.type === "scene.focused") {
    const sceneId = event.payload.sceneEntityId;
    const entity = world.entities.get(sceneId);
    const location = Object.hasOwn(world.tableActivities.locations, sceneId) ? world.tableActivities.locations[sceneId] : undefined;
    description = entity?.name ?? (location ? [location.name, location.text].filter(Boolean).join("：") : undefined);
  }
  if (event.type === "artifact.upserted" && isKeeperV2(event.sender) && !event.payload.artifact.archived && event.payload.artifact.kind === "clue") {
    description = event.payload.artifact.title;
  }
  if (event.type === "check.outcome.described") description = event.payload.text;
  if (event.type === "dice.result" && event.payload.result.kind === "percentile" && event.payload.result.check) description = event.payload.reason;
  if (event.type === "table.action") {
    const action = event.payload.action;
    if (action.kind === "story.incident" || action.kind === "activity.investigation.reveal") description = action.text;
    if (action.kind === "story.clue.publish") {
      state = { ...state, currentMountCardIds: new Set(state.currentMountCardIds).add(action.artifactId) };
      description = action.title;
    }
    if (action.kind === "activity.location.publish") description = action.name;
  }
  return description ? { ...state, facts: new Map(state.facts).set(event.eventId, description) } : state;
}
