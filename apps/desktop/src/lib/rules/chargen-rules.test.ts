import { describe, expect, it, vi } from "vitest";
import {
  characterWeaponInstanceV1Schema, coc7CharacterSchema, createRoomWorldStateV2, isRetiredCharacter, readChargenExtension,
  resolveWeaponDamageExpression, writeChargenExtension, type Coc7Character, type RandomIntSource,
  type SettlementCausalOpV1, type SettlementRecordV1,
} from "@coc-room/protocol";
import { miniInvestigator } from "../../test/scenarios/mini-investigation";
import { auditCharacterCreation, characterPromptWithBriefing, currentCharacterBriefing, evaluateCharacterReadiness } from "../character-creation-guidance";
import { deriveCoc7Stats } from "../character-derivation";
import { applyOccupationProfile, auditSkillAllocation, skillPointBudgets } from "../character-skill-allocation";
import { backstoryInspirations, pickRandomInspiration, type InspirationField } from "./backstory-inspirations";
import {
  ageBracketRules, allocateRecommendedSkills, applyAgeRulesFromBase, applySelectedRuleAdjustments, assignQuickFireArray,
  captureChargenBaseline, cloneAsFreshInvestigator, commitClassicRollSet, detectApplicableRuleAdjustments, dismissRuleAdjustments,
  readClassicRollSetNumber, recordManualCharacteristic,
  recordWitnessedCharacteristic, rollAllClassicCharacteristics, rollClassicCharacteristic, updateBaseCharacteristics, validateQuickFireAssignment,
} from "./chargen-rules-engine";
import { createRulesCatalogs, importCocrulesPack, mergeCocrulesPack } from "./cocrules-pack";
import { occupationCatalog } from "./occupation-catalog";
import { quickBudget, quickPointBuy } from "./quick-investigator";
import { resolveModuleSourceTier } from "./official-modules";
import {
  appendSkillGrowthCheck, buildSessionSettlementPlaque, reconcileSettlementSanity, replaySettlementOps, revertAllGrowthOps,
  revertSettlementOp, rollSkillGrowthCheck, sanitizeTeammateCommemorativeSnapshot,
} from "./session-growth-settlement";
import { classicInvestigatorTemplates, convertModuleV2PregenToCharacter, validatePregenCharacterStats } from "./template-characters";
import { createWeaponInstanceFromCatalog, ensureUnarmedWeapon, filterWeapons, WEAPON_CATALOG } from "./weapon-catalog";

const card = (): Coc7Character => structuredClone(miniInvestigator);
it.each([true, false])("respects module recommendations and room caps in quick point buy (focus=%s)", focus => {
  const before = card();
  const brief = { charCreationRules: { pointBuyBudget: 480, attributeCaps: { EDU: 48, 力量: 50, int: 55 } } };
  const rules = { text: "八项合计", recommendedSkills: [], characteristicMin: 30, characteristicMax: 70, characteristicBudget: 455 };
  const purchased = quickPointBuy(before, occupationCatalog[0]!, focus, brief, rules)!;
  expect(quickBudget(brief, rules)).toBe(455);
  expect(auditCharacterCreation(purchased, rules).characteristicSpent).toBe(455);
  expect(purchased.characteristics).toMatchObject({ edu: 48, str: 50, int: 55, luck: before.characteristics.luck });
  expect(quickPointBuy(before, occupationCatalog[0]!, focus, brief, { ...rules, characteristicBudget: 100 })).toBeUndefined();
  expect(before).toEqual(card());
});

function sequence(...values: number[]): RandomIntSource {
  return max => {
    const next = values.shift();
    if (next === undefined || next < 0 || next >= max) throw new Error("unexpected die");
    return next;
  };
}
const noReroll = sequence();
const baseline = { skills: { spot: 85 }, sanity: 96 };
const growth: SettlementCausalOpV1 = { opId: "g", kind: "skill_growth", skillId: "spot", delta: 7, beforeValue: 85 };
const mastery: SettlementCausalOpV1 = { opId: "m", kind: "mastery_san_reward", dependsOnOpId: "g", delta: 7, maxCap: 99 };
const settlement: SettlementRecordV1 = { id: "record", sessionId: "session", settledAt: "2026-12-01T00:00:00Z", baseline, operations: [] };

it("commits only a whole fresh classic set and recomputes derived stats and linked skill bases", () => {
  const template = applyOccupationProfile(card(), "journalist");
  const base: Coc7Character = { ...template, skills: [...template.skills, {
    id: "reroll-dodge", name: "闪避", baseValue: 25, value: 30, checked: false, baseSource: "half-dex",
  }] };
  const { records } = rollAllClassicCharacteristics({ rng: () => 0 });
  expect(() => commitClassicRollSet(base, records.slice(1), 2)).toThrow("仍保留上一组");
  expect(readClassicRollSetNumber(base)).toBe(1);
  const next = commitClassicRollSet(base, records, 2);
  expect(readClassicRollSetNumber(next)).toBe(2);
  expect(next).toMatchObject({ name: base.name, occupation: base.occupation, background: base.background });
  expect(next.derived.maxHitPoints).toBe(5);
  expect(next.derived.sanity).toBe(15);
  expect(next.skills.find(skill => skill.baseSource === "half-dex")?.baseValue).toBe(7);
  expect(skillPointBudgets(next).interest).toBe(80);
  expect(readChargenExtension(next)?.characteristicRolls).toHaveLength(9);
});

