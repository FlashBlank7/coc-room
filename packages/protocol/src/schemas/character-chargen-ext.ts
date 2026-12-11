import { z } from "zod";

import { type Coc7Character } from "./character.js";
import { entityIdSchema, isoDateTimeSchema } from "./common.js";

export const CHARGEN_EXTENSION_NAMESPACE = "coc-room.chargen";
export const UNARMED_WEAPON_INSTANCE_ID = "weapon-unarmed";

export const characteristicKeySchema = z.enum(["str", "con", "siz", "dex", "app", "int", "pow", "edu", "luck"]);
export type CharacteristicKey = z.infer<typeof characteristicKeySchema>;
export const chargenMethodSchema = z.enum(["guided", "classic_dice", "quick_fire", "manual", "ai", "template"]);
export const chargenEraSchema = z.enum(["1920s", "modern", "universal"]);
const scoreSchema = z.number().int().min(0).max(100);
const partialCharacteristicsSchema = z.object({
  str: scoreSchema.optional(), con: scoreSchema.optional(), siz: scoreSchema.optional(),
  dex: scoreSchema.optional(), app: scoreSchema.optional(), int: scoreSchema.optional(),
  pow: scoreSchema.optional(), edu: scoreSchema.optional(), luck: scoreSchema.optional(),
}).strict();

export const characterWeaponSnapshotV1Schema = z.object({
  name: z.string().min(1).max(160),
  category: z.string().min(1).max(120),
  skillKey: z.string().min(1).max(160),
  skillId: entityIdSchema.optional(),
  damage: z.string().min(1).max(160),
  halfDb: z.boolean().optional(),
  range: z.string().max(160),
  attacksPerRound: z.string().min(1).max(120),
  capacity: z.number().int().nonnegative().max(100_000).nullable(),
  ammo: z.number().int().nonnegative().max(100_000).nullable(),
  malfunction: z.number().int().min(1).max(100).nullable(),
  era: chargenEraSchema,
  source: z.string().max(2_000).optional(),
  notes: z.string().max(4_000).optional(),
}).strict().superRefine((weapon, context) => {
  if (weapon.capacity === null ? weapon.ammo !== null : weapon.ammo === null || weapon.ammo > weapon.capacity) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["ammo"], message: "ammo must be null for unlimited weapons, or between zero and capacity" });
  }
});
export type CharacterWeaponSnapshotV1 = z.infer<typeof characterWeaponSnapshotV1Schema>;

export const characterWeaponInstanceV1Schema = z.object({
  instanceId: entityIdSchema,
  ref: z.object({ packId: entityIdSchema, entryId: entityIdSchema, revision: z.string().min(1).max(128) }).strict().optional(),
  snapshot: characterWeaponSnapshotV1Schema,
}).strict();
export type CharacterWeaponInstanceV1 = z.infer<typeof characterWeaponInstanceV1Schema>;

export function hasUniqueWeaponInstances(weapons: readonly CharacterWeaponInstanceV1[]): boolean {
  return new Set(weapons.map((weapon) => weapon.instanceId)).size === weapons.length;
}

export const characterTitleV1Schema = z.object({
  id: entityIdSchema,
  label: z.string().min(1).max(160),
  sourceTitle: z.string().max(240),
  sourceTier: z.enum(["official", "module", "custom"]),
  grantKind: z.enum(["template", "settlement", "custom"]),
  equipped: z.boolean(),
  moduleId: entityIdSchema.optional(),
  moduleRevision: z.number().int().positive().optional(),
  settlementId: entityIdSchema.optional(),
  earnedAt: isoDateTimeSchema.optional(),
}).strict();
export type CharacterTitleV1 = z.infer<typeof characterTitleV1Schema>;

export function hasAtMostOneEquippedTitle(titles: readonly CharacterTitleV1[]): boolean {
  return titles.filter((title) => title.equipped).length <= 1;
}

