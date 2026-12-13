import { coc7CharacterSchema, characterBriefingSchema, readChargenExtension, writeChargenExtension, type CharacterBriefingV1, type Coc7Character, type Coc7CreationPlan, type Coc7Skill } from "@coc-room/protocol";
import { findOccupationProfile, occupationCatalog, occupationEntrySchema, occupationFormulaSchema, occupationSkills, OCCUPATION_PACK_ID, type OccupationEntry, type OccupationFormula, type OccupationSkillSpec as CatalogSkillSpec } from "./rules/occupation-catalog";

export const occupationFormulas: Array<[Coc7CreationPlan["occupationFormula"], string]> = [
  ["edu4", "教育 × 4"], ["edu2-str2", "教育 × 2 ＋ 力量 × 2"], ["edu2-dex2", "教育 × 2 ＋ 敏捷 × 2"],
  ["edu2-app2", "教育 × 2 ＋ 外貌 × 2"], ["edu2-pow2", "教育 × 2 ＋ 意志 × 2"], ["custom", "自定义职业预算"],
];

// Small starting profiles, not a complete occupation catalogue. Choice slots
// remain explicit; selecting a profile never spends points or erases skills.
// Sources: Chaosium investigator wiki (skill choices) and licensed Roll20
// Free Basic Rules, Step Four (occupation formula and credit range).
const legacyOccupationProfiles = [
  { name: "作家", formula: "edu4" as const, creditMin: 9, creditMax: 30, skills: [["艺术/手艺（文学）", 5], ["历史", 5], ["图书馆使用", 20], ["外语", 1], ["母语", "edu"], ["心理学", 10], ["信用评级", 0]] as const, choices: "另选自然学或神秘学，并选一项符合人物经历的技能；为母语、外语填写具体语言。" },
  { name: "记者", formula: "edu4" as const, creditMin: 9, creditMax: 30, skills: [["艺术/手艺（摄影）", 5], ["历史", 5], ["图书馆使用", 20], ["母语", "edu"], ["心理学", 10], ["信用评级", 0]] as const, choices: "另选一项交涉技能（魅惑、话术、恐吓或说服），再选两项符合人物经历的技能；为母语填写具体语言。" },
  { name: "教授", formula: "edu4" as const, creditMin: 20, creditMax: 70, skills: [["图书馆使用", 20], ["外语", 1], ["母语", "edu"], ["心理学", 10], ["信用评级", 0]] as const, choices: "另选四项符合学科或人物经历的技能；为母语、外语填写具体语言。" },
  // https://roll20.net/compendium/coc/Doctor%20of%20Medicine
  { name: "医生", formula: "edu4" as const, creditMin: 30, creditMax: 80, skills: [["急救", 30], ["外语", 1, "拉丁语"], ["医学", 1], ["心理学", 10], ["科学", 1, "生物学"], ["科学", 1, "药学"], ["信用评级", 0]] as const, choices: "另选两项学术、时代或个人专长。时代改编或不同信用范围可改用自定义职业配置。" },
] as const;

/** Legacy tuple fields remain available to existing editors and draft providers. */
export const occupationProfiles = [
  ...legacyOccupationProfiles,
  ...occupationCatalog.filter(profile => !legacyOccupationProfiles.some(legacy => legacy.name === profile.name)).map(profile => ({
    ...profile, formula: "custom" as const, creditMin: profile.creditRatingRange[0], creditMax: profile.creditRatingRange[1],
    skills: profile.skillSlots.flatMap(slot => slot.kind === "fixed" ? [[slot.skill.name, slot.skill.base === "half-dex" ? 0 : slot.skill.base, slot.skill.specialization] as const] : []),
    choices: profile.skillSlots.flatMap(slot => slot.kind === "choice" ? [slot.label] : []).join(" "),
  })),
];

type OccupationSkillSpec = readonly [string, number | "edu", string?];
function occupationSkillMatches(skill: Coc7Skill, [name, _base, specialization]: OccupationSkillSpec): boolean {
  const normalized = (text: string) => text.replace(/其他语言/gu, "外语").replace(/\s/gu, "").toLocaleLowerCase();
  const combined = skill.specialization ? `${skill.name}（${skill.specialization}）` : skill.name;
  return specialization ? normalized(combined) === normalized(`${name}（${specialization}）`) : normalized(skill.name) === normalized(name) || normalized(combined) === normalized(name);
}

function catalogSkillMatches(skill: Coc7Skill, spec: CatalogSkillSpec): boolean {
  return occupationSkillMatches(skill, [spec.name, spec.base === "half-dex" ? 0 : spec.base, spec.specialization]);
}

function selectedOccupation(character: Coc7Character): OccupationEntry | undefined {
  const ref = readChargenExtension(character)?.occupationRef;
  if (ref?.packId === OCCUPATION_PACK_ID) {
    const profile = findOccupationProfile(ref.profileId);
    // The legacy editor clears this enum to opt into house-rule skill selections.
    // A retained reference is provenance, not authorization to reactivate its constraints.
    if (profile && legacyOccupationProfiles.some(legacy => legacy.name === profile.name) && !character.creation?.occupationProfile) return undefined;
    return profile;
  }
  return character.creation?.occupationProfile ? findOccupationProfile(character.creation.occupationProfile) : undefined;
}

export function calculateOccupationBudget(character: Pick<Coc7Character, "characteristics">, formula: OccupationFormula): number {
  occupationFormulaSchema.parse(formula);
  if (formula === "EDU*4") return character.characteristics.edu * 4;
  const attribute = formula.split("+")[1]!.split("*")[0]!.toLowerCase() as "str" | "dex" | "app" | "pow" | "int";
  return character.characteristics.edu * 2 + character.characteristics[attribute] * 2;
}

