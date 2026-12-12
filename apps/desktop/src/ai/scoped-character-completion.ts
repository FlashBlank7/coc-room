import { z } from "zod";
import {
  coc7BackgroundSchema, coc7CharacterSchema, coc7CharacteristicsSchema,
  coc7CreationPlanSchema, coc7InventoryItemSchema, coc7SkillSchema, characterTitleV1Schema,
  readChargenExtension, writeChargenExtension, type CharacterBriefingV1, type Coc7Character,
  type CharacterTitleV1, type CocRoomChargenExtensionV1,
} from "@coc-room/protocol";
import { allocateRecommendedSkills, detectApplicableRuleAdjustments, updateBaseCharacteristics } from "../lib/rules/chargen-rules-engine";
import { findOccupationProfile, occupationSkills } from "../lib/rules/occupation-catalog";
import { createWeaponInstanceFromCatalog, weaponCatalog } from "../lib/rules/weapon-catalog";
import { resolveModuleSourceTier, type ModuleSourceTier } from "../lib/rules/official-modules";

export const completionScopeSchema = z.object({
  identity: z.boolean(), characteristics: z.boolean(), occupationAndSkills: z.boolean(),
  weaponsAndGear: z.boolean(), backstory: z.boolean(),
}).strict();
export type ScopedAiCompletionMask = z.infer<typeof completionScopeSchema>;
export const publicScenarioContextSchema = z.object({
  moduleId: z.string().min(1).max(128).optional(), moduleRevision: z.string().min(1).max(128).optional(),
  moduleTitle: z.string().max(240).optional(), era: z.string().max(240).optional(),
  publicIntro: z.string().max(8_000).optional(), briefingText: z.string().max(8_000).optional(),
}).strict();
export type PublicScenarioContext = z.infer<typeof publicScenarioContextSchema>;
export const scopedAiCompletionRequestSchema = z.object({
  draftId: z.string().min(1).max(128), baselineRevision: z.number().int().nonnegative(),
  mask: completionScopeSchema, prompt: z.string().refine(value => Array.from(value).length <= 100_000, "角色描述不能超过 100000 个字符"), randomMode: z.boolean().optional(),
  eraHint: z.enum(["1920s", "modern"]).optional(), roomScenarioPublicContext: publicScenarioContextSchema.optional(),
}).strict();
export type ScopedAiCompletionRequest = z.infer<typeof scopedAiCompletionRequestSchema>;
export type ScopedAiCompletionBinding = Pick<ScopedAiCompletionRequest, "draftId" | "baselineRevision" | "mask">;

export class StaleScopedAiCompletionError extends Error {
  constructor() { super("角色草稿或补全范围已经变化，请重新生成。"); this.name = "StaleScopedAiCompletionError"; }
}
export class InfeasibleOccupationError extends Error {
  readonly code = "infeasibleOccupation";
  constructor(readonly occupation: string, readonly minimumCreditRating: number, readonly allocatedCreditRating: number) {
    super(`当前属性和技能限制无法满足「${occupation}」的信用评级下限 ${minimumCreditRating}（当前可分配至 ${allocatedCreditRating}），请更换职业或明确调整属性后重新生成。`);
    this.name = "InfeasibleOccupationError";
  }
}
export function isScopedAiCompletionCurrent(request: ScopedAiCompletionBinding, current: ScopedAiCompletionBinding): boolean {
  return request.draftId === current.draftId && request.baselineRevision === current.baselineRevision
    && (Object.keys(completionScopeSchema.shape) as Array<keyof ScopedAiCompletionMask>).every(key => request.mask[key] === current.mask[key]);
}

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const revisionText = (value: unknown): string | undefined => typeof value === "number"
  ? Number.isInteger(value) && value > 0 ? String(value) : undefined
  : typeof value === "string" && value.length > 0 ? value : undefined;
/** Room activeModule uses {moduleId,revision,title}; CharacterBriefingV1 uses {moduleId,moduleRevision,text}.
 * Only the provider-supported public fields are projected. Package summaries and keeper preparation are private.
 */