describe("durable game catalogs", () => {
  it("provides every category, filtered recommendations and independently usable weapon snapshots", () => {
    expect(WEAPON_CATALOG.length).toBeGreaterThanOrEqual(32);
    expect(new Set(WEAPON_CATALOG.map(entry => entry.category))).toEqual(new Set(["melee", "handgun", "rifle", "shotgun", "smg_heavy", "thrown_defense"]));
    expect(new Set(WEAPON_CATALOG.map(entry => entry.era))).toEqual(new Set(["universal", "modern", "1920s"]));
    for (const entry of WEAPON_CATALOG) {
      const instance = createWeaponInstanceFromCatalog(entry, "bound-skill");
      expect(characterWeaponInstanceV1Schema.safeParse(instance).success).toBe(true);
      expect(instance.ref).toMatchObject({ entryId: entry.id, packId: entry.packId, revision: entry.revision });
      expect(instance.snapshot).toMatchObject({ skillId: "bound-skill", ammo: entry.capacity, source: entry.source });
      for (const bonus of ["-2", "0", "+1d4"]) expect(resolveWeaponDamageExpression(instance.snapshot.damage, bonus)).toBeTruthy();
    }
    expect(filterWeapons(WEAPON_CATALOG, { era: "1920s", query: "MP5" })).toEqual([]);
    expect(filterWeapons(WEAPON_CATALOG, { era: "modern", category: "smg_heavy", query: "mp5" })).toHaveLength(1);
    const suggested = filterWeapons(WEAPON_CATALOG, { occupationProfileId: "police_detective" });
    expect(suggested.length).toBeGreaterThan(0);
    expect(suggested.length).toBeLessThan(WEAPON_CATALOG.length);
    const unarmed = createWeaponInstanceFromCatalog("weapon-unarmed", "brawl");
    const other = createWeaponInstanceFromCatalog("revolver-38");
    expect(ensureUnarmedWeapon([])[0]?.instanceId).toBe("weapon-unarmed");
    const once = ensureUnarmedWeapon([other, unarmed, unarmed]);
    expect(once).toHaveLength(2);
    expect(ensureUnarmedWeapon(once)).toEqual(once);
    expect(once.find(w => w.instanceId === "weapon-unarmed")?.snapshot.skillId).toBe("brawl");
  });

  it("checks pack IDs, entry uniqueness, expressions, schema bounds and atomic catalog collisions", () => {
    const weapon = { ...WEAPON_CATALOG.find(e => e.id === "revolver-38")!, id: "test-weapon", packId: "test-pack", revision: "2" };
    const pack = { packId: "test-pack", version: "2", name: "测试", weapons: [weapon], occupations: [], officialModules: [] };
    const registry = createRulesCatalogs();
    const merged = mergeCocrulesPack(importCocrulesPack(JSON.stringify(pack)), registry);
    expect(registry.weapons.some(e => e.id === weapon.id)).toBe(false);
    const imported = merged.weapons.find(e => e.id === weapon.id)!;
    expect(createWeaponInstanceFromCatalog(imported).ref).toEqual({ entryId: "test-weapon", packId: "test-pack", revision: "2" });
    expect(() => mergeCocrulesPack(pack, merged)).toThrow();
    for (const bad of [{ damage: "1d1" }, { damage: "1d6++DB" }, { damage: "100d6+1d4" }, { damage: "100d6+DB" },
      { damage: "1d6-100000+DB" }, { capacity: -1 }, { malfunction: 101 },
      { packId: "mismatch" }, { revision: "3" }, { era: "future" }]) {
      expect(() => importCocrulesPack({ ...pack, weapons: [{ ...weapon, ...bad }] })).toThrow();
    }
    expect(() => importCocrulesPack({ ...pack, weapons: [weapon, weapon] })).toThrow();
    expect(() => importCocrulesPack({ ...pack, script: "unknown" })).toThrow();
    expect(() => mergeCocrulesPack({ ...pack, weapons: [{ ...weapon, id: "weapon-unarmed" }] }, registry)).toThrow();
    const profile = { ...occupationCatalog[0]!, packId: pack.packId, revision: pack.version, id: "new-profile" };
    expect(() => mergeCocrulesPack({ ...pack, occupations: [{ ...profile, creditRatingRange: [80, 20] }] })).toThrow();
    expect(() => mergeCocrulesPack({ ...pack, occupations: [{ ...profile, recommendedWeapons: ["missing-weapon"] }] })).toThrow();
    const crossLinked = mergeCocrulesPack({ ...pack, occupations: [{ ...profile, recommendedWeapons: ["revolver-38"] }] }, registry);
    expect(filterWeapons(crossLinked.weapons, { occupationProfileId: profile.id }).map(w => w.id)).toContain("revolver-38");
    expect(filterWeapons(registry.weapons, { occupationProfileId: profile.id })).toEqual([]);
  });

  it("matches module identities and honors explicit source tiers", () => {
    for (const title of ["Dead Boarder", "鬼屋", "Edge of Darkness", "Dead Light", "绯红书信", "《 向火独行 》", "Blackwater Creek"]) {
      expect(resolveModuleSourceTier(title)).toBe("official");
    }
    expect(resolveModuleSourceTier("鬼屋续集")).toBe("module");
    expect(resolveModuleSourceTier("鬼屋", "custom")).toBe("custom");
    expect(resolveModuleSourceTier("")).toBe("custom");
  });

  it("picks a different original inspiration deterministically without changing a draft", () => {
    for (const field of Object.keys(backstoryInspirations) as InspirationField[]) {
      const first = pickRandomInspiration(field, undefined, () => 0);
      expect(first).toBe(backstoryInspirations[field][0]);
      expect(pickRandomInspiration(field, first, () => 0)).toBe(backstoryInspirations[field][1]);
    }
    expect(() => pickRandomInspiration("traits", undefined, () => -1)).toThrow();
  });
});