function referencedFormula(character: Coc7Character): OccupationFormula | undefined {
  const ref = readChargenExtension(character)?.occupationRef;
  if (!ref) return undefined;
  const profile = ref.packId === OCCUPATION_PACK_ID ? findOccupationProfile(ref.profileId) : undefined;
  const formula = occupationFormulaSchema.safeParse(ref.formulaInputs?.[0]);
  if (!formula.success || (profile && !profile.allowedFormulas.includes(formula.data))) return undefined;
  // An explicit budget edit is a house rule and must not be overwritten on an attribute change.
  const originalBudget = ref.formulaInputs?.find(input => input.startsWith("budget:"));
  if (originalBudget && character.creation?.occupationBudget !== Number(originalBudget.slice(7))) return undefined;
  return formula.data;
}

export function enableSkillAllocation(character: Coc7Character): Coc7Character {
  if (character.creation) return character;
  return { ...character, creation: { occupationFormula: "custom", occupationSkillIds: [], allocations: Object.fromEntries(character.skills.map((skill) => [skill.id, { occupation: 0, interest: Math.max(0, skill.value - skill.baseValue) }])) } };
}

export function skillPointBudgets(character: Coc7Character, briefing?: CharacterBriefingV1) {
  const plan = character.creation;
  const formula = plan?.occupationFormula === "custom" ? referencedFormula(character) : plan?.occupationFormula === "edu4" ? "EDU*4" : plan?.occupationFormula ? `EDU*2+${plan.occupationFormula.split("-")[1]!.slice(0, -1).toUpperCase()}*2` as OccupationFormula : undefined;
  const calculated = formula ? calculateOccupationBudget(character, formula) : undefined;
  const limits = briefing?.enforceLimits === false ? undefined : briefing;
  return {
    occupation: limits?.occupationBudget ?? calculated ?? plan?.occupationBudget,
    interest: limits?.interestBudget ?? plan?.interestBudget ?? character.characteristics.int * 2,
  };
}