export const characteristicRollRecordV1Schema = z.object({
  attemptId: entityIdSchema,
  characteristic: characteristicKeySchema,
  formula: z.string().min(1).max(160),
  dice: z.array(z.number().int().min(1).max(100)).max(100),
  total: z.number().int().min(0).max(10_000),
  source: z.enum(["local", "table_witnessed", "manual"]),
  roomDiceEventId: entityIdSchema.optional(),
  rolledAt: isoDateTimeSchema,
  rerollIndex: z.number().int().nonnegative().optional(),
  swappedWith: characteristicKeySchema.optional(),
}).strict();
export type CharacteristicRollRecordV1 = z.infer<typeof characteristicRollRecordV1Schema>;

export const ageAdjustmentV1Schema = z.object({
  baseAge: z.number().int().min(15).max(120),
  appliedAge: z.number().int().min(15).max(120),
  eduChecks: z.array(z.object({ d100: z.number().int().min(1).max(100), improved: z.boolean(), gain: z.number().int().min(0).max(100) }).strict()).max(10),
  deductions: z.object({ STR: scoreSchema.optional(), CON: scoreSchema.optional(), SIZ: scoreSchema.optional(), DEX: scoreSchema.optional(), APP: scoreSchema.optional() }).strict(),
  luckReroll: z.object({ first: scoreSchema, second: scoreSchema, chosen: scoreSchema }).strict().superRefine((roll, context) => {
    if (roll.chosen !== Math.max(roll.first, roll.second)) context.addIssue({ code: z.ZodIssueCode.custom, path: ["chosen"], message: "luck reroll must retain the higher value" });
  }).optional(),
}).strict();
export type AgeAdjustmentV1 = z.infer<typeof ageAdjustmentV1Schema>;

export const skillSuccessDegreeSchema = z.enum(["regular", "hard", "extreme", "critical"]);
export type SkillSuccessDegree = z.infer<typeof skillSuccessDegreeSchema>;
export const SKILL_SUCCESS_DEGREE_RANK: Readonly<Record<SkillSuccessDegree, number>> = { regular: 1, hard: 2, extreme: 3, critical: 4 };
export const sessionSkillSuccessV1Schema = z.object({
  skillId: entityIdSchema, skillName: z.string().min(1).max(160), highestDegree: skillSuccessDegreeSchema,
  sessionId: entityIdSchema, eventId: entityIdSchema, recordedAt: isoDateTimeSchema,
}).strict();
export type SessionSkillSuccessV1 = z.infer<typeof sessionSkillSuccessV1Schema>;

export function sessionSkillSuccessKey(sessionId: string, skillId: string): string {
  return JSON.stringify([sessionId, skillId]);
}

export const settlementCausalOpV1Schema = z.object({
  opId: entityIdSchema,
  kind: z.enum(["skill_growth", "mastery_san_reward", "san_reward", "san_delta", "san_set", "skill_set"]),
  dependsOnOpId: entityIdSchema.optional(),
  skillId: entityIdSchema.optional(),
  beforeValue: scoreSchema.optional(),
  delta: z.number().int().safe().optional(),
  setValue: scoreSchema.optional(),
  roll: z.number().int().min(0).max(10_000).optional(),
  maxCap: z.number().int().min(0).max(100).optional(),
  reverted: z.boolean().optional(),
}).strict().superRefine((operation, context) => {
  const skillOperation = operation.kind === "skill_growth" || operation.kind === "skill_set";
  if (skillOperation && !operation.skillId) context.addIssue({ code: z.ZodIssueCode.custom, path: ["skillId"], message: "skill operations require a skill id" });
  const isSet = operation.kind === "san_set" || operation.kind === "skill_set";
  if (isSet ? operation.setValue === undefined : operation.delta === undefined) context.addIssue({ code: z.ZodIssueCode.custom, path: [isSet ? "setValue" : "delta"], message: "operation requires its causal value" });
});
export type SettlementCausalOpV1 = z.infer<typeof settlementCausalOpV1Schema>;

