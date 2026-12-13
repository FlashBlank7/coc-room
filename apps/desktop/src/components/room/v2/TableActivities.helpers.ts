import { extractModuleV2Blueprint, type ActivityLocation, type ModulePackageV1 } from "@coc-room/protocol";
import { resolveModuleRowId } from "./module-source-continuity";

export const MAX_LOCATION_CONNECTIONS = 16;
const spatialRelationKinds = new Set(["adjacent", "connected", "passage", "hidden_passage", "stairs", "contains", "located_at", "leads_to"]);
const spatialEdgeKinds = new Set(["adjacent", "locked_door", "stairs", "vertical", "outdoor_route"]);

/** Public source identity must not expose a parser ID that may itself contain hidden prose. */
export async function moduleLocationReferenceId(module: Pick<ModulePackageV1, "moduleId" | "revision">, id: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([module.moduleId, module.revision, id]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "module-location-" + Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
}

export async function indexModuleLocationReferences(modulePackage: ModulePackageV1, sites: readonly ActivityLocation[] = []): Promise<ReadonlyMap<string, string>> {
  const revisions = new Set([modulePackage.revision, ...sites.flatMap(site =>
    site.sourceModuleId === modulePackage.moduleId && site.sourceRevision !== undefined && site.sourceRevision <= modulePackage.revision
      ? [site.sourceRevision] : [])]);
  return new Map(await Promise.all([...revisions].flatMap(revision => modulePackage.locations.map(async location =>
    [await moduleLocationReferenceId({ moduleId: modulePackage.moduleId, revision }, location.id), location.id] as const))));
}

export function resolvePublishedModuleLocationId(
  pkg: ModulePackageV1, site: ActivityLocation, ids: ReadonlyMap<string, string>,
): string | undefined {
  if (!site.sourceLocationId || site.sourceModuleId !== pkg.moduleId
    || (site.sourceRevision !== undefined && site.sourceRevision > pkg.revision)) return;
  return resolveModuleRowId(pkg.locations, ids.get(site.sourceLocationId) ?? site.sourceLocationId, site.name);
}

export function suggestConnectedCanvasLocationIds(
  modulePackage: ModulePackageV1,
  sourceLocationId: string,
  publishedLocations: readonly ActivityLocation[],
  sourceIdsMap: ReadonlyMap<string, string>,
  dropPoint: ActivityLocation["position"],
): string[] {
  const v2 = extractModuleV2Blueprint(modulePackage);
  const relatedIds = new Set<string>();
  if (v2) {
    // Canvas connections have no direction. Discovery remains an explicit KP action.
    for (const edge of v2.locationEdges) {
      if (edge.hiddenUntilDiscovered || !spatialEdgeKinds.has(edge.kind)) continue;
      if (edge.fromLocationId === sourceLocationId) relatedIds.add(edge.toLocationId);
      if (edge.toLocationId === sourceLocationId) relatedIds.add(edge.fromLocationId);
    }
    relatedIds.delete(sourceLocationId);
  } else {
    // V1 relation kinds are free-form and may also refer to other entity types.
    const moduleLocationIds = new Set(modulePackage.locations.map(({ id }) => id));
    for (const { fromEntityId, toEntityId, kind } of modulePackage.relations) {
      if (!spatialRelationKinds.has(kind.trim().toLowerCase())) continue;
      const otherId = fromEntityId === sourceLocationId ? toEntityId : toEntityId === sourceLocationId ? fromEntityId : undefined;
      if (otherId && otherId !== sourceLocationId && moduleLocationIds.has(otherId)) relatedIds.add(otherId);
    }
  }

  const nearest = new Map<string, { locationId: string; distance: number }>();
  for (const location of publishedLocations) {
    const sourceId = resolvePublishedModuleLocationId(modulePackage, location, sourceIdsMap);
    if (!sourceId || !relatedIds.has(sourceId)) continue;
    const distance = Math.hypot(location.position.x - dropPoint.x, location.position.y - dropPoint.y);
    if (distance < (nearest.get(sourceId)?.distance ?? Infinity)) nearest.set(sourceId, { locationId: location.locationId, distance });
  }
  return [...nearest.values()].sort((a, b) => a.distance - b.distance).slice(0, MAX_LOCATION_CONNECTIONS).map(({ locationId }) => locationId);
}
