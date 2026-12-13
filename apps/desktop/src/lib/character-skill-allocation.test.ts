import { expect, it } from "vitest";
import { coc7CharacterSchema, type Coc7Character } from "@coc-room/protocol";
import { miniInvestigator } from "../test/scenarios/mini-investigation";
import { adjustFastSkillPoints, allocateFastSkillPreset, fastSkillPresets, allocateExistingSkillValues, allocateRecommendedSkills, applyOccupationProfile, auditSkillAllocation, enableSkillAllocation, recalculateAllocatedSkills, skillPointBudgets, updateLinkedSkillBases } from "./character-skill-allocation";
import { applyAgeRulesFromBase } from "./rules/chargen-rules-engine";
import { occupationCatalog } from "./rules/occupation-catalog";

function character(): Coc7Character {
  const enabled = enableSkillAllocation(structuredClone(miniInvestigator));
  return { ...enabled, creation: { ...enabled.creation!, occupationFormula: "edu2-dex2", occupationSkillIds: [enabled.skills[0]!.id], allocations: { [enabled.skills[0]!.id]: { occupation: 25, interest: 10 }, [enabled.skills[1]!.id]: { occupation: 0, interest: 30 } } } };
}

it("keeps base values outside both pools, lets interest bolster occupation skills, and follows changed attributes", () => {
  const investigator = character();
  expect(auditSkillAllocation(investigator)).toMatchObject({ occupation: 250, interest: 140, occupationSpent: 25, interestSpent: 40, issues: [] });
  investigator.characteristics.dex = 40;
  investigator.characteristics.int = 50;
  expect(skillPointBudgets(investigator)).toEqual({ occupation: 210, interest: 100 });
  expect(skillPointBudgets(investigator, { text: "房规", recommendedSkills: [], occupationBudget: 300, interestBudget: 80 })).toEqual({ occupation: 300, interest: 80 });
});

it("reports each pool's overage, non-occupation spending, missing budgets and mythos purchase", () => {
  const investigator = character();
  investigator.creation!.occupationSkillIds = [];
  expect(auditSkillAllocation(investigator, { text: "", recommendedSkills: [], occupationBudget: 20, interestBudget: 30 }).issues).toEqual([
    "侦查不是已选职业技能，请改用兴趣点或修正职业技能选择。", "职业点超出 5 点，请减少职业投入。", "兴趣点超出 10 点，请减少兴趣投入。",
  ]);
  investigator.creation!.occupationFormula = "custom";
  expect(auditSkillAllocation(investigator).issues.join()).toContain("还没有职业点预算");
  investigator.skills[0]!.name = "克苏鲁神话";
  expect(auditSkillAllocation(investigator).issues.join()).toContain("需要 KP 明确允许");
  expect(auditSkillAllocation(investigator, { text: "", recommendedSkills: [], allowMythos: true }).issues.join()).not.toContain("需要 KP 明确允许");
});

it("adds a career starting profile without erasing work, keeps selectable skills explicit, and accounts for credit", () => {
  const initial = character();
  const investigator = applyOccupationProfile(initial, "记者");
  expect(investigator.skills.find((skill) => skill.id === initial.skills[0]!.id)!.value).toBe(60);
  expect(investigator.skills.find((skill) => skill.name === "母语")!.baseValue).toBe(65);
  expect(investigator.creation!.occupationSkillIds).not.toContain(initial.skills[0]!.id);
  expect(auditSkillAllocation(investigator).issues.join()).toContain("职业下限 9");
  expect(applyOccupationProfile(investigator, "记者").skills).toHaveLength(investigator.skills.length);
});

