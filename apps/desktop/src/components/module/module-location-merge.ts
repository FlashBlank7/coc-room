import {
  asModulePackageV1View,
  extractModuleV2Blueprint,
  modulePackageSchema,
  modulePackageV2Schema,
  type LocationBlueprintV2,
  type ModulePackageV1,
} from "@coc-room/protocol";

type NamedLocation = { id: string; names: string[] };
export type LocationMergeCandidate = { keepId: string; removeId: string; keepName: string; removeName: string };

// 只归一字形、标点和已知的寄宿公寓称呼差异，不按相似度猜测不同地点。
export function normalizeLocationName(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase()
    .replace(/的?供膳(?=寄宿公寓)/gu, "")
    .replace(/[\p{P}\p{Z}\s]/gu, "");
}

function namedLocations(pkg: ModulePackageV1): NamedLocation[] {
  const blueprint = extractModuleV2Blueprint(pkg);
  return blueprint ? blueprint.locations.map(row => ({ id: row.id, names: [row.trueName, row.safePublicName, ...row.aliases] }))
    : pkg.locations.map(row => ({ id: row.id, names: [row.name, ...row.aliases] }));
}

export function findLocationMergeCandidates(pkg: ModulePackageV1): LocationMergeCandidate[] {
  const rows = namedLocations(pkg);
  const names = new Map<string, NamedLocation[]>();
  const pairs = new Map<string, LocationMergeCandidate>();
  for (const row of rows) {
    for (const name of new Set(row.names.map(normalizeLocationName).filter(Boolean))) {
      for (const prior of names.get(name) ?? []) {
        pairs.set(`${prior.id}\0${row.id}`, { keepId: prior.id, removeId: row.id, keepName: prior.names[0]!, removeName: row.names[0]! });
      }
      names.set(name, [...(names.get(name) ?? []), row]);
    }
  }
  return [...pairs.values()];
}

// 完整段落保留；重复的原文段落与列表条目只留一份，不截断文本。
export function mergeLocationText(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined && right === undefined) return undefined;
  const blocks = new Set<string>();
  const bullets = new Set<string>();
  return [left, right].flatMap(text => (text ?? "").trim().split(/\n\s*\n/u)).flatMap(block => {
    const trimmed = block.trim();
    if (!trimmed || blocks.has(trimmed)) return [];
    blocks.add(trimmed);
    const lines = trimmed.split("\n").filter(line => {
      if (!/^\s*(?:[-*•●]|\d+[.)、])\s*/u.test(line)) return true;
      const key = line.trim();
      if (bullets.has(key)) return false;
      bullets.add(key);
      return true;
    });
    return lines.length ? [lines.join("\n")] : [];
  }).join("\n\n");
}

function unique<T>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  return rows.filter(row => {
    const key = JSON.stringify(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const singleReferenceKeys = new Set(["locationId", "parentLocationId", "fromLocationId", "toLocationId", "entityId", "fromEntityId", "toEntityId", "carrierEntityId"]);
const multipleReferenceKeys = new Set(["locationIds", "relatedEntityIds", "candidateEntityIds"]);

// 只改协议定义的引用字段。原文、锚点、名字、第三方扩展不能被 ID 替换污染。
function rewriteReferences(value: unknown, removeId: string, keepId: string): unknown {
  if (Array.isArray(value)) return value.map(part => rewriteReferences(part, removeId, keepId));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, part]) => {
    if (key === "extensions") return [key, part];
    if (singleReferenceKeys.has(key) && part === removeId) return [key, keepId];
    if (multipleReferenceKeys.has(key) && Array.isArray(part)) return [key, [...new Set(part.map(id => id === removeId ? keepId : id))]];
    return [key, rewriteReferences(part, removeId, keepId)];
  }));
}

function mergeV2Location(keep: LocationBlueprintV2, remove: LocationBlueprintV2): LocationBlueprintV2 {
  const variants = unique([...keep.conditionalVariants, ...remove.conditionalVariants]);
  const used = new Set<string>();
  return {
    ...keep,
    aliases: [...new Set([...keep.aliases, ...remove.aliases, remove.trueName, remove.safePublicName])]
      .filter(name => name !== keep.trueName && name !== keep.safePublicName),
    keeperOverview: mergeLocationText(keep.keeperOverview, remove.keeperOverview) ?? "",
    publicFirstImpression: mergeLocationText(keep.publicFirstImpression, remove.publicFirstImpression),
    parentLocationId: keep.parentLocationId ?? remove.parentLocationId,
    conditionalVariants: variants.map(variant => {
      let id = variant.id;
      let suffix = 1;
      while (used.has(id)) id = `${variant.id.slice(0, 110)}-merged-${suffix++}`;
      used.add(id);
      return id === variant.id ? variant : { ...variant, id };
    }),
    anchors: unique([...keep.anchors, ...remove.anchors]),
  };
}

export function mergeModuleLocations(pkg: ModulePackageV1, keepId: string, removeId: string): ModulePackageV1 {
  if (!findLocationMergeCandidates(pkg).some(pair => pair.keepId === keepId && pair.removeId === removeId)) {
    throw new Error("这两处地点没有共同名称或别名，请先核对地点资料。");
  }
  const blueprint = extractModuleV2Blueprint(pkg);
  if (blueprint) {
    const keep = blueprint.locations.find(row => row.id === keepId)!;
    const remove = blueprint.locations.find(row => row.id === removeId)!;
    const merged = mergeV2Location(keep, remove);
    // 合并后不生成指向自身的父级；连接边保留其编号，检定等仍可引用它。
    if (merged.parentLocationId === keepId || merged.parentLocationId === removeId) delete merged.parentLocationId;
    const next = rewriteReferences({ ...blueprint, locations: blueprint.locations.filter(row => row.id !== removeId)
      .map(row => row.id === keepId ? merged : row) }, removeId, keepId);
    const validated = modulePackageV2Schema.parse(next);
    // 两个候选合成一个后，该别名已不再有歧义；其他诊断原样保留。
    validated.diagnostics.ambiguousAliases = validated.diagnostics.ambiguousAliases.filter((row, index) => {
      const original = blueprint.diagnostics.ambiguousAliases[index]!;
      return row.candidateEntityIds.length !== 1 || original.candidateEntityIds.length < 2
        || !original.candidateEntityIds.includes(removeId);
    });
    return asModulePackageV1View(validated);
  }
  const keep = pkg.locations.find(row => row.id === keepId)!;
  const remove = pkg.locations.find(row => row.id === removeId)!;
  return modulePackageSchema.parse(rewriteReferences({ ...pkg, locations: pkg.locations.filter(row => row.id !== removeId).map(row => row.id !== keepId ? row : {
    ...keep, description: mergeLocationText(keep.description, remove.description) ?? "",
    playerDescription: mergeLocationText(keep.playerDescription, remove.playerDescription),
    aliases: [...new Set([...keep.aliases, ...remove.aliases, remove.name])].filter(name => name !== keep.name),
    sourceRefs: unique([...keep.sourceRefs, ...remove.sourceRefs]),
  }) }, removeId, keepId));
}
