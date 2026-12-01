import { z } from "zod";
import { occupationCatalog } from "./occupation-catalog";
import {
  characterWeaponInstanceV1Schema, chargenEraSchema, entityIdSchema, parseDiceExpression, resolveWeaponDamageExpression,
  UNARMED_WEAPON_INSTANCE_ID, type CharacterWeaponInstanceV1,
} from "@coc-room/protocol";

export const WEAPON_PACK_ID = "coc-room.core-weapons";
export const WEAPON_CATALOG_REVISION = "1.0.0";
export const weaponCategorySchema = z.enum(["melee", "handgun", "rifle", "shotgun", "smg_heavy", "thrown_defense"]);
export const WEAPON_CATEGORIES = [
  { id: "melee", name: "近战" }, { id: "handgun", name: "手枪" }, { id: "rifle", name: "步枪" },
  { id: "shotgun", name: "霰弹枪" }, { id: "smg_heavy", name: "冲锋枪与重型" }, { id: "thrown_defense", name: "投掷与防身" },
] as const;
export type WeaponCategory = z.infer<typeof weaponCategorySchema>;
export type WeaponEra = z.infer<typeof chargenEraSchema>;
export const rulesProvenanceSchema = z.object({
  kind: z.enum(["official", "adapted"]), source: z.string().trim().min(1).max(2_000),
  url: z.string().url().max(2_000).optional(), notes: z.string().max(4_000).optional(),
}).strict();

/** Only bounded executable damage expressions, optionally followed by one DB term. */
export function isValidWeaponDamage(expression: string): boolean {
  const normalized = expression.replace(/\s/gu, "").toLowerCase();
  if (!/^(?:\d*d\d+|\d+)(?:[+-](?:\d*d\d+|\d+))*(?:\+(?:halfdb|db))?$/u.test(normalized)) return false;
  const dicePart = normalized.replace(/\+(?:halfdb|db)$/u, "");
  try {
    if (parseDiceExpression(dicePart).normalized.length > 64) return false;
    // Reserve headroom for ordinary character DB expansion at the import boundary.
    if (normalized.endsWith("db")) for (const bonus of ["-2", "-1", "0", "1", "4", "+1d4", "+1d6", "+4d6"]) {
      if (resolveWeaponDamageExpression(normalized, bonus).length > 64) return false;
    }
    return true;
  } catch { return false; }
}

export const weaponCatalogEntrySchema = z.object({
  id: entityIdSchema, packId: entityIdSchema, revision: z.string().trim().min(1).max(128),
  name: z.string().trim().min(1).max(160), category: weaponCategorySchema,
  skillKey: z.string().trim().min(1).max(160),
  damage: z.string().max(64).refine(isValidWeaponDamage, "invalid or unbounded weapon damage expression"),
  halfDb: z.boolean().optional(), range: z.string().max(160),
  attacksPerRound: z.string().trim().min(1).max(120),
  capacity: z.number().int().min(1).max(100_000).nullable(),
  malfunction: z.number().int().min(1).max(100).nullable(), era: chargenEraSchema,
  source: z.string().trim().min(1).max(2_000), provenance: rulesProvenanceSchema,
  recommendedForOccupations: z.array(entityIdSchema).max(100).optional(),
  notes: z.string().max(4_000).optional(),
}).strict().superRefine((entry, context) => {
  if (entry.halfDb === true && !/\+halfdb$/iu.test(entry.damage.replace(/\s/gu, ""))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["damage"], message: "halfDb requires an explicit +halfDB damage term" });
  }
  if (entry.halfDb === false && /\+halfdb$/iu.test(entry.damage.replace(/\s/gu, ""))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["halfDb"], message: "halfDB damage conflicts with halfDb false" });
  }
  if (snapshotNotes(entry).length > 4_000) context.addIssue({ code: z.ZodIssueCode.custom, path: ["notes"], message: "combined snapshot notes exceed the character weapon bound" });
});
export type WeaponCatalogEntry = z.infer<typeof weaponCatalogEntrySchema>;

function snapshotNotes(item: { provenance: { kind: string; notes?: string }; notes?: string }): string {
  return [item.provenance.kind === "adapted" ? "房规改编（非官方数值）" : "", item.provenance.notes, item.notes].filter(Boolean).join("\n");
}