it("reassigns imported investments within the occupational budget without changing final values", () => {
  const investigator = character();
  investigator.creation!.occupationSkillIds = investigator.skills.map((skill) => skill.id);
  const result = allocateExistingSkillValues(investigator, { text: "", recommendedSkills: [], occupationBudget: 40 });
  expect(result.skills).toEqual(investigator.skills);
  expect(auditSkillAllocation(result)).toMatchObject({ occupationSpent: 40, interestSpent: 25, issues: [] });
  const parsed = coc7CharacterSchema.parse(JSON.parse(JSON.stringify(result)));
  expect(parsed.creation).toEqual(result.creation);
  expect(coc7CharacterSchema.safeParse({ ...result, creation: { ...result.creation, allocations: { phantom: { occupation: 1, interest: 0 } } } }).success).toBe(false);
});

it("does not hide overspending by clamping displayed skill values, or silently accept an imported mismatch", () => {
  const investigator = character();
  investigator.creation!.allocations[investigator.skills[0]!.id] = { occupation: 80, interest: 20 };
  const updated = recalculateAllocatedSkills(investigator);
  expect(updated.skills[0]!.value).toBe(100);
  expect(auditSkillAllocation(updated).issues.join()).toContain("合计 125");
  expect(auditSkillAllocation(investigator).issues.join()).toContain("合计 125");
});

it("keeps a standard occupation incomplete until its selectable skills and language are supplied", () => {
  let investigator = applyOccupationProfile(character(), "记者");
  expect(auditSkillAllocation(investigator).issues.join()).toContain("还需 3 项");
  investigator.skills.push({ id: "skill-persuade", name: "说服", baseValue: 10, value: 10, checked: false }, { id: "skill-listen", name: "聆听", baseValue: 20, value: 20, checked: false });
  const credit = investigator.skills.find((skill) => skill.name === "信用评级")!;
  investigator.creation!.occupationSkillIds = investigator.skills.map((skill) => skill.id);
  investigator.creation!.allocations[credit.id] = { occupation: 9, interest: 0 };
  investigator = recalculateAllocatedSkills(investigator);
  expect(auditSkillAllocation(investigator).issues).toEqual(["请在母语的专攻中填写具体语言。"]);
  investigator.skills.find((skill) => skill.name === "母语")!.specialization = "日语";
  expect(auditSkillAllocation(investigator).issues).toEqual([]);
});

it("updates linked language and dodge bases while preserving investments and explicit house-rule bases", () => {
  let investigator = applyOccupationProfile(character(), "记者");
  const language = investigator.skills.find((skill) => skill.name === "母语")!;
  investigator.creation!.allocations[language.id] = { occupation: 5, interest: 0 };
  investigator.skills.push({ id: "skill-dodge", name: "闪避", baseValue: 30, baseSource: "half-dex", value: 40, checked: false });
  investigator.creation!.allocations["skill-dodge"] = { occupation: 0, interest: 10 };
  investigator.characteristics.edu = 70;
  investigator.characteristics.dex = 40;
  investigator = updateLinkedSkillBases(investigator);
  expect(investigator.skills.find((skill) => skill.id === language.id)).toMatchObject({ baseValue: 70, value: 75 });
  expect(investigator.skills.find((skill) => skill.id === "skill-dodge")).toMatchObject({ baseValue: 20, value: 30 });
  expect(investigator.skills[0]!).toMatchObject({ baseValue: 25, value: 60 });
});

it("syncs a teen's post-age EDU and DEX bases before recommended allocation", () => {
  const initial = { ...character(), age: 16 };
  initial.characteristics = { ...initial.characteristics, edu: 65, dex: 57 };
  initial.skills = [
    { id: "language", name: "母语", specialization: "英语", baseValue: 65, value: 65, checked: false },
    { id: "dodge", name: "闪避", baseValue: 30, value: 30, checked: false },
  ];
  initial.creation = { occupationFormula: "custom", occupationBudget: 10, interestBudget: 10,
    occupationSkillIds: ["language"], allocations: {} };
  const aged = applyAgeRulesFromBase(initial, { rng: () => 1 });
  expect(aged.characteristics.edu).toBe(60);
  const { character: updated, issues } = allocateRecommendedSkills(aged, { preserveManual: false });
  expect(updated.skills).toEqual([
    expect.objectContaining({ id: "language", baseSource: "edu", baseValue: 60, value: 70 }),
    expect.objectContaining({ id: "dodge", baseSource: "half-dex", baseValue: 28, value: 38 }),
  ]);
  expect(updated.creation?.allocations).toEqual({ language: { occupation: 10, interest: 0 }, dodge: { occupation: 0, interest: 10 } });
  expect(issues).toEqual([]);
  expect(aged.skills.map(skill => skill.baseValue)).toEqual([65, 30]);
});