export const settlementRecordV1Schema = z.object({
  id: entityIdSchema,
  sessionId: entityIdSchema,
  settledAt: isoDateTimeSchema,
  moduleId: entityIdSchema.optional(),
  moduleTitle: z.string().max(240).optional(),
  moduleRevision: z.number().int().positive().optional(),
  baseline: z.object({ sanity: scoreSchema, skills: z.record(z.string(), scoreSchema) }).strict(),
  operations: z.array(settlementCausalOpV1Schema).max(2_000),
}).strict().superRefine((record, context) => {
  const seen = new Set<string>();
  record.operations.forEach((operation, index) => {
    if (seen.has(operation.opId)) context.addIssue({ code: z.ZodIssueCode.custom, path: ["operations", index, "opId"], message: "duplicate causal operation id" });
    if (operation.dependsOnOpId && !seen.has(operation.dependsOnOpId)) context.addIssue({ code: z.ZodIssueCode.custom, path: ["operations", index, "dependsOnOpId"], message: "causal dependency must precede the operation" });
    seen.add(operation.opId);
  });
});
export type SettlementRecordV1 = z.infer<typeof settlementRecordV1Schema>;

export const characterRetirementV1Schema = z.object({
  kind: z.enum(["deceased", "permanently_insane", "retired"]),
  retiredAt: isoDateTimeSchema,
  sessionId: entityIdSchema.optional(),
  moduleTitle: z.string().max(240).optional(),
  epitaph: z.string().max(4_000).optional(),
  finalHp: z.number().int().min(0).max(99).optional(),
  finalSanity: scoreSchema.optional(),
}).strict();
export type CharacterRetirementV1 = z.infer<typeof characterRetirementV1Schema>;

export const cocRoomChargenExtensionV1Schema = z.object({
  version: z.literal(1),
  identity: z.object({ gender: z.string().max(160).optional(), concept: z.string().max(4_000).optional() }).strict().optional(),
  occupationRef: z.object({
    packId: entityIdSchema, profileId: entityIdSchema, revision: z.string().min(1).max(128).optional(), era: chargenEraSchema.optional(),
    source: z.string().max(2_000).optional(), formulaInputs: z.array(z.string().min(1).max(160)).max(40).optional(),
  }).strict().optional(),
  weapons: z.array(characterWeaponInstanceV1Schema).max(500).optional(),
  titles: z.array(characterTitleV1Schema).max(500).optional(),
  baseCharacteristics: partialCharacteristicsSchema.optional(),
  characteristicMethod: chargenMethodSchema.optional(),
  characteristicRolls: z.array(characteristicRollRecordV1Schema).max(2_000).optional(),
  ageAdjustment: ageAdjustmentV1Schema.optional(),
  applicableRuleSuggestions: z.array(z.object({
    ruleId: z.string().min(1).max(160), basisHash: z.string().min(1).max(256),
    decision: z.enum(["pending", "applied", "dismissed"]), decidedAt: isoDateTimeSchema.optional(),
  }).strict()).max(500).optional(),
  sessionSkillSuccesses: z.record(z.string(), sessionSkillSuccessV1Schema).optional(),
  settlementHistory: z.array(settlementRecordV1Schema).max(500).optional(),
  retirement: characterRetirementV1Schema.optional(),
  sourceCardRef: z.object({ libraryCardId: entityIdSchema, preSessionSnapshotId: entityIdSchema.optional() }).strict().optional(),
}).strict().superRefine((extension, context) => {
  if (extension.weapons && !hasUniqueWeaponInstances(extension.weapons)) context.addIssue({ code: z.ZodIssueCode.custom, path: ["weapons"], message: "weapon instances, including unarmed, must have unique ids" });
  if (extension.titles && !hasAtMostOneEquippedTitle(extension.titles)) context.addIssue({ code: z.ZodIssueCode.custom, path: ["titles"], message: "at most one title may be equipped" });
  if (extension.titles && new Set(extension.titles.map((title) => title.id)).size !== extension.titles.length) context.addIssue({ code: z.ZodIssueCode.custom, path: ["titles"], message: "title ids must be unique" });
  const seenSkills = new Set<string>();
  for (const [key, record] of Object.entries(extension.sessionSkillSuccesses ?? {})) {
    const pair = sessionSkillSuccessKey(record.sessionId, record.skillId);
    if (seenSkills.has(pair) || (key.startsWith('["') && key !== pair)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["sessionSkillSuccesses", key], message: "one matching record per session and skill is required" });
    }
    seenSkills.add(pair);
  }
});
export type CocRoomChargenExtensionV1 = z.infer<typeof cocRoomChargenExtensionV1Schema>;
export type RetiredPC = Coc7Character & { extensions: Coc7Character["extensions"] & { "coc-room.chargen": CocRoomChargenExtensionV1 & { retirement: CharacterRetirementV1 } } };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate known v1 fields while leaving the stored object and all future keys untouched. */
function parseKnownFields<T>(schema: z.ZodType<T>, input: unknown): z.SafeParseReturnType<unknown, T> {
  const initial = schema.safeParse(input);
  if (initial.success || !initial.error.issues.some(issue => issue.code === z.ZodIssueCode.unrecognized_keys)) return initial;
  const candidate: unknown = structuredClone(input);
  for (const issue of initial.error.issues) {
    if (issue.code !== z.ZodIssueCode.unrecognized_keys) continue;
    let parent: unknown = candidate;
    for (const part of issue.path) parent = isObject(parent) || Array.isArray(parent) ? Reflect.get(parent, part) : undefined;
    if (isObject(parent)) for (const key of issue.keys) delete parent[key];
  }
  return schema.safeParse(candidate);
}