const WEAPONS_URL = "https://cthulhuwiki.chaosium.com/equipment/weapons.html";
const COMBAT_URL = "https://cthulhuwiki.chaosium.com/rules/combat.html";
const official = (section: string, url = WEAPONS_URL) => ({ kind: "official" as const, source: `Chaosium CoC 7e Wiki · ${section}`, url });
const adapted = (notes: string) => ({ kind: "adapted" as const, source: "CoC Room 房规改编（非官方数值）", notes });
type Seed = Pick<WeaponCatalogEntry, "id" | "name" | "category" | "skillKey" | "damage" | "range" | "capacity" | "malfunction" | "era" | "provenance"> & Partial<Pick<WeaponCatalogEntry, "attacksPerRound" | "notes" | "halfDb">>;
function entry(seed: Seed): WeaponCatalogEntry {
  return weaponCatalogEntrySchema.parse({ packId: WEAPON_PACK_ID, revision: WEAPON_CATALOG_REVISION,
    attacksPerRound: "1", ...seed, source: seed.provenance.source,
    recommendedForOccupations: occupationCatalog.filter((occupation) => occupation.recommendedWeapons.includes(seed.id)).map((occupation) => occupation.id) });
}
type Provenance = z.infer<typeof rulesProvenanceSchema>;
const melee = (id: string, name: string, damage: string, provenance: Provenance = official("Hand-to-Hand Weapons"), skillKey = "fighting-brawl") => entry({ id, name, damage, provenance, skillKey, category: "melee", range: "接触", capacity: null, malfunction: null, era: "universal" });
const handgun = (id: string, name: string, damage: string, capacity: number, malfunction: number, provenance: Provenance = official("Handguns"), era: WeaponEra = "universal", range = "15 码") => entry({ id, name, damage, capacity, malfunction, provenance, era, range, skillKey: "firearms-handgun", category: "handgun", attacksPerRound: "1（最多3，连射惩罚骰）" });
const rifle = (id: string, name: string, damage: string, range: string, capacity: number, malfunction: number, provenance: Provenance = official("Rifles"), era: WeaponEra = "universal") => entry({ id, name, damage, range, capacity, malfunction, provenance, era, skillKey: "firearms-rifle-shotgun", category: "rifle" });
const shotgun = (id: string, name: string, damage: string, range: string, capacity: number, notes: string,
  provenance: Provenance = official("Shotguns"), attacksPerRound = "1 或 2") => entry({
    id, name, damage, range, capacity, notes, provenance, malfunction: 100, era: "universal",
    category: "shotgun", skillKey: "firearms-rifle-shotgun", attacksPerRound,
  });

/** Game statistics only. Checked against linked Chaosium tables on 2026-12-01.
 * Chinese names are display translations; adapted entries do not claim official statistics.
 * Range bands and automatic fire remain Keeper adjudications, not extra automatic attacks.
 */