export function auditSkillAllocation(character: Coc7Character, briefing?: CharacterBriefingV1, profileOverride?: OccupationEntry) {
  const plan = character.creation;
  const budgets = skillPointBudgets(character, briefing);
  const issues: string[] = [];
  let occupationSpent = 0;
  let interestSpent = 0;
  if (!plan) {
    if (briefing?.enforceLimits !== false && briefing?.skillPointMode) issues.push("本团按职业点与兴趣点分别核算，请先启用分配并确认职业公式与职业技能。");
    return { ...budgets, occupationSpent, interestSpent, issues };
  }
  if (budgets.occupation === undefined) issues.push("还没有职业点预算，请选择本职业公式或填写自定义预算。");
  if ((plan.creditMin ?? 0) > (plan.creditMax ?? 99)) issues.push("职业信用下限不能高于上限，请核对房规。");
  const profile = legacyOccupationProfiles.find((item) => item.name === plan.occupationProfile);
  if (profile) {
    const selected = character.skills.filter((skill) => plan.occupationSkillIds.includes(skill.id));
    const missing = profile.skills.filter((requirement) => !selected.some((skill) => occupationSkillMatches(skill, requirement)));
    if (missing.length) issues.push(`尚未选择职业要求的技能：${missing.map((requirement) => requirement.length > 2 ? `${requirement[0]}（${requirement[2]}）` : requirement[0]).join("、")}。若采用房规，可改为自定义职业配置。`);
    if (plan.occupationFormula !== profile.formula || plan.creditMin !== profile.creditMin || plan.creditMax !== profile.creditMax) issues.push(`${profile.name}配置的公式或信用范围与职业参考不符；请核对，采用房规时可改为自定义职业配置。`);
    if (selected.length !== 9) issues.push(`此职业需选定八项职业技能和信用评级；当前共选 ${selected.length} 项，${selected.length < 9 ? `还需 ${9 - selected.length} 项` : `多选 ${selected.length - 9} 项`}。`);
    if (profile.name === "记者" && !selected.some((skill) => ["魅惑", "话术", "恐吓", "说服"].includes(skill.name))) issues.push("记者还需选一项交涉技能：魅惑、话术、恐吓或说服。");
    if (profile.name === "作家" && !selected.some((skill) => ["自然学", "神秘学"].includes(skill.name))) issues.push("作家还需选择自然学或神秘学作为职业技能。");
  }
  const catalogProfile = profileOverride ?? selectedOccupation(character);
  if (catalogProfile && !profile) {
    const selected = character.skills.filter(skill => plan.occupationSkillIds.includes(skill.id));
    const used = new Set<string>();
    for (const slot of catalogProfile.skillSlots.filter(slot => slot.kind === "fixed")) {
      if (slot.kind !== "fixed") continue;
      const skill = selected.find(skill => !used.has(skill.id) && catalogSkillMatches(skill, slot.skill));
      if (skill) used.add(skill.id);
      else issues.push(`尚未选择职业要求的技能：${slot.skill.name}${slot.skill.specialization ? `（${slot.skill.specialization}）` : ""}。`);
    }
    for (const slot of catalogProfile.skillSlots.filter(slot => slot.kind === "choice" && !slot.allowAny)) {
      if (slot.kind !== "choice") continue;
      const matches = selected.filter(skill => !used.has(skill.id) && slot.options.some(spec => catalogSkillMatches(skill, spec))).slice(0, slot.count);
      matches.forEach(skill => used.add(skill.id));
      if (matches.length < slot.count) issues.push(`${catalogProfile.name}尚未满足职业可选项：${slot.label}`);
    }
    if (selected.length !== 9) issues.push(`此职业需选定八项职业技能和信用评级；当前共选 ${selected.length} 项。`);
    if (plan.creditMin !== catalogProfile.creditRatingRange[0] || plan.creditMax !== catalogProfile.creditRatingRange[1]) issues.push(`${catalogProfile.name}配置的信用范围与职业参考不符；请核对房规。`);
  }
  const known = new Set(character.skills.map((skill) => skill.id));
  if (Object.keys(plan.allocations).some((id) => !known.has(id)) || plan.occupationSkillIds.some((id) => !known.has(id))) issues.push("分配记录引用了已删除的技能，请重新整理投入。");
  for (const skill of character.skills) {
    if (plan.occupationSkillIds.includes(skill.id) && ["母语", "外语", "其他语言"].includes(skill.name) && !skill.specialization?.trim()) issues.push(`请在${skill.name}的专攻中填写具体语言。`);
    const linkedBase = skill.baseSource === "edu" ? character.characteristics.edu : skill.baseSource === "half-dex" ? Math.floor(character.characteristics.dex / 2) : undefined;
    if (linkedBase !== undefined && skill.baseValue !== linkedBase) issues.push(`${skill.name}基础值 ${skill.baseValue} 与关联属性计算值 ${linkedBase} 不符，请核对基础值来源。`);
    const points = plan.allocations[skill.id] ?? { occupation: 0, interest: 0 };
    occupationSpent += points.occupation;
    interestSpent += points.interest;
    if (points.occupation && !plan.occupationSkillIds.includes(skill.id)) issues.push(`${skill.name}不是已选职业技能，请改用兴趣点或修正职业技能选择。`);
    const total = skill.baseValue + points.occupation + points.interest;
    if (total > 100) issues.push(`${skill.name}基础值与投入合计 ${total}，超出角色表上限 100。`);
    else if (skill.value !== total) issues.push(`${skill.name}当前值 ${skill.value} 与分配合计 ${total} 不符，请核对导入值或重新计算。`);
    if (!briefing?.allowMythos && /克苏鲁神话|cthulhu\s*mythos/iu.test(skill.name) && points.occupation + points.interest > 0) issues.push("克苏鲁神话不能在本次车卡中购点；需要 KP 明确允许后再投入。");
  }
  if (budgets.occupation !== undefined && occupationSpent > budgets.occupation) issues.push(`职业点超出 ${occupationSpent - budgets.occupation} 点，请减少职业投入。`);
  if (interestSpent > budgets.interest) issues.push(`兴趣点超出 ${interestSpent - budgets.interest} 点，请减少兴趣投入。`);
  const credit = character.skills.find((skill) => /^(信用评级|信用|credit rating)$/iu.test(skill.name));
  if (credit) {
    const creditPoints = plan.allocations[credit.id] ?? { occupation: 0, interest: 0 };
    if (creditPoints.interest > 0) issues.push("信用评级投入了兴趣点，请优先从职业点支付并核对职业信用范围。");
    const required = Math.max(0, (plan.creditMin ?? 0) - credit.baseValue);
    if (credit.value >= (plan.creditMin ?? 0) && creditPoints.occupation < required) issues.push(`信用评级下限所需的 ${required} 点尚未从职业点支付。`);
  }
  if (plan.creditMin !== undefined && (credit?.value ?? 0) < plan.creditMin) issues.push(`信用评级尚需 ${plan.creditMin - (credit?.value ?? 0)} 点才能达到职业下限 ${plan.creditMin}。`);
  if (plan.creditMax !== undefined && (credit?.value ?? 0) > plan.creditMax) issues.push(`信用评级超出职业上限 ${plan.creditMax}，请核对职业或房规。`);
  return { ...budgets, occupationSpent, interestSpent, issues };
}

export function recalculateAllocatedSkills(character: Coc7Character, skillId?: string): Coc7Character {
  if (!character.creation) return character;
  return { ...character, skills: character.skills.map((skill) => {
    if (skillId && skill.id !== skillId) return skill;
    const points = character.creation!.allocations[skill.id] ?? { occupation: 0, interest: 0 };
    return { ...skill, value: Math.min(100, skill.baseValue + points.occupation + points.interest) };
  }) };
}

/** Only explicitly linked bases follow attributes. Manual house-rule values and in-play growth stay separate. */
export function updateLinkedSkillBases(character: Coc7Character): Coc7Character {
  return { ...character, skills: character.skills.map((skill) => {
    if (!skill.baseSource) return skill;
    const baseValue = skill.baseSource === "edu" ? character.characteristics.edu : Math.floor(character.characteristics.dex / 2);
    if (baseValue === skill.baseValue) return skill;
    const points = character.creation?.allocations[skill.id];
    // Imported sheets can have a creation plan without a purchase record for this skill.
    const bought = points ? points.occupation + points.interest : Math.max(0, skill.value - skill.baseValue);
    return { ...skill, baseValue, value: Math.min(100, baseValue + bought) };
  }) };
}

const skillLimitNotice = "加入职业技能会超过 200 项，请先整理技能。";