describe("playable investigators", () => {
  it("issues fresh, fully equipped cards and distinct source/grant tiers for every classic template", () => {
    expect(classicInvestigatorTemplates.length).toBeGreaterThanOrEqual(6);
    for (const template of classicInvestigatorTemplates) {
      const pc = template.createCharacter({ ownerPeerId: "test-owner" });
      expect(coc7CharacterSchema.safeParse(pc).success).toBe(true);
      expect(template.createCharacter().id).not.toBe(pc.id);
      expect(evaluateCharacterReadiness(pc).ready).toBe(true);
      expect(pc.background.treasuredPossessions.trim()).not.toBe("");
      const ext = readChargenExtension(pc)!;
      expect(ext.titles?.[0]).toMatchObject({ equipped: true, grantKind: "template", sourceTier: template.id === "modern-detective" ? "custom" : "official" });
      expect(ext.weapons!.length).toBeGreaterThan(1);
      expect(ext.weapons!.every(w => pc.skills.some(s => s.id === w.snapshot.skillId))).toBe(true);
      expect(pc.skills.some(s => s.value > s.baseValue)).toBe(true);
      expect(auditSkillAllocation(pc).issues).toEqual([]);
    }
  });

  it("requires eight positive, distinct core scores for claims before applying template defaults", () => {
    const complete = { STR: 60, 體質: 70, 体型: 50, dex: 40, APP: 50, 智力: 80, POW: 65, " ＥＤＵ ": 90 };
    const validate = (characteristics: Record<string, number>) => validatePregenCharacterStats({ characteristics });
    expect(() => validate(complete)).not.toThrow();
    for (const key of Object.keys(complete)) {
      const partial: Record<string, number> = { ...complete, luck: 70 };
      delete partial[key];
      expect(() => validate(partial)).toThrow(/核心属性/);
    }
    for (const STR of [0, -1, 0.5, 101, NaN, Infinity]) {
      expect(() => validate({ ...complete, STR })).toThrow(/核心属性/);
    }
    expect(() => validate({ ...complete, 力量: 70 })).toThrow(/重复/);
  });

  it("isolates secret hooks, anchor/source material and private item text during pregen conversion", () => {
    const secret = "only claimant can see";
    const input = { id: "pc", name: "沈", occupation: "编辑", characteristics: { INT: 75, 力量: 40 }, skills: { 侦查: 70 },
      publicBackstory: "长".repeat(5000), secretHook: secret, initialItemIds: ["key"], anchors: [] };
    const item = { id: "key", publicName: "旧钥匙", publicAppearance: "绿铜色", keeperTruth: secret };
    const result = convertModuleV2PregenToCharacter(input, { moduleId: "mod", revision: 3, title: "鬼屋", items: [item] });
    expect(result.secretHook).toBe(secret);
    expect(JSON.stringify(result.character)).not.toContain(secret);
    expect(result.character.characteristics).toMatchObject({ int: 75, str: 40, luck: 50 });
    expect(result.character.inventory[0]?.name).toBe("旧钥匙");
    expect(result.character.background.personalDescription + result.character.notes).toBe(input.publicBackstory);
    expect(readChargenExtension(result.character)?.titles?.[0]).toMatchObject({ moduleRevision: 3, sourceTier: "official" });
    expect(() => convertModuleV2PregenToCharacter({ ...input, skills: { 侦查: 101 } }, { moduleId: "mod", revision: 1, title: "鬼屋" })).toThrow();
  });

  it("binds a module-authored brawl specialization to the permanent unarmed instance", () => {
    const pc = convertModuleV2PregenToCharacter({
      id: "sailor", name: "徐远", occupation: "水手", characteristics: {}, skills: { "格斗（斗殴）": 70 },
      publicBackstory: "", anchors: [], initialItemIds: [],
    }, { moduleId: "sea", revision: 1, title: "渡口" }).character;
    expect(pc.skills).toHaveLength(1);
    expect(readChargenExtension(pc)?.weapons?.[0]?.snapshot.skillId).toBe(pc.skills[0]!.id);
    expect(pc.skills[0]?.value).toBe(70);
  });

  it("keeps optional house guidance nonblocking and enforces nine valid scores plus identity", () => {
    const pc = card();
    const briefing = { text: "", recommendedSkills: ["潜水"], characteristicBudget: 1, skillMax: 1 };
    const ready = evaluateCharacterReadiness(pc, briefing);
    expect(ready.ready).toBe(true);
    expect(ready.warnings.length).toBeGreaterThan(1);
    expect(auditCharacterCreation(pc, { ...briefing, enforceLimits: false }).issues).toEqual([]);
    expect(evaluateCharacterReadiness({ ...pc, name: " 新调查员 ", occupation: "", characteristics: { ...pc.characteristics, luck: 0 } }).errors).toHaveLength(3);
  });

  it("filters mismatched module revisions and projects the published briefing into AI prompts", () => {
    const characterBriefing = { moduleId: "mod", moduleRevision: 1, text: "公开导言", recommendedSkills: [], secretHook: "never-publish" };
    const world = { ...createRoomWorldStateV2(), activeModule: { moduleId: "mod", revision: 2, title: "鬼屋" }, characterBriefing };
    expect(currentCharacterBriefing(world)).toBeUndefined();
    expect(characterPromptWithBriefing("警探", characterBriefing)).not.toContain("never-publish");
  });
});