/** Missing namespaces are valid legacy cards; invalid or future namespaces are opaque. */
export function readChargenExtension(character: Pick<Coc7Character, "extensions">): CocRoomChargenExtensionV1 | undefined {
  const value = character.extensions[CHARGEN_EXTENSION_NAMESPACE];
  if (value === undefined) return { version: 1 };
  if (!isObject(value) || value.version !== 1) return undefined;
  const parsed = parseKnownFields(cocRoomChargenExtensionV1Schema, value);
  return parsed.success ? parsed.data : undefined;
}

function itemIdentity(value: unknown): string | undefined {
  if (!isObject(value)) return undefined;
  for (const field of ["instanceId", "id", "opId", "attemptId", "ruleId"]) if (typeof value[field] === "string") return `${field}:${value[field]}`;
  return undefined;
}

function preserveUnknown(raw: unknown, previous: unknown, next: unknown): unknown {
  if (Array.isArray(next)) {
    const oldArray = Array.isArray(previous) ? previous : [];
    const rawArray = Array.isArray(raw) ? raw : [];
    return next.map((value, index) => {
      const identity = itemIdentity(value);
      const oldIndex = identity === undefined ? index : oldArray.findIndex((item) => itemIdentity(item) === identity);
      return preserveUnknown(rawArray[oldIndex], oldArray[oldIndex], value);
    });
  }
  if (!isObject(next)) return structuredClone(next);
  const output: Record<string, unknown> = isObject(raw) ? structuredClone(raw) : {};
  const oldObject = isObject(previous) ? previous : {};
  for (const key of Object.keys(oldObject)) if (!(key in next)) delete output[key];
  for (const [key, value] of Object.entries(next)) output[key] = preserveUnknown(output[key], oldObject[key], value);
  return output;
}