export function applyOccupationProfile(character: Coc7Character, profileName: string | OccupationEntry, formula?: OccupationFormula): Coc7Character {
  const profile = typeof profileName === "string" ? findOccupationProfile(profileName) : occupationEntrySchema.parse(profileName);
  if (!profile) return character;
  const selectedFormula = formula ?? profile.allowedFormulas[0]!;
  if (!profile.allowedFormulas.includes(selectedFormula)) throw new Error("该公式不属于所选职业的可用公式，请按房规自定义预算。");
  const enabled = enableSkillAllocation(character);
  const skills = [...enabled.skills];
  const ids: string[] = [];
  for (const slot of profile.skillSlots) {
    if (slot.kind !== "fixed") continue;
    const skill = ensureCatalogSkill(skills, slot.skill, character);
    ids.push(skill.id);
  }
  if (skills.length > 200) throw new Error(skillLimitNotice);
  const legacy = profile.packId === OCCUPATION_PACK_ID ? legacyOccupationProfiles.find(item => item.name === profile.name && findOccupationProfile(item.name)?.id === profile.id) : undefined;
  const budget = calculateOccupationBudget(character, selectedFormula);
  const nextCharacter: Coc7Character = { ...enabled, occupation: profile.name, skills, creation: {
    ...enabled.creation!, occupationProfile: legacy?.name, occupationFormula: legacy ? legacy.formula : "custom",
    occupationBudget: legacy ? undefined : budget, creditMin: profile.creditRatingRange[0], creditMax: profile.creditRatingRange[1], occupationSkillIds: ids,
  } };
  if (!legacy) delete nextCharacter.creation!.occupationProfile;
  return writeChargenExtension(nextCharacter, extension => ({ ...extension, occupationRef: { packId: profile.packId, profileId: profile.id, revision: profile.revision, era: profile.era, source: profile.source, formulaInputs: [selectedFormula, `budget:${budget}`] } }));
}

function ensureCatalogSkill(skills: Coc7Skill[], spec: CatalogSkillSpec, character: Coc7Character): Coc7Skill {
  const found = skills.find(item => catalogSkillMatches(item, spec));
  if (found) return found;
  if (skills.length >= 200) throw new Error(skillLimitNotice);
  const stem = `skill-${spec.key}`.slice(0, 128);
  let id = stem;
  for (let suffix = 2; skills.some(skill => skill.id === id); suffix++) {
    const ending = `-${suffix}`;
    id = `${stem.slice(0, 128 - ending.length)}${ending}`;
  }
  const baseValue = spec.base === "edu" ? character.characteristics.edu : spec.base === "half-dex" ? Math.floor(character.characteristics.dex / 2) : spec.base;
  const created: Coc7Skill = { id, name: spec.name, ...(spec.specialization ? { specialization: spec.specialization } : {}), baseValue, value: baseValue, checked: false, ...(typeof spec.base === "string" ? { baseSource: spec.base } : {}) };
  skills.push(created);
  return created;
}

/** Preserve all final values. The keeper/player reviews the allocation, especially selectable occupation skills. */
export function allocateExistingSkillValues(character: Coc7Character, briefing?: CharacterBriefingV1): Coc7Character {
  if (!character.creation) return character;
  let remaining = skillPointBudgets(character, briefing).occupation ?? 0;
  const allocations: Coc7CreationPlan["allocations"] = {};
  const ordered = [...character.skills].sort((a, b) => Number(/信用|credit rating/iu.test(b.name)) - Number(/信用|credit rating/iu.test(a.name)));
  for (const skill of ordered) {
    const spent = Math.max(0, skill.value - skill.baseValue);
    const occupation = character.creation.occupationSkillIds.includes(skill.id) ? Math.min(remaining, spent) : 0;
    remaining -= occupation;
    allocations[skill.id] = { occupation, interest: spent - occupation };
  }
  return { ...character, creation: { ...character.creation, allocations } };
}

export interface RecommendedSkillAllocationOptions {
  briefing?: CharacterBriefingV1;
  occupationId?: string;
  /** Resolved entries from imported/merged catalogs do not need to be globally registered. */
  profile?: OccupationEntry;
  formula?: OccupationFormula;
  /** Preserve existing purchases and manual final values while linked bases follow attributes. */
  preserveManual?: boolean;
  manualSkillIds?: readonly string[];
  includeWeaponSkills?: boolean;
  weaponSkillIds?: readonly string[];
  /** A preferred first-pass value; any remaining points may then strengthen these skills up to the cap. */
  target?: number;
  /** Choice slot ids map to existing skill ids or catalog skill keys. */
  skillChoices?: Readonly<Record<string, readonly string[]>>;
}

export interface RecommendedSkillAllocationResult {
  character: Coc7Character;
  conflicts: string[];
  issues: string[];
  occupationRemaining: number;
  interestRemaining: number;
}

