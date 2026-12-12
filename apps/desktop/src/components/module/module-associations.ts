import { moduleEntityDisplayNames, resolveModuleDisplayText, type ModulePackageV1, type SourceReferenceV1 } from "@coc-room/protocol";

export type EntryKind = "location" | "npc" | "item" | "check" | "clue" | "handout" | "scene";
export const kindLabels: Record<EntryKind, string> = {
  location: "地点", npc: "人物", item: "物品", check: "检定", clue: "线索", handout: "手记", scene: "场景",
};
const difficulties = { regular: "普通", hard: "困难", extreme: "极难" } as const;

export interface Entry {
  id: string;
  kind: EntryKind;
  name: string;
  fields: [string, string][];
  sourceRefs: SourceReferenceV1[];
  skill?: string;
  difficulty?: string;
  legacy?: boolean;
}
export interface AssociationIndex {
  entries: Map<string, Entry>;
  links: Map<string, Map<string, Set<string>>>;
  members: Map<string, Set<string>>;
  scenesOf: Map<string, Set<string>>;
  recordedLocations: Map<string, Set<string>>;
}
export interface Association {
  entry: Entry;
  direct: string[];
  scenes: string[];
}

function addValue(map: Map<string, Set<string>>, id: string, value: string) {
  if (!map.has(id)) map.set(id, new Set());
  map.get(id)!.add(value);
}

function connect(index: AssociationIndex, a: string, b: string, reason: string) {
  if (a === b || !index.entries.has(a) || !index.entries.has(b)) return;
  for (const [from, to] of [[a, b], [b, a]] as const) {
    if (!index.links.has(from)) index.links.set(from, new Map());
    addValue(index.links.get(from)!, to, reason);
  }
}

const relationNames: Record<string, string> = {
  located_at: "所在地点", examines: "检定对象", reveals: "可揭示", about: "相关物品",
  contains: "包含", matches: "相符", unlocks: "解锁", references: "引用", explains: "解释",
  translated_as: "译文",
};

