/** 仅用于技能匹配和显示，绝不改写原文、引文、偏移或自定义专长。 */
const aliases: Readonly<Record<string, readonly string[]>> = {
  理智: ["心智", "sanity", "san"],
  侦查: ["偵察", "偵查", "侦察", "識破", "识破", "spot hidden"],
  图书馆使用: ["圖書館使用", "圖書館利用", "library use"],
  聆听: ["聆聽", "listen"],
  心理学: ["心理學", "psychology"],
  精神分析: ["psychoanalysis"],
  说服: ["說服", "persuade"],
  话术: ["話術", "fast talk"],
  取悦: ["取悅", "魅惑", "charm"],
  恐吓: ["恐嚇", "intimidate"],
  信用评级: ["信用評級", "credit rating"],
  闪避: ["閃避", "dodge"],
  斗殴: ["格鬥", "格斗", "鬥毆", "格鬥(鬥毆)", "格斗(斗殴)", "fighting (brawl)", "brawl"],
  急救: ["first aid"],
  医学: ["醫學", "medicine"],
  神秘学: ["神秘學", "神祕學", "神祕学", "occult"],
  克苏鲁神话: ["克蘇魯神話", "cthulhu mythos"],
  潜行: ["潛行", "stealth"],
  追踪: ["追蹤", "track"],
  锁匠: ["鎖匠", "開鎖", "开锁", "locksmith"],
  历史: ["歷史", "history"],
  博物学: ["博物學", "natural world", "natural history"],
  会计: ["會計", "accounting"],
  人类学: ["人類學", "anthropology"],
  估价: ["估價", "鑑定", "鉴定", "appraise"],
  考古学: ["考古學", "archaeology", "archeology"],
  攀爬: ["climb"],
  计算机使用: ["計算機使用", "電腦使用", "电脑使用", "computer use"],
  汽车驾驶: ["汽車駕駛", "駕駛汽車", "驾驶汽车", "開車", "开车", "drive auto"],
  电气维修: ["電氣維修", "電器維修", "电器维修", "electrical repair"],
  机械维修: ["機械維修", "mechanical repair"],
  跳跃: ["跳躍", "jump"],
  法律: ["law"],
  导航: ["導航", "navigate"],
  骑术: ["騎術", "ride"],
  妙手: ["sleight of hand"],
  游泳: ["swim"],
  投掷: ["投擲", "throw"],
  乔装: ["喬裝", "偽裝", "伪装", "disguise"],
};

function skillKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s_-]+/gu, "");
}

const canonicalSkills = new Map(Object.entries(aliases).flatMap(([skill, values]) =>
  [skill, ...values].map(alias => [skillKey(alias), skill] as const)));

export function normalizeCoc7SkillName(raw: string): string {
  return canonicalSkills.get(skillKey(raw)) ?? raw.trim();
}