/** Shared by one-click and AI callers. No randomness, I/O, mutation, or silent repair of manual values. */
export function allocateRecommendedSkills(character: Coc7Character, options: RecommendedSkillAllocationOptions = {}): RecommendedSkillAllocationResult {
  const preserve = options.preserveManual !== false;
  const manual = new Set(options.manualSkillIds ?? []);
  if (preserve) for (const skill of character.skills) {
    const bought = character.creation?.allocations[skill.id];
    if (skill.value !== skill.baseValue || (bought?.occupation ?? 0) + (bought?.interest ?? 0) > 0) manual.add(skill.id);
  }
  let working = structuredClone(character);
  const profile = options.profile ? occupationEntrySchema.parse(options.profile) : options.occupationId ? findOccupationProfile(options.occupationId) : selectedOccupation(working) ?? (!working.creation ? findOccupationProfile(working.occupation) : undefined);
  const conflicts: string[] = [];
  if (options.occupationId && !profile) conflicts.push(`未找到职业配置：${options.occupationId}。`);
  if (options.formula && (!profile || !profile.allowedFormulas.includes(occupationFormulaSchema.parse(options.formula)))) throw new Error("该公式不属于所选职业的可用公式，请按房规自定义预算。");
  if (profile && (options.profile || options.occupationId || !working.creation)) working = applyOccupationProfile(working, profile, options.formula);
  working = enableSkillAllocation(working);
  const plan = working.creation!;
  const skills = working.skills;
  const selected = new Set(plan.occupationSkillIds);
  const specs = Object.values(occupationSkills);
  const recommended = options.briefing?.recommendedSkills ?? [];
  const isMythos = (skill: Coc7Skill) => /克苏鲁神话|cthulhu\s*mythos/iu.test(skill.name);
  const isCredit = (skill: Coc7Skill) => /^(信用评级|信用|credit rating)$/iu.test(skill.name);
  const permitted = (skill: Coc7Skill) => !isMythos(skill) || options.briefing?.allowMythos === true;
  const requestedSpec = (value: string) => specs.find(spec => spec.key === value || spec.name === value || (spec.specialization && `${spec.name}（${spec.specialization}）` === value));
  const ensure = (spec: CatalogSkillSpec) => ensureCatalogSkill(skills, spec, working);
  // Restricted choices are resolved before free choices so a single skill cannot satisfy two slots.
  if (profile) {
    const used = new Set<string>();
    for (const slot of profile.skillSlots) if (slot.kind === "fixed") {
      const skill = ensure(slot.skill); used.add(skill.id); selected.add(skill.id);
    }
    const slots = profile.skillSlots.filter(slot => slot.kind === "choice").sort((a, b) => Number(a.kind === "choice" && a.allowAny) - Number(b.kind === "choice" && b.allowAny));
    for (const slot of slots) {
      if (slot.kind !== "choice") continue;
      const candidates: Coc7Skill[] = [];
      const add = (skill: Coc7Skill | undefined) => {
        if (skill && !used.has(skill.id) && !candidates.some(item => item.id === skill.id) && permitted(skill) && !isCredit(skill)
          && (slot.allowAny || slot.options.some(spec => catalogSkillMatches(skill, spec)))) candidates.push(skill);
      };
      for (const key of options.skillChoices?.[slot.id] ?? []) {
        const existing = skills.find(skill => skill.id === key);
        const spec = requestedSpec(key) ?? slot.options.find(spec => spec.key === key);
        add(existing ?? (spec && ensure(spec)));
      }
      // A player's already selected skills take precedence over defaults.
      skills.filter(skill => selected.has(skill.id)).forEach(add);
      if (slot.allowAny) {
        for (const name of recommended) { const spec = requestedSpec(name); add(skills.find(skill => skill.name === name) ?? (spec && ensure(spec))); }
        skills.forEach(add);
        for (const spec of [occupationSkills.spot, occupationSkills.listen, occupationSkills.firstAid, occupationSkills.persuade, occupationSkills.history, occupationSkills.natural]) {
          if (candidates.length >= slot.count) break;
          add(ensure(spec));
        }
      } else for (const spec of slot.options) {
        if (candidates.length >= slot.count) break;
        add(ensure(spec));
      }
      for (const skill of candidates.slice(0, slot.count)) { used.add(skill.id); selected.add(skill.id); }
      if (candidates.length < slot.count) conflicts.push(`职业可选项未能补齐：${slot.label}`);
    }
    // Remove obsolete automatic selections, retain manual selections for an explicit conflict report.
    plan.occupationSkillIds = [...new Set([...used, ...plan.occupationSkillIds.filter(id => manual.has(id))])];
  }
  const refFormula = options.formula ?? referencedFormula(working);
  if (plan.occupationFormula === "custom" && refFormula && profile) {
    const budget = calculateOccupationBudget(working, refFormula);
    plan.occupationBudget = budget;
    working = writeChargenExtension(working, extension => ({ ...extension, occupationRef: {
      packId: profile.packId, profileId: profile.id, revision: profile.revision, era: profile.era, source: profile.source, formulaInputs: [refFormula, `budget:${budget}`],
    } }));
  }
  // writeChargenExtension copies the outer character; skill and plan edits below remain local.
  const activePlan = working.creation!;
  for (const skill of skills) {
    if (!skill.baseSource && !options.manualSkillIds?.includes(skill.id)) {
      if (/^(母语|own language|language\s*\(own\))$/iu.test(skill.name)) skill.baseSource = "edu";
      else if (/^(闪避|dodge)$/iu.test(skill.name)) skill.baseSource = "half-dex";
    }
    // Record the original investment before the new total can reach the sheet's cap.
    if (skill.baseSource && (preserve || manual.has(skill.id))) {
      activePlan.allocations[skill.id] ??= { occupation: 0, interest: Math.max(0, skill.value - skill.baseValue) };
    }
  }
  skills.splice(0, skills.length, ...updateLinkedSkillBases({ ...working, skills }).skills);
  if (!preserve) activePlan.allocations = Object.fromEntries(Object.entries(activePlan.allocations).filter(([id]) => manual.has(id)));
  for (const skill of skills) {
    const allocation = activePlan.allocations[skill.id];
    const keep = preserve || manual.has(skill.id);
    if (!keep) skill.value = skill.baseValue;
    else if (allocation && skill.value !== skill.baseValue + allocation.occupation + allocation.interest) conflicts.push(`${skill.name}的手动数值与分配记录不符，已保留，需确认后再分配。`);
    if (!allocation || !keep) activePlan.allocations[skill.id] = { occupation: 0, interest: keep ? Math.max(0, skill.value - skill.baseValue) : 0 };
  }
  const rules = options.briefing?.enforceLimits === false ? undefined : options.briefing;
  const budgets = skillPointBudgets(working, options.briefing);
  let occupationRemaining = Math.max(0, (budgets.occupation ?? 0) - Object.values(activePlan.allocations).reduce((sum, points) => sum + points.occupation, 0));
  let interestRemaining = Math.max(0, budgets.interest - Object.values(activePlan.allocations).reduce((sum, points) => sum + points.interest, 0));
  const alreadySpent = Object.values(activePlan.allocations).reduce((sum, points) => sum + points.occupation + points.interest, 0);
  let totalRemaining = Math.max(0, (rules?.skillBudget ?? 20_000) - alreadySpent);
  const cap = rules?.skillMax ?? 100;
  const credit = skills.find(isCredit);
  if (credit && activePlan.creditMin !== undefined && !activePlan.occupationSkillIds.includes(credit.id)) activePlan.occupationSkillIds.push(credit.id);
  const maximum = (skill: Coc7Skill) => isCredit(skill) ? Math.min(cap, activePlan.creditMax ?? 99) : cap;
  const canAdd = (skill: Coc7Skill) => !manual.has(skill.id) && permitted(skill) && skill.value < maximum(skill);
  const buy = (skill: Coc7Skill, pool: "occupation" | "interest", wanted: number) => {
    if (!canAdd(skill)) return;
    const remaining = pool === "occupation" ? occupationRemaining : interestRemaining;
    const amount = Math.max(0, Math.min(wanted, maximum(skill) - skill.value, remaining, totalRemaining));
    activePlan.allocations[skill.id]![pool] += amount;
    skill.value += amount;
    totalRemaining -= amount;
    if (pool === "occupation") occupationRemaining -= amount; else interestRemaining -= amount;
  };
  // Credit uses occupation points before any other purchase and is never silently charged to interest.
  if (credit) buy(credit, "occupation", Math.max(0, (activePlan.creditMin ?? 0) - credit.value));
  if ((credit?.value ?? 0) < (activePlan.creditMin ?? 0)) conflicts.push("职业点、技能上限或手动信用值使信用评级未达到职业下限；已保留手动投入。");
  const occupationTargets = skills.filter(skill => activePlan.occupationSkillIds.includes(skill.id) && !isCredit(skill) && permitted(skill));
  const weaponIds = new Set(options.weaponSkillIds ?? []);
  if (options.includeWeaponSkills) {
    const weapons = readChargenExtension(working)?.weapons;
    if (weapons) {
      const boundWeapons = weapons.map(weapon => {
        // External packs may explicitly use a characteristic check, which has no purchasable skill.
        if (["str", "con", "siz", "dex", "app", "int", "pow", "edu", "luck"].includes(weapon.snapshot.skillKey)) return weapon;
        const linked = skills.find(skill => skill.id === weapon.snapshot.skillId);
        if (linked) { weaponIds.add(linked.id); return weapon; }
        const spec = requestedSpec(weapon.snapshot.skillKey);
        if (!spec) { conflicts.push(`未找到武器「${weapon.snapshot.name}」使用的技能 ${weapon.snapshot.skillKey}；请手动绑定技能。`); return weapon; }
        const skill = ensure(spec); weaponIds.add(skill.id);
        return { ...weapon, snapshot: { ...weapon.snapshot, skillId: skill.id } };
      });
      working = writeChargenExtension(working, extension => ({ ...extension, weapons: boundWeapons }));
    }
  }
  // New weapon/recommended skills need a zero allocation before the same shared loop can buy them.
  for (const name of recommended) { const spec = requestedSpec(name); if (spec) ensure(spec); }
  for (const skill of skills) activePlan.allocations[skill.id] ??= { occupation: 0, interest: 0 };
  const interestTargets = skills.filter(skill => !isCredit(skill) && permitted(skill) && (weaponIds.has(skill.id) || recommended.includes(skill.name)));
  const otherInterestTargets = skills.filter(skill => !isCredit(skill) && permitted(skill) && !interestTargets.some(target => target.id === skill.id));
  const preferred = Math.max(0, Math.min(100, Math.trunc(options.target ?? 65)));
  const distribute = (targets: Coc7Skill[], pool: "occupation" | "interest", limit: number) => {
    // One point per pass gives stable, balanced results without relying on random order.
    let progressed = true;
    while (progressed && totalRemaining > 0 && (pool === "occupation" ? occupationRemaining : interestRemaining) > 0) {
      progressed = false;
      for (const skill of targets) if (canAdd(skill) && skill.value < limit) {
        const before = skill.value; buy(skill, pool, 1); progressed ||= skill.value > before;
      }
    }
  };
  distribute(occupationTargets, "occupation", preferred);
  distribute(occupationTargets, "occupation", cap);
  distribute(interestTargets, "interest", preferred);
  distribute(otherInterestTargets, "interest", preferred);
  distribute([...interestTargets, ...otherInterestTargets], "interest", cap);
  if (occupationRemaining || interestRemaining) conflicts.push(`还有职业点 ${occupationRemaining}、兴趣点 ${interestRemaining} 未分配；当前技能上限、可选技能或手动保留项没有足够空间。`);
  const audit = auditSkillAllocation(working, options.briefing, profile);
  const issues = [...audit.issues];
  if (rules?.skillBudget !== undefined && alreadySpent > rules.skillBudget) issues.push(`技能购点超出 ${alreadySpent - rules.skillBudget} 点，已保留手动投入。`);
  for (const skill of skills) if (skill.value > maximum(skill)) issues.push(`${skill.name}超出技能或职业上限 ${maximum(skill)}，已保留手动数值。`);
  return { character: working, conflicts: [...new Set([...conflicts, ...issues])], issues: [...new Set(issues)], occupationRemaining, interestRemaining };
}

