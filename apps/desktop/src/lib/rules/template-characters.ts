import {
  coc7CharacterSchema, coc7CharacteristicsSchema, pregenCharacterBlueprintV2Schema, writeChargenExtension,
  type CharacterTitleV1, type Coc7Character, type Coc7Characteristics, type Coc7Skill,
  type ModulePackageV2, type PregenCharacterBlueprintV2,
} from "@coc-room/protocol";
import { deriveCoc7Stats } from "../character-derivation";
import { allocateRecommendedSkills } from "../character-skill-allocation";
import { captureChargenBaseline } from "./chargen-rules-engine";
import { resolveModuleSourceTier } from "./official-modules";
import { occupationSkills } from "./occupation-catalog";
import { createWeaponInstanceFromCatalog, WEAPON_CATALOG } from "./weapon-catalog";

type CardOwner = { ownerPeerId?: string; playerName?: string };
type ModuleMeta = CardOwner & {
  moduleId: string; revision: number; sourceTier?: CharacterTitleV1["sourceTier"];
  items?: ReadonlyArray<Pick<ModulePackageV2["items"][number], "id" | "publicName" | "publicAppearance">>;
} & ({ title: string } | { metadata: Pick<ModulePackageV2["metadata"], "title"> });

function createCard(name: string, occupation: string, age: number, characteristics: Coc7Characteristics,
  skills: Coc7Skill[], owner: CardOwner): Coc7Character {
  return {
    schemaVersion: 1, id: crypto.randomUUID(), name, occupation, age, ownerPeerId: owner.ownerPeerId ?? "local",
    playerName: owner.playerName ?? "玩家", birthplace: "", residence: "", notes: "", extensions: {},
    characteristics, skills, derived: deriveCoc7Stats({ age, characteristics, skills }),
    status: { majorWound: false, temporaryInsanity: false, indefiniteInsanity: false, unconscious: false, dying: false },
    background: { personalDescription: "", ideologyAndBeliefs: "", treasuredPossessions: "", traits: "", significantPeople: "",
      meaningfulLocations: "", injuriesAndScars: "", phobiasAndManias: "", arcaneTomesSpellsAndArtifacts: "", encountersWithStrangeEntities: "" },
    inventory: [], updatedAt: new Date().toISOString(),
  };
}

const characteristicNames: Record<string, keyof Coc7Characteristics> = {
  力量: "str", 体质: "con", 体型: "siz", 敏捷: "dex", 外貌: "app", 智力: "int", 意志: "pow", 教育: "edu", 幸运: "luck",
  體質: "con", 體型: "siz", 幸運: "luck",
};
const midpoint: Coc7Characteristics = { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 };

function suppliedCharacteristics(values: Record<string, number>): Partial<Coc7Characteristics> {
  const characteristics: Partial<Coc7Characteristics> = {};
  for (const [label, value] of Object.entries(values)) {
    const normalized = label.normalize("NFKC").trim().toLowerCase();
    const key = Object.hasOwn(midpoint, normalized) ? normalized as keyof Coc7Characteristics
      : Object.hasOwn(characteristicNames, normalized) ? characteristicNames[normalized] : undefined;
    if (!key) continue;
    if (Object.hasOwn(characteristics, key)) throw new Error(`预设卡的属性重复：${label}`);
    characteristics[key] = value;
  }
  return characteristics;
}

/** 现场认领只认可原卡实有的八项核心属性，幸运可缺省。离线编辑仍可打开残缺模板。 */
export function validatePregenCharacterStats(pregen: Pick<PregenCharacterBlueprintV2, "characteristics">): void {
  const supplied = suppliedCharacteristics(pregen.characteristics);
  const result = coc7CharacteristicsSchema.safeParse({ luck: midpoint.luck, ...supplied });
  if (!result.success || Object.entries(result.data).some(([key, value]) => key !== "luck" && value <= 0)) {
    throw new Error("该预设角色卡仍有核心属性待守秘人在备团台补齐，暂不可直接认领。");
  }
}

function pregenSkills(values: Record<string, number>, characteristics: Coc7Characteristics): Coc7Skill[] {
  return Object.entries(values).map(([name, value], index) => {
    const normalized = name.normalize("NFKC").trim().toLowerCase();
    const known = Object.values(occupationSkills).find(skill => {
      const label = skill.specialization ? `${skill.name}(${skill.specialization})` : skill.name;
      return skill.key === normalized || label.normalize("NFKC").toLowerCase() === normalized
        || (skill.key === "fighting-brawl" && normalized === "格斗(斗殴)");
    });
    const base = known?.base ?? 0;
    const baseValue = base === "edu" ? characteristics.edu : base === "half-dex" ? Math.floor(characteristics.dex / 2) : base;
    return { id: `pregen-skill-${index}`, name: known?.name ?? name, specialization: known?.specialization,
      baseValue, value, checked: false, ...(typeof base === "string" ? { baseSource: base } : {}) };
  });
}

