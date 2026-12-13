import {
  extractModuleV2Blueprint, normalizeCoc7SkillName,
  type ModulePackageV1, type RoomEventViewV2, type RoomWorldStateV2,
} from "@coc-room/protocol";
import { associationsOf, buildAssociationIndex } from "../../../module/module-associations";
import { moduleSceneSourceId } from "../investigation-workspace-helpers";
import { resolveModuleEntitySourceIdV2 } from "../module-source-continuity";
import { resolvePublishedModuleLocationId } from "../TableActivities.helpers";

export function activeStageSource(world: RoomWorldStateV2, pkg: ModulePackageV1, canvasIds: ReadonlyMap<string, string>) {
  const id = world.activeSceneEntityId;
  if (!id) return;
  const entity = world.entities.get(id);
  const sceneId = moduleSceneSourceId(entity, pkg);
  if (sceneId) return sceneId;
  if (entity?.kind === "location") return resolveModuleEntitySourceIdV2(entity, pkg, "location");
  const site = world.tableActivities.locations[id];
  if (site) return resolvePublishedModuleLocationId(pkg, site, canvasIds);
}

// 只重排副本。检定直接关联优先，其次是当前地点，组内保持模组原顺序。
export function pinFirst<T extends { id: string }>(rows: readonly T[], local: ReadonlySet<string>, matches?: ReadonlySet<string>) {
  const direct: T[] = [], nearby: T[] = [], rest: T[] = [];
  for (const row of rows) (matches?.has(row.id) ? direct : local.has(row.id) ? nearby : rest).push(row);
  return [...direct, ...nearby, ...rest];
}

export function directorIndex(pkg: ModulePackageV1) {
  const index = buildAssociationIndex(pkg);
  const blueprint = extractModuleV2Blueprint(pkg);
  const bySkill = new Map<string, Set<string>>();
  const link = (skill: string, id: string) => {
    const key = normalizeCoc7SkillName(skill);
    if (!bySkill.has(key)) bySkill.set(key, new Set());
    bySkill.get(key)!.add(id);
  };
  for (const check of pkg.suggestedChecks) link(index.entries.get(check.id)?.skill || check.skill, check.id);
  for (const check of blueprint?.checks ?? []) {
    for (const skill of check.alternativeSkills) link(skill, check.id);
  }
  const byCheck = new Map<string, Set<string>>();
  for (const check of pkg.suggestedChecks) {
    const ids = new Set(index.links.get(check.id)?.keys());
    // 旧模组只在同一幕列出检定与线索，没有直接关联时保留该幕的候选。
    if (![...ids].some(id => ["clue", "handout"].includes(index.entries.get(id)?.kind ?? ""))) {
      for (const scene of index.scenesOf.get(check.id) ?? []) {
        for (const id of index.members.get(scene) ?? []) ids.add(id);
      }
    }
    byCheck.set(check.id, ids);
  }
  for (const npc of blueprint?.npcs ?? []) {
    for (const topic of npc.dialogueTopics) {
      if (topic.checkId) for (const id of topic.revealedClueIds) byCheck.get(topic.checkId)?.add(id);
    }
  }
  return {
    local(stage?: string) {
      const ids = new Set(stage ? associationsOf(index, stage).map(row => row.entry.id) : []);
      if (stage) {
        for (const variant of blueprint?.locations.find(row => row.id === stage)?.conditionalVariants ?? []) {
          for (const clue of variant.unlockedClueIds) ids.add(clue);
        }
      }
      return ids;
    },
    matching(skill: string) {
      const key = normalizeCoc7SkillName(skill);
      const ids = new Set<string>();
      if (!key) return ids;
      for (const check of bySkill.get(key) ?? []) for (const id of byCheck.get(check) ?? []) ids.add(id);
      for (const row of pkg.clues) {
        if (row.name.includes(key) || row.description.includes(key)) ids.add(row.id);
      }
      return ids;
    },
  };
}

