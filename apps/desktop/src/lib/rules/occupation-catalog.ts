import { z } from "zod";
import { entityIdSchema } from "@coc-room/protocol";

export const OCCUPATION_PACK_ID = "coc-room.occupations";
export const OCCUPATION_CATALOG_REVISION = "1";
export const occupationFormulaSchema = z.enum(["EDU*4", "EDU*2+STR*2", "EDU*2+DEX*2", "EDU*2+APP*2", "EDU*2+POW*2", "EDU*2+INT*2"]);
export type OccupationFormula = z.infer<typeof occupationFormulaSchema>;
export const occupationSkillSpecSchema = z.object({
  key: entityIdSchema, name: z.string().trim().min(1).max(120),
  base: z.union([z.number().int().min(0).max(100), z.literal("edu"), z.literal("half-dex")]),
  specialization: z.string().trim().min(1).max(120).optional(),
}).strict();
export type OccupationSkillSpec = z.infer<typeof occupationSkillSpecSchema>;
export const occupationSkillSlotSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("fixed"), skill: occupationSkillSpecSchema }).strict(),
  z.object({ kind: z.literal("choice"), id: entityIdSchema, count: z.number().int().min(1).max(8),
    options: z.array(occupationSkillSpecSchema).max(100), allowAny: z.boolean(), label: z.string().trim().min(1).max(500),
  }).strict(),
]);
export const occupationEntrySchema = z.object({
  id: entityIdSchema, packId: entityIdSchema, revision: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(160), era: z.enum(["1920s", "modern", "universal"]), summary: z.string().trim().min(1).max(2_000),
  source: z.string().trim().min(1).max(2_000),
  provenance: z.object({ kind: z.enum(["official", "adapted"]), source: z.string().trim().min(1).max(2_000), url: z.string().url().max(2_000).optional(), notes: z.string().max(2_000).optional() }).strict(),
  allowedFormulas: z.array(occupationFormulaSchema).min(1).max(6),
  creditRatingRange: z.tuple([z.number().int().min(0).max(99), z.number().int().min(0).max(99)]),
  skillSlots: z.array(occupationSkillSlotSchema).min(1).max(20), recommendedWeapons: z.array(entityIdSchema).max(40),
}).strict().superRefine((entry, context) => {
  const fail = (path: (string | number)[], message: string) => context.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (entry.creditRatingRange[0] > entry.creditRatingRange[1]) fail(["creditRatingRange"], "credit minimum must not exceed maximum");
  if (new Set(entry.allowedFormulas).size !== entry.allowedFormulas.length) fail(["allowedFormulas"], "duplicate formula");
  if (new Set(entry.recommendedWeapons).size !== entry.recommendedWeapons.length) fail(["recommendedWeapons"], "duplicate weapon recommendation");
  const fixed = entry.skillSlots.flatMap(slot => slot.kind === "fixed" ? [slot.skill.key] : []);
  if (new Set(fixed).size !== fixed.length) fail(["skillSlots"], "duplicate fixed skill");
  const choiceIds = entry.skillSlots.flatMap(slot => slot.kind === "choice" ? [slot.id] : []);
  if (new Set(choiceIds).size !== choiceIds.length) fail(["skillSlots"], "duplicate choice slot id");
  if (!fixed.includes("credit-rating")) fail(["skillSlots"], "credit rating must be a fixed occupation skill");
  const size = entry.skillSlots.reduce((sum, slot) => sum + (slot.kind === "fixed" ? 1 : slot.count), 0);
  if (size !== 9) fail(["skillSlots"], "occupation requires eight skills and credit rating");
  entry.skillSlots.forEach((slot, index) => {
    if (slot.kind !== "choice") return;
    const keys = slot.options.map(skill => skill.key);
    if (new Set(keys).size !== keys.length) fail(["skillSlots", index, "options"], "duplicate choice option");
    if (!slot.allowAny && keys.filter(key => !fixed.includes(key)).length < slot.count) fail(["skillSlots", index], "not enough distinct choice options outside fixed skills");
  });
});
export type OccupationEntry = z.infer<typeof occupationEntrySchema>;