export const weaponCatalog: readonly WeaponCatalogEntry[] = [
  melee("weapon-unarmed", "徒手格斗", "1D3+DB", official("Weapons and Damage", COMBAT_URL)),
  melee("small-knife", "小刀", "1D4+DB"),
  melee("crowbar", "撬棍", "1D6+DB", adapted("以小型棍棒作为撬棍的游戏模板，需KP认可。")),
  melee("baton", "警棍", "1D6+DB"),
  melee("baseball-bat", "棒球棍", "1D8+DB"),
  melee("brass-knuckles", "指虎", "1D3+1+DB"),
  melee("hand-axe", "手斧", "1D6+1+DB", official("Hand-to-Hand Weapons"), "fighting-axe"),
  melee("sword", "长剑", "1D8+1+DB", adapted("自定义长剑模板；数值与型号由KP确认。"), "fighting-sword"),
  melee("spear", "长矛", "1D8+1", official("Hand-to-Hand Weapons"), "fighting-spear"),
  handgun("handgun-22", ".22 自动手枪", "1D6", 6, 100, official("Handguns"), "universal", "10 码"),
  handgun("revolver-22", ".22 左轮手枪", "1D6", 6, 100, adapted("基于轻型手枪的房规模板，不声称为公开武器表原条目。"), "universal", "10 码"),
  handgun("handgun-32", ".32 自动手枪", "1D8", 8, 99),
  handgun("revolver-32", ".32 左轮手枪", "1D8", 6, 100),
  handgun("handgun-38", ".38 自动手枪", "1D10", 8, 99, adapted(".38 自动手枪的通用房规模板；不将不同口径型号视为同一官方条目。")),
  handgun("revolver-38", ".38 左轮手枪", "1D10", 6, 100, adapted("通用中型左轮房规模板。")),
  handgun("handgun-45", ".45 自动手枪", "1D10+2", 7, 100),
  handgun("revolver-45", ".45 左轮手枪", "1D10+2", 6, 100),
  handgun("revolver-357", ".357 马格南左轮", "1D8+1D4", 6, 100, adapted("现代大威力左轮的房规抽象；公开1920s表未列此条。"), "modern"),
  handgun("handgun-9mm", "9mm 自动手枪", "1D10", 15, 99, adapted("现代9mm通用模板；容量按本模板固定，非全部9mm枪械的属性。"), "modern"),
  rifle("bolt-action-rifle", ".22 栓动步枪", "1D6+1", "30 码", 6, 99),
  rifle("lever-action-rifle", ".30 杠杆卡宾枪", "2D6", "50 码", 6, 98),
  rifle("hunting-rifle", "现代狩猎步枪", "2D6+4", "110 码", 5, 100, adapted("基于.30-06步枪的现代狩猎游戏模板；不是具体型号。"), "modern"),
  rifle("rifle-303", ".303 李恩菲尔德步枪", "2D6+4", "110 码", 10, 100),
  rifle("rifle-30-06", ".30-06 栓动步枪", "2D6+4", "110 码", 5, 100),
  rifle("rifle-30-30", ".30-30 杠杆步枪", "2D6", "50 码", 6, 98, adapted("以公开.30杠杆卡宾枪作为.30-30的房规模板。")),
  shotgun("shotgun-12-double", "12号双管霰弹枪", "4D6", "10 / 20 / 50 码", 2, "当前伤害为近距档。距离三档伤害依次4D6 / 2D6 / 1D6，由KP选择。"),
  shotgun("shotgun-12-pump", "12号泵动霰弹枪", "4D6", "10 / 20 / 50 码", 5, "近中远伤害4D6 / 2D6 / 1D6；每次攻击默认1发。", adapted("泵动型房规模板；公开表的半自动型号不作为本条型号依据。"), "1"),
  shotgun("shotgun-20", "20号双管霰弹枪", "2D6", "10 / 20 / 50 码", 2, "当前为近距档。三档伤害2D6 / 1D6 / 1D3，由KP选择。"),
  shotgun("sawed-off-shotgun", "锯短双管霰弹枪", "4D6", "5 / 10 码", 2, "当前为近距档；较远档1D6。仅为游戏条目。"),
  entry({ id: "thompson", name: "汤姆逊冲锋枪", category: "smg_heavy", skillKey: "firearms-submachine-gun", damage: "1D10+2", range: "20 码", attacksPerRound: "1或全自动（KP裁定）", capacity: 20, malfunction: 96, era: "1920s", provenance: official("Submachine Guns"), notes: "古典时代模板采用20发弹匣；其他容量需另建快照。" }),
  entry({ id: "mp5", name: "MP5 冲锋枪", category: "smg_heavy", skillKey: "firearms-submachine-gun", damage: "1D10", range: "30 码", attacksPerRound: "1或全自动（KP裁定）", capacity: 30, malfunction: 97, era: "modern", provenance: adapted("现代冲锋枪房规模板；公开1920s武器表未列此条。") }),
  entry({ id: "pepper-spray", name: "防狼喷雾", category: "thrown_defense", skillKey: "throw", damage: "1D3", range: "接近", capacity: 5, malfunction: null, era: "modern", provenance: adapted("使用投掷技能与1D3伤害作为可授权的防身房规抽象；官方特殊效果未自动实现。"), notes: "房规：以投掷技能表达瞄准使用，绑定稳定技能ID；失能、持续时间和免疫由KP另行裁定。" }),
  entry({ id: "stun-gun", name: "接触式电击器", category: "thrown_defense", skillKey: "fighting-brawl", damage: "1D3", range: "接触", capacity: null, malfunction: null, era: "modern", provenance: adapted("电击器房规伤害抽象；不自动结算昏迷或失能。"), notes: "特殊效果由KP裁定。" }),
  entry({ id: "thrown-rock", name: "投掷石块", category: "thrown_defense", skillKey: "throw", damage: "1D4+halfDB", halfDb: true, range: "STR/5 码", capacity: null, malfunction: null, era: "universal", provenance: official("Hand-to-Hand Weapons") }),
  entry({ id: "incendiary-bottle", name: "燃烧瓶（游戏道具）", category: "thrown_defense", skillKey: "throw", damage: "2D6", range: "投掷范围由KP裁定", capacity: 1, malfunction: null, era: "universal", provenance: adapted("一次性火焰道具的房规抽象；不包含制造、使用或现实性能说明。"), notes: "本式仅结算一次伤害；持续燃烧与环境影响由KP裁定。" }),
  entry({ id: "flare-gun", name: "信号枪", category: "thrown_defense", skillKey: "firearms-handgun", damage: "1D6", range: "10 码（房规）", capacity: 1, malfunction: 100, era: "universal", provenance: adapted("信号枪作为游戏道具的房规模板；火焰附加效果另由KP裁定。") }),
];
export const WEAPON_CATALOG = weaponCatalog;

