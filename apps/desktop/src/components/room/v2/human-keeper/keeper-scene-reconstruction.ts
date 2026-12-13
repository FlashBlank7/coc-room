import { isKeeperV2, type ModulePackageV1, type RoomEntityV2, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import { associationsOf, buildAssociationIndex, type EntryKind } from "../../../module/module-associations";
import { sceneJudgments } from "./keeper-scene-judgment";

/** Private evidence card. References deliberately reuse the module and world
 * already supplied to the Keeper instead of copying the book on every turn. */
export interface KeeperSceneReconstruction {
  moduleId: string;
  revision: number;
  atSequence: number;
  sourceId?: string;
  roomSceneEntityId?: string;
  original: { id: string; kind: EntryKind; direct: string[]; sharedSceneIds: string[] }[];
  sceneIds: string[];
  /** Resolve against context.world.facts; these survive transcript windowing. */
  roomFactEventIds: string[];
  relevantRoomFactEventIds: string[];
  judgments: { subject: string; status: "present" | "removed" | "changed" | "sustained" | "resolved" | "conflict" | "uncertain"; basisEventIds: string[]; note: string; origin: "structured-placement" | "keeper-mark"; artifactId?: string }[];
  npcLocations: { npcEntityId: string; locationId: string | null; eventId?: string; sequence?: number }[];
  publishedClueArtifactIds: string[];
  /** Historical Keeper narration is evidence, not a structured location change.
   * Player proposals are never promoted into established scene state. */
  earlierKeeperNarration: { eventId: string; sequence: number; text: string }[];
  pendingJudgments: string[];
}

function sourceIdOf(entity: RoomEntityV2 | undefined, module: ModulePackageV1): string | undefined {
  if (!entity) return undefined;
  const ref = entity.data.sourceRef as { moduleId?: string; revision?: number; id?: string } | undefined;
  if (ref?.moduleId === module.moduleId && ref.revision === module.revision && typeof ref.id === "string") return ref.id;
  return typeof entity.data.soloModuleSceneId === "string" ? entity.data.soloModuleSceneId : undefined;
}

export function buildKeeperSceneReconstruction(
  module: ModulePackageV1,
  world: RoomWorldStateV2,
  events: readonly RoomEventV2[] = [],
  selectedSourceId?: string,
  representedEventIds: ReadonlySet<string> = new Set(),
): KeeperSceneReconstruction {
  if (world.activeModule && (world.activeModule.moduleId !== module.moduleId || world.activeModule.revision !== module.revision)) {
    throw new Error("请使用本桌选定版本的模组查看现场回顾");
  }
  const index = buildAssociationIndex(module);
  const active = world.activeSceneEntityId ? world.entities.get(world.activeSceneEntityId) : undefined;
  const candidate = selectedSourceId ?? sourceIdOf(active, module);
  const source = candidate ? index.entries.get(candidate) : undefined;
  const original: KeeperSceneReconstruction["original"] = source ? [
    { id: source.id, kind: source.kind, direct: ["当前选择"], sharedSceneIds: [] },
    ...associationsOf(index, source.id).map(({ entry, direct, scenes }) => ({ id: entry.id, kind: entry.kind, direct, sharedSceneIds: scenes })),
  ] : [];
  const sceneIds = module.scenes.filter(scene => scene.id === source?.id || (source?.kind === "location" && scene.locationIds.includes(source.id))).map(scene => scene.id);
  const publicEvents = events.filter(event => event.roomId === world.roomId && event.sequence <= world.lastSequence && event.audience.kind === "room").sort((a, b) => a.sequence - b.sequence);
  const placements = new Map<string, KeeperSceneReconstruction["npcLocations"][number]>([...world.tableStory.npcLocations].map(([npcEntityId, locationId]) => [npcEntityId, { npcEntityId, locationId }]));
  for (const event of publicEvents) {
    if (event.type === "table.action" && event.payload.action.kind === "story.npc.place" && isKeeperV2(event.sender)) {
      const action = event.payload.action;
      placements.set(action.npcId, { npcEntityId: action.npcId, locationId: action.locationId, eventId: event.eventId, sequence: event.sequence });
    }
  }
  let historicalSceneSourceId: string | undefined;
  const relatedNames = original.flatMap(entry => index.entries.get(entry.id)?.name ?? []).filter(name => name.length > 1);
  const earlierKeeperNarration = publicEvents.flatMap(event => {
    if (event.type === "scene.focused") historicalSceneSourceId = sourceIdOf(world.entities.get(event.payload.sceneEntityId), module);
    if (event.type !== "chat.message" || !isKeeperV2(event.sender) || representedEventIds.has(event.eventId)) return [];
    const relevant = source && (historicalSceneSourceId === source.id || sceneIds.includes(historicalSceneSourceId ?? "") || relatedNames.some(name => event.payload.message.includes(name)));
    return relevant ? [{ eventId: event.eventId, sequence: event.sequence, text: event.payload.message }] : [];
  });
  const relevantRoomFactEventIds = [...world.tableStory.facts].filter(([, text]) => relatedNames.some(name => text.includes(name))).map(([id]) => id);
  const originalNpcIds = new Set(original.filter(entry => entry.kind === "npc").map(entry => entry.id));
  const originalLocationIds = new Set(original.filter(entry => entry.kind === "location" || entry.kind === "scene").map(entry => entry.id));
  const judgments: KeeperSceneReconstruction["judgments"] = [...placements.values()].flatMap(record => {
    const npc = world.entities.get(record.npcEntityId);
    const ref = npc?.data.sourceRef as { moduleId?: string; revision?: number; id?: string } | undefined;
    const npcSourceId = ref?.moduleId === module.moduleId && ref.revision === module.revision ? ref.id : npc?.data.soloModuleNpcId;
    if (typeof npcSourceId !== "string" || !originalNpcIds.has(npcSourceId)) return [];
    const location = record.locationId ? world.entities.get(record.locationId) : undefined;
    const locationSourceId = sourceIdOf(location, module) ?? record.locationId;
    const here = locationSourceId !== null && originalLocationIds.has(locationSourceId ?? "");
    return [{ subject: npc?.name ?? index.entries.get(npcSourceId)?.name ?? npcSourceId, status: record.locationId === null ? "removed" as const : here ? "present" as const : "changed" as const,
      basisEventIds: record.eventId ? [record.eventId] : [], origin: "structured-placement" as const,
      note: record.locationId === null ? "已离开，去向未知。" : here ? "人物位置记录在这里。" : `人物位置记录在${location?.name ?? world.tableActivities.locations[record.locationId]?.name ?? "其他地点"}，请结合剧情确认去向。` }];
  });
  judgments.push(...sceneJudgments(module, world, source?.id).map(mark => ({ subject: mark.subject, status: mark.status, basisEventIds: mark.basisEventIds, note: mark.note, origin: "keeper-mark" as const, artifactId: mark.artifactId })));
  return {
    moduleId: module.moduleId, revision: module.revision, atSequence: world.lastSequence,
    ...(source ? { sourceId: source.id } : {}),
    ...(active && sourceIdOf(active, module) === source?.id ? { roomSceneEntityId: active.entityId } : {}),
    original, sceneIds,
    roomFactEventIds: [...world.tableStory.facts.keys()],
    relevantRoomFactEventIds, judgments,
    npcLocations: [...placements.values()],
    publishedClueArtifactIds: [...world.artifacts.values()].filter(artifact => artifact.kind === "clue" && !artifact.archived && artifact.audience.kind === "room").map(artifact => artifact.artifactId),
    earlierKeeperNarration,
    pendingJudgments: [
      ...(!source ? ["当前场景还没有对应的模组地点。"] : []),
      "模组里的安排可能已经随本团剧情改变。请以已经发生的剧情为准，核对人物去向、玩家计划是否实行，以及尚未解除的异常；还不确定的情况可以先记为「待确认」。",
    ],
  };
}