function attachWeapons(card: Coc7Character, ids: readonly string[]): Coc7Character {
  const skills = [...card.skills];
  const weapons = ids.map(id => {
    const entry = WEAPON_CATALOG.find(item => item.id === id);
    if (!entry) throw new Error(`未找到模板武器：${id}`);
    const spec = Object.values(occupationSkills).find(item => item.key === entry.skillKey);
    let linked = skills.find(item => item.id === entry.skillKey || (spec && item.name === spec.name && item.specialization === spec.specialization));
    if (!linked && spec && typeof spec.base === "number") {
      linked = { id: spec.key, name: spec.name, specialization: spec.specialization, baseValue: spec.base, value: spec.base, checked: false };
      skills.push(linked);
    }
    return createWeaponInstanceFromCatalog(entry, linked?.id);
  });
  return writeChargenExtension({ ...card, skills }, ext => ({ ...ext, weapons }));
}

/** Module stats are often partial. Neutral scores fill only missing characteristics.
 * Keep the entire public text when it exceeds the character background field's limit. */
export function convertModuleV2PregenToCharacter(input: PregenCharacterBlueprintV2, moduleMeta: ModuleMeta) {
  const pregen = pregenCharacterBlueprintV2Schema.parse(input);
  const characteristics = coc7CharacteristicsSchema.parse({ ...midpoint, ...suppliedCharacteristics(pregen.characteristics) });
  const skills = pregenSkills(pregen.skills, characteristics);
  const title = "title" in moduleMeta ? moduleMeta.title : moduleMeta.metadata.title;
  let character = createCard(pregen.name, pregen.occupation, 25, characteristics, skills, moduleMeta);
  character.background.personalDescription = pregen.publicBackstory.slice(0, 4000);
  character.notes = pregen.publicBackstory.slice(4000);
  character.inventory = pregen.initialItemIds.map(id => {
    const item = moduleMeta.items?.find(candidate => candidate.id === id);
    return { id, name: item?.publicName.slice(0, 160) ?? "模组起始物品", quantity: 1,
      description: item?.publicAppearance.slice(0, 4000) ?? "", equipped: false };
  });
  character = attachWeapons(character, ["weapon-unarmed"]);
  character = writeChargenExtension(character, ext => ({ ...ext, characteristicMethod: "template", titles: [{
    id: "pregen-title", label: pregen.occupation, sourceTitle: title, grantKind: "template", equipped: true,
    sourceTier: resolveModuleSourceTier(title, moduleMeta.sourceTier), moduleId: moduleMeta.moduleId, moduleRevision: moduleMeta.revision,
  }] }));
  return { character: captureChargenBaseline(coc7CharacterSchema.parse(character)), secretHook: pregen.secretHook };
}

interface TemplateSpec {
  id: string; label: string; sourceTitle: string; name: string; profile: string; age: number;
  characteristics: Coc7Characteristics; weaponIds: string[]; keepsake: string; belief: string; person: string; introduction: string;
}