/** Compatibility for attribute editors that replace raw scores and reset all age data. */
function retainIndependentAgeRolls(
  character: Pick<Coc7Character, "extensions">,
  previous: CocRoomChargenExtensionV1,
  candidate: CocRoomChargenExtensionV1,
): CocRoomChargenExtensionV1 {
  const old = previous.ageAdjustment, before = previous.baseCharacteristics, after = candidate.baseCharacteristics;
  const scores: unknown = Reflect.get(character, "characteristics");
  const keys = characteristicKeySchema.options;
  // Only the historical raw-score replacement idiom gets this compatibility fix.
  // Omitting ageAdjustment or deleting it without a raw-score edit remains explicit deletion.
  if (!old || !before || !after || !isObject(scores) || !Object.hasOwn(candidate, "ageAdjustment")
    || candidate.ageAdjustment !== undefined || !["classic_dice", "quick_fire", "manual"].includes(candidate.characteristicMethod ?? "")
    || !keys.every(key => before[key] !== undefined && after[key] !== undefined && after[key] === scores[key])
    || !keys.some(key => before[key] !== after[key])) return candidate;
  const deductions = { ...old.deductions };
  for (const key of Object.keys(deductions) as Array<keyof AgeAdjustmentV1["deductions"]>) {
    if (deductions[key]! > after[key.toLowerCase() as CharacteristicKey]!) delete deductions[key];
  }
  const ageAdjustment: AgeAdjustmentV1 = { ...old, deductions,
    eduChecks: before.edu === after.edu ? old.eduChecks : [],
  };
  if (before.luck !== after.luck) delete ageAdjustment.luckReroll;
  return { ...candidate, ageAdjustment };
}

/** The updater edits known v1 data only. Future versions are returned verbatim; malformed v1 throws. */
export function writeChargenExtension<T extends Pick<Coc7Character, "extensions">>(
  character: T,
  updater: (extension: CocRoomChargenExtensionV1) => CocRoomChargenExtensionV1,
): Omit<T, "extensions"> & Pick<Coc7Character, "extensions"> {
  const raw = character.extensions[CHARGEN_EXTENSION_NAMESPACE];
  if (isObject(raw) && typeof raw.version === "number" && raw.version > 1) return character;
  const previous = readChargenExtension(character);
  if (!previous) throw new Error("Cannot update an invalid coc-room.chargen v1 extension");
  const candidate = updater(structuredClone(previous));
  const next = cocRoomChargenExtensionV1Schema.parse(retainIndependentAgeRolls(character, previous, candidate));
  return { ...character, extensions: { ...character.extensions, [CHARGEN_EXTENSION_NAMESPACE]: preserveUnknown(raw, previous, next) } };
}

export function isRetiredCharacter(character: Pick<Coc7Character, "extensions">): boolean {
  // Do not let unrelated malformed v1 fields hide an otherwise valid retirement marker.
  const raw = character.extensions[CHARGEN_EXTENSION_NAMESPACE];
  return isObject(raw) && raw.version === 1 && parseKnownFields(characterRetirementV1Schema, raw.retirement).success;
}

export const publicChargenWeaponSnapshotV1Schema = characterWeaponSnapshotV1Schema.innerType()
  .omit({ source: true, notes: true })
  .superRefine((weapon, context) => {
    if (weapon.capacity === null ? weapon.ammo !== null : weapon.ammo === null || weapon.ammo > weapon.capacity) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["ammo"], message: "invalid public weapon ammunition" });
    }
  });
export const publicChargenWeaponV1Schema = z.object({
  instanceId: entityIdSchema,
  snapshot: publicChargenWeaponSnapshotV1Schema,
}).strict();

export const PUBLIC_CHARGEN_STEP_LABELS = [
  "构想或选模板", "属性设定", "年龄调整", "选择职业", "分配技能", "随身武器", "背景与心爱之物", "完成车卡", "车卡中", "选择车卡方式", "AI 自动 / 补全车卡",
] as const;