it.each([["母语", "闪避"], ["Language (Own)", "Dodge"]])("syncs %s and %s bases with the default preservation setting after age and attribute changes", (languageName, dodgeName) => {
  const initial = { ...character(), age: 16 };
  initial.characteristics = { ...initial.characteristics, edu: 65, dex: 57 };
  initial.skills = [
    { id: "language", name: languageName, specialization: "英语", baseValue: 65, value: 65, checked: false },
    { id: "dodge", name: dodgeName, baseValue: 30, value: 30, checked: false },
  ];
  initial.creation = { occupationFormula: "custom", occupationBudget: 0, interestBudget: 0,
    occupationSkillIds: ["language"], allocations: {} };
  const aged = applyAgeRulesFromBase(initial, { rng: () => 1 });
  const before = structuredClone(aged);
  const result = allocateRecommendedSkills(aged);
  expect(result.character.skills).toEqual([
    expect.objectContaining({ id: "language", baseSource: "edu", baseValue: 60, value: 60 }),
    expect.objectContaining({ id: "dodge", baseSource: "half-dex", baseValue: 28, value: 28 }),
  ]);
  expect(result.character.creation?.allocations).toEqual({ language: { occupation: 0, interest: 0 }, dodge: { occupation: 0, interest: 0 } });
  expect(result.conflicts).toEqual([]);
  expect(coc7CharacterSchema.safeParse(result.character).success).toBe(true);
  expect(aged).toEqual(before);
});

it.each([
  { recorded: true, linked: false },
  { recorded: false, linked: false },
  { recorded: false, linked: true },
])("preserves purchased Dodge through age adjustment (recorded: $recorded, linked: $linked)", ({ recorded, linked }) => {
  const initial = { ...character(), age: 16 };
  initial.characteristics = { ...initial.characteristics, edu: 65, dex: 57 };
  initial.skills = [{ id: "dodge", name: "闪避", baseValue: 30, value: 50, checked: false,
    ...(linked ? { baseSource: "half-dex" as const } : {}) }];
  initial.creation = { occupationFormula: "custom", occupationBudget: 0, interestBudget: 20,
    occupationSkillIds: [], allocations: recorded ? { dodge: { occupation: 0, interest: 20 } } : {} };
  const aged = applyAgeRulesFromBase(initial, { rng: () => 1 });
  expect(aged.characteristics.edu).toBe(60);
  const before = structuredClone(aged);
  const result = allocateRecommendedSkills(aged);
  expect(result.character.skills[0]).toMatchObject({ baseSource: "half-dex", baseValue: 28, value: 48 });
  expect(result.character.creation?.allocations).toEqual({ dodge: { occupation: 0, interest: 20 } });
  expect(result.conflicts).toEqual([]);
  expect(coc7CharacterSchema.safeParse(result.character).success).toBe(true);
  expect(aged).toEqual(before);
});

it.each([true, false])("keeps explicitly manual house-rule bases and investments (preserveManual: %s)", (preserveManual) => {
  const initial = character();
  initial.skills = [
    { id: "language", name: "母语", specialization: "英语", baseValue: 25, value: 35, checked: false },
    { id: "dodge", name: "闪避", baseValue: 15, value: 35, checked: false },
  ];
  initial.creation = { occupationFormula: "custom", occupationBudget: 10, interestBudget: 20,
    occupationSkillIds: ["language"], allocations: { language: { occupation: 10, interest: 0 }, dodge: { occupation: 0, interest: 20 } } };
  const result = allocateRecommendedSkills(initial, { preserveManual, manualSkillIds: ["language", "dodge"] });
  expect(result.character.skills).toEqual(initial.skills);
  expect(result.character.creation?.allocations).toEqual(initial.creation.allocations);
  expect(result.conflicts).toEqual([]);
});

