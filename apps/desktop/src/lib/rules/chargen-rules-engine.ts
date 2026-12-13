import { z } from "zod";
import {
  CHARGEN_EXTENSION_NAMESPACE,
  ageAdjustmentV1Schema,
  characteristicRollRecordV1Schema,
  coc7CharacterSchema,
  coc7CharacteristicsSchema,
  cocRoomChargenExtensionV1Schema,
  characterTitleV1Schema,
  characterWeaponInstanceV1Schema,
  readChargenExtension,
  rollDice,
  writeChargenExtension,
  type AgeAdjustmentV1,
  type CharacteristicKey,
  type CharacteristicRollRecordV1,
  type Coc7Character,
  type Coc7Characteristics,
  type RandomIntSource,
} from "@coc-room/protocol";
import { deriveCoc7Stats } from "../character-derivation";
import { updateLinkedSkillBases } from "../character-skill-allocation";
import { ensureUnarmedWeapon } from "./weapon-catalog";

export { allocateRecommendedSkills } from "../character-skill-allocation";

export const CHARACTERISTIC_DIFF_LABELS: Record<CharacteristicKey, string> = {
  str: "力量", con: "体质", siz: "体型", dex: "敏捷", app: "外貌", int: "智力", pow: "意志", edu: "教育", luck: "幸运",
};
export const DERIVED_DIFF_LABELS: Record<keyof Coc7Character["derived"], string> = {
  hitPoints: "当前生命", maxHitPoints: "生命上限", magicPoints: "当前魔法", maxMagicPoints: "魔法上限",
  sanity: "当前理智", maxSanity: "理智上限", movementRate: "移动力", build: "体格", damageBonus: "伤害加值",
};

export function isBrawlingSkill(skill: Coc7Character["skills"][number]): boolean {
  const label = skill.specialization ? `${skill.name}（${skill.specialization}）` : skill.name;
  const normalized = label.normalize("NFKC").replace(/\s+/gu, "");
  return skill.id === "fighting-brawl" || /^(斗殴|格斗\(斗殴\)|brawl(?:ing)?|fighting\(brawl\))$/iu.test(normalized);
}

export function findBrawlingSkill(skills: Coc7Character["skills"], preferredId?: string) {
  const brawling = skills.filter(isBrawlingSkill);
  return brawling.find(skill => skill.id === preferredId) ?? brawling.find(skill => skill.id === "fighting-brawl") ?? brawling[0];
}

export const CORE_CHARACTERISTIC_KEYS = ["str", "con", "siz", "dex", "app", "int", "pow", "edu"] as const;
export const QUICK_FIRE_ARRAY = [80, 70, 60, 60, 50, 50, 50, 40] as const;
export type QuickFireAssignment = Partial<Record<(typeof CORE_CHARACTERISTIC_KEYS)[number], number>>;

export interface CharacteristicRollOptions {
  rng?: RandomIntSource;
  source?: CharacteristicRollRecordV1["source"];
  roomDiceEventId?: string;
  attemptId?: string;
  rolledAt?: string;
  rerollIndex?: number;
}

/** A local roll cannot claim room witnessing without an authoritative event reference. */
export function rollClassicCharacteristic(key: CharacteristicKey, options: CharacteristicRollOptions = {}): CharacteristicRollRecordV1 {
  if (options.source === "manual") throw new Error("Use recordManualCharacteristic for manual values");
  if (options.source === "table_witnessed") throw new Error("Use recordWitnessedCharacteristic with the authoritative room result");
  const expression = ["siz", "int", "edu"].includes(key) ? "2d6+6" : "3d6";
  const result = rollDice(expression, { rng: options.rng });
  if (result.kind !== "standard") throw new Error("Characteristic roll must use standard dice");
  return characteristicRollRecordV1Schema.parse({
    attemptId: options.attemptId ?? crypto.randomUUID(), characteristic: key,
    formula: expression === "3d6" ? "3D6×5" : "(2D6+6)×5", dice: result.rolls,
    total: result.total * 5, source: "local", rolledAt: options.rolledAt ?? new Date().toISOString(),
    ...(options.rerollIndex === undefined ? {} : { rerollIndex: options.rerollIndex }),
  });
}