export function extractRoomPublicScenarioContext(input: { activeModule?: unknown; publishedBriefing?: unknown; connected?: boolean }): PublicScenarioContext | undefined {
  if (input.connected === false) return undefined;
  const active = object(input.activeModule);
  const moduleId = text(active.moduleId);
  const moduleRevision = revisionText(active.revision ?? active.moduleRevision);
  function publishedText(value: unknown, allowUnscoped = false) {
    const briefing = object(value);
    if (briefing.published === false) return undefined;
    if (allowUnscoped && briefing.moduleId === undefined && briefing.moduleRevision === undefined) return text(briefing.text);
    if (!moduleId || !moduleRevision || briefing.moduleId !== moduleId
      || revisionText(briefing.moduleRevision) !== moduleRevision) return undefined;
    return text(briefing.text);
  }
  const metadata = object(active.metadata);
  const moduleTitle = text(active.title) ?? text(metadata.title);
  const era = text(active.era) ?? text(metadata.era);
  const publicIntro = text(active.publicIntro) ?? text(metadata.publicIntro);
  const briefingText = publishedText(input.publishedBriefing, true) ?? publishedText(active.publishedPlayerBriefing);
  const context = {
    ...(moduleId ? { moduleId } : {}), ...(moduleRevision ? { moduleRevision } : {}),
    ...(moduleTitle ? { moduleTitle } : {}),
    ...(era ? { era } : {}),
    ...(publicIntro ? { publicIntro } : {}),
    ...(briefingText === undefined ? {} : { briefingText }),
  };
  return Object.keys(context).length ? publicScenarioContextSchema.parse(context) : undefined;
}

const identitySchema = z.object({ name: z.string().min(1).max(160).optional(), age: z.number().int().min(15).max(120).optional(), residence: z.string().max(240).optional(), birthplace: z.string().max(240).optional(), gender: z.string().max(160).optional(), concept: z.string().max(4_000).optional() }).strict();

/** The persisted CoC card spells this field ideologyAndBeliefs. Reject ambiguous dual spellings. */
export function normalizeAiBackground(value: unknown): unknown {
  const fields = object(value);
  if (!Object.hasOwn(fields, "ideologyBeliefs") || Object.hasOwn(fields, "ideologyAndBeliefs")) return value;
  const { ideologyBeliefs, ...rest } = fields;
  return { ...rest, ideologyAndBeliefs: ideologyBeliefs };
}
const partialCandidateSchema = z.object({
  identity: identitySchema.optional(), name: identitySchema.shape.name, age: identitySchema.shape.age,
  residence: identitySchema.shape.residence, birthplace: identitySchema.shape.birthplace,
  gender: identitySchema.shape.gender, characteristics: coc7CharacteristicsSchema.optional(),
  occupation: z.string().max(160).optional(), occupationProfileId: z.string().min(1).max(128).optional(),
  skills: z.array(coc7SkillSchema).max(200).optional(), creation: coc7CreationPlanSchema.optional(),
  inventory: z.array(coc7InventoryItemSchema).max(500).optional(), background: z.preprocess(normalizeAiBackground, coc7BackgroundSchema).optional(),
  weaponIds: z.array(z.string().min(1).max(128)).max(500).optional(),
}).strict();
export type ScopedAiCandidate = z.infer<typeof partialCandidateSchema>;
export const scopedAiCandidateSchema = z.union([coc7CharacterSchema, partialCandidateSchema]);
export interface ScopedAiDiffEntry { section: keyof ScopedAiCompletionMask; label: string; before: unknown; after: unknown }
export interface ScopedAiMergeOptions {
  request?: ScopedAiCompletionRequest;
  currentBinding?: ScopedAiCompletionBinding;
  briefing?: CharacterBriefingV1;
}
export const RULE_ADJUSTMENT_BANNER = "检测到新卡有可应用的规则调整";
export interface ScopedAiMergeResult {
  character: Coc7Character; preview: Coc7Character; diff: ScopedAiDiffEntry[];
  binding?: ScopedAiCompletionBinding;
  ruleAdjustments: ReturnType<typeof detectApplicableRuleAdjustments>;
  ruleAdjustmentBanner?: string; suggestions: string[]; unknownWeaponIds: string[];
}
/** The editor rechecks the binding when the player accepts an already-visible diff. */
export function applyScopedAiPreview(result: ScopedAiMergeResult, current: ScopedAiCompletionBinding | undefined): Coc7Character {
  if (!result.binding || !current || !isScopedAiCompletionCurrent(result.binding, current)) throw new StaleScopedAiCompletionError();
  return result.preview;
}
type Skill = Coc7Character["skills"][number];
const keyOfSkill = (skill: Pick<Skill, "name" | "specialization">) =>
  (skill.specialization ? `${skill.name}（${skill.specialization}）` : skill.name).normalize("NFKC").replace(/\s/gu, "").toLowerCase();