export function createWeaponInstanceFromCatalog(entryOrId: WeaponCatalogEntry | string, linkedSkillId?: string): CharacterWeaponInstanceV1 {
  const found = typeof entryOrId === "string" ? weaponCatalog.find((item) => item.id === (entryOrId === "unarmed" ? UNARMED_WEAPON_INSTANCE_ID : entryOrId)) : entryOrId;
  if (!found) throw new Error(`Unknown weapon catalog entry: ${entryOrId}`);
  const item = weaponCatalogEntrySchema.parse(found);
  return characterWeaponInstanceV1Schema.parse({
    instanceId: item.id === UNARMED_WEAPON_INSTANCE_ID && item.packId === WEAPON_PACK_ID ? UNARMED_WEAPON_INSTANCE_ID : `weapon-${crypto.randomUUID()}`,
    ref: { packId: item.packId, entryId: item.id, revision: item.revision },
    snapshot: { name: item.name, category: item.category, skillKey: item.skillKey,
      ...(linkedSkillId === undefined ? {} : { skillId: linkedSkillId }), damage: item.damage,
      ...(item.halfDb === undefined ? {} : { halfDb: item.halfDb }), range: item.range,
      attacksPerRound: item.attacksPerRound, capacity: item.capacity, ammo: item.capacity,
      malfunction: item.malfunction, era: item.era, source: item.source,
      notes: snapshotNotes(item) },
  });
}

/** Idempotently retain one canonical unarmed instance, preserving its linked skill. */
export function ensureUnarmedWeapon(weapons: readonly CharacterWeaponInstanceV1[] = []): CharacterWeaponInstanceV1[] {
  const isUnarmed = (weapon: CharacterWeaponInstanceV1) => weapon.instanceId === UNARMED_WEAPON_INSTANCE_ID
    || (weapon.ref?.packId === WEAPON_PACK_ID && [UNARMED_WEAPON_INSTANCE_ID, "unarmed"].includes(weapon.ref.entryId));
  const existing = weapons.find(isUnarmed);
  const canonical = createWeaponInstanceFromCatalog(UNARMED_WEAPON_INSTANCE_ID, existing?.snapshot.skillId);
  const remaining = weapons.filter((weapon) => !isUnarmed(weapon)).map((weapon) => characterWeaponInstanceV1Schema.parse(weapon));
  if (new Set(remaining.map((weapon) => weapon.instanceId)).size !== remaining.length) throw new Error("Duplicate weapon instance ids");
  return [canonical, ...remaining];
}

export interface WeaponFilters { category?: WeaponCategory | "all"; era?: WeaponEra | "all"; query?: string; search?: string; occupationProfileId?: string }
export function filterWeapons(filters?: WeaponFilters): WeaponCatalogEntry[];
export function filterWeapons(catalog: readonly WeaponCatalogEntry[], filters?: WeaponFilters): WeaponCatalogEntry[];
export function filterWeapons(catalogOrFilters: readonly WeaponCatalogEntry[] | WeaponFilters = weaponCatalog, filters: WeaponFilters = {}): WeaponCatalogEntry[] {
  const catalog = Array.isArray(catalogOrFilters) ? catalogOrFilters as readonly WeaponCatalogEntry[] : weaponCatalog;
  const selected = Array.isArray(catalogOrFilters) ? filters : catalogOrFilters as WeaponFilters;
  const query = (selected.query ?? selected.search ?? "").trim().toLocaleLowerCase();
  return catalog.filter((weapon) => (!selected.category || selected.category === "all" || weapon.category === selected.category)
    && (!selected.era || selected.era === "all" || weapon.era === "universal" || weapon.era === selected.era)
    && (!selected.occupationProfileId || weapon.recommendedForOccupations?.includes(selected.occupationProfileId))
    && (!query || `${weapon.id} ${weapon.name} ${weapon.skillKey} ${weapon.source}`.toLocaleLowerCase().includes(query)));
}