it("checks language and linked bases for AI and custom occupations as well as built-in profiles", () => {
  const investigator = character();
  investigator.skills[0] = { ...investigator.skills[0]!, name: "母语", baseValue: 25, baseSource: "edu" };
  investigator.creation!.origin = "ai";
  expect(auditSkillAllocation(investigator).issues).toEqual(["请在母语的专攻中填写具体语言。", "母语基础值 25 与关联属性计算值 65 不符，请核对基础值来源。"]);
});

it("keeps a doctor's required specializations distinct and rejects an invented standard credit range", () => {
  const doctor = applyOccupationProfile(character(), "医生");
  expect(doctor.creation).toMatchObject({ occupationProfile: "医生", occupationFormula: "edu4", creditMin: 30, creditMax: 80 });
  expect(doctor.skills.filter((skill) => skill.name === "科学").map((skill) => skill.specialization)).toEqual(["生物学", "药学"]);
  expect(applyOccupationProfile(doctor, "医生").skills).toHaveLength(doctor.skills.length);
  doctor.creation!.creditMin = 9;
  doctor.creation!.creditMax = 45;
  expect(auditSkillAllocation(doctor).issues.join()).toContain("医生配置的公式或信用范围与职业参考不符");
  const pharmacy = doctor.skills.find((skill) => skill.specialization === "药学")!;
  doctor.creation!.occupationSkillIds = doctor.creation!.occupationSkillIds.filter((id) => id !== pharmacy.id);
  expect(auditSkillAllocation(doctor).issues.join()).toContain("科学（药学）");
});

it.each(fastSkillPresets)("fully funds $name with a legal occupation and deterministic, immutable output", ({ id }) => {
  const initial = character();
  const before = structuredClone(initial);
  const result = allocateFastSkillPreset(initial, id);
  expect(result.issues).toEqual([]);
  expect(result).toMatchObject({ ok: true, occupationRemaining: 0, interestRemaining: 0 });
  expect(auditSkillAllocation(result.character)).toMatchObject({ occupation: 260, interest: 140, occupationSpent: 260, interestSpent: 140, issues: [] });
  expect(result.character.creation?.occupationSkillIds).toHaveLength(9);
  expect(coc7CharacterSchema.safeParse(result.character).success).toBe(true);
  expect(result.character.skills.some(skill => /克苏鲁神话/u.test(skill.name) && skill.value > skill.baseValue)).toBe(false);
  expect(allocateFastSkillPreset(initial, id)).toEqual(result);
  expect(initial).toEqual(before);
});

it("retains an explicitly selected occupation and its allowed specific formula", () => {
  const initial = applyOccupationProfile(character(), "private_investigator", "EDU*2+STR*2");
  const result = allocateFastSkillPreset(initial, "academic");
  expect(result.issues).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.character.occupation).toBe("私家侦探");
  expect(auditSkillAllocation(result.character)).toMatchObject({ occupation: 220, occupationSpent: 220, interestSpent: 140 });
  expect(allocateFastSkillPreset(initial, "balanced", { occupationId: "missing" }).ok).toBe(false);
  expect(allocateFastSkillPreset(initial, "balanced", { occupationId: "journalist", formula: "EDU*2+STR*2" }).ok).toBe(false);
});

it("honors configured pool budgets and caps, and ignores disabled room limits", () => {
  const briefing = { text: "", recommendedSkills: ["侦查"], occupationBudget: 180, interestBudget: 80, skillMax: 70, skillBudget: 260 };
  const result = allocateFastSkillPreset(character(), "field", { briefing });
  expect(result.issues).toEqual([]);
  expect(result.ok).toBe(true);
  expect(auditSkillAllocation(result.character, briefing)).toMatchObject({ occupationSpent: 180, interestSpent: 80 });
  expect(result.character.skills.every(skill => skill.value <= 70)).toBe(true);
  const unrestricted = allocateFastSkillPreset(character(), "field", { briefing: { ...briefing, enforceLimits: false, skillBudget: 0, skillMax: 1 } });
  expect(unrestricted.ok).toBe(true);
  expect(auditSkillAllocation(unrestricted.character)).toMatchObject({ occupationSpent: 260, interestSpent: 140 });
});