describe("attribute methods and cached age checks", () => {
  it("labels age and derived rule changes with readable character card names", () => {
    const pc = writeChargenExtension({ ...card(), age: 16, derived: { ...card().derived, hitPoints: 1, maxHitPoints: 1, sanity: 1, maxSanity: 1 } }, extension => ({ ...extension,
      characteristicMethod: "manual", baseCharacteristics: { ...card().characteristics },
    }));
    const suggestions = detectApplicableRuleAdjustments(pc, { resourceMode: "initialize" });
    const age = suggestions.find(item => item.ruleId === "age-bracket")!;
    expect(age.changes.map(change => change.label)).toContain("教育");
    expect(age.changes.map(change => change.label)).toContain("幸运");
    const derived = suggestions.find(item => item.ruleId === "derived-stats")!;
    expect(derived.changes.map(change => change.label)).toEqual(expect.arrayContaining(["当前生命", "生命上限", "当前理智", "理智上限"]));
    expect(suggestions.flatMap(item => item.changes).every(change => /\p{Script=Han}/u.test(change.label))).toBe(true);
  });

  it("preserves keeper MOV at age 90+ through the ordinary save and fresh initialization inputs", () => {
    const pc = card();
    pc.age = 95;
    pc.derived = { ...pc.derived, movementRate: 2, hitPoints: 2, magicPoints: 1, sanity: 12 };
    const { characteristics, age, skills, derived: current } = pc;
    expect(deriveCoc7Stats({ characteristics, age, skills, current })).toMatchObject({ movementRate: 2, hitPoints: 2, magicPoints: 1, sanity: 12 });
    expect(deriveCoc7Stats({ ...pc, initializeResources: true }).movementRate).toBe(2);
    expect(deriveCoc7Stats({ ...pc, age: 89, current }).movementRate).not.toBe(2);
  });

  it("retains EDU and luck dice on unrelated raw-score edits and invalidates only dependent caches", () => {
    const adult = applyAgeRulesFromBase({ ...card(), age: 40 }, { rng: sequence(0, 0, 4, 0, 0, 2) });
    const old = readChargenExtension(adult)!;
    const edited = updateBaseCharacteristics(adult, { pow: 60 });
    expect(readChargenExtension(edited)?.ageAdjustment).toEqual(old.ageAdjustment);
    expect(edited.characteristics).toEqual({ ...adult.characteristics, pow: 60 });
    expect(applyAgeRulesFromBase(edited, { rng: noReroll }).characteristics).toEqual(edited.characteristics);
    const lowerStr = updateBaseCharacteristics(adult, { str: 0 });
    expect(lowerStr.characteristics.str).toBe(0);
    expect(readChargenExtension(lowerStr)?.ageAdjustment?.eduChecks).toEqual(old.ageAdjustment?.eduChecks);
    const replacedScores = { ...adult.characteristics, ...old.baseCharacteristics, str: 0 };
    const legacyEditor = writeChargenExtension({ ...adult, characteristics: replacedScores }, extension => ({ ...extension,
      characteristicMethod: "manual", baseCharacteristics: replacedScores, ageAdjustment: undefined,
    }));
    expect(applyAgeRulesFromBase(legacyEditor, { rng: noReroll }).characteristics).toEqual(lowerStr.characteristics);
    const changedEdu = updateBaseCharacteristics(adult, { edu: 50 });
    expect(readChargenExtension(changedEdu)?.ageAdjustment?.eduChecks).toEqual([]);
    expect(detectApplicableRuleAdjustments(changedEdu).find(row => row.ruleId === "age-bracket")?.requiresRolls).toBe(true);
    const changedEduAndStr = updateBaseCharacteristics(adult, { edu: 50, str: 0 });
    const preview = detectApplicableRuleAdjustments(changedEduAndStr).find(row => row.ruleId === "age-bracket")!;
    expect(preview.requiresRolls).toBe(true);
    const applied = preview.apply(changedEduAndStr, { rng: () => 0 });
    expect(applied.characteristics.str).toBe(0);
    expect(readChargenExtension(applied)?.ageAdjustment?.eduChecks).toHaveLength(2);
    expect(() => applyAgeRulesFromBase(changedEduAndStr, { deductions: { STR: 5 }, rng: noReroll })).toThrow();
    const teen = applyAgeRulesFromBase({ ...card(), age: 16 }, { rng: () => 5 });
    const changedTeen = updateBaseCharacteristics(teen, { app: 55 });
    expect(readChargenExtension(changedTeen)?.ageAdjustment?.luckReroll).toEqual(readChargenExtension(teen)?.ageAdjustment?.luckReroll);
    expect(changedTeen.characteristics.luck).toBe(teen.characteristics.luck);
    expect(applyAgeRulesFromBase(changedTeen, { rng: noReroll }).characteristics).toEqual(changedTeen.characteristics);
    expect(readChargenExtension(updateBaseCharacteristics(teen, { luck: 40 }))?.ageAdjustment?.luckReroll).toBeUndefined();
    expect(() => updateBaseCharacteristics(teen, { pow: 101 })).toThrow();
  });
  it("records the individual d6s, adjustment and provenance; rejects false local witness labels", () => {
    const { records, characteristics } = rollAllClassicCharacteristics({ rng: () => 0, attemptId: "batch" });
    expect(records).toHaveLength(9);
    expect(new Set(records.map(row => row.attemptId)).size).toBe(9);
    expect(characteristics).toMatchObject({ str: 15, dex: 15, siz: 40, int: 40, edu: 40, luck: 15 });
    expect(rollClassicCharacteristic("edu", { rng: max => max - 1 })).toMatchObject({ formula: "(2D6+6)×5", total: 90, dice: [6, 6] });
    expect(recordWitnessedCharacteristic("str", [1, 3, 2], { roomDiceEventId: "event" })).toMatchObject({ source: "table_witnessed", total: 30 });
    expect(recordManualCharacteristic("str", 29)).toMatchObject({ source: "manual", dice: [], total: 29 });
    expect(() => rollClassicCharacteristic("str", { source: "table_witnessed" })).toThrow();
    expect(() => recordWitnessedCharacteristic("edu", [6, 7], { roomDiceEventId: "event" })).toThrow();
  });

  it("uses quick-fire slot multiplicity, with a separate luck roll", () => {
    const slots = { str: 80, con: 70, siz: 60, dex: 60, app: 50, int: 50, pow: 50, edu: 40 };
    expect(validateQuickFireAssignment(slots).complete).toBe(true);
    expect(validateQuickFireAssignment({ str: 60, con: 60 }).remaining).not.toContain(60);
    expect(validateQuickFireAssignment({ ...slots, pow: 60 }).valid).toBe(false);
    expect(validateQuickFireAssignment({ ...slots, luck: 65 } as typeof slots).valid).toBe(false);
    const quick = assignQuickFireArray(card(), slots, { rng: () => 2 });
    expect(quick.characteristics).toEqual({ ...slots, luck: 45 });
    expect(readChargenExtension(quick)?.characteristicRolls?.[0]?.characteristic).toBe("luck");
  });

  it.each([[15, 0, 5, 0], [19, 0, 5, 0], [20, 1, 0, 0], [39, 1, 0, 0], [40, 2, 5, 5],
    [50, 3, 10, 10], [60, 4, 20, 15], [70, 4, 40, 20], [89, 4, 80, 25]])("applies age %i from the raw scores", (age, checks, deduction, app) => {
    const original = { ...card(), age };
    const adjusted = applyAgeRulesFromBase(original, { rng: () => 0 });
    const data = readChargenExtension(adjusted)!;
    expect(data.ageAdjustment?.eduChecks).toHaveLength(checks);
    expect(data.baseCharacteristics).toEqual(original.characteristics);
    expect(adjusted.characteristics.app).toBe(original.characteristics.app - app);
    const keys = ["str", "con", "dex", "siz"] as const;
    expect(keys.reduce((sum, k) => sum + original.characteristics[k] - adjusted.characteristics[k], 0)).toBe(deduction);
    if (age < 20) {
      expect(adjusted.characteristics.edu).toBe(original.characteristics.edu - 5);
      expect(adjusted.characteristics.luck).toBe(original.characteristics.luck);
    }
  });

  it("replays cached age and luck rolls through refresh and age changes without duplicate MOV deductions", () => {
    const pc = { ...card(), age: 39 };
    // An EDU check tied at 65 fails. The new check at 40 rolls 100 and gains 10.
    const at39 = applyAgeRulesFromBase(pc, { rng: sequence(5, 6) });
    const at40 = applyAgeRulesFromBase({ ...at39, age: 40 }, { rng: sequence(0, 0, 9) });
    expect(at39.characteristics.edu).toBe(65);
    expect(at40.characteristics.edu).toBe(75);
    const restored = applyAgeRulesFromBase({ ...JSON.parse(JSON.stringify(at40)), age: 39 }, { rng: noReroll });
    expect(restored.characteristics).toEqual(at39.characteristics);
    const again = applyAgeRulesFromBase({ ...restored, age: 40 }, { rng: noReroll });
    expect(again.characteristics).toEqual(at40.characteristics);
    expect(deriveCoc7Stats(again).movementRate).toBe(deriveCoc7Stats({ ...again, age: 39 }).movementRate - 1);
    const teen = applyAgeRulesFromBase({ ...again, age: 16 }, { rng: () => 5, deductions: { STR: 4, SIZ: 1 } });
    expect(teen.characteristics.luck).toBe(90);
    expect(applyAgeRulesFromBase(teen, { rng: noReroll }).characteristics).toEqual(teen.characteristics);
    expect(() => applyAgeRulesFromBase(teen, { deductions: { STR: 8 } })).toThrow();
    expect(ageBracketRules(90)).toBeUndefined();
    expect(applyAgeRulesFromBase({ ...again, age: 90 }, { rng: noReroll }).characteristics).toEqual(pc.characteristics);
    expect(applyAgeRulesFromBase({ ...pc, characteristics: { ...pc.characteristics, edu: 98 } }, { rng: sequence(0, 0, 9) }).characteristics.edu).toBe(99);
  });

  it("offers independent rule changes and guards stale previews without rolling while scanning", () => {
    const pc = { ...card(), age: 16 };
    pc.skills.push({ id: "dodge", name: "闪避", baseSource: "half-dex", baseValue: 10, value: 15, checked: false });
    pc.derived.movementRate = 1;
    const rng = vi.fn(() => 5);
    const suggestions = detectApplicableRuleAdjustments(pc);
    expect(suggestions.map(s => s.ruleId)).toEqual(["age-bracket", "linked-skill-bases", "derived-stats"]);
    const linked = suggestions[1]!.apply(pc);
    expect(linked.skills.at(-1)).toMatchObject({ baseValue: 30, value: 35 });
    expect(linked.characteristics).toEqual(pc.characteristics);
    expect(linked.derived).toEqual(pc.derived);
    expect(suggestions[2]!.apply(pc).derived.movementRate).toBe(deriveCoc7Stats(pc).movementRate);
    const adjusted = suggestions[0]!.apply(pc, { rng });
    expect(rng).toHaveBeenCalledTimes(3);
    const repeated = suggestions[0]!.apply({ ...pc, notes: "手写" }, { rng: noReroll });
    expect(repeated.characteristics).toEqual(adjusted.characteristics);
    expect(repeated.notes).toBe("手写");
    const grouped = applySelectedRuleAdjustments(pc, suggestions, suggestions.map(item => item.ruleId), { rng: noReroll });
    expect(grouped.skills.at(-1)?.baseValue).toBe(Math.floor(grouped.characteristics.dex / 2));
    expect(grouped.derived).toEqual(deriveCoc7Stats(grouped));
    const dismissed = dismissRuleAdjustments(pc, [suggestions[0]!]);
    expect(detectApplicableRuleAdjustments(dismissed).some(s => s.ruleId === "age-bracket")).toBe(false);
    expect(detectApplicableRuleAdjustments({ ...dismissed, age: 17 }).some(s => s.ruleId === "age-bracket")).toBe(true);
    expect(() => suggestions[0]!.apply(adjusted)).toThrow();
    expect(detectApplicableRuleAdjustments(adjusted).some(s => s.ruleId === "age-bracket")).toBe(false);
  });

  it("preserves spent resources on a card with no session history, unless initializing a fresh draft explicitly", () => {
    const pc = card();
    pc.age = 91;
    pc.derived = { ...pc.derived, hitPoints: 2, magicPoints: 0, sanity: 11, damageBonus: "+9", movementRate: 2 };
    const live = detectApplicableRuleAdjustments(pc).find(s => s.ruleId === "derived-stats")!;
    const fresh = detectApplicableRuleAdjustments(pc, { resourceMode: "initialize" }).find(s => s.ruleId === "derived-stats")!;
    expect(live.apply(pc).derived).toMatchObject({ hitPoints: 2, magicPoints: 0, sanity: 11, movementRate: 2 });
    expect(fresh.basisHash).not.toBe(live.basisHash);
    expect(applySelectedRuleAdjustments(pc, [fresh], ["derived-stats"]).derived).toMatchObject({
      hitPoints: pc.derived.maxHitPoints, magicPoints: pc.derived.maxMagicPoints, sanity: pc.characteristics.pow, movementRate: 2,
    });
  });
});

