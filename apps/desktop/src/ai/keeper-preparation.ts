import { keeperGuideSchema, type KeeperGuideV1 } from "@coc-room/protocol";
import { generateKeeperGuide, type GenerateKeeperGuideOptions } from "./keeper-guide";
import { publicClueVariantKey } from "../lib/clue-discovery";
import { hasCompleteScenePublications, supplementScenePublications } from "../lib/scene-publications";

/** Publish useful preparation in small recoverable batches. Later failures must not erase earlier scenes. */
export { prepareKeeperGuide } from "./keeper-workflow";

export async function prepareKeeperGuideBatches(options: GenerateKeeperGuideOptions & {
  onPartial?(guide: KeeperGuideV1): Promise<void> | void;
  generateBatch?: typeof generateKeeperGuide;
  preserveExisting?: boolean;
}): Promise<KeeperGuideV1> {
  const generate = options.generateBatch ?? generateKeeperGuide;
  const modulePackage = options.modulePackage;
  const existing = modulePackage.keeperGuide;
  const completedIds = new Set(existing?.preparation?.scenes.map((scene) => scene.sceneId));
  const missing = modulePackage.scenes.filter((scene) => !completedIds.has(scene.id));
  const missingCast = modulePackage.npcs.some((npc) => !existing?.preparation?.cast.some((entry) => entry.npcId === npc.id));
  const missingPublications = modulePackage.scenes.some((scene) => !hasCompleteScenePublications(modulePackage, scene.id, existing?.preparation?.scenes.find((entry) => entry.sceneId === scene.id)?.publicEntities));
  // An explicit regenerate on a complete guide starts fresh; a partial guide resumes.
  let guide = existing?.preparation && (options.preserveExisting || missing.length > 0 || missingCast || missingPublications) ? existing : undefined;
  const pending = guide ? missing : modulePackage.scenes;
  // The first response should let a new keeper understand the story and start
  // its opening, without waiting for every NPC's portrayal notes.
  const first = !guide && pending.length ? [pending.slice(0, 1)] : [];
  const rest = first.length ? pending.slice(1) : pending;
  // 高密度场景仅关联编号就可能超过单次预算。给事实、计划和输出说明预留空间。
  function sceneBatches(rows: typeof rest) {
    const result: (typeof rest)[] = [];
    let group: typeof rest = [];
    let size = 0;
    for (const scene of rows) {
      const weight = JSON.stringify([scene.id, scene.name, scene.npcIds, scene.locationIds, scene.clueIds, scene.suggestedCheckIds]).length;
      if (group.length && (group.length >= 3 || size + weight > 90_000)) {
        result.push(group);
        group = [];
        size = 0;
      }
      group.push(scene);
      size += weight;
    }
    if (group.length) result.push(group);
    return result;
  }
  const batches = [...first, ...sceneBatches(rest)];
  if (!batches.length && (!guide || missingCast)) batches.push([]);
  for (const [index, scenes] of batches.entries()) {
    if (options.signal.aborted) throw options.signal.reason ?? new Error("主持引导已停止");
    const presentCast = new Set(guide?.preparation?.cast.map((npc) => npc.npcId));
    const sceneCast = new Set(scenes.flatMap((scene) => scene.npcIds));
    // 人物尾批也有上限，不能在最后一幕把几百个人物一次塞进输出合同。
    const preparationCastIds = modulePackage.npcs.filter((npc) => !presentCast.has(npc.id) && (index === batches.length - 1 || sceneCast.has(npc.id))).slice(0, 8).map((npc) => npc.id);
    const next = await generate({ ...options,
      modulePackage: { ...modulePackage, scenes },
      preparationScope: guide ? "scene-batch" : "opening",
      preparationCastIds,
    });
    if (options.signal.aborted) throw options.signal.reason ?? new Error("主持引导已停止");
    if (guide?.preparation && next.preparation) {
      const clues = new Map((guide.preparation.publicClues ?? []).map((clue) => [publicClueVariantKey(clue), clue]));
      for (const clue of next.preparation.publicClues ?? []) if (!clues.has(publicClueVariantKey(clue))) clues.set(publicClueVariantKey(clue), clue);
      const cast = new Map(guide.preparation.cast.map((npc) => [npc.npcId, npc]));
      for (const npc of next.preparation.cast) if (!cast.has(npc.npcId)) cast.set(npc.npcId, npc);
      guide = keeperGuideSchema.parse({ ...guide,
        clueTrail: [...guide.clueTrail, ...next.clueTrail],
        preparation: { ...guide.preparation,
          scenes: [...guide.preparation.scenes, ...next.preparation.scenes],
          cast: [...cast.values()],
          publicClues: [...clues.values()],
          // 后续批次可能首次发现结局/时限；逐字去重保留，不能只保留第一批概述。
          timeline: [...new Map([...guide.preparation.timeline, ...next.preparation.timeline].map((note) => [JSON.stringify(note), note])).values()],
          endings: [...new Map([...guide.preparation.endings, ...next.preparation.endings].map((note) => [JSON.stringify(note), note])).values()],
        },
      });
    } else guide = next;
    await options.onPartial?.(guide);
  }
  if (!guide) throw new Error("没有生成主持引导；原资料仍保留。");
  const preparedCast = new Set(guide.preparation?.cast.map((entry) => entry.npcId));
  const remainingCast = modulePackage.npcs.filter((npc) => !preparedCast.has(npc.id));
  for (let offset = 0; offset < remainingCast.length; offset += 8) {
    if (options.signal.aborted) throw options.signal.reason ?? new Error("主持引导已停止");
    const preparationCastIds = remainingCast.slice(offset, offset + 8).map((npc) => npc.id);
    const next = await generate({ ...options, modulePackage: { ...modulePackage, scenes: [] }, preparationScope: "scene-batch", preparationCastIds });
    if (options.signal.aborted) throw options.signal.reason ?? new Error("主持引导已停止");
    const cast = new Map(guide.preparation!.cast.map((npc) => [npc.npcId, npc]));
    for (const npc of next.preparation?.cast ?? []) if (!cast.has(npc.npcId)) cast.set(npc.npcId, npc);
    guide = keeperGuideSchema.parse({ ...guide, preparation: { ...guide.preparation!, cast: [...cast.values()] } });
    await options.onPartial?.(guide);
  }
  // Older guides and partial model replies can have full scene notes while
  // still lacking safe introductions. Fill only those gaps, retaining the
  // keeper's edited story and already complete disclosure variants.
  const publicationScenes = modulePackage.scenes.filter((scene) => !hasCompleteScenePublications(modulePackage, scene.id, guide!.preparation?.scenes.find((entry) => entry.sceneId === scene.id)?.publicEntities));
  for (const scenes of sceneBatches(publicationScenes)) {
    if (options.signal.aborted) throw options.signal.reason ?? new Error("主持引导已停止");
    const next = await generate({ ...options, modulePackage: { ...modulePackage, scenes }, preparationScope: "scene-publications", preparationCastIds: [] });
    if (options.signal.aborted) throw options.signal.reason ?? new Error("主持引导已停止");
    const additions = new Map(next.preparation?.scenes.map((scene) => [scene.sceneId, scene.publicEntities]));
    guide = keeperGuideSchema.parse({
      ...guide,
      preparation: { ...guide.preparation!, scenes: guide.preparation!.scenes.map((scene) => additions.has(scene.sceneId)
        ? { ...scene, publicEntities: supplementScenePublications(scene.publicEntities, additions.get(scene.sceneId)) }
        : scene) },
    });
    await options.onPartial?.(guide);
    const incomplete = scenes.filter((scene) => !hasCompleteScenePublications(modulePackage, scene.id, guide!.preparation?.scenes.find((entry) => entry.sceneId === scene.id)?.publicEntities));
    if (incomplete.length) throw new Error(`已保留新整理的登场资料，仍有 ${incomplete.length} 幕缺项。可以继续补全，不必重做已有主持参考。`);
  }
  // Retain useful scene results before reporting omissions, so one missing NPC
  // never discards a whole model response or forces the same scenes to rerun.
  const incompleteScenes = modulePackage.scenes.filter((scene) => !guide.preparation?.scenes.some((entry) => entry.sceneId === scene.id));
  if (incompleteScenes.length) throw new Error(`已保留现有参考，尚缺 ${incompleteScenes.length} 幕；可以继续补全，无需重做已完成的场景。`);
  const incompleteCast = modulePackage.npcs.filter((npc) => !guide.preparation?.cast.some((entry) => entry.npcId === npc.id));
  if (incompleteCast.length) throw new Error(`已保留故事和场景参考，尚缺 ${incompleteCast.length} 位人物；可以继续补全，无需重做已完成的场景。`);
  return guide;
}