// 快速预设只定义调查侧重点；具体职业仍按职业目录的九个槽位和信用范围核算。
export const fastSkillPresets = [
  { id: "balanced", name: "均衡调查流", description: "兼顾观察、文献与交涉。", occupationId: "journalist", skills: ["spot", "listen", "library", "persuade", "firstAid", "psychology"] },
  { id: "field", name: "现场侦查流", description: "侧重现场观察、潜行与追踪。", occupationId: "photographer", skills: ["spot", "listen", "stealth", "track", "dodge", "firstAid"] },
  { id: "social", name: "交涉社交流", description: "侧重说服、识人与社群交往。", occupationId: "clergy", skills: ["persuade", "charm", "psychology", "fastTalk", "listen", "library"] },
  { id: "academic", name: "学术神秘流", description: "侧重文献、历史与神秘学，不预授克苏鲁神话。", occupationId: "occultist", skills: ["library", "occult", "history", "anthropology", "archaeology", "psychology"] },
] as const;
export type FastSkillPresetId = typeof fastSkillPresets[number]["id"];
export interface FastSkillAllocationOptions {
  briefing?: CharacterBriefingV1;
  occupationId?: string;
  formula?: OccupationFormula;
  ownLanguage?: string;
  otherLanguage?: string;
}
export interface FastSkillAllocationResult extends RecommendedSkillAllocationResult { ok: boolean }