const skill = (key: string, name: string, base: OccupationSkillSpec["base"], specialization?: string): OccupationSkillSpec => ({ key, name, base, ...(specialization ? { specialization } : {}) });
export const occupationSkills = {
  credit: skill("credit-rating", "信用评级", 0), literature: skill("art-literature", "艺术/手艺（文学）", 5), photography: skill("art-photography", "艺术/手艺（摄影）", 5),
  history: skill("history", "历史", 5), library: skill("library-use", "图书馆使用", 20), language: skill("language-other", "外语", 1), ownLanguage: skill("language-own", "母语", "edu"),
  psychology: skill("psychology", "心理学", 10), natural: skill("natural-world", "自然学", 10), occult: skill("occult", "神秘学", 5),
  charm: skill("charm", "魅惑", 15), fastTalk: skill("fast-talk", "话术", 5), intimidate: skill("intimidate", "恐吓", 15), persuade: skill("persuade", "说服", 10),
  firstAid: skill("first-aid", "急救", 30), latin: skill("language-latin", "外语", 1, "拉丁语"), medicine: skill("medicine", "医学", 1), biology: skill("science-biology", "科学", 1, "生物学"), pharmacy: skill("science-pharmacy", "科学", 1, "药学"),
  spot: skill("spot-hidden", "侦查", 25), listen: skill("listen", "聆听", 20), stealth: skill("stealth", "潜行", 20), law: skill("law", "法律", 5), accounting: skill("accounting", "会计", 5),
  drive: skill("drive-auto", "汽车驾驶", 20), brawl: skill("fighting-brawl", "斗殴", 25), handgun: skill("firearms-handgun", "射击", 20, "手枪"), rifle: skill("firearms-rifle-shotgun", "射击", 25, "步枪/霰弹枪"),
  axe: skill("fighting-axe", "格斗", 15, "斧"), sword: skill("fighting-sword", "格斗", 20, "剑"), spear: skill("fighting-spear", "格斗", 20, "矛"),
  submachineGun: skill("firearms-submachine-gun", "射击", 15, "冲锋枪"), throw: skill("throw", "投掷", 20),
  dodge: skill("dodge", "闪避", "half-dex"), climb: skill("climb", "攀爬", 20), track: skill("track", "追踪", 10), survival: skill("survival", "生存", 10, "野外"), navigate: skill("navigate", "导航", 10),
  mechanical: skill("mechanical-repair", "机械维修", 10), electrical: skill("electrical-repair", "电气维修", 10), operate: skill("operate-heavy-machinery", "操作重型机械", 1), physics: skill("science-physics", "科学", 1, "物理学"),
  anthropology: skill("anthropology", "人类学", 1), archaeology: skill("archaeology", "考古学", 1), appraise: skill("appraise", "估价", 5), sleight: skill("sleight-of-hand", "妙手", 10), locksmith: skill("locksmith", "锁匠", 1),
  computer: skill("computer-use", "计算机使用", 5), electronics: skill("electronics", "电子学", 1), chemistry: skill("science-chemistry", "科学", 1, "化学"), forensics: skill("science-forensics", "科学", 1, "法证学"),
} satisfies Record<string, OccupationSkillSpec>;
const s = occupationSkills;
const social = [s.charm, s.fastTalk, s.intimidate, s.persuade];
const fixed = (spec: OccupationSkillSpec) => ({ kind: "fixed" as const, skill: spec });
const choice = (id: string, count: number, options: OccupationSkillSpec[], label: string, allowAny = false) => ({ kind: "choice" as const, id, count, options, label, allowAny });
const free = (count: number) => choice("personal", count, [], `另选 ${count} 项符合人物经历的技能。`, true);
const reference = "Chaosium CoC 7e occupation references; project starting-profile adaptation";
function profile(id: string, name: string, summary: string, range: [number, number], skills: OccupationSkillSpec[], choices: ReturnType<typeof choice>[], options: { formulas?: OccupationFormula[]; era?: OccupationEntry["era"]; weapons?: string[]; official?: boolean; url?: string } = {}): OccupationEntry {
  const source = options.official ? "Call of Cthulhu 7e occupation reference (Chaosium / licensed Roll20)" : reference;
  return occupationEntrySchema.parse({ id, name, packId: OCCUPATION_PACK_ID, revision: OCCUPATION_CATALOG_REVISION, era: options.era ?? "universal", summary, source,
    provenance: { kind: options.official ? "official" : "adapted", source, ...(options.url ? { url: options.url } : {}), ...(!options.official ? { notes: "项目起步配置；技能组合、公式选项与信用范围为可审核改编，须由 KP 按时代确认。" } : {}) },
    allowedFormulas: options.formulas ?? ["EDU*4"], creditRatingRange: range, skillSlots: [...skills.map(fixed), fixed(s.credit), ...choices], recommendedWeapons: options.weapons ?? [],
  });
}