// Original investigators suggested by each scenario's setting. No published pregen text or scenario secrets.
const archetypes: TemplateSpec[] = [
  { id: "landlady-assistant", label: "好奇的房东助手", sourceTitle: "死去的房客", name: "艾达·里德", profile: "engineer", age: 24,
    characteristics: { str: 55, con: 65, siz: 50, dex: 70, app: 45, int: 70, pow: 55, edu: 55, luck: 60 }, weaponIds: ["baton"],
    keepsake: "一串有颜色标记的旧钥匙，蓝色那把开的是母亲从前住的房间。", belief: "一扇门打不开，总得先问问门里的人。",
    person: "房东太太总替夜班房客留一盏灯，她教我认得每个人上楼的脚步声。", introduction: "锅炉常在半夜熄火。艾达提着灯去地下室，路过二楼时，总顺便看一眼窗边有没有哪双鞋还湿着。" },
  { id: "investigative-reporter", label: "调查记者", sourceTitle: "鬼屋", name: "露丝·巴克", profile: "journalist", age: 29,
    characteristics: { str: 45, con: 60, siz: 55, dex: 65, app: 60, int: 75, pow: 60, edu: 65, luck: 50 }, weaponIds: ["small-knife"],
    keepsake: "一张被报馆退回的照片。背面写着受访者真正的名字。", belief: "受访者有权在付印前改掉一句话。",
    person: "替她守夜洗相片的学徒，每逢灯亮都把第一张印样留给她。", introduction: "露丝在相机包里另放一双软底鞋。拍完编辑要的门面，她通常还要走一趟后楼梯。" },
  { id: "down-at-heel-detective", label: "落魄私家侦探", sourceTitle: "黑暗边缘", name: "埃利斯·肖", profile: "private_investigator", age: 38,
    characteristics: { str: 60, con: 55, siz: 65, dex: 60, app: 40, int: 75, pow: 65, edu: 55, luck: 45 }, weaponIds: ["revolver-38"],
    keepsake: "一枚洗衣房的铜筹，背面是女儿拿钉子刻的一个歪字。", belief: "哪怕委托已经撤销，也得把人平安送到门口。",
    person: "老搭档改行开了洗衣房，仍会把后门钥匙放在窗台下。", introduction: "事务所的玻璃门裂了一角。埃利斯把营业时间贴在裂缝上，给刚进门的人倒好第二杯咖啡。" },
  { id: "emergency-surgeon", label: "急诊外科医生", sourceTitle: "死光", name: "海伦·沃德", profile: "doctor", age: 36,
    characteristics: { str: 45, con: 60, siz: 50, dex: 75, app: 55, int: 70, pow: 65, edu: 80, luck: 50 }, weaponIds: ["small-knife"],
    keepsake: "一只停在凌晨三点的怀表。那天清晨，她接生的孩子终于哭出了声。", belief: "在病人面前谈论他的时候，要让他也听得懂。",
    person: "县医院的夜班护士，两人只靠交换一眼就知道谁去叫家属。", introduction: "出诊包最后一个夹层里放着两块糖。海伦给小病人一块，也给在门口发抖的大人一块。" },
  { id: "folklore-researcher", label: "民俗古籍研究员", sourceTitle: "绯红书信", name: "沈素秋", profile: "occultist", age: 32,
    characteristics: { str: 45, con: 55, siz: 50, dex: 55, app: 60, int: 75, pow: 70, edu: 80, luck: 60 }, weaponIds: ["small-knife"],
    keepsake: "祖父用旧历纸糊的小簿，记着只有摆渡人才唱的几段调子。", belief: "给传说署名的时候，讲故事的人也该算一个作者。",
    person: "教她抄第一本家谱的姨母，至今还会寄来新听见的方言词。", introduction: "沈素秋习惯在田野笔记的第一页画厨房。谁坐在哪把椅子上说了那句话，她多年后还能记得。" },
  { id: "modern-detective", label: "现代刑侦警探", sourceTitle: "现代调查员原型", name: "陈霁", profile: "police_detective", age: 34,
    characteristics: { str: 60, con: 65, siz: 55, dex: 70, app: 50, int: 75, pow: 60, edu: 65, luck: 55 }, weaponIds: ["handgun-9mm"],
    keepsake: "一张塑封的公交月票。第一次独立办案那天，失主坚持让他收下作纪念。", belief: "笔录里每一个含糊的时间，都值得再走一遍。",
    person: "值班室的接线员师傅，能从一段沉默里听出对方还想说话。", introduction: "陈霁把几张空白路线图折在证件套后面。他喜欢请人用自己的笔，画出那天回家的路。" },
];

function archetypeTitle(spec: TemplateSpec): CharacterTitleV1 {
  return {
    id: spec.id, label: spec.label, sourceTitle: spec.sourceTitle, grantKind: "template", equipped: true,
    sourceTier: resolveModuleSourceTier(spec.sourceTitle, spec.id === "modern-detective" ? "custom" : undefined),
  };
}

function materialize(spec: TemplateSpec, owner: CardOwner): Coc7Character {
  let card = createCard(spec.name, spec.label, spec.age, { ...spec.characteristics }, [], owner);
  card.background = { ...card.background, personalDescription: spec.introduction, treasuredPossessions: spec.keepsake,
    ideologyAndBeliefs: spec.belief, significantPeople: spec.person };
  card = attachWeapons(card, ["weapon-unarmed", ...spec.weaponIds]);
  card = allocateRecommendedSkills(card, { occupationId: spec.profile, includeWeaponSkills: true }).character;
  card.occupation = spec.label;
  card.skills = card.skills.map(skill => ["母语", "外语"].includes(skill.name) && !skill.specialization
    ? { ...skill, specialization: skill.name === "母语" ? (["folklore-researcher", "modern-detective"].includes(spec.id) ? "汉语" : "英语") : "拉丁语" } : skill);
  card.derived = deriveCoc7Stats(card);
  card = writeChargenExtension(card, ext => ({ ...ext, characteristicMethod: "template", titles: [archetypeTitle(spec)] }));
  return captureChargenBaseline(coc7CharacterSchema.parse(card));
}

// Catalog lookup does not roll dice or allocate IDs. Claiming a template creates an independent card.
export const classicInvestigatorTemplates = archetypes.map(spec => ({
  id: spec.id, label: spec.label, sourceTitle: spec.sourceTitle,
  title: archetypeTitle(spec),
  createCharacter: (owner: CardOwner = {}) => materialize(spec, owner),
}));
