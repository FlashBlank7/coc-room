import {
  normalizeCoc7SkillName, readChargenExtension, resolveFullSetRerollLimit, writeChargenExtension,
  type CharacterBriefingV1, type Coc7Character, type SessionZeroBriefV1,
} from "@coc-room/protocol";
import { deriveCoc7Stats } from "../character-derivation";
import { findOccupationProfile, occupationCatalog, type OccupationEntry } from "./occupation-catalog";
import { CHARACTERISTIC_DIFF_LABELS, commitClassicRollSet, CORE_CHARACTERISTIC_KEYS, readClassicRollSetNumber, rollAllClassicCharacteristics, updateBaseCharacteristics } from "./chargen-rules-engine";

const startingOrder = ["journalist", "police_detective", "doctor", "professor", "antiquarian", "soldier_veteran"];
const aliases: Record<string, string[]> = {
  journalist: ["调查记者", "記者"], professor: ["学者", "學者"], doctor: ["醫生", "医师"],
  police_detective: ["警察", "巡警"], antiquarian: ["古董商"], soldier_veteran: ["军人", "退伍军人"],
};

// 仅按公开动机和技能排序。没有推荐资料时，保留覆盖不同玩法的起步职业。
export function rankQuickOccupations(brief?: SessionZeroBriefV1, briefing?: CharacterBriefingV1) {
  const skills = new Set([...(brief?.charCreationRules?.recommendedSkills ?? []),
    ...(briefing?.recommendedSkills ?? [])].map(normalizeCoc7SkillName));
  const hooks = brief?.investigatorHooks ?? [];
  const recommended = new Set(hooks.flatMap(hook => hook.recommendedOccupations ?? []));
  const story = hooks.map(hook => hook.title + " " + hook.summary).join("\n");
  return occupationCatalog.map(profile => {
    const names = [...profile.name.split("／"), ...(aliases[profile.id] ?? [])];
    const matches = profile.skillSlots.flatMap(slot => slot.kind === "fixed" ? [slot.skill] : slot.options)
      .filter(skill => [skill.name, skill.specialization].some(name => name && skills.has(normalizeCoc7SkillName(name))));
    const affinity = names.some(name => recommended.has(name)) ? 20 : names.some(name => story.includes(name)) ? 4 : 0;
    const order = startingOrder.indexOf(profile.id);
    return { profile, score: affinity + matches.length, order: order < 0 ? startingOrder.length : order };
  }).sort((a, b) => b.score - a.score || a.order - b.order);
}

export function quickProfile(character: Coc7Character) {
  return findOccupationProfile(readChargenExtension(character)?.occupationRef?.profileId ?? character.occupation);
}

// 模组的单项建议只用于购点预设。KP 明确设置的上下限优先，不限制手动填写。
function purchaseLimits(brief?: SessionZeroBriefV1, briefing?: CharacterBriefingV1) {
  const limits = briefing?.enforceLimits === false ? undefined : briefing;
  const min = Math.max(1, limits?.characteristicMin ?? 1);
  const max = limits?.characteristicMax ?? 100;
  const rules = brief?.charCreationRules;
  const caps = new Map(Object.entries(rules?.attributeCaps ?? {}).map(([k, value]) => [k.toLowerCase(), value]));
  const ceiling = (key: typeof CORE_CHARACTERISTIC_KEYS[number]) => Math.min(max,
    Math.max(min, caps.get(key) ?? caps.get(CHARACTERISTIC_DIFF_LABELS[key]) ?? max));
  const capacity = CORE_CHARACTERISTIC_KEYS.reduce((total, key) => total + ceiling(key), 0);
  const budget = Math.min(limits?.characteristicBudget ?? rules?.pointBuyBudget ?? 480, capacity);
  return { min, ceiling, budget };
}

export function quickBudget(brief?: SessionZeroBriefV1, briefing?: CharacterBriefingV1) {
  return purchaseLimits(brief, briefing).budget;
}

// 八项购点与幸运分开。按房规下限起算，优先照顾职业所需属性，遇到上限就顺延。
export function quickPointBuy(character: Coc7Character, profile: OccupationEntry, focus: boolean,
  brief?: SessionZeroBriefV1, briefing?: CharacterBriefingV1) {
  const { min, ceiling, budget } = purchaseLimits(brief, briefing);
  if (budget < min * 8) return undefined;
  const secondary = profile.allowedFormulas[0]?.split("+")[1]?.slice(0, 3).toLowerCase();
  const priority = ["edu", secondary ?? "int", "int", "pow", "dex", "con", "app", "siz", "str"];
  const keys = [...CORE_CHARACTERISTIC_KEYS].sort((a, b) => priority.indexOf(a) - priority.indexOf(b));
  const scores = { ...character.characteristics };
  for (const key of keys) scores[key] = min;
  let left = budget - 8 * min;
  for (const key of keys.slice(0, focus ? 2 : 0)) {
    const bonus = Math.min(ceiling(key) - min, Math.floor(left / 10), 20);
    scores[key] += bonus;
    left -= bonus;
  }
  while (left > 0) {
    for (const key of keys) if (scores[key] < ceiling(key) && left > 0) { scores[key]++; left--; }
  }
  const next = writeChargenExtension(updateBaseCharacteristics(character, scores), ext => ({
    ...ext, characteristicMethod: "manual",
  }));
  return { ...next, derived: deriveCoc7Stats({ ...next, initializeResources: true }) };
}

export function canRollQuickSet(character: Coc7Character, inRoom: boolean, briefing?: CharacterBriefingV1) {
  const limit = inRoom ? resolveFullSetRerollLimit(briefing) : -1;
  const records = readChargenExtension(character)?.characteristicRolls ?? [];
  return records.length <= 1991 && (limit === -1 || readClassicRollSetNumber(character) <= limit);
}

export function rollQuickSet(character: Coc7Character) {
  return commitClassicRollSet(character, rollAllClassicCharacteristics().records, readClassicRollSetNumber(character) + 1);
}