const catalogSkills = Object.values(occupationSkills);
const catalogSkillsByName = new Map(catalogSkills.map(skill => [keyOfSkill(skill), skill]));
function stableId(prefix: string, value: string): string {
  let hash = 2166136261;
  for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return `${prefix}-${(hash >>> 0).toString(16)}`;
}

/** Only the chosen fields are transplanted. Derived stats, resources, history, titles and unknown extensions
 * stay untouched; applicable rules are suggestions that require a separate explicit user action.
 */
export function mergeScopedAiCandidate(baseline: Coc7Character, input: Coc7Character | ScopedAiCandidate, scope: ScopedAiCompletionMask, options: ScopedAiMergeOptions = {}): ScopedAiMergeResult {
  coc7CharacterSchema.parse(baseline);
  const mask = completionScopeSchema.parse(scope);
  if (options.request) {
    const request = scopedAiCompletionRequestSchema.parse(options.request);
    if (!options.currentBinding || !isScopedAiCompletionCurrent(request, options.currentBinding)
      || !isScopedAiCompletionCurrent(request, { ...request, mask })) throw new StaleScopedAiCompletionError();
  }
  const candidate = scopedAiCandidateSchema.parse(input);
  const full = "schemaVersion" in candidate ? candidate : undefined;
  const partial = full ? undefined : candidate as ScopedAiCandidate;
  const aiMetadata = full ? z.object({ weaponIds: z.array(z.string().min(1).max(128)).max(500).optional(), occupationProfileId: z.string().min(1).max(128).optional() }).strict().parse(full.extensions["coc-room.ai-draft"] ?? {}) : undefined;
  const candidateExtension = full ? readChargenExtension(full) : undefined;
  const lockedWeaponSkillIds = mask.weaponsAndGear ? [] : (readChargenExtension(baseline)?.weapons ?? [])
    .map(({ snapshot }) => snapshot.skillId ?? snapshot.skillKey);
  const suggestions: string[] = [], unknownWeaponIds: string[] = [];
  let character: Coc7Character = { ...baseline };
  if (!readChargenExtension(character) && (mask.occupationAndSkills || mask.weaponsAndGear)) throw new Error("角色使用不支持的车卡扩展，无法安全补全职业或武器。");
  const patchExtension = (patch: Partial<CocRoomChargenExtensionV1>) => {
    if (!readChargenExtension(character)) throw new Error("角色使用不支持的车卡扩展，无法安全写入补全结果。");
    character = writeChargenExtension(character, previous => {
      const next = { ...previous, ...patch };
      for (const [key, value] of Object.entries(next)) if (value === undefined) Reflect.deleteProperty(next, key);
      return next;
    });
  };
  if (mask.identity) {
    const identity = partial?.identity;
    for (const key of ["name", "age", "residence", "birthplace"] as const) {
      const value = identity?.[key] ?? candidate[key];
      if (value !== undefined) character = { ...character, [key]: value };
    }
    const gender = identity?.gender ?? partial?.gender ?? candidateExtension?.identity?.gender;
    const concept = identity?.concept ?? candidateExtension?.identity?.concept;
    if (gender !== undefined || concept !== undefined) patchExtension({ identity: { ...readChargenExtension(character)?.identity, ...(gender === undefined ? {} : { gender }), ...(concept === undefined ? {} : { concept }) } });
  }
  if (mask.characteristics && candidate.characteristics) {
    const changes = Object.fromEntries(Object.entries(candidate.characteristics)
      .filter(([key, value]) => value !== baseline.characteristics[key as keyof Coc7Character["characteristics"]]));
    character = updateBaseCharacteristics(character, changes);
    patchExtension({ characteristicMethod: "ai" });
  }
  if (mask.occupationAndSkills) {
    patchExtension({ occupationRef: undefined });
    if (candidate.occupation !== undefined) character = { ...character, occupation: candidate.occupation };
    if (candidate.skills) {
      const ids = new Map<string, string>();
      const used = new Set<string>();
      const skills = candidate.skills.map((skill, index) => {
        const key = keyOfSkill(skill);
        const previous = baseline.skills.find(existing => keyOfSkill(existing) === key && !used.has(existing.id));
        let id = previous?.id ?? stableId("ai-skill", `${baseline.id}:${key}:${index}`);
        while (used.has(id)) id = `${id}-2`;
        used.add(id); ids.set(skill.id, id);
        // Catalog bases come from the rules, never the AI's proposed free percentage.
        const spec = catalogSkillsByName.get(key) ?? catalogSkills.find(item => !item.specialization && item.name === skill.name);
        const base = spec?.base ?? previous?.baseSource ?? previous?.baseValue ?? 0;
        const baseValue = base === "edu" ? character.characteristics.edu
          : base === "half-dex" ? Math.floor(character.characteristics.dex / 2) : base;
        if (!spec && !previous && skill.baseValue > 0) suggestions.push(`「${skill.name}」的基础值需由 KP 确认，预览暂按 0 点起算。`);
        return { id, name: skill.name, ...(skill.specialization && { specialization: skill.specialization }),
          checked: false, baseValue, value: baseValue, ...(typeof base === "string" && { baseSource: base }) };
      });
      // Locked equipment still points at the existing skill IDs even when the AI omits those skills.
      for (const previous of baseline.skills) {
        if (lockedWeaponSkillIds.includes(previous.id) && !used.has(previous.id)) skills.push({ ...previous });
      }
      character = { ...character, skills };
      if (candidate.creation) character = { ...character, creation: { ...candidate.creation,
        occupationFormula: candidate.creation.occupationFormula === "custom" ? "edu4" : candidate.creation.occupationFormula,
        occupationBudget: undefined, interestBudget: undefined,
        occupationSkillIds: candidate.creation.occupationSkillIds.map(id => ids.get(id) ?? id), allocations: Object.fromEntries(skills.map(skill => [skill.id, { occupation: 0, interest: 0 }])) } };
      else delete character.creation;
    }
  }
  if (mask.weaponsAndGear) {
    if (candidate.inventory) {
      const used = new Set<string>();
      character = { ...character, inventory: candidate.inventory.map((item, index) => {
        const id = baseline.inventory.find(old => old.name === item.name && !used.has(old.id))?.id ?? stableId("ai-gear", `${baseline.id}:${item.name}:${index}`);
        used.add(id); return { ...item, id };
      }) };
    }
    const requested = partial?.weaponIds ?? aiMetadata?.weaponIds ?? candidateExtension?.weapons?.flatMap(weapon => weapon.ref ? [weapon.ref.entryId] : []);
    if (requested) {
      const weapons = [...new Set(requested)].flatMap(id => {
        const catalog = weaponCatalog.find(entry => entry.id === id || (id === "unarmed" && entry.id === "weapon-unarmed"));
        if (!catalog) { unknownWeaponIds.push(id); return []; }
        const skillSpec = catalogSkills.find(spec => spec.key === catalog.skillKey);
        const linkedSkill = character.skills.find(skill => skill.id === catalog.skillKey
          || (skillSpec && keyOfSkill(skill) === keyOfSkill(skillSpec)));
        const weapon = createWeaponInstanceFromCatalog(catalog, linkedSkill?.id);
        if (!mask.occupationAndSkills && (!linkedSkill || linkedSkill.value <= linkedSkill.baseValue)) {
          suggestions.push(`职业与技能已锁定，可另外为「${catalog.name}」分配${skillSpec?.name ?? catalog.skillKey}技能点。`);
        }
        return [{ ...weapon, instanceId: catalog.id === "weapon-unarmed" ? "weapon-unarmed" : stableId("ai-weapon", `${baseline.id}:${catalog.id}`) }];
      });
      patchExtension({ weapons });
    }
  }
  if (mask.occupationAndSkills) {
    const profileId = partial?.occupationProfileId ?? aiMetadata?.occupationProfileId ?? candidateExtension?.occupationRef?.profileId;
    const profile = findOccupationProfile(profileId ?? character.occupation);
    if (!profile) character = { ...character, creation: { occupationFormula: "edu4",
      occupationSkillIds: character.creation?.occupationSkillIds.filter(id => character.skills.some(skill => skill.id === id)) ?? [],
      allocations: Object.fromEntries(character.skills.map(skill => [skill.id, { occupation: 0, interest: 0 }])) } };
    if (profileId && !profile) suggestions.push(`未找到职业配置：${profileId}。`);
    const allocated = allocateRecommendedSkills(character, { ...(profile ? { occupationId: profile.id } : {}), preserveManual: false,
      includeWeaponSkills: mask.weaponsAndGear, weaponSkillIds: lockedWeaponSkillIds, ...(options.briefing ? { briefing: options.briefing } : {}) });
    const minimumCreditRating = profile?.creditRatingRange[0] ?? allocated.character.creation?.creditMin ?? 0;
    const allocatedCreditRating = allocated.character.skills.find(skill => keyOfSkill(skill) === keyOfSkill(occupationSkills.credit))?.value ?? 0;
    if (allocatedCreditRating < minimumCreditRating) throw new InfeasibleOccupationError(profile?.name ?? character.occupation, minimumCreditRating, allocatedCreditRating);
    // Allocation also writes weapon bindings: transplant those only if that scope was selected.
    character = { ...character, skills: allocated.character.skills, ...(allocated.character.creation ? { creation: allocated.character.creation } : {}) };
    const allocatedExtension = readChargenExtension(allocated.character);
    if (allocatedExtension?.occupationRef) patchExtension({ occupationRef: allocatedExtension.occupationRef });
    if (mask.weaponsAndGear && allocatedExtension?.weapons) patchExtension({ weapons: allocatedExtension.weapons });
    suggestions.push(...allocated.conflicts);
  }
  if (mask.backstory) {
    if (!candidate.background) throw new Error("补全背景时需要背景核心字段。");
    for (const field of ["ideologyAndBeliefs", "significantPeople", "treasuredPossessions"] as const) if (!candidate.background[field].trim()) throw new Error(`背景核心字段不能为空：${field}`);
    character = { ...character, background: structuredClone(candidate.background) };
  }
  coc7CharacterSchema.parse(character);
  const diff: ScopedAiDiffEntry[] = [];
  const add = (section: keyof ScopedAiCompletionMask, label: string, before: unknown, after: unknown) => {
    if (JSON.stringify(before) !== JSON.stringify(after)) diff.push({ section, label, before, after });
  };
  const before = readChargenExtension(baseline), after = readChargenExtension(character);
  if (mask.identity) {
    for (const [key, label] of [["name", "姓名"], ["age", "年龄"], ["residence", "居住地"], ["birthplace", "出生地"]] as const)
      add("identity", label, baseline[key], character[key]);
    add("identity", "性别", before?.identity?.gender, after?.identity?.gender);
    add("identity", "人物构想", before?.identity?.concept, after?.identity?.concept);
  }
  if (mask.characteristics) {
    for (const key of Object.keys(baseline.characteristics) as Array<keyof Coc7Character["characteristics"]>)
      add("characteristics", key.toUpperCase(), baseline.characteristics[key], character.characteristics[key]);
    add("characteristics", "属性来源", before?.characteristicMethod, after?.characteristicMethod);
    add("characteristics", "原始属性", before?.baseCharacteristics, after?.baseCharacteristics);
    add("characteristics", "年龄调整记录", before?.ageAdjustment, after?.ageAdjustment);
  }
  if (mask.occupationAndSkills) {
    add("occupationAndSkills", "职业", baseline.occupation, character.occupation);
    add("occupationAndSkills", "技能", baseline.skills, character.skills);
    add("occupationAndSkills", "购点", baseline.creation, character.creation);
    add("occupationAndSkills", "职业来源", before?.occupationRef, after?.occupationRef);
  }
  if (mask.weaponsAndGear) {
    add("weaponsAndGear", "装备", baseline.inventory, character.inventory);
    add("weaponsAndGear", "武器", before?.weapons, after?.weapons);
  }
  if (mask.backstory) {
    const labels: Record<keyof Coc7Character["background"], string> = {
      personalDescription: "外貌描述", ideologyAndBeliefs: "思想信念", significantPeople: "重要之人", meaningfulLocations: "重要地点",
      treasuredPossessions: "心爱之物", traits: "特质", injuriesAndScars: "伤疤", phobiasAndManias: "恐惧与躁狂",
      arcaneTomesSpellsAndArtifacts: "典籍、法术与物品", encountersWithStrangeEntities: "异常遭遇",
    };
    for (const key of Object.keys(labels) as Array<keyof typeof labels>) add("backstory", labels[key], baseline.background[key], character.background[key]);
  }
  const ruleAdjustments = detectApplicableRuleAdjustments(character);
  return {
    character, preview: character, diff, ruleAdjustments,
    ...(options.request && { binding: { draftId: options.request.draftId, baselineRevision: options.request.baselineRevision, mask } }),
    ...(ruleAdjustments.length ? { ruleAdjustmentBanner: RULE_ADJUSTMENT_BANNER } : {}),
    suggestions: [...new Set(suggestions)], unknownWeaponIds,
  };
}