/** Only the four existing profiles claim the established reference; other entries explicitly disclose adaptation. */
export const occupationCatalog: readonly OccupationEntry[] = [
  profile("author", "作家", "以写作、资料研究与语言能力调查。", [9, 30], [s.literature, s.history, s.library, s.language, s.ownLanguage, s.psychology], [choice("world-or-occult", 1, [s.natural, s.occult], "选择自然学或神秘学。"), free(1)], { official: true, url: "https://www.chaosium.com/investigator-occupations/" }),
  profile("journalist", "记者", "采访、摄影并从公开资料追查线索。", [9, 30], [s.photography, s.history, s.library, s.ownLanguage, s.psychology], [choice("interpersonal", 1, social, "选择一项交涉技能。"), free(2)], { official: true, url: "https://www.chaosium.com/investigator-occupations/" }),
  profile("professor", "教授", "以学科专长、语言与文献研究提供支持。", [20, 70], [s.library, s.language, s.ownLanguage, s.psychology], [free(4)], { official: true, url: "https://www.chaosium.com/investigator-occupations/" }),
  profile("doctor", "医生", "提供诊疗、急救与生物药学知识。", [30, 80], [s.firstAid, s.latin, s.medicine, s.psychology, s.biology, s.pharmacy], [free(2)], { official: true, url: "https://roll20.net/compendium/coc/Doctor%20of%20Medicine" }),
  profile("private_investigator", "私家侦探", "跟踪、询问并检索民间案件资料。", [9, 30], [s.spot, s.listen, s.library, s.psychology, s.law, s.stealth], [choice("interpersonal", 1, social, "选择一项交涉技能。"), free(1)], { formulas: ["EDU*2+DEX*2", "EDU*2+STR*2"], weapons: ["revolver-38", "small-knife"] }),
  profile("police_detective", "警探", "运用法律、询问与现场调查经验办案。", [20, 50], [s.law, s.listen, s.spot, s.psychology, s.handgun, s.brawl], [choice("interpersonal", 1, social, "选择一项交涉技能。"), free(1)], { formulas: ["EDU*2+DEX*2", "EDU*2+STR*2"], weapons: ["revolver-38", "handgun-9mm", "baton"] }),
  profile("antiquarian", "古董收藏家", "辨识古物，查阅历史并鉴别价值。", [30, 70], [s.appraise, s.history, s.library, s.language, s.spot, s.archaeology], [choice("interpersonal", 1, social, "选择一项交涉技能。"), free(1)]),
  profile("librarian", "图书馆员", "善于文献编目、检索及语言资料。", [9, 35], [s.accounting, s.library, s.language, s.ownLanguage, s.history], [free(3)]),
  profile("soldier_veteran", "军人／退伍军人", "具备野外行动、武器与战地急救经验。", [9, 30], [s.brawl, s.rifle, s.firstAid, s.stealth, s.survival, s.dodge], [free(2)], { formulas: ["EDU*2+STR*2", "EDU*2+DEX*2"], weapons: ["bolt-action-rifle", "handgun-45", "small-knife"] }),
  profile("nurse_paramedic", "护士／急救员", "提供一线护理、急救与患者观察。", [9, 30], [s.firstAid, s.medicine, s.psychology, s.biology, s.pharmacy, s.listen], [free(2)], { formulas: ["EDU*4", "EDU*2+DEX*2"] }),
  profile("lawyer", "律师", "解读法律、谈判并梳理案卷证据。", [30, 80], [s.law, s.library, s.accounting, s.psychology, s.persuade, s.ownLanguage], [free(2)]),
  profile("clergy", "神职人员", "了解社群、信仰传统并提供精神支持。", [9, 60], [s.history, s.library, s.listen, s.psychology, s.ownLanguage, s.persuade], [free(2)], { formulas: ["EDU*4", "EDU*2+POW*2"] }),
  profile("dilettante", "富家子弟／业余爱好者", "以社交资源与个人兴趣参与调查。", [50, 99], [s.charm, s.language, s.ownLanguage, s.appraise, s.drive], [free(3)], { formulas: ["EDU*2+APP*2"] }),
  profile("engineer", "工程师", "运用机械、电气与专业技术调查设备故障。", [30, 60],
    [s.mechanical, s.electrical, s.operate, s.library, s.drive],
    [choice("technical-specialty", 1, [s.physics, s.chemistry, skill("art-drafting", "艺术/手艺", 5, "制图")], "从物理学、化学或工程制图中选一项专长。"), free(2)],
    { formulas: ["EDU*4", "EDU*2+INT*2"] }),
  profile("occultist", "神秘学者", "研究民俗、仪式和神秘学文献；不预授神话知识。", [9, 65], [s.occult, s.history, s.library, s.language, s.anthropology, s.psychology], [free(2)]),
  profile("criminal", "罪犯", "具备潜入、估价与街头交涉经验。", [0, 65], [s.stealth, s.spot, s.sleight, s.locksmith, s.appraise, s.brawl], [choice("interpersonal", 1, social, "选择一项交涉技能。"), free(1)], { formulas: ["EDU*2+DEX*2", "EDU*2+STR*2", "EDU*2+APP*2"], weapons: ["small-knife", "brass-knuckles"] }),
  profile("hacker_it", "黑客／IT 专家", "使用计算机、电子技术与资料检索调查。", [9, 60], [s.computer, s.electronics, s.electrical, s.library, s.physics, s.spot], [free(2)], { formulas: ["EDU*4", "EDU*2+INT*2"], era: "modern" }),
  profile("forensic_scientist", "法证科学家", "检验物证，分析化学、生物与法证线索。", [20, 60], [s.forensics, s.chemistry, s.biology, s.medicine, s.spot, s.library], [free(2)], { era: "modern" }),
  profile("photographer", "摄影师", "通过摄影、观察与器材知识记录证据。", [9, 40], [s.photography, s.spot, s.psychology, s.electrical, s.library, s.stealth], [free(2)], { formulas: ["EDU*2+DEX*2", "EDU*4"] }),
  profile("hunter_guide", "猎人／向导", "擅长野外生存、追踪、导航与猎具使用。", [0, 20], [s.rifle, s.natural, s.navigate, s.track, s.survival, s.stealth], [free(2)], { formulas: ["EDU*2+DEX*2", "EDU*2+STR*2"], weapons: ["hunting-rifle", "shotgun-12-double", "small-knife"] }),
];

export function findOccupationProfile(idOrName: string): OccupationEntry | undefined {
  return occupationCatalog.find(entry => entry.id === idOrName || entry.name === idOrName);
}