it.each([
  { occupationBudget: 5 },
  { occupationBudget: 10_000 },
  { skillBudget: 100 },
  { skillMax: 10 },
])("returns the untouched card and a useful error for impossible room constraints %j", limits => {
  const initial = character();
  const result = allocateFastSkillPreset(initial, "balanced", { briefing: { text: "", recommendedSkills: [], ...limits } });
  expect(result.ok).toBe(false);
  expect(result.character).toBe(initial);
  expect(result.issues.length).toBeGreaterThan(0);
});

it("rejects malformed input and skill overflow without throwing or changing the input", () => {
  const invalid = { ...character(), creation: { occupationFormula: "bogus" } } as unknown as Coc7Character;
  expect(allocateFastSkillPreset(invalid, "balanced")).toMatchObject({ ok: false, character: invalid });
  const full = character();
  full.skills = Array.from({ length: 200 }, (_, index) => ({ id: `full-${index}`, name: `自定义${index}`, baseValue: 0, value: 0, checked: false }));
  full.creation = undefined;
  const result = allocateFastSkillPreset(full, "balanced");
  expect(result.ok).toBe(false);
  expect(result.issues.join()).toContain("200");
  expect(full.skills).toHaveLength(200);
});

it("automatically offsets both directions of a five-point adjustment while conserving both pools", () => {
  const initial = allocateFastSkillPreset(character(), "balanced").character;
  const before = structuredClone(initial);
  const spot = initial.skills.find(skill => skill.name === "侦查")!;
  const increased = adjustFastSkillPoints(initial, spot.id, 5);
  expect(increased.issues).toEqual([]);
  expect(increased.ok).toBe(true);
  expect(increased.character.skills.find(skill => skill.id === spot.id)?.value).toBe(spot.value + 5);
  expect(auditSkillAllocation(increased.character)).toMatchObject({ occupationSpent: 260, interestSpent: 140, issues: [] });
  const decreased = adjustFastSkillPoints(increased.character, spot.id, -5);
  expect(decreased.ok).toBe(true);
  expect(decreased.character.skills.find(skill => skill.id === spot.id)?.value).toBe(spot.value);
  expect(auditSkillAllocation(decreased.character)).toMatchObject({ occupationSpent: 260, interestSpent: 140, issues: [] });
  expect(initial).toEqual(before);
});

it("does not cross credit minimums, mythos policy or skill caps during automatic offsets", () => {
  const initial = allocateFastSkillPreset(character(), "balanced").character;
  const credit = initial.skills.find(skill => skill.name === "信用评级")!;
  const decreased = adjustFastSkillPoints(initial, credit.id, -5);
  expect(decreased.ok).toBe(false);
  expect(decreased.character).toBe(initial);
  const increased = adjustFastSkillPoints(initial, credit.id, 5);
  expect(increased.ok).toBe(true);
  expect(increased.character.creation?.allocations[credit.id]?.interest).toBe(0);
  expect(increased.character.skills.find(skill => skill.id === credit.id)?.value).toBe(14);
  const mythos = { ...initial, skills: [...initial.skills, { id: "mythos", name: "克苏鲁神话", baseValue: 0, value: 0, checked: false }] };
  expect(adjustFastSkillPoints(mythos, "mythos", 5).ok).toBe(false);
  expect(adjustFastSkillPoints(mythos, "mythos", 5, { text: "", recommendedSkills: [], allowMythos: true }).ok).toBe(true);
  expect(adjustFastSkillPoints(initial, "missing", 5).ok).toBe(false);
  expect(adjustFastSkillPoints(initial, credit.id, 1 as 5).ok).toBe(false);
});

