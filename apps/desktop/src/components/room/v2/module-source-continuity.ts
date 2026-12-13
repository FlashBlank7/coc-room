import type { ModulePackageV1, RoomEntityV2 } from "@coc-room/protocol";

export type ModuleStageKind = "scene" | "location" | "npc";

const normalizedName = (name: string) => name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();

// 修订升级优先沿用稳定编号；解析编号变化时，仅唯一名称可接回旧桌，不能猜测同名对象。
export function resolveModuleRowId(
  rows: readonly { id: string; name: string }[], sourceId: string, name: string,
): string | undefined {
  if (rows.some(row => row.id === sourceId)) return sourceId;
  const key = normalizedName(name);
  if (!key) return;
  const matches = rows.filter(row => normalizedName(row.name) === key);
  return matches.length === 1 ? matches[0]!.id : undefined;
}

export function resolveModuleEntitySourceIdV2(
  entity: RoomEntityV2 | undefined, pkg: ModulePackageV1, kind?: ModuleStageKind,
): string | undefined {
  if (!entity) return;
  const ref = entity.data.sourceRef;
  if (!ref || typeof ref !== "object" || Array.isArray(ref)
    || !("moduleId" in ref) || ref.moduleId !== pkg.moduleId
    || !("kind" in ref) || (ref.kind !== "scene" && ref.kind !== "location" && ref.kind !== "npc")
    || (kind !== undefined && ref.kind !== kind)
    || !("id" in ref) || typeof ref.id !== "string"
    || ("revision" in ref && (typeof ref.revision !== "number" || !Number.isInteger(ref.revision) || ref.revision < 1 || ref.revision > pkg.revision))) return;
  const sourceKind = ref.kind;
  if (entity.kind !== sourceKind && !(entity.kind === "scene" && sourceKind === "location" && entity.data.roomRole === "scene-instance")) return;
  const rows = sourceKind === "scene" ? pkg.scenes : sourceKind === "location" ? pkg.locations : pkg.npcs;
  return resolveModuleRowId(rows, ref.id, entity.name);
}