const fastIsCredit = (skill: Coc7Skill) => /^(信用评级|信用|credit rating)$/iu.test(skill.name);
const fastIsMythos = (skill: Coc7Skill) => /克苏鲁神话|cthulhu\s*mythos/iu.test(skill.name);
const fastMaximum = (skill: Coc7Skill, character: Coc7Character, briefing?: CharacterBriefingV1) => Math.min(
  briefing?.enforceLimits === false ? 100 : briefing?.skillMax ?? 100,
  fastIsCredit(skill) ? character.creation?.creditMax ?? 99 : 100,
);

function fastFailure(character: Coc7Character, message: string, briefing?: CharacterBriefingV1): FastSkillAllocationResult {
  const valid = coc7CharacterSchema.safeParse(character).success;
  const budgets = valid ? skillPointBudgets(character, briefing) : { occupation: 0, interest: 0 };
  const spent = Object.values(valid ? character.creation?.allocations ?? {} : {}).reduce((sum, item) => ({ occupation: sum.occupation + item.occupation, interest: sum.interest + item.interest }), { occupation: 0, interest: 0 });
  return { ok: false, character, conflicts: [message], issues: [message], occupationRemaining: (budgets.occupation ?? 0) - spent.occupation, interestRemaining: budgets.interest - spent.interest };
}

// 成功必须同时满足结构、职业及房规，不能把未花完或超支的半成品当作完成。
function finishFastAllocation(character: Coc7Character, briefing?: CharacterBriefingV1): FastSkillAllocationResult {
  const audit = auditSkillAllocation(character, briefing);
  const issues = [...audit.issues];
  if (!coc7CharacterSchema.safeParse(character).success) issues.push("角色资料不完整或数值有误，请检查后重试。");
  for (const skill of character.skills) if (skill.value > fastMaximum(skill, character, briefing)) issues.push(`${skill.name}超过本团技能上限。`);
  if (briefing?.enforceLimits !== false && briefing?.skillBudget !== undefined && audit.occupationSpent + audit.interestSpent > briefing.skillBudget) issues.push("职业点和兴趣点加起来超过了本团技能点总额。");
  const occupationRemaining = (audit.occupation ?? 0) - audit.occupationSpent;
  const interestRemaining = audit.interest - audit.interestSpent;
  if (occupationRemaining !== 0 || interestRemaining !== 0) issues.push(`还需分配职业点 ${occupationRemaining}、兴趣点 ${interestRemaining}。请换个职业，或与 KP 核对点数和技能上限。`);
  const unique = [...new Set(issues)];
  return { ok: unique.length === 0, character, conflicts: unique, issues: unique, occupationRemaining, interestRemaining };
}

