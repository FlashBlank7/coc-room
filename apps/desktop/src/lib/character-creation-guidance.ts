import { characterBriefingSchema, characteristicKeySchema, resolveCharacterBriefingHouseRules,
  type CharacterBriefingV1, type Coc7Character, type RoomWorldStateV2 } from "@coc-room/protocol";
import { auditSkillAllocation, occupationProfiles } from "./character-skill-allocation";

export function currentCharacterBriefing(world?: RoomWorldStateV2): CharacterBriefingV1 | undefined {
  const briefing = world?.characterBriefing;
  if (briefing?.moduleId !== undefined && briefing.moduleId !== world?.activeModule?.moduleId) return undefined;
  if (briefing?.moduleRevision !== undefined && briefing.moduleRevision !== world?.activeModule?.revision) return undefined;
  return briefing;
}

export function auditCharacterCreation(character: Coc7Character, rules?: CharacterBriefingV1) {
  const briefing = rules;
  if (!resolveCharacterBriefingHouseRules(rules).enforceLimits) rules = undefined;
  const attributes = Object.entries(character.characteristics).filter(([key]) => key !== "luck");
  const characteristicSpent = attributes.reduce((sum, [, value]) => sum + value, 0);
  const skillSpent = character.skills.reduce((sum, skill) => sum + Math.max(0, skill.value - skill.baseValue), 0);
  const issues: string[] = [];
  if (rules?.characteristicBudget !== undefined && characteristicSpent > rules.characteristicBudget) issues.push(`八项属性超出 ${characteristicSpent - rules.characteristicBudget} 点，请降低属性。`);
  const labels: Record<string, string> = { str: "力量", con: "体质", siz: "体型", dex: "敏捷", app: "外貌", int: "智力", pow: "意志", edu: "教育" };
  for (const [key, value] of attributes) {
    if (rules?.characteristicMin !== undefined && value < rules.characteristicMin) issues.push(`${labels[key]}低于本团下限 ${rules.characteristicMin}，还需 ${rules.characteristicMin - value} 点。`);
    if (rules?.characteristicMax !== undefined && value > rules.characteristicMax) issues.push(`${labels[key]}超出本团上限 ${rules.characteristicMax}，请减少 ${value - rules.characteristicMax} 点。`);
  }
  if (rules?.skillBudget !== undefined && skillSpent > rules.skillBudget) issues.push(`技能购点超出 ${skillSpent - rules.skillBudget} 点，请减少技能投入。`);
  for (const skill of character.skills) {
    if (skill.value < skill.baseValue) issues.push(`${skill.name}低于基础值，请核对基础值或最终值。`);
    if (rules?.skillMax !== undefined && skill.value > rules.skillMax) issues.push(`${skill.name}超出技能上限 ${rules.skillMax}，请减少 ${skill.value - rules.skillMax} 点。`);
  }
  const missingRecommended = briefing?.recommendedSkills.filter((name) => !character.skills.some((skill) => skill.name === name && skill.value > skill.baseValue)) ?? [];
  const allocation = auditSkillAllocation(character, briefing);
  issues.push(...allocation.issues);
  return { characteristicSpent, skillSpent, issues, missingRecommended, allocation };
}

/** Finalizing a library card and assigning it to a seat have different preconditions. */
export function evaluateCharacterReadiness(character: Coc7Character, briefing?: CharacterBriefingV1) {
  const errors: string[] = [];
  if (!character.name.trim() || /^(新调查员|未命名(?:调查员)?|new investigator|unnamed investigator)$/iu.test(character.name.trim())) {
    errors.push("请给调查员取一个名字。");
  }
  if (characteristicKeySchema.options.some(key => {
    const score = character.characteristics[key];
    return !Number.isInteger(score) || score <= 0 || score > 100;
  })) errors.push("请填写九项有效属性（1–100）。");
  if (!character.occupation.trim()) errors.push("请选择或填写职业。");
  const audit = auditCharacterCreation(character, briefing);
  const warnings = [...audit.issues, ...audit.missingRecommended.map(name => `本团推荐技能：${name}。`)];
  return { ready: errors.length === 0, errors, warnings };
}

/** Public briefing only. Never give the character model a module package, keeper notes, or source. */
export function characterPromptWithBriefing(prompt: string, briefing?: CharacterBriefingV1): string {
  const publicBriefing = briefing && characterBriefingSchema.innerType().strip().parse(briefing);
  const referenceOccupationProfiles = occupationProfiles.map(profile => ({
    name: profile.name, formula: profile.formula, creditMin: profile.creditMin, creditMax: profile.creditMax,
    skills: profile.skills, choices: profile.choices,
    ...("allowedFormulas" in profile ? { id: profile.id, allowedFormulas: profile.allowedFormulas } : {}),
  }));
  return JSON.stringify({ playerConcept: prompt, ...(publicBriefing ? { keeperConfirmedPublicBriefing: publicBriefing } : {}), referenceOccupationProfiles,
    guidance: "按本团公开要求生成可修改的角色草稿。creation.occupationProfile 只接受作家、记者、教授、医生；其他职业留空，保留职业显示名，由程序计算预算。遵守所选职业的公式、信用范围和技能选项。优先从职业点支付信用下限。八项属性总点不含幸运。enforceLimits 为 false 时忽略房规点数上限。完整分配以车卡页核算为准。不要从模组名称推断秘密剧情。" });
}
