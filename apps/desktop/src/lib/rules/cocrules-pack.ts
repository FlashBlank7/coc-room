import { z } from "zod";
import { entityIdSchema } from "@coc-room/protocol";
import { occupationCatalog, occupationEntrySchema, type OccupationEntry } from "./occupation-catalog";
import { officialModules, officialModuleSchema, normalizeModuleTitle, type OfficialModule } from "./official-modules";
import { weaponCatalog, weaponCatalogEntrySchema, type WeaponCatalogEntry } from "./weapon-catalog";

export const MAX_COCRULES_BYTES = 4 * 1024 * 1024;
const versionSchema = z.string().trim().min(1).max(128);

/** A .cocrules file is bounded UTF-8 JSON, not executable code or an archive. */
export const cocrulesPackSchema = z.object({
  packId: entityIdSchema,
  version: versionSchema,
  name: z.string().trim().min(1).max(160),
  weapons: z.array(weaponCatalogEntrySchema).max(500),
  occupations: z.array(occupationEntrySchema).max(500),
  officialModules: z.array(officialModuleSchema).max(500),
}).strict().superRefine((pack, context) => {
  for (const key of ["weapons", "occupations", "officialModules"] as const) {
    const seen = new Set<string>();
    pack[key].forEach((item, index) => {
      if (seen.has(item.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: [key, index, "id"], message: "duplicate catalog entry id" });
      seen.add(item.id);
      if ("packId" in item && item.packId !== pack.packId) context.addIssue({ code: z.ZodIssueCode.custom, path: [key, index, "packId"], message: "entry belongs to a different pack" });
      if ("revision" in item && item.revision !== pack.version) context.addIssue({ code: z.ZodIssueCode.custom, path: [key, index, "revision"], message: "entry revision must match the pack version" });
    });
  }
  const moduleNames = new Map<string, string>();
  pack.officialModules.forEach((module, index) => {
    for (const title of [module.id, module.title, module.englishTitle, ...module.aliases]) {
      const key = normalizeModuleTitle(title);
      if (!key) context.addIssue({ code: z.ZodIssueCode.custom, path: ["officialModules", index], message: "module identity must contain a meaningful title" });
      const owner = moduleNames.get(key);
      if (owner !== undefined && owner !== module.id) context.addIssue({ code: z.ZodIssueCode.custom, path: ["officialModules", index], message: "ambiguous module title or alias" });
      moduleNames.set(key, module.id);
    }
  });
});
export type CocrulesPack = z.infer<typeof cocrulesPackSchema>;
export type CocRulesPack = CocrulesPack;

export interface RulesCatalogs {
  readonly weapons: readonly WeaponCatalogEntry[];
  readonly occupations: readonly OccupationEntry[];
  readonly officialModules: readonly OfficialModule[];
  readonly packs: readonly CocrulesPack[];
}

export function createRulesCatalogs(): RulesCatalogs {
  return { weapons: structuredClone(weaponCatalog), occupations: structuredClone(occupationCatalog),
    officialModules: structuredClone(officialModules), packs: [] };
}

export function importCocrulesPack(input: unknown): CocrulesPack {
  let value: unknown = input;
  if (input instanceof Uint8Array) {
    if (input.byteLength > MAX_COCRULES_BYTES) throw new Error("Rules pack exceeds the byte limit");
    value = new TextDecoder("utf-8", { fatal: true }).decode(input);
  }
  if (typeof value === "string") {
    if (new TextEncoder().encode(value).byteLength > MAX_COCRULES_BYTES) throw new Error("Rules pack exceeds the byte limit");
    value = JSON.parse(value);
  }
  const parsed = cocrulesPackSchema.parse(value);
  // The same bound also applies to callers supplying an already decoded object.
  if (new TextEncoder().encode(JSON.stringify(parsed)).byteLength > MAX_COCRULES_BYTES) throw new Error("Rules pack exceeds the byte limit");
  return parsed;
}

