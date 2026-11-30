import type { ActivityLocation, ModulePackageV1 } from "@coc-room/protocol";

export const MAX_LOCATION_CONNECTIONS = 16;
const spatialRelationKinds = new Set(["adjacent", "connected", "passage", "hidden_passage", "stairs", "contains", "located_at", "leads_to"]);

/** Public source identity must not expose a parser ID that may itself contain hidden prose. */
export async function moduleLocationReferenceId(module: Pick<ModulePackageV1, "moduleId" | "revision">, id: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([module.moduleId, module.revision, id]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "module-location-" + Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function indexModuleLocationReferences(modulePackage: ModulePackageV1): Promise<ReadonlyMap<string, string>> {
  return new Map(await Promise.all(modulePackage.locations.map(async (location) =>
    [await moduleLocationReferenceId(modulePackage, location.id), location.id] as const)));
}

export function suggestConnectedCanvasLocationIds(
  modulePackage: ModulePackageV1,
  sourceLocationId: string,
  publishedLocations: readonly ActivityLocation[],
  sourceIdsMap: ReadonlyMap<string, string>,
  dropPoint: ActivityLocation["position"],
): string[] {
  // Relation kinds are free-form strings. Only known spatial kinds can suggest a map edge.
  const moduleLocationIds = new Set(modulePackage.locations.map(({ id }) => id));
  const relatedIds = new Set<string>();
  for (const { fromEntityId, toEntityId, kind } of modulePackage.relations) {
    if (!spatialRelationKinds.has(kind.trim().toLowerCase())) continue;
    const otherId = fromEntityId === sourceLocationId ? toEntityId : toEntityId === sourceLocationId ? fromEntityId : undefined;
    if (otherId && otherId !== sourceLocationId && moduleLocationIds.has(otherId)) relatedIds.add(otherId);
  }

  const nearest = new Map<string, { locationId: string; distance: number }>();
  for (const location of publishedLocations) {
    if (!location.sourceLocationId || (location.sourceModuleId !== undefined && location.sourceModuleId !== modulePackage.moduleId)
      || (location.sourceRevision !== undefined && location.sourceRevision !== modulePackage.revision)) continue;
    const sourceId = sourceIdsMap.get(location.sourceLocationId) ?? location.sourceLocationId;
    if (!relatedIds.has(sourceId)) continue;
    const distance = Math.hypot(location.position.x - dropPoint.x, location.position.y - dropPoint.y);
    if (distance < (nearest.get(sourceId)?.distance ?? Infinity)) nearest.set(sourceId, { locationId: location.locationId, distance });
  }
  return [...nearest.values()].sort((a, b) => a.distance - b.distance).slice(0, MAX_LOCATION_CONNECTIONS).map(({ locationId }) => locationId);
}