/** The caller must supply the settled room dice, never just a source label. */
export function recordWitnessedCharacteristic(key: CharacteristicKey, dice: readonly number[], options: Omit<CharacteristicRollOptions, "rng" | "source"> & { roomDiceEventId: string }): CharacteristicRollRecordV1 {
  const twoDice = ["siz", "int", "edu"].includes(key);
  if (dice.length !== (twoDice ? 2 : 3) || dice.some(die => !Number.isInteger(die) || die < 1 || die > 6)) throw new Error("Invalid characteristic d6 results");
  return characteristicRollRecordV1Schema.parse({ attemptId: options.attemptId ?? crypto.randomUUID(), characteristic: key,
    formula: twoDice ? "(2D6+6)×5" : "3D6×5", dice: [...dice], total: (dice.reduce((sum, die) => sum + die, 0) + (twoDice ? 6 : 0)) * 5,
    source: "table_witnessed", roomDiceEventId: options.roomDiceEventId, rolledAt: options.rolledAt ?? new Date().toISOString(),
    ...(options.rerollIndex === undefined ? {} : { rerollIndex: options.rerollIndex }) });
}

export function recordManualCharacteristic(key: CharacteristicKey, value: number, options: Pick<CharacteristicRollOptions, "attemptId" | "rolledAt"> = {}): CharacteristicRollRecordV1 {
  if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error("Characteristic must be an integer between 0 and 100");
  return characteristicRollRecordV1Schema.parse({ attemptId: options.attemptId ?? crypto.randomUUID(), characteristic: key,
    formula: "manual", dice: [], total: value, source: "manual", rolledAt: options.rolledAt ?? new Date().toISOString() });
}

export function rollAllClassicCharacteristics(options: CharacteristicRollOptions = {}): { characteristics: Coc7Characteristics; records: CharacteristicRollRecordV1[] } {
  const records = [...CORE_CHARACTERISTIC_KEYS, "luck" as const].map(key => rollClassicCharacteristic(key, { ...options, attemptId: options.attemptId ? `${options.attemptId}-${key}` : undefined }));
  const characteristics = coc7CharacteristicsSchema.parse(Object.fromEntries(records.map(record => [record.characteristic, record.total])));
  return { characteristics, records };
}

/** Consume slots rather than distinct values: there are two 60s and three 50s. */
export function validateQuickFireAssignment(assignment: QuickFireAssignment): { valid: boolean; complete: boolean; issues: string[]; remaining: number[] } {
  const remaining: number[] = [...QUICK_FIRE_ARRAY];
  const issues: string[] = [];
  for (const [key, value] of Object.entries(assignment)) {
    if (!(CORE_CHARACTERISTIC_KEYS as readonly string[]).includes(key)) { issues.push(`快速数组不包含 ${key}；幸运必须独立投骰。`); continue; }
    if (value === undefined) continue;
    const slot = remaining.indexOf(value);
    if (slot < 0) issues.push(`${key} 的 ${value} 没有可用的数组点数。`);
    else remaining.splice(slot, 1);
  }
  return { valid: issues.length === 0, complete: issues.length === 0 && remaining.length === 0, issues, remaining };
}

export function assignQuickFireArray(character: Coc7Character, assignment: QuickFireAssignment, options: CharacteristicRollOptions = {}): Coc7Character {
  const validation = validateQuickFireAssignment(assignment);
  if (!validation.complete) throw new Error(validation.issues.join("\n") || "请先分配全部八项属性。");
  const luck = rollClassicCharacteristic("luck", options);
  const next = updateBaseCharacteristics(character, { ...assignment, luck: luck.total });
  return writeChargenExtension(next, extension => ({ ...extension,
    characteristicMethod: "quick_fire",
    characteristicRolls: [...(extension.characteristicRolls ?? []), luck],
  }));
}

export interface AgeRuleOptions {
  rng?: RandomIntSource;
  deductions?: AgeAdjustmentV1["deductions"];
  /** False is used for previewing; missing rolls are never silently fabricated. */
  allowRolls?: boolean;
}

export interface AgeBracketRules {
  eduChecks: number;
  physicalDeduction: number;
  appearanceDeduction: number;
  teen: boolean;
}

export function ageBracketRules(age: number): AgeBracketRules | undefined {
  if (!Number.isInteger(age) || age < 15 || age > 120) throw new Error("Age must be an integer between 15 and 120");
  if (age >= 90) return undefined;
  if (age < 20) return { eduChecks: 0, physicalDeduction: 5, appearanceDeduction: 0, teen: true };
  if (age < 40) return { eduChecks: 1, physicalDeduction: 0, appearanceDeduction: 0, teen: false };
  const index = Math.floor(age / 10) - 4;
  return { eduChecks: [2, 3, 4, 4, 4][index]!, physicalDeduction: [5, 10, 20, 40, 80][index]!, appearanceDeduction: [5, 10, 15, 20, 25][index]!, teen: false };
}