describe("occupation budgets", () => {
  it("supports schema-v1 legacy occupations and expanded references with recomputable formulas", () => {
    expect(occupationCatalog.length).toBeGreaterThanOrEqual(20);
    for (const profile of occupationCatalog) {
      const pc = applyOccupationProfile(card(), profile.id);
      expect(coc7CharacterSchema.safeParse(pc).success).toBe(true);
      expect(readChargenExtension(pc)?.occupationRef?.profileId).toBe(profile.id);
      expect(skillPointBudgets(pc).occupation).toBeGreaterThan(0);
      if (!["author", "journalist", "professor", "doctor"].includes(profile.id)) {
        expect(pc.creation?.occupationProfile).toBeUndefined();
        expect(pc.creation?.occupationBudget).toBeGreaterThan(0);
      }
    }
    expect(occupationCatalog.find(p => p.id === "forensic_scientist")?.era).toBe("modern");
  });

  it("reserves occupational credit first, obeys caps and leaves hand edits intact on reallocation", () => {
    const original = { ...card(), skills: [] };
    const options = { occupationId: "doctor", briefing: { text: "", recommendedSkills: [], occupationBudget: 31, interestBudget: 10, skillMax: 55 } };
    const result = allocateRecommendedSkills(original, options);
    expect(allocateRecommendedSkills(original, options).character.skills).toEqual(result.character.skills);
    const credit = result.character.skills.find(s => s.name === "信用评级")!;
    expect(result.character.creation?.allocations[credit.id]?.occupation).toBe(30);
    expect(result.character.creation?.allocations[credit.id]?.interest).toBe(0);
    const report = auditSkillAllocation(result.character, options.briefing);
    expect(report.occupationSpent).toBeLessThanOrEqual(31);
    expect(report.interestSpent).toBeLessThanOrEqual(10);
    credit.value = 32;
    const changed = allocateRecommendedSkills(result.character, { occupationId: "journalist", manualSkillIds: [credit.id] });
    expect(changed.character.skills.find(s => s.id === credit.id)?.value).toBe(32);
    expect([...changed.conflicts, ...changed.issues].length).toBeGreaterThan(0);
    const disabled = allocateRecommendedSkills(original, { ...options, briefing: { ...options.briefing, enforceLimits: false } });
    expect(auditSkillAllocation(disabled.character).occupationSpent).toBeGreaterThan(31);
  });

  it("allows the legacy editor to detach a starter occupation for house rules", () => {
    const pc = applyOccupationProfile(card(), "医生");
    pc.creation = { ...pc.creation!, occupationProfile: undefined, occupationSkillIds: [] };
    expect(auditSkillAllocation(pc).issues.join()).not.toMatch(/八项职业技能|尚未选择职业要求的技能/u);
  });

  it("audits credit bought from interest and applies merged pack occupations", () => {
    const profile = { ...occupationCatalog.find(p => p.id === "doctor")!, id: "field-medic", name: "巡诊员", packId: "rural", revision: "2" };
    const pc = allocateRecommendedSkills({ ...card(), skills: [] }, { profile }).character;
    expect(readChargenExtension(pc)?.occupationRef).toMatchObject({ packId: "rural", profileId: "field-medic", revision: "2" });
    const credit = pc.skills.find(s => s.name === "信用评级")!;
    pc.creation!.allocations[credit.id] = { occupation: 0, interest: credit.value };
    expect(auditSkillAllocation(pc).issues.some(issue => issue.includes("信用") && issue.includes("职业点"))).toBe(true);
  });
});