export function whisperRecipients(world: RoomWorldStateV2) {
  return [...world.tableSeats.values()].flatMap(seat => {
    if (!seat.occupantSeatId || seat.occupantKind === "empty" ||
      (seat.gameRole !== "investigator" && (seat.gameRole !== undefined || world.sharedTable))) return [];
    const character = seat.characterId ? world.latestCharacters.get(seat.characterId) : undefined;
    return [{ seatId: seat.occupantSeatId, characterId: seat.characterId,
      name: character ? [character.name, seat.name].filter((s, i, all) => all.indexOf(s) === i).join(" · ") : seat.name }];
  });
}

export interface DirectorCheck {
  id: string;
  seatId: string;
  characterId: string;
  name: string;
  skill: string;
  status: string;
  time: string;
}

// 聊天申请和多人检定各有自己的记录，实际采用的技能优先于玩家最初的建议。
export function directorChecks(world: RoomWorldStateV2, views?: readonly RoomEventViewV2[]): DirectorCheck[] {
  // 只依据检定创建事件所属的挂载区间，后来的骰点或结算不能让旧检定借用新模组线索。
  const currentIds = views === undefined ? undefined : currentMountCheckIds(world, views);
  const checks: DirectorCheck[] = [];
  for (const request of world.checkRequests.values()) {
    const id = request.requestId;
    if (currentIds && !currentIds.requests.has(id)) continue;
    const approval = world.checkAuthorizations.get(id);
    const closed = world.checkClosures.get(id);
    if (closed && closed.outcome !== "no-roll") continue;
    checks.push({
      id, seatId: request.requesterSeatId, characterId: request.characterId, name: request.characterName,
      skill: approval?.skillName || request.suggestedSkillName || request.skillName,
      status: closed ? "免骰" : approval?.resolvedByEventId
        ? approval.resolvedSuccess === undefined ? "已掷骰" : approval.resolvedSuccess ? "成功" : "失败"
        : approval ? "等待掷骰" : "待裁定",
      time: closed?.closedAt ?? world.checkOutcomes.get(id)?.describedAt ?? approval?.authorizedAt ?? request.requestedAt,
    });
  }
  for (const check of world.tableChecks.checks.values()) {
    if (currentIds && !currentIds.tables.has(check.id)) continue;
    if (check.phase === "cancelled") continue;
    for (const player of check.participants) {
      const roll = check.rolls.find(row => row.seatId === player.seatId);
      if (roll?.skipped) continue;
      checks.push({ id: JSON.stringify([check.id, player.seatId]), seatId: player.seatId, characterId: player.characterId,
        name: player.characterName, skill: check.skill, status: roll ? roll.success ? "成功" : "失败" : "等待掷骰", time: check.createdAt });
    }
  }
  return checks.reverse().sort((a, b) => b.time.localeCompare(a.time));
}

function currentMountCheckIds(world: RoomWorldStateV2, views: readonly RoomEventViewV2[]) {
  let mount = -1;
  let selected: RoomWorldStateV2["activeModule"];
  const transitions = views.flatMap(view => view.view === "full"
    && (view.event.type === "module.switched" || view.event.type === "module.unmounted") ? [view.event] : [])
    .sort((a, b) => a.sequence - b.sequence);
  for (const event of transitions) {
    if (event.type === "module.switched") {
      // 同模组修订升级沿用这一团；卸载或换到别的模组后再回来则是新的挂载。
      if (selected?.moduleId !== event.payload.moduleId) mount = event.sequence;
      selected = event.payload;
    } else {
      mount = event.sequence;
      selected = undefined;
    }
  }
  const requests = new Set<string>(), tables = new Set<string>();
  if (!selected || selected.moduleId !== world.activeModule?.moduleId || selected.revision !== world.activeModule.revision) return { requests, tables };
  for (const view of views) {
    if (view.view !== "full" || view.event.sequence <= mount) continue;
    const event = view.event;
    if (event.type === "check.requested") requests.add(event.payload.requestId);
    if (event.type === "table.action" && event.payload.action.kind === "checkTable.create") tables.add(event.payload.action.id);
  }
  return { requests, tables };
}