/** Dice metadata has no free text supplied by a character draft. */
export const publicChargenRollV1Schema = characteristicRollRecordV1Schema.extend({
  formula: z.enum(["3D6×5", "(2D6+6)×5"]),
  dice: z.array(z.number().int().min(1).max(6)).min(2).max(3),
  source: z.enum(["local", "table_witnessed"]),
}).superRefine((roll, context) => {
  const twoDice = roll.characteristic === "siz" || roll.characteristic === "int" || roll.characteristic === "edu";
  const expectedFormula = twoDice ? "(2D6+6)×5" : "3D6×5";
  const expectedTotal = (roll.dice.reduce((sum, die) => sum + die, 0) + (twoDice ? 6 : 0)) * 5;
  if (roll.dice.length !== (twoDice ? 2 : 3) || roll.formula !== expectedFormula || roll.total !== expectedTotal) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["total"], message: "characteristic roll must match its d6 results" });
  }
  if (roll.source === "table_witnessed" && !roll.roomDiceEventId) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["roomDiceEventId"], message: "witnessed rolls require an authoritative event id" });
  }
});

/** Strict dice-only wire contract, separate from the extensible persistent character model. */
const publicStepLabel = z.enum(PUBLIC_CHARGEN_STEP_LABELS);
export const publicChargenPreviewDtoSchema = z.object({
  seatId: entityIdSchema,
  draftId: entityIdSchema,
  displayName: z.string().max(160).optional(),
  seq: z.number().int().nonnegative(),
  mode: chargenMethodSchema,
  stepIndex: z.number().int().min(0).max(100),
  stepLabel: publicStepLabel,
  rollSetNumber: z.number().int().positive().default(1),
  characteristics: partialCharacteristicsSchema.optional(),
  recentRoll: publicChargenRollV1Schema.optional(),
}).strict();
export type PublicChargenPreviewWireDto = z.infer<typeof publicChargenPreviewDtoSchema>;

/** Legacy UI input/read compatibility only. None of the deprecated fields can cross the wire. */
export type PublicChargenPreviewDto = Omit<PublicChargenPreviewWireDto, "stepLabel" | "recentRoll"> & {
  stepLabel: string;
  recentRoll?: CharacteristicRollRecordV1;
  name?: string;
  occupation?: string;
  age?: number;
  weapons?: z.infer<typeof publicChargenWeaponV1Schema>[];
  publicBackstory?: string;
};

function pickPublicFields(input: unknown, fields: readonly string[]): unknown {
  if (!isObject(input)) return input;
  const output: Record<string, unknown> = {};
  for (const key of fields) {
    const property = Object.getOwnPropertyDescriptor(input, key);
    if (property && "value" in property) output[key] = property.value;
  }
  return output;
}

/** Positive selection never traverses removed fields, including private or non-cloneable UI state. */
export function sanitizePublicChargenPreview(input: unknown): PublicChargenPreviewWireDto {
  const selected = pickPublicFields(input, ["seatId", "draftId", "displayName", "seq", "mode", "stepIndex", "stepLabel", "rollSetNumber", "characteristics", "recentRoll"]);
  if (!isObject(selected)) return publicChargenPreviewDtoSchema.parse(selected);
  const label = publicStepLabel.safeParse(selected.stepLabel);
  selected.stepLabel = label.success ? label.data
    : typeof selected.stepIndex === "number" && selected.stepIndex < 8 ? PUBLIC_CHARGEN_STEP_LABELS[selected.stepIndex] : "车卡中";
  if (selected.characteristics !== undefined) selected.characteristics = pickPublicFields(selected.characteristics, characteristicKeySchema.options);
  if (selected.recentRoll !== undefined) {
    const roll = pickPublicFields(selected.recentRoll, ["attemptId", "characteristic", "dice", "total", "source", "roomDiceEventId", "rolledAt", "rerollIndex", "swappedWith"]);
    if (isObject(roll) && roll.source === "manual") delete selected.recentRoll;
    else {
      if (isObject(roll)) roll.formula = roll.characteristic === "siz" || roll.characteristic === "int" || roll.characteristic === "edu" ? "(2D6+6)×5" : "3D6×5";
      selected.recentRoll = roll;
    }
  }
  return publicChargenPreviewDtoSchema.parse(selected);
}

/** Kept as an alias for existing callers; always returns the strict wire DTO. */
export function createPublicChargenPreviewDto(input: unknown): PublicChargenPreviewWireDto {
  return sanitizePublicChargenPreview(input);
}