describe("causal development and retirement", () => {
  const skill = { id: "spot", name: "侦查", value: 85, baseValue: 25, checked: true };
  it("checks strict over-roll, 96 exception, mastery crossing and skill cap", () => {
    expect(rollSkillGrowthCheck(skill, sequence(5, 8))).toMatchObject({ d100: 85, success: false, afterValue: 85, masterySanReward: 0 });
    expect(rollSkillGrowthCheck(skill, sequence(6, 8, 4, 0, 5))).toMatchObject({ d100: 86, crossedMastery: true, afterValue: 90, masterySanReward: 7 });
    expect(rollSkillGrowthCheck({ ...skill, value: 98 }, sequence(6, 9, 9))).toMatchObject({ d100: 96, afterValue: 100, masterySanReward: 0 });
    expect(() => rollSkillGrowthCheck({ ...skill, name: "克苏鲁神话" }, noReroll)).toThrow();
    const record = appendSkillGrowthCheck(settlement, skill, 97, sequence(6, 8, 6, 0, 5));
    expect(record.operations).toHaveLength(2);
    expect(record.operations[1]).toMatchObject({ beforeValue: 96, dependsOnOpId: record.operations[0]!.opId, delta: 7, maxCap: 97 });
    expect(replaySettlementOps(record.baseline, record.operations)).toEqual({ sanity: 97, skills: { spot: 92 } });
    expect(() => appendSkillGrowthCheck(record, { ...skill, value: 92 }, 97, noReroll)).toThrow();
    const priorMastery = { ...settlement, id: "previous", operations: [growth, mastery] };
    const later = appendSkillGrowthCheck(settlement, skill, 99, sequence(6, 8, 6), [priorMastery]);
    expect(later.operations.map(op => op.kind)).toEqual(["skill_growth"]);
  });

  it.each([[2, 99, 98], [-5, 94, 91]])("reverts a capped mastery reward while retaining independent SAN delta %i", (delta, original, replayed) => {
    const ops = [growth, mastery, { opId: "san", kind: "san_delta", delta } satisfies SettlementCausalOpV1];
    expect(replaySettlementOps(baseline, ops)).toEqual({ skills: { spot: 92 }, sanity: original });
    for (const result of [revertSettlementOp(baseline, ops, "g"), revertAllGrowthOps(baseline, ops)]) {
      expect(result).toMatchObject({ skills: { spot: 85 }, sanity: replayed });
      expect(result.operations.map(op => !!op.reverted)).toEqual([true, true, false]);
      expect(replaySettlementOps(baseline, result.operations)).toEqual({ skills: { spot: 85 }, sanity: replayed });
    }
    expect(ops[0]?.reverted).toBeUndefined();
    expect(baseline.sanity).toBe(96);
  });

  it("rejects malformed ordered logs and replays later absolute assignments with transitive dependencies", () => {
    for (const invalid of [[mastery, growth], [growth, growth], [mastery], [{ ...growth, skillId: "missing" }],
      [{ ...growth, setValue: 95 }], [{ ...growth, delta: -2 }], [growth, { ...mastery, delta: 13 }]]) {
      expect(() => replaySettlementOps(baseline, invalid)).toThrow();
    }
    const later: SettlementCausalOpV1[] = [growth, mastery, { opId: "child", kind: "san_delta", delta: -6, dependsOnOpId: "m" },
      { opId: "set", kind: "san_set", setValue: 80 }, { opId: "independent", kind: "san_delta", delta: 4 }];
    expect(revertSettlementOp(baseline, later, "g")).toMatchObject({ sanity: 84, skills: { spot: 85 } });
    expect(revertSettlementOp(baseline, later, "m")).toMatchObject({ sanity: 84, skills: { spot: 92 } });
    expect(() => revertSettlementOp(baseline, later, "unknown")).toThrow();
  });

  it("keeps explicit SAN 92 after undoing 95 + 7 capped at 99, including a stored replay", () => {
    const before = { ...settlement, baseline: { skills: { spot: 85 }, sanity: 95 }, operations: [growth, mastery] };
    expect(replaySettlementOps(before.baseline, before.operations).sanity).toBe(99);
    const assigned = reconcileSettlementSanity(before, 92, 99);
    expect(assigned.operations.at(-1)).toMatchObject({ kind: "san_set", beforeValue: 99, setValue: 92 });
    for (const result of [revertSettlementOp(assigned.baseline, assigned.operations, "g"), revertAllGrowthOps(assigned.baseline, assigned.operations)]) {
      expect(result.sanity).toBe(92);
      expect(replaySettlementOps(assigned.baseline, JSON.parse(JSON.stringify(result.operations))).sanity).toBe(92);
    }
    expect(reconcileSettlementSanity(assigned, 92, 99)).toBe(assigned);
    expect(before.operations).toHaveLength(2);
  });

  it("clones retirement back to original skill/weapon configuration and full starting resources", () => {
    let pc = card();
    pc.skills.push({ id: "mythos", name: "克苏鲁神话", value: 45, baseValue: 0, checked: false });
    const gun = createWeaponInstanceFromCatalog("revolver-38");
    pc = captureChargenBaseline(writeChargenExtension(pc, ext => ({ ...ext, weapons: [gun] })));
    const retired = writeChargenExtension(pc, ext => ({ ...ext, retirement: { kind: "retired", retiredAt: pc.updatedAt },
      settlementHistory: [settlement], weapons: [{ ...gun, snapshot: { ...gun.snapshot, ammo: 0 } }],
      titles: [{ id: "medal", sourceTitle: "鬼屋", label: "生还者", sourceTier: "official", grantKind: "settlement", equipped: true }] }));
    retired.skills = retired.skills.map(s => ({ ...s, value: 95, checked: true }));
    retired.derived = { ...retired.derived, hitPoints: 1, sanity: 1, magicPoints: 0 };
    retired.background = { ...retired.background, injuriesAndScars: "旧伤" };
    retired.status = { ...retired.status, majorWound: true };
    retired.extensions["coc-room.chargen"] = { ...(retired.extensions["coc-room.chargen"] as object), settlementLoot: { old: { inventoryId: "old-item" } }, futureUnrelatedField: { keep: true } };
    retired.extensions["cocRoom.keeperSanityRewards.v1"] = [{ characterId: retired.id, amount: 7 }];
    const fresh = cloneAsFreshInvestigator(retired);
    expect(isRetiredCharacter(retired)).toBe(true);
    expect(isRetiredCharacter(fresh)).toBe(false);
    expect(fresh.id).not.toBe(retired.id);
    expect(fresh.skills).toEqual(pc.skills.map(s => ({ ...s, checked: false })));
    expect(fresh.derived).toMatchObject({ hitPoints: fresh.derived.maxHitPoints, magicPoints: fresh.derived.maxMagicPoints, sanity: 54, maxSanity: 54 });
    expect(fresh.status.majorWound).toBe(false);
    expect(fresh.background.injuriesAndScars).toBe("");
    expect(cloneAsFreshInvestigator(retired, { clearScars: false }).background.injuriesAndScars).toBe("旧伤");
    const ext = readChargenExtension(fresh)!;
    expect(ext.settlementHistory).toBeUndefined();
    expect(ext.sessionSkillSuccesses).toBeUndefined();
    expect((fresh.extensions["coc-room.chargen"] as Record<string, unknown>).settlementLoot).toBeUndefined();
    expect((fresh.extensions["coc-room.chargen"] as Record<string, unknown>).futureUnrelatedField).toEqual({ keep: true });
    expect(fresh.extensions["cocRoom.keeperSanityRewards.v1"]).toBeUndefined();
    expect((retired.extensions["coc-room.chargen"] as Record<string, unknown>).settlementLoot).toBeDefined();
    expect(ext.titles ?? []).toHaveLength(0);
    expect(ext.weapons?.find(w => w.instanceId === gun.instanceId)?.snapshot.ammo).toBe(gun.snapshot.capacity);
    expect(ext.weapons?.filter(w => w.instanceId === "weapon-unarmed")).toHaveLength(1);
    expect(coc7CharacterSchema.safeParse(fresh).success).toBe(true);
  });

  it("restores the captured occupation and applied age together with the skill baseline", () => {
    const pc = captureChargenBaseline(applyAgeRulesFromBase({ ...applyOccupationProfile(card(), "工程师"), age: 40 }, { rng: () => 0 }));
    const live = applyOccupationProfile({ ...pc, age: 60 }, "记者");
    const fresh = cloneAsFreshInvestigator(live);
    expect(fresh.age).toBe(40);
    expect(fresh.occupation).toBe(pc.occupation);
    expect(readChargenExtension(fresh)?.occupationRef).toEqual(readChargenExtension(pc)?.occupationRef);
    expect(applyAgeRulesFromBase(fresh, { rng: noReroll }).characteristics).toEqual(pc.characteristics);
  });

  it("uses the oldest surviving settlement baseline when a legacy PC has no chargen snapshot", () => {
    const legacy = card();
    legacy.skills = [{ ...skill, value: 97, checked: true }];
    const history = [settlement, { ...settlement, id: "older", settledAt: "2025-10-01T00:00:00Z", baseline: { skills: { spot: 42 }, sanity: 60 } }];
    const fresh = cloneAsFreshInvestigator(writeChargenExtension(legacy, ext => ({ ...ext, settlementHistory: history })));
    expect(fresh.skills[0]).toMatchObject({ value: 42, checked: false });
    expect(readChargenExtension(fresh)?.weapons?.[0]?.instanceId).toBe("weapon-unarmed");
  });

  it("removes legacy settlement loot using real receipt keys while keeping unrelated carried gear", () => {
    const pc = card();
    const startingItem = { id: "starting-item", name: "旅行箱", description: "自带", quantity: 1, equipped: false };
    const lootItem = { ...startingItem, id: "loot-item", name: "古币" };
    const malformedReceiptItem = { ...startingItem, id: "malformed-receipt", name: "保留物品" };
    pc.inventory = [startingItem, lootItem, malformedReceiptItem];
    const startingWeapon = createWeaponInstanceFromCatalog("revolver-38");
    const lootWeapon = { ...createWeaponInstanceFromCatalog("revolver-38"), instanceId: "loot-weapon" };
    const carried = writeChargenExtension(pc, extension => ({ ...extension, weapons: [startingWeapon, lootWeapon] }));
    carried.extensions["coc-room.chargen"] = { ...(carried.extensions["coc-room.chargen"] as object), settlementLoot: {
      "loot-item": { kind: "item" }, "loot-weapon": { kind: "weapon" }, "loot-tome": { kind: "tome", line: "残卷：旧日笔记" },
      "malformed-receipt": { kind: "item", line: 123 }, "starting-item": { kind: "future-kind" },
    } };
    const fresh = cloneAsFreshInvestigator(carried);
    expect(fresh.inventory).toEqual([startingItem, malformedReceiptItem]);
    expect(readChargenExtension(fresh)?.weapons?.map(weapon => weapon.instanceId).sort()).toEqual([startingWeapon.instanceId, "weapon-unarmed"].sort());
    expect((fresh.extensions["coc-room.chargen"] as Record<string, unknown>).settlementLoot).toBeUndefined();
    expect(carried.inventory).toHaveLength(3);
    expect(readChargenExtension(carried)?.weapons).toHaveLength(2);
  });

  it("projects a public plaque and removes both top-level private notes and opaque extensions from a snapshot", () => {
    const pc = { ...card(), privateNotes: "secrets", extensions: { thirdParty: { privateNotes: "secrets" } } };
    const snapshot = sanitizeTeammateCommemorativeSnapshot(pc);
    const plaque = buildSessionSettlementPlaque("一桌", "鬼屋", [{ tableSeatId: "seat-1", name: "调查员", character: pc }]);
    expect(plaque.seats[0]).toMatchObject({ characterName: pc.name, characterId: pc.id });
    expect(JSON.stringify([snapshot, plaque])).not.toContain("secrets");
    expect(coc7CharacterSchema.safeParse(snapshot).success).toBe(true);
    expect(pc.privateNotes).toBe("secrets");
    const retired = writeChargenExtension(pc, ext => ({ ...ext, retirement: { kind: "deceased", retiredAt: pc.updatedAt, epitaph: "secrets" } }));
    const memorial = sanitizeTeammateCommemorativeSnapshot(retired);
    expect(isRetiredCharacter(memorial)).toBe(true);
    expect(JSON.stringify(memorial)).not.toContain("secrets");
  });
});