/** Validate the entire candidate first; caller-owned registries are never modified. */
export function mergeCocrulesPack(input: unknown, registry: RulesCatalogs = createRulesCatalogs()): RulesCatalogs {
  const pack = importCocrulesPack(input);
  const weapons = z.array(weaponCatalogEntrySchema).parse(registry.weapons);
  const occupations = z.array(occupationEntrySchema).parse(registry.occupations);
  const modules = z.array(officialModuleSchema).parse(registry.officialModules);
  const packs = z.array(cocrulesPackSchema).parse(registry.packs);
  const reservedPacks = new Set([...weapons.map((item) => item.packId), ...occupations.map((item) => item.packId), ...packs.map((item) => item.packId)]);
  if (reservedPacks.has(pack.packId)) throw new Error(`Rules pack id collision: ${pack.packId}; versions never replace an installed pack implicitly`);
  const rejectCollisions = <T extends { id: string }>(before: readonly T[], incoming: readonly T[], kind: string) => {
    const ids = new Set<string>();
    for (const item of [...before, ...incoming]) {
      if (ids.has(item.id)) throw new Error(`${kind} id collision: ${item.id}`);
      ids.add(item.id);
    }
  };
  rejectCollisions(weapons, pack.weapons, "Weapon");
  rejectCollisions(occupations, pack.occupations, "Occupation");
  rejectCollisions(modules, pack.officialModules, "Module");
  const mergedModules = [...modules, ...pack.officialModules];
  const names = new Map<string, string>();
  for (const module of mergedModules) {
    for (const title of [module.id, module.title, module.englishTitle, ...module.aliases]) {
      const key = normalizeModuleTitle(title);
      const owner = names.get(key);
      if (owner !== undefined && owner !== module.id) throw new Error(`Module title or alias collision: ${title}`);
      names.set(key, module.id);
    }
  }
  const mergedWeapons = [...weapons, ...pack.weapons];
  const weaponIds = new Set(mergedWeapons.map((item) => item.id));
  const occupationsByWeapon = new Map<string, string[]>();
  for (const occupation of pack.occupations) {
    for (const weaponId of occupation.recommendedWeapons) {
      if (!weaponIds.has(weaponId)) throw new Error(`Unknown recommended weapon ${weaponId} in occupation ${occupation.id}`);
      const profiles = occupationsByWeapon.get(weaponId) ?? [];
      profiles.push(occupation.id);
      occupationsByWeapon.set(weaponId, profiles);
    }
  }
  const mergedOccupations = [...occupations, ...pack.occupations];
  const profileIds = new Set(mergedOccupations.map(entry => entry.id));
  const linkedWeapons = mergedWeapons.map(weapon => {
    const additional = occupationsByWeapon.get(weapon.id) ?? [];
    const recommendations = new Set([...(weapon.recommendedForOccupations ?? []), ...additional]);
    for (const id of recommendations) if (!profileIds.has(id)) throw new Error(`Unknown occupation ${id} in weapon ${weapon.id}`);
    return additional.length ? weaponCatalogEntrySchema.parse({ ...weapon, recommendedForOccupations: [...recommendations] }) : weapon;
  });
  return { weapons: linkedWeapons, occupations: mergedOccupations, officialModules: mergedModules, packs: [...packs, pack] };
}

/** Multiple imports remain atomic: no intermediate result escapes if a later pack fails. */
export function mergeCocrulesPacks(packs: readonly unknown[], registry: RulesCatalogs = createRulesCatalogs()): RulesCatalogs {
  return packs.reduce<RulesCatalogs>((result, pack) => mergeCocrulesPack(pack, result), registry);
}

export function exportCocrulesPack(pack: unknown): Uint8Array {
  const output = new TextEncoder().encode(JSON.stringify(importCocrulesPack(pack), null, 2));
  if (output.byteLength > MAX_COCRULES_BYTES) throw new Error("Exported rules pack exceeds the byte limit");
  return output;
}

export const parseCocrulesPack = importCocrulesPack;