export const backstoryFieldActionInputSchema = z.object({
  field: coc7BackgroundSchema.keyof().or(z.literal("ideologyBeliefs").transform(() => "ideologyAndBeliefs" as const)),
  characterName: z.string().max(160).optional(), occupation: z.string().max(160).optional(),
  prompt: z.string().max(20_000).optional(), currentValue: z.string().max(4_000).optional(),
}).strict();
export const sessionTitlesActionInputSchema = z.object({
  moduleTitle: z.string().trim().min(1).max(240), publicEnding: z.string().trim().min(1).max(8_000), publicFacts: z.array(z.string().trim().min(1).max(4_000)).max(100),
  characterName: z.string().trim().min(1).max(160), occupation: z.string().max(160), publicHighlights: z.array(z.string().trim().min(1).max(4_000)).max(100),
}).strict();
export const characterAssistActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("backstory-field"), actionInput: backstoryFieldActionInputSchema }).strict(),
  z.object({ action: z.literal("session-titles"), actionInput: sessionTitlesActionInputSchema }).strict(),
]);
export type CharacterAssistAction = z.infer<typeof characterAssistActionSchema>;
export const backstoryCandidateResultSchema = z.object({ candidate: z.string().trim().min(1).max(4_000) }).strict();
export const sessionTitlesResultSchema = z.object({
  titles: z.array(z.string().trim().min(1).max(160).regex(/\p{Script=Han}/u, "称号需要包含中文")).length(3)
    .refine(labels => new Set(labels).size === 3, "需要三个不同的称号候选。"),
}).strict();
export function parseCharacterAssistResult(action: CharacterAssistAction["action"], result: unknown) {
  return action === "backstory-field" ? backstoryCandidateResultSchema.parse(result) : sessionTitlesResultSchema.parse(result);
}
export type CharacterAssistExecutor = (request: CharacterAssistAction) => Promise<unknown>;
export type BackstoryFieldActionInput = z.input<typeof backstoryFieldActionInputSchema>;
export type SessionTitlesActionInput = z.infer<typeof sessionTitlesActionInputSchema>;
/** Candidate-only: a concurrent manual edit makes this response stale; no helper writes the card. */
export async function generateSingleFieldBackstoryCandidate(input: BackstoryFieldActionInput, execute: CharacterAssistExecutor, options: {
  getCurrentValue?: () => string;
  getCurrentBinding?: () => Pick<ScopedAiCompletionBinding, "draftId" | "baselineRevision"> | undefined;
} = {}): Promise<string | undefined> {
  const actionInput = backstoryFieldActionInputSchema.parse(input);
  const baseline = actionInput.currentValue ?? options.getCurrentValue?.() ?? "";
  const initial = options.getCurrentBinding?.();
  const draftId = initial?.draftId;
  const revision = initial?.baselineRevision;
  const result = await execute({ action: "backstory-field", actionInput });
  const current = options.getCurrentBinding?.();
  if (options.getCurrentBinding && (!current || current.draftId !== draftId || current.baselineRevision !== revision)) return undefined;
  if (options.getCurrentValue && options.getCurrentValue() !== baseline) return undefined;
  return backstoryCandidateResultSchema.parse(result).candidate;
}
export async function summarizeSessionTitleCandidates(input: SessionTitlesActionInput, execute: CharacterAssistExecutor, options: { originTier?: ModuleSourceTier } = {}): Promise<CharacterTitleV1[]> {
  const actionInput = sessionTitlesActionInputSchema.parse(input);
  const sourceTier = resolveModuleSourceTier(actionInput.moduleTitle, options.originTier);
  const result = await execute({ action: "session-titles", actionInput });
  const { titles: labels } = sessionTitlesResultSchema.parse(result);
  return labels.map((label, index) => characterTitleV1Schema.parse({ id: stableId("ai-title", `${actionInput.moduleTitle}:${actionInput.characterName}:${index}:${label}`), label,
    sourceTitle: actionInput.moduleTitle, sourceTier, grantKind: "settlement", equipped: false }));
}