/** 纯函数：替换返回副本中的购点，不修改原卡；失败保留原卡并给出可读原因。 */
export function allocateFastSkillPreset(character: Coc7Character, presetId: FastSkillPresetId, options: FastSkillAllocationOptions = {}): FastSkillAllocationResult {
  if (!coc7CharacterSchema.safeParse(character).success) return fastFailure(character, "角色资料不完整或数值有误，请检查后重试。");
  if (options.briefing && !characterBriefingSchema.safeParse(options.briefing).success) return fastFailure(character, "本团车卡要求有误，请联系 KP 核对。");
  const preset = fastSkillPresets.find(item => item.id === presetId);
  if (!preset) return fastFailure(character, "未找到技能预设。", options.briefing);
  const previousProfile = selectedOccupation(character) ?? findOccupationProfile(character.occupation);
  const profile = options.occupationId ? findOccupationProfile(options.occupationId) : previousProfile ?? findOccupationProfile(preset.occupationId);
  if (!profile) return fastFailure(character, "未找到该职业，请重新选择职业。", options.briefing);
  const currentFormula = character.creation?.occupationFormula;
  const legacyFormula = currentFormula === "edu4" ? "EDU*4" : currentFormula && currentFormula !== "custom" ? `EDU*2+${currentFormula.split("-")[1]!.slice(0, -1).toUpperCase()}*2` : undefined;
  const previousFormula = previousProfile?.id === profile.id ? referencedFormula(character) ?? legacyFormula : undefined;
  const formula = options.formula ?? (previousFormula && profile.allowedFormulas.includes(previousFormula as OccupationFormula) ? previousFormula as OccupationFormula : profile.allowedFormulas.includes("EDU*4") ? "EDU*4" : profile.allowedFormulas[0]!);
  if (!occupationFormulaSchema.safeParse(formula).success || !profile.allowedFormulas.includes(formula)) return fastFailure(character, "这个职业不能用这套公式，请重新选择。", options.briefing);
  try {
    let working = structuredClone(character);
    // 清掉旧投入，避免旧职业的职业点或导入值混入新预设；基础值仍保留。
    working.creation = undefined;
    working.skills = working.skills.map(skill => ({ ...skill, value: skill.baseValue, checked: false }));
    working = applyOccupationProfile(working, profile, formula);
    const preferred = preset.skills.map(key => occupationSkills[key]);
    for (const spec of preferred) ensureCatalogSkill(working.skills, spec, working);
    // 明确语言专攻，既不留下未填写字段，也允许调用方采用人物已经选定的语言。
    const fillLanguages = (skills: Coc7Skill[]) => {
      for (const skill of skills) if (!skill.specialization?.trim()) {
        if (skill.name === "母语") skill.specialization = options.ownLanguage ?? "中文";
        if (["外语", "其他语言"].includes(skill.name)) skill.specialization = options.otherLanguage ?? "英语";
      }
    };
    fillLanguages(working.skills);
    const rank = (spec: CatalogSkillSpec) => { const index = preferred.findIndex(item => item.key === spec.key); return index < 0 ? preferred.length : index; };
    const choices = Object.fromEntries(profile.skillSlots.flatMap(slot => slot.kind === "choice" ? [[slot.id, (slot.allowAny ? preferred : [...slot.options].sort((a, b) => rank(a) - rank(b))).map(spec => spec.key)]] : []));
    const recommended = [...preferred.map(spec => spec.name), ...(options.briefing?.recommendedSkills ?? [])];
    const result = allocateRecommendedSkills(working, { briefing: { ...options.briefing, text: options.briefing?.text ?? "", recommendedSkills: recommended }, preserveManual: false, skillChoices: choices });
    working = result.character;
    fillLanguages(working.skills);
    // 常规分配器优先把职业点投向八项技能；容量不足时可合法补进信用上限。
    const audit = auditSkillAllocation(working, options.briefing);
    const credit = working.skills.find(fastIsCredit);
    const remaining = (audit.occupation ?? 0) - audit.occupationSpent;
    if (credit && remaining > 0) {
      const amount = Math.min(remaining, fastMaximum(credit, working, options.briefing) - credit.value);
      if (amount > 0) {
        working.creation!.allocations[credit.id]!.occupation += amount;
        credit.value += amount;
      }
    }
    const finished = finishFastAllocation(working, options.briefing);
    return finished.ok ? finished : { ...finished, character };
  } catch (error) {
    return fastFailure(character, error instanceof Error && error.message === skillLimitNotice ? skillLimitNotice : "暂时无法配平技能，请核对职业和本团点数。", options.briefing);
  }
}

/** 单项 ±5 自动找对手项；在同一个点池内转移，失败时整次撤回。 */
export function adjustFastSkillPoints(character: Coc7Character, skillId: string, delta: 5 | -5, briefing?: CharacterBriefingV1): FastSkillAllocationResult {
  if (!coc7CharacterSchema.safeParse(character).success || !character.creation) return fastFailure(character, "请先选一种技能流派。");
  if (briefing && !characterBriefingSchema.safeParse(briefing).success) return fastFailure(character, "本团车卡要求有误，请联系 KP 核对。");
  const initial = finishFastAllocation(character, briefing);
  if (!initial.ok) return { ...initial, character };
  if (delta !== 5 && delta !== -5) return fastFailure(character, "技能微调每次只能增加或减少 5 点。", briefing);
  const working = structuredClone(character);
  const target = working.skills.find(skill => skill.id === skillId);
  if (!target) return fastFailure(character, "未找到需要微调的技能。", briefing);
  const plan = working.creation!;
  const eligible = (skill: Coc7Skill, pool: "occupation" | "interest") => (!fastIsMythos(skill) || briefing?.allowMythos === true) && (pool === "occupation" ? plan.occupationSkillIds.includes(skill.id) : !fastIsCredit(skill));
  const removable = (skill: Coc7Skill, pool: "occupation" | "interest") => Math.min(plan.allocations[skill.id]?.[pool] ?? 0, fastIsCredit(skill) ? Math.max(0, skill.value - (plan.creditMin ?? 0)) : 100);
  let remaining = 5;
  // 优先移动兴趣点；必要时拆分成两个池的转移，但每个池的总量始终不变。
  for (const pool of ["interest", "occupation"] as const) {
    for (const counterpart of working.skills) {
      if (counterpart.id === target.id || remaining === 0) continue;
      const from = delta > 0 ? counterpart : target;
      const to = delta > 0 ? target : counterpart;
      if (!eligible(to, pool)) continue;
      const amount = Math.min(remaining, removable(from, pool), Math.max(0, fastMaximum(to, working, briefing) - to.value));
      if (amount <= 0) continue;
      plan.allocations[to.id] ??= { occupation: 0, interest: 0 };
      plan.allocations[from.id]![pool] -= amount;
      plan.allocations[to.id]![pool] += amount;
      from.value -= amount;
      to.value += amount;
      remaining -= amount;
    }
  }
  if (remaining) return fastFailure(character, "无法调剂 5 点，请检查技能上限、可调点数和信用范围。", briefing);
  const finished = finishFastAllocation(working, briefing);
  return finished.ok ? finished : { ...finished, character };
}