it.each(occupationCatalog.flatMap(profile => fastSkillPresets.map(preset => ({ occupation: profile.name, occupationId: profile.id, style: preset.name, presetId: preset.id, credit: profile.creditRatingRange }))))("finishes $occupation × $style within its exact budgets and credit range", ({ occupationId, presetId, credit }) => {
  const initial = character();
  initial.characteristics.edu = 60;
  initial.characteristics.int = 60;
  const result = allocateFastSkillPreset(initial, presetId, { occupationId });
  expect(result.issues).toEqual([]);
  expect(result.ok).toBe(true);
  const audit = auditSkillAllocation(result.character);
  expect(audit.issues).toEqual([]);
  expect(audit.occupationSpent).toBe(audit.occupation);
  expect(audit.interestSpent).toBe(120);
  const rating = result.character.skills.find(skill => skill.name === "信用评级")!;
  expect(rating.value).toBeGreaterThanOrEqual(credit[0]);
  expect(rating.value).toBeLessThanOrEqual(credit[1]);
  expect(result.character.creation?.allocations[rating.id]?.interest).toBe(0);
});

it("gives the same EDU60 INT60 journalist four distinct sets of leading investigation skills", () => {
  const initial = character();
  initial.characteristics.edu = 60;
  initial.characteristics.int = 60;
  const journalist = applyOccupationProfile(initial, "journalist");
  const leaders = fastSkillPresets.map(preset => {
    const result = allocateFastSkillPreset(journalist, preset.id);
    expect(result.issues).toEqual([]);
    expect(auditSkillAllocation(result.character)).toMatchObject({ occupationSpent: 240, interestSpent: 120, issues: [] });
    return result.character.skills.filter(skill => !["母语", "信用评级"].includes(skill.name)).sort((a, b) => b.value - a.value || a.name.localeCompare(b.name)).slice(0, 5).map(skill => `${skill.name}:${skill.value}`);
  });
  expect(new Set(leaders.map(items => items.join("|"))).size).toBe(4);
});

it("splits a five-point offset across pools when neither pool alone has five purchased points", () => {
  const initial = character();
  initial.skills = initial.skills.map(skill => ({ ...skill, value: skill.baseValue }));
  initial.skills[1]!.value += 6;
  initial.creation = { occupationFormula: "custom", occupationBudget: 3, interestBudget: 3, occupationSkillIds: initial.skills.map(skill => skill.id), allocations: { [initial.skills[1]!.id]: { occupation: 3, interest: 3 } } };
  const result = adjustFastSkillPoints(initial, initial.skills[0]!.id, 5);
  expect(result.ok).toBe(true);
  expect(result.character.creation?.allocations[initial.skills[0]!.id]).toEqual({ occupation: 2, interest: 3 });
  expect(auditSkillAllocation(result.character)).toMatchObject({ occupationSpent: 3, interestSpent: 3, issues: [] });
});

it("uses remaining legal credit capacity when the other eight occupation skills reach the room cap", () => {
  const initial = character();
  const preview = allocateFastSkillPreset(initial, "balanced", { occupationId: "private_investigator" }).character;
  const capacity = preview.skills.filter(skill => preview.creation!.occupationSkillIds.includes(skill.id) && skill.name !== "信用评级").reduce((sum, skill) => sum + 60 - skill.baseValue, 0);
  const briefing = { text: "", recommendedSkills: [], skillMax: 60, occupationBudget: capacity + 20, interestBudget: 0 };
  const result = allocateFastSkillPreset(initial, "balanced", { occupationId: "private_investigator", briefing });
  expect(result.issues).toEqual([]);
  expect(result.ok).toBe(true);
  expect(result.character.skills.find(skill => skill.name === "信用评级")?.value).toBe(20);
  expect(auditSkillAllocation(result.character, briefing)).toMatchObject({ occupationSpent: capacity + 20, interestSpent: 0, issues: [] });
});