export function buildAssociationIndex(pkg: ModulePackageV1): AssociationIndex {
  const index: AssociationIndex = { entries: new Map(), links: new Map(), members: new Map(), scenesOf: new Map(), recordedLocations: new Map() };
  // 检索和阅读使用同一份文字，连接、来源与旧包交叉定位仍用原始键值。
  const names = moduleEntityDisplayNames(pkg);
  const display = (text: string) => resolveModuleDisplayText(text, names);
  const add = (entry: Entry) => {
    entry.name = display(entry.name) || kindLabels[entry.kind];
    entry.fields = entry.fields.map(([label, text]) => [label, display(text)]);
    if (entry.skill) entry.skill = display(entry.skill) || "检定";
    index.entries.set(entry.id, entry);
  };
  for (const p of pkg.locations) add({ ...p, kind: "location", fields: [["地点说明", p.description], ["玩家可见", p.playerDescription ?? ""], ["别名", p.aliases.join("、")]] });
  for (const p of pkg.npcs) {
    const fields: Entry["fields"] = [["身份", p.role], ["人物说明", p.description], ["动机", p.motivation], ["特征", p.traits.join("、")], ["玩家可见", p.playerDescription ?? ""]];
    if (p.character) {
      for (const [label, values] of [["属性", p.character.characteristics], ["技能", p.character.skills]] as const) {
        fields.push([label, Object.entries(values).map(([key, value]) => `${key} ${value}`).join("、")]);
      }
      if (p.character.hitPoints !== undefined) fields.push(["HP", String(p.character.hitPoints)]);
      if (p.character.sanity !== undefined) fields.push(["SAN", String(p.character.sanity)]);
    }
    add({ ...p, kind: "npc", fields });
  }
  for (const p of pkg.items ?? []) add({ ...p, kind: "item", fields: [["物品说明", p.description]] });
  for (const p of pkg.clues) add({ ...p, kind: "clue", fields: [["线索说明", p.description], ["公开内容", p.revealText], ["标记", p.isCore ? "核心线索" : ""]] });
  for (const p of pkg.handouts) add({ ...p, name: p.title, kind: "handout", fields: [["手记说明", p.description], ["正文", p.content]] });
  for (const p of pkg.suggestedChecks) add({ ...p, name: p.skill, kind: "check",
    skill: p.skill.replace(/\s*[檢检]定(?:\s*[（(].*)?$/u, "").trim() || p.skill,
    difficulty: difficulties[p.difficulty], fields: [["难度", difficulties[p.difficulty]], ["用途", p.purpose], ["成功", p.onSuccess], ["失败", p.onFailure]] });
  for (const p of pkg.scenes) add({ ...p, kind: "scene", fields: [["场景说明", p.description], ["场景摘要", p.synopsis !== p.description ? p.synopsis : ""], ["主持笔记", p.keeperNotes], ["玩家可见", p.playerDescription ?? ""]] });
  for (const r of pkg.relations) {
    const reason = r.description || (relationNames[r.kind] ?? r.kind);
    connect(index, r.fromEntityId, r.toEntityId, display(reason));
    if (r.kind === "located_at" && index.entries.get(r.toEntityId)?.kind === "location") {
      addValue(index.recordedLocations, r.fromEntityId, r.toEntityId);
    }
  }
  for (const s of pkg.scenes) {
    const ids = new Set([...s.locationIds, ...s.npcIds, ...(s.itemIds ?? []), ...s.clueIds, ...s.handoutIds, ...s.suggestedCheckIds]);
    index.members.set(s.id, ids);
    for (const id of ids) {
      addValue(index.scenesOf, id, s.id);
      connect(index, s.id, id, "场景列出的条目");
    }
  }
  // Older packages have no inventory collection. Recover a limited, traceable
  // set from two matching fields, without labelling every clue as an object.
  if (pkg.items === undefined) addLegacyItemReferences(index, pkg, display);
  return index;
}

function addLegacyItemReferences(index: AssociationIndex, pkg: ModulePackageV1, display: (text: string) => string) {
  const documents = [...pkg.clues.map(p => ({ id: p.id, title: p.name })), ...pkg.handouts.map(p => ({ id: p.id, title: p.title }))];
  for (const check of pkg.suggestedChecks) {
    const names = new Set<string>();
    for (const match of check.purpose.matchAll(/《([^《》]{1,80})》/gu)) names.add(match[0]);
    const action = /^(?:估[價价]|手持|拿起|翻[閱阅])[「『]?([^，。；！？「」『』]{2,40}?)(?:進行估價|进行估价|[」』])?[。！]?$/u.exec(check.purpose.trim());
    if (action) names.add(action[1]!);
    for (const name of names) {
      const sources = documents.filter(s => s.title.includes(name));
      if (sources.length !== 1) continue;
      const source = index.entries.get(sources[0]!.id)!;
      const id = JSON.stringify(["legacy-item", source.id, name]);
      if (!index.entries.has(id)) {
        index.entries.set(id, { kind: "item", id, name: display(name), legacy: true, sourceRefs: source.sourceRefs,
          fields: [["收录依据", source.name], ["相关资料", source.fields[0]?.[1] ?? ""]] });
        connect(index, id, source.id, "名称见于原包资料标题");
      }
      connect(index, id, check.id, display(check.purpose));
      for (const scene of index.scenesOf.get(check.id) ?? []) {
        if (!index.scenesOf.get(source.id)?.has(scene)) continue;
        index.members.get(scene)?.add(id);
        addValue(index.scenesOf, id, scene);
        connect(index, scene, id, "该场景同时列有原资料和检定");
      }
    }
  }
}

/** Expand one hop, retaining the witnesses. Never construct a clique of every pair in a scene. */
export function associationsOf(index: AssociationIndex, id: string): Association[] {
  const found = new Map<string, Association>();
  const record = (key: string) => {
    const entry = index.entries.get(key);
    if (!entry || key === id) return;
    if (!found.has(key)) found.set(key, { entry, direct: [], scenes: [] });
    return found.get(key)!;
  };
  for (const [key, reasons] of index.links.get(id) ?? []) record(key)?.direct.push(...reasons);
  for (const sceneId of index.scenesOf.get(id) ?? []) {
    for (const key of index.members.get(sceneId) ?? []) {
      // A scene may span several rooms. A known owner takes precedence over co-occurrence.
      if (index.entries.get(id)?.kind === "location" && excludesLocation(index, key, id)) continue;
      if (index.entries.get(key)?.kind === "location" && excludesLocation(index, id, key)) continue;
      record(key)?.scenes.push(sceneId);
    }
  }
  return [...found.values()].sort((a, b) => Number(!!b.direct.length) - Number(!!a.direct.length) || a.entry.name.localeCompare(b.entry.name, "zh"));
}

function excludesLocation(index: AssociationIndex, entity: string, location: string) {
  const known = index.recordedLocations.get(entity);
  return !!known?.size && !known.has(location);
}

/** When both matches depend on a scene, it must be the same scene. */
export function limitAssociations(index: AssociationIndex, rows: Association[], filterId: string, directOnly: boolean) {
  const matches = new Map(associationsOf(index, filterId).map(row => [row.entry.id, row]));
  return rows.flatMap(row => {
    if (row.entry.id === filterId) return [row];
    const match = matches.get(row.entry.id);
    if (!match) return [];
    if (match.direct.length) return [row];
    if (directOnly) return [];
    const scenes = row.scenes.length ? row.scenes.filter(id => match.scenes.includes(id)) : match.scenes;
    return scenes.length ? [{ ...row, scenes }] : [];
  });
}