function immutableBase(character: Coc7Character): Coc7Characteristics {
  return coc7CharacteristicsSchema.parse({ ...character.characteristics, ...readChargenExtension(character)?.baseCharacteristics });
}

/** Edit only explicit pre-age scores; unrelated edits never erase witnessed age dice. */
const ROLL_SET_EXTENSION = "coc-room:chargen-roll-set";

/** The card keeps the last committed set even after a wizard checkpoint is restored. */
export function readClassicRollSetNumber(character: Coc7Character): number {
  const value = character.extensions[ROLL_SET_EXTENSION];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

export function commitClassicRollSet(character: Coc7Character, records: CharacteristicRollRecordV1[], rollSetNumber: number): Coc7Character {
  const previous = readChargenExtension(character)?.characteristicRolls ?? [];
  const seen = new Set(previous.flatMap(record => record.roomDiceEventId ? [record.roomDiceEventId] : []));
  const changes = Object.fromEntries(records.map(record => [record.characteristic, record.total]));
  if (records.length !== 9 || Object.keys(changes).length !== 9 || records.some(record => {
    if (record.source === "manual") return true;
    if (!record.roomDiceEventId) return false;
    if (seen.has(record.roomDiceEventId)) return true;
    seen.add(record.roomDiceEventId);
    return false;
  })) throw new Error("新的一组属性尚未全部确认，仍保留上一组。");
  const updated = writeChargenExtension(updateBaseCharacteristics(character, changes), extension => ({ ...extension,
    characteristicMethod: "classic_dice", characteristicRolls: [...previous, ...records],
  }));
  const linked = updateLinkedSkillBases(updated);
  return { ...linked, derived: deriveCoc7Stats({ ...linked, initializeResources: true }),
    extensions: { ...linked.extensions, [ROLL_SET_EXTENSION]: rollSetNumber } };
}

export function updateBaseCharacteristics(character: Coc7Character, changes: Partial<Coc7Characteristics>): Coc7Character {
  const extension = readChargenExtension(character);
  if (!extension) throw new Error("Cannot edit an unsupported chargen extension safely");
  const previousBase = immutableBase(character);
  const base = coc7CharacteristicsSchema.parse({ ...previousBase, ...changes });
  const previous = extension.ageAdjustment;
  const ageAdjustment: AgeAdjustmentV1 | undefined = previous && {
    ...previous,
    eduChecks: base.edu === previousBase.edu ? previous.eduChecks : [],
    ...(base.luck === previousBase.luck ? {} : { luckReroll: undefined }),
  };
  const next = writeChargenExtension({ ...character, characteristics: base }, current => ({ ...current,
    baseCharacteristics: base, ageAdjustment,
  }));
  if (!ageAdjustment) return next;
  const rules = ageBracketRules(character.age);
  if (!rules) return { ...next, characteristics: { ...character.characteristics, ...changes } };
  const hasRolls = rules.teen ? !!ageAdjustment.luckReroll : ageAdjustment.eduChecks.length >= rules.eduChecks;
  if (hasRolls) return applyAgeRulesFromBase(next, { allowRolls: false });
  // Preserve the cache, but leave missing dependent rolls for an explicit apply.
  // Do not leave any old age effects attached to a newly changed raw score.
  return next;
}

function physicalDeductions(base: Coc7Characteristics, rules: AgeBracketRules, requested?: AgeAdjustmentV1["deductions"]): AgeAdjustmentV1["deductions"] {
  const keys = rules.teen ? ["STR", "SIZ"] as const : ["STR", "CON", "DEX"] as const;
  const lower = { STR: "str", CON: "con", SIZ: "siz", DEX: "dex", APP: "app" } as const;
  const total = Math.min(rules.physicalDeduction, keys.reduce((sum, key) => sum + base[lower[key]], 0));
  const result: AgeAdjustmentV1["deductions"] = {};
  if (requested) {
    for (const [key, value] of Object.entries(requested)) {
      if (key === "APP") continue;
      if (!(keys as readonly string[]).includes(key) || !Number.isInteger(value) || value < 0 || value > base[lower[key as keyof typeof lower]]) throw new Error("Invalid age deduction allocation");
    }
    if (keys.reduce((sum, key) => sum + (requested[key] ?? 0), 0) !== total) throw new Error(`Age deductions must total ${total}`);
    for (const key of keys) if (requested[key]) result[key] = requested[key];
  } else {
    // A neutral default split, editable by the player before applying.
    for (let point = 0; point < total;) for (const key of keys) {
      if (point >= total) break;
      if ((result[key] ?? 0) < base[lower[key]]) { result[key] = (result[key] ?? 0) + 1; point++; }
    }
  }
  if (rules.appearanceDeduction) result.APP = Math.min(base.app, rules.appearanceDeduction);
  if (requested?.APP !== undefined && requested.APP !== (result.APP ?? 0)) throw new Error("Appearance deduction is fixed by the age bracket");
  return result;
}

/** Explicit choices are validated strictly; stale cached splits can use the neutral split. */
function ageDeductions(base: Coc7Characteristics, rules: AgeBracketRules, previous?: AgeAdjustmentV1, requested?: AgeAdjustmentV1["deductions"]): AgeAdjustmentV1["deductions"] {
  if (requested !== undefined) return physicalDeductions(base, rules, requested);
  const sameBracket = previous && JSON.stringify(ageBracketRules(previous.appliedAge)) === JSON.stringify(rules);
  try { return physicalDeductions(base, rules, sameBracket ? previous.deductions : undefined); }
  catch { return physicalDeductions(base, rules); }
}

/** Rebuild from the immutable pre-age values; caches retain checks from older brackets. */
export function applyAgeRulesFromBase(character: Coc7Character, options: AgeRuleOptions = {}): Coc7Character {
  const rules = ageBracketRules(character.age);
  const extension = readChargenExtension(character);
  if (!extension) throw new Error("Cannot apply age rules to an unsupported chargen extension");
  if (!rules) {
    // Leave an existing keeper-custom 90+ card alone. On entering from a standard
    // bracket, remove that bracket's effects once, retaining all previously rolled dice.
    if (!extension.ageAdjustment || extension.ageAdjustment.appliedAge >= 90) return character;
    return writeChargenExtension({ ...character, characteristics: immutableBase(character) }, current => ({ ...current,
      ageAdjustment: { ...extension.ageAdjustment!, appliedAge: character.age, deductions: {} } }));
  }
  const base = immutableBase(character);
  const previous = extension.ageAdjustment;
  const deductions = ageDeductions(base, rules, previous, options.deductions);
  const characteristics = { ...base };
  const lower = { STR: "str", CON: "con", SIZ: "siz", DEX: "dex", APP: "app" } as const;
  for (const key of Object.keys(deductions) as Array<keyof typeof lower>) characteristics[lower[key]] -= deductions[key] ?? 0;
  const checks = structuredClone(previous?.eduChecks ?? []);
  let luckReroll = previous?.luckReroll;
  if (rules.teen) {
    characteristics.edu = Math.max(0, base.edu - 5);
    if (!luckReroll) {
      if (options.allowRolls === false) throw new Error("Age rule requires a luck roll; apply explicitly to roll");
      const second = rollClassicCharacteristic("luck", { rng: options.rng }).total;
      luckReroll = { first: base.luck, second, chosen: Math.max(base.luck, second) };
    }
    characteristics.luck = Math.max(base.luck, luckReroll.second);
  } else {
    for (let index = 0; index < rules.eduChecks; index++) {
      let check = checks[index];
      if (!check) {
        if (options.allowRolls === false) throw new Error("Age rule requires EDU checks; apply explicitly to roll");
        const d100 = rollDice("1d100", { rng: options.rng }).total;
        const improved = d100 > characteristics.edu;
        const gain = improved ? rollDice("1d10", { rng: options.rng }).total : 0;
        check = { d100, improved, gain };
        checks.push(check);
      }
      if (check.d100 > characteristics.edu) characteristics.edu = Math.min(99, characteristics.edu + check.gain);
    }
  }
  const adjustment = ageAdjustmentV1Schema.parse({ baseAge: previous?.baseAge ?? character.age, appliedAge: character.age,
    eduChecks: checks, deductions, ...(luckReroll ? { luckReroll } : {}) });
  // MOV is calculated only in deriveCoc7Stats; this function never subtracts it.
  return writeChargenExtension({ ...character, characteristics }, current => ({ ...current, baseCharacteristics: base, ageAdjustment: adjustment }));
}

const baselineSchema = coc7CharacterSchema.innerType().pick({ age: true, characteristics: true, skills: true, creation: true, inventory: true, background: true })
  .extend({ version: z.literal(1), weapons: z.array(characterWeaponInstanceV1Schema).max(500).optional(),
    ageAdjustment: ageAdjustmentV1Schema.optional(), baseCharacteristics: coc7CharacteristicsSchema.optional(),
    occupation: z.string().max(160).optional(),
    // Explicit null distinguishes an initially absent ref from older v1 snapshots.
    occupationRef: cocRoomChargenExtensionV1Schema.innerType().shape.occupationRef.nullable(),
    titles: z.array(characterTitleV1Schema).max(500).optional() }).strict();

function namespaceObject(character: Coc7Character): Record<string, unknown> {
  const raw = character.extensions[CHARGEN_EXTENSION_NAMESPACE];
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}

/** Call after chargen finalization and before the first session. Never overwrite history implicitly. */
export function captureChargenBaseline(character: Coc7Character, options: { replace?: boolean } = {}): Coc7Character {
  const extension = readChargenExtension(character);
  if (!extension) throw new Error("Cannot capture an unsupported chargen extension");
  const raw = namespaceObject(character);
  if (raw.chargenBaseline !== undefined && !options.replace) { baselineSchema.parse(raw.chargenBaseline); return character; }
  const snapshot = baselineSchema.parse({ version: 1, age: character.age, characteristics: character.characteristics,
    skills: character.skills, creation: character.creation, inventory: character.inventory, background: character.background, weapons: extension.weapons,
    ageAdjustment: extension.ageAdjustment, baseCharacteristics: immutableBase(character), occupation: character.occupation,
    occupationRef: extension.occupationRef ?? null, titles: (extension.titles ?? []).filter(title => title.grantKind !== "settlement") });
  return { ...character, extensions: { ...character.extensions, [CHARGEN_EXTENSION_NAMESPACE]: { ...raw, version: 1, chargenBaseline: snapshot } } };
}

export interface RuleAdjustmentChange { path: string; label: string; before: unknown; after: unknown }
export interface RuleAdjustmentSuggestion {
  ruleId: "age-bracket" | "linked-skill-bases" | "derived-stats";
  title: string;
  description: string;
  basisHash: string;
  changes: RuleAdjustmentChange[];
  requiresRolls?: boolean;
  apply: (character: Coc7Character, options?: AgeRuleOptions) => Coc7Character;
}

const exactSuggestionBases = new WeakMap<RuleAdjustmentSuggestion, string>();
type ResourceMode = "preserve" | "initialize";
const suggestionResourceModes = new WeakMap<RuleAdjustmentSuggestion, ResourceMode>();

export interface RuleAdjustmentOptions {
  /**
   * Live editors must pass preserve; a new-draft editor may explicitly initialize.
   * Without a mode, only a method-marked, unwounded draft with no captured baseline
   * or play history and demonstrably unspent starting resources is initialized.
   * Ambiguous legacy cards always preserve current HP, MP and SAN.
   */
  resourceMode?: ResourceMode;
}

function ruleBasis(character: Coc7Character, ruleId: RuleAdjustmentSuggestion["ruleId"], resourceMode?: ResourceMode): string {
  const extension = readChargenExtension(character);
  const values = ruleId === "age-bracket" ? [character.id, character.age, character.characteristics, extension?.baseCharacteristics, extension?.ageAdjustment]
    : ruleId === "linked-skill-bases" ? [character.id, character.characteristics, character.skills, character.creation]
      : [character.id, character.age, character.characteristics, character.skills, character.derived, character.status,
        extension?.sessionSkillSuccesses, extension?.settlementHistory, extension?.retirement, resourceMode];
  // A stable, exact comparison basis, not a security digest.
  return JSON.stringify(values);
}

function compactBasis(basis: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < basis.length; index++) {
    first = Math.imul(first ^ basis.charCodeAt(index), 0x01000193);
    second = Math.imul(second ^ basis.charCodeAt(index), 0x85ebca6b);
  }
  return `v1-${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
}

function resolveResourceMode(character: Coc7Character, options: RuleAdjustmentOptions): ResourceMode {
  if (options.resourceMode) return options.resourceMode;
  const extension = readChargenExtension(character);
  const hasPlayHistory = Boolean(extension?.retirement || extension?.settlementHistory?.length || Object.keys(extension?.sessionSkillSuccesses ?? {}).length);
  if (!extension?.characteristicMethod || namespaceObject(character).chargenBaseline !== undefined || hasPlayHistory || Object.values(character.status).some(Boolean)) return "preserve";
  const starting = deriveCoc7Stats({ ...character, characteristics: immutableBase(character), initializeResources: true });
  const resourcesUnspent = character.derived.hitPoints === starting.hitPoints && character.derived.magicPoints === starting.magicPoints && character.derived.sanity === starting.sanity;
  return resourcesUnspent ? "initialize" : "preserve";
}

function derivedForAdjustment(character: Coc7Character, resourceMode: ResourceMode) {
  const derived = deriveCoc7Stats({ ...character, current: character.derived, initializeResources: resourceMode === "initialize" });
  // The standard age table stops at 89; the keeper's existing MOV remains authoritative.
  if (character.age >= 90) derived.movementRate = character.derived.movementRate;
  return derived;
}

function pendingAgeChanges(character: Coc7Character, rules: AgeBracketRules): RuleAdjustmentChange[] {
  const base = immutableBase(character);
  const adjustment = readChargenExtension(character)?.ageAdjustment;
  const deductions = ageDeductions(base, rules, adjustment);
  const predicted: Record<CharacteristicKey, number | string> = { ...base };
  const lower = { STR: "str", CON: "con", SIZ: "siz", DEX: "dex", APP: "app" } as const;
  for (const key of Object.keys(deductions) as Array<keyof typeof lower>) predicted[lower[key]] = base[lower[key]] - (deductions[key] ?? 0);
  if (rules.teen) {
    predicted.edu = Math.max(0, base.edu - 5);
    predicted.luck = adjustment?.luckReroll ? Math.max(base.luck, adjustment.luckReroll.second) : `${base.luck} 与重新投出的 3D6×5 取高`;
  } else {
    let edu = base.edu;
    for (const check of (adjustment?.eduChecks ?? []).slice(0, rules.eduChecks)) if (check.d100 > edu) edu = Math.min(99, edu + check.gain);
    const missing = Math.max(0, rules.eduChecks - (adjustment?.eduChecks.length ?? 0));
    predicted.edu = missing ? `${edu}；待 ${missing} 次教育增强检定` : edu;
  }
  return [...CORE_CHARACTERISTIC_KEYS, "luck" as const].flatMap(key => character.characteristics[key] === predicted[key] ? [] : [
    { path: `characteristics.${key}`, label: CHARACTERISTIC_DIFF_LABELS[key], before: character.characteristics[key], after: predicted[key] },
  ]);
}

/** Pure discovery: no RNG calls, mutations, or implicit application to locked fields. */
export function detectApplicableRuleAdjustments(character: Coc7Character, options: RuleAdjustmentOptions = {}): RuleAdjustmentSuggestion[] {
  const suggestions: RuleAdjustmentSuggestion[] = [];
  const extension = readChargenExtension(character);
  const rules = ageBracketRules(character.age);
  const resourceMode = resolveResourceMode(character, options);
  const make = (ruleId: RuleAdjustmentSuggestion["ruleId"], title: string, description: string, changes: RuleAdjustmentChange[], apply: RuleAdjustmentSuggestion["apply"], requiresRolls = false) => {
    const exactBasis = ruleBasis(character, ruleId, resourceMode);
    const basisHash = compactBasis(exactBasis);
    if (extension?.applicableRuleSuggestions?.some(decision => decision.ruleId === ruleId && decision.basisHash === basisHash && decision.decision !== "pending")) return;
    let cachedAgeResult: Coc7Character | undefined;
    const suggestion: RuleAdjustmentSuggestion = { ruleId, title, description, changes, basisHash, requiresRolls, apply: (current, options) => {
      if (ruleBasis(current, ruleId, resourceMode) !== exactBasis) throw new Error("Rule preview is stale; detect adjustments again");
      // Repeated consent from the same UI preview reuses its result even if a
      // double click still carries the old character state. Copy only this scope.
      if (ruleId === "age-bracket" && cachedAgeResult) {
        const cached = readChargenExtension(cachedAgeResult)!;
        const replay = writeChargenExtension({ ...current, characteristics: cachedAgeResult.characteristics }, extension => ({ ...extension,
          baseCharacteristics: cached.baseCharacteristics, ageAdjustment: cached.ageAdjustment }));
        return applyAgeRulesFromBase(replay, { ...options, allowRolls: false });
      }
      if (ruleId === "age-bracket") {
        const applied = apply(current, options);
        cachedAgeResult = structuredClone(applied);
        return applied;
      }
      return apply(current, options);
    } };
    exactSuggestionBases.set(suggestion, exactBasis);
    suggestionResourceModes.set(suggestion, resourceMode);
    suggestions.push(suggestion);
  };
  if (extension && rules) {
    let preview: Coc7Character | undefined;
    let requiresRolls = false;
    try { preview = applyAgeRulesFromBase(character, { allowRolls: false }); } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("requires")) throw error;
      requiresRolls = true;
    }
    const changes: RuleAdjustmentChange[] = preview ? [...CORE_CHARACTERISTIC_KEYS, "luck" as const].flatMap(key => character.characteristics[key] === preview!.characteristics[key] ? [] : [{ path: `characteristics.${key}`, label: CHARACTERISTIC_DIFF_LABELS[key], before: character.characteristics[key], after: preview!.characteristics[key] }]) : pendingAgeChanges(character, rules);
    if (requiresRolls || changes.length || extension.ageAdjustment?.appliedAge !== character.age) make("age-bracket", "年龄段规则", "按年龄调整前的属性重新计算。确认应用时，只投尚未完成的年龄检定。", changes, applyAgeRulesFromBase, requiresRolls);
  }
  const linked = updateLinkedSkillBases(character);
  const linkedChanges = character.skills.flatMap((skill, index) => {
    const after = linked.skills[index]!;
    return (["baseValue", "value"] as const).flatMap(field => skill[field] === after[field] ? [] : [{ path: `skills.${skill.id}.${field}`, label: `${skill.name} ${field === "baseValue" ? "基础值" : "最终值"}`, before: skill[field], after: after[field] }]);
  });
  if (linkedChanges.length) make("linked-skill-bases", "更新相关技能初始值", "按教育和敏捷更新相关技能的初始值，保留已投入的点数。", linkedChanges, updateLinkedSkillBases);
  const derived = derivedForAdjustment(character, resourceMode);
  const derivedChanges = (Object.keys(derived) as Array<keyof typeof derived>).flatMap(key => character.derived[key] === derived[key] ? [] : [{ path: `derived.${key}`, label: DERIVED_DIFF_LABELS[key], before: character.derived[key], after: derived[key] }]);
  if (derivedChanges.length) make("derived-stats", "更新生命、理智与战斗数值", resourceMode === "initialize" ? "设置新卡的起始生命、魔法与理智，重新计算伤害加值、体格和移动力。" : "更新生命、魔法和理智上限，并重新计算伤害加值、体格和移动力。当前数值超过新上限时，会降至上限。", derivedChanges, current => ({ ...current, derived: derivedForAdjustment(current, resourceMode) }));
  return suggestions;
}

/** Validate one preview, then apply chosen dependencies in order without touching other groups. */
export function applySelectedRuleAdjustments(
  character: Coc7Character,
  suggestions: readonly RuleAdjustmentSuggestion[],
  selectedRuleIds: readonly RuleAdjustmentSuggestion["ruleId"][],
  options: AgeRuleOptions = {},
): Coc7Character {
  const chosen = new Set(selectedRuleIds);
  for (const ruleId of chosen) {
    const suggestion = suggestions.find(item => item.ruleId === ruleId);
    if (!suggestion || exactSuggestionBases.get(suggestion) !== ruleBasis(character, ruleId, suggestionResourceModes.get(suggestion))) throw new Error("Rule preview is stale; detect adjustments again");
  }
  let next = character;
  if (chosen.has("age-bracket")) next = suggestions.find(item => item.ruleId === "age-bracket")!.apply(next, options);
  if (chosen.has("linked-skill-bases")) next = updateLinkedSkillBases(next);
  if (chosen.has("derived-stats")) next = { ...next, derived: derivedForAdjustment(next, suggestionResourceModes.get(suggestions.find(item => item.ruleId === "derived-stats")!)!) };
  return next;
}

export function dismissRuleAdjustments(character: Coc7Character, suggestions: readonly RuleAdjustmentSuggestion[]): Coc7Character {
  for (const suggestion of suggestions) if (exactSuggestionBases.get(suggestion) !== ruleBasis(character, suggestion.ruleId, suggestionResourceModes.get(suggestion))) throw new Error("Rule preview is stale; detect adjustments again");
  return writeChargenExtension(character, extension => ({ ...extension,
    applicableRuleSuggestions: [
      ...(extension.applicableRuleSuggestions ?? []).filter(decision => !suggestions.some(suggestion => suggestion.ruleId === decision.ruleId)),
      ...suggestions.map(suggestion => ({ ruleId: suggestion.ruleId, basisHash: suggestion.basisHash, decision: "dismissed" as const, decidedAt: new Date().toISOString() })),
    ],
  }));
}

/** Reconstruct a new investigator, never inherit retirement or session progression. */
export function cloneAsFreshInvestigator(character: Coc7Character, options: { clearScars?: boolean } = {}): Coc7Character {
  const extension = readChargenExtension(character);
  if (!extension) throw new Error("Cannot clone an unsupported chargen extension safely");
  const rawBaseline = namespaceObject(character).chargenBaseline;
  const baseline = rawBaseline === undefined ? undefined : baselineSchema.parse(rawBaseline);
  const settlementGearIds = new Set<string>();
  if (!baseline) {
    const receipts = namespaceObject(character).settlementLoot;
    if (receipts && typeof receipts === "object" && !Array.isArray(receipts)) {
      const receiptSchema = z.object({ kind: z.enum(["item", "tome", "weapon"]), line: z.string().optional() });
      for (const [id, receipt] of Object.entries(receipts)) if (receiptSchema.safeParse(receipt).success) settlementGearIds.add(id);
    }
  }
  let clone = structuredClone(character);
  if (baseline) {
    clone = { ...clone, age: baseline.age, characteristics: baseline.characteristics, skills: baseline.skills,
      inventory: baseline.inventory, background: baseline.background };
    if (baseline.occupation !== undefined) clone.occupation = baseline.occupation;
    if (baseline.creation) clone.creation = baseline.creation;
    else delete clone.creation;
  } else {
    clone.inventory = clone.inventory.filter(item => !settlementGearIds.has(item.id));
    const history = [...(extension.settlementHistory ?? [])].sort((a, b) => Date.parse(a.settledAt) - Date.parse(b.settledAt));
    // Older cards may have recorded development before the full chargen snapshot existed.
    // The first pre-growth value is the best available baseline for a skill without a purchase plan.
    clone.characteristics = immutableBase(character);
    if (extension.baseCharacteristics && extension.ageAdjustment?.appliedAge === clone.age) {
      const rule = ageBracketRules(clone.age);
      const cache = extension.ageAdjustment;
      const hasRolls = rule && (rule.teen ? !!cache.luckReroll : cache.eduChecks.length >= rule.eduChecks);
      if (hasRolls) clone = applyAgeRulesFromBase(clone, { allowRolls: false });
      else clone.characteristics = { ...character.characteristics };
    }
    clone.skills = clone.skills.map(skill => {
      const allocation = clone.creation?.allocations[skill.id];
      const earliest = history.find(record => Object.hasOwn(record.baseline.skills, skill.id));
      const value = clone.creation ? Math.min(100, skill.baseValue + (allocation?.occupation ?? 0) + (allocation?.interest ?? 0))
        : earliest?.baseline.skills[skill.id] ?? skill.value;
      return { ...skill, value };
    });
  }
  clone.id = crypto.randomUUID();
  clone.updatedAt = new Date().toISOString();
  clone.skills = clone.skills.map(skill => ({ ...skill, checked: false }));
  clone.status = { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false };
  clone.background.injuriesAndScars = options.clearScars === false ? character.background.injuriesAndScars : "";
  clone.background.phobiasAndManias = "";
  if (!baseline) {
    clone.background.arcaneTomesSpellsAndArtifacts = "";
    clone.background.encountersWithStrangeEntities = "";
  }
  clone = updateLinkedSkillBases(clone);
  clone.derived = deriveCoc7Stats({ ...clone, initializeResources: true });
  clone = writeChargenExtension(clone, current => {
    delete current.retirement;
    delete current.sessionSkillSuccesses;
    delete current.settlementHistory;
    delete current.sourceCardRef;
    delete current.applicableRuleSuggestions;
    current.titles = (baseline?.titles ?? current.titles)?.filter(title => title.grantKind !== "settlement");
    const loadout = ensureUnarmedWeapon(baseline ? baseline.weapons : current.weapons?.filter(weapon => !settlementGearIds.has(weapon.instanceId)));
    const unarmed = loadout[0]!;
    const brawl = findBrawlingSkill(clone.skills, unarmed.snapshot.skillId);
    loadout[0] = { ...unarmed, snapshot: { ...unarmed.snapshot, skillId: brawl?.id } };
    current.weapons = loadout.map(weapon => ({ ...weapon, snapshot: { ...weapon.snapshot, ammo: weapon.snapshot.capacity } }));
    if (baseline) {
      if (baseline.occupationRef === null) delete current.occupationRef;
      else if (baseline.occupationRef !== undefined) current.occupationRef = baseline.occupationRef;
      current.ageAdjustment = baseline.ageAdjustment;
      current.baseCharacteristics = baseline.baseCharacteristics ?? baseline.characteristics;
    } else if (!current.baseCharacteristics || current.ageAdjustment?.appliedAge !== clone.age) delete current.ageAdjustment;
    return current;
  });
  // These deliberately opaque journals are outside the known v1 schema, so the
  // compatibility writer preserves them. A fresh identity must explicitly drop them.
  const freshNamespace = { ...namespaceObject(clone) };
  delete freshNamespace.settlementLoot;
  clone.extensions = { ...clone.extensions, [CHARGEN_EXTENSION_NAMESPACE]: freshNamespace };
  delete clone.extensions["cocRoom.keeperSanityRewards.v1"];
  // Capture the rebuilt fresh state, replacing only this new card's baseline.
  return coc7CharacterSchema.parse(captureChargenBaseline(clone, { replace: true }));
}
