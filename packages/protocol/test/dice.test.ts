import { describe, expect, it } from "vitest";

import {
  characterBriefingSchema,
  checkResolutionSchema,
  diceRollResultSchema,
  historicalCharacterBriefingSchema,
  parseDiceExpression,
  resolveCheck,
  resolveCharacterBriefingHouseRules,
  resolveWeaponDamageExpression,
  rollDice,
  rollPercentile,
  validateHouseRuleConsistency,
  type RandomIntSource,
} from "../src";

function sequenceRng(values: readonly number[]): RandomIntSource {
  let index = 0;
  return (maxExclusive) => {
    const value = values[index++];
    if (value === undefined) throw new Error("test RNG exhausted");
    expect(value).toBeLessThan(maxExclusive);
    return value;
  };
}

describe("dice expressions", () => {
  it("parses and normalizes ordinary notation", () => {
    expect(parseDiceExpression(" 2D6 + 3 ")).toEqual({
      normalized: "2d6+3",
      count: 2,
      sides: 6,
      modifier: 3,
    });
    expect(() => parseDiceExpression("0d6")).toThrow(/count/i);
    expect(() => parseDiceExpression("2d1")).toThrow(/sides/i);
  });

  it("rolls ordinary dice with an injectable RNG", () => {
    expect(rollDice("2d6+3", { rng: sequenceRng([0, 5]) })).toEqual({
      kind: "standard",
      expression: "2d6+3",
      count: 2,
      sides: 6,
      modifier: 3,
      rolls: [1, 6],
      total: 10,
    });
  });

  it.each([
    ["1d8+1d4", [7, 3], 12],
    ["1d4+1d6+2", [3, 5], 12],
    ["1d6-1", [0], 0],
    ["1d3+1d4-2", [2, 3], 5],
  ] as const)("rolls %s using each group's die size", (expression, values, total) => {
    const result = rollDice(expression, { rng: sequenceRng(values) });
    expect(result.kind).toBe("standard");
    expect(result.total).toBe(total);
    expect(diceRollResultSchema.safeParse(result).success).toBe(true);
  });

  it("preserves legacy fields and exposes ordered compound groups", () => {
    const manyImplicitCounts = Array.from({ length: 21 }, () => "d2").join("+");
    expect(rollDice(manyImplicitCounts, { rng: () => 0 })).toMatchObject({ count: 21, total: 21 });
    expect(rollDice(" D8 + D4 - 2 ", { rng: sequenceRng([7, 3]) })).toEqual({
      kind: "standard", expression: "1d8+1d4-2", count: 2, sides: 8, modifier: -2,
      rolls: [8, 4], total: 10,
      terms: [{ count: 1, sides: 8, rolls: [8] }, { count: 1, sides: 4, rolls: [4] }],
    });
    expect(parseDiceExpression("d4+2+d6-1")).toEqual({
      normalized: "1d4+1d6+1", count: 2, sides: 6, modifier: 1,
      terms: [{ count: 1, sides: 4 }, { count: 1, sides: 6 }],
    });
  });

  it.each(["", "1", "1d6++2", "1d6+", "1d6-1d4", "1d6*5", "1d6/2", "100d6+1d4", "1d6+0d4", "1d6+1d1", "1d6+100001", "1d6+100000+1"])("rejects unsupported or excessive expression %s", (expression) => {
    expect(() => parseDiceExpression(expression)).toThrow();
  });

  it("checks serialized metadata against the actual expression", () => {
    const result = rollDice("1d6", { rng: sequenceRng([0]) });
    for (const patch of [{ expression: "2d6" }, { expression: "garbage" }, { expression: "1d8" }, { expression: "1d6+2" }, { count: 2 }, { sides: 8 }, { modifier: 1 }]) {
      expect(diceRollResultSchema.safeParse({ ...result, ...patch }).success).toBe(false);
    }
  });

  it("rejects missing, reordered, or forged compound groups", () => {
    const result = rollDice("1d8+1d4", { rng: sequenceRng([0, 3]) });
    expect(diceRollResultSchema.safeParse({ ...result, terms: undefined }).success).toBe(false);
    expect(diceRollResultSchema.safeParse({ ...result, rolls: [4, 1] }).success).toBe(false);
    expect(diceRollResultSchema.safeParse({ ...result, terms: [{ count: 1, sides: 8, rolls: [1] }, { count: 1, sides: 4, rolls: [5] }], rolls: [1, 5], total: 6 }).success).toBe(false);
    expect(diceRollResultSchema.safeParse({ ...result, expression: "1d8+1d6" }).success).toBe(false);
    expect(diceRollResultSchema.safeParse({ ...result, total: 6 }).success).toBe(false);
  });

  it("does not permit percentile check options on compound damage", () => {
    for (const options of [{ target: 50 }, { bonusDice: 1 }, { penaltyDice: 1 }, { requiredDifficulty: "hard" as const }]) {
      expect(() => rollDice("1d8+1d4", options)).toThrow(/1d100/);
    }
  });
});

describe("weapon damage expressions", () => {
  it.each([
    ["-2", "1d4-2", "1d4-1"],
    ["-1", "1d4-1", "1d4-1"],
    ["0", "1d4", "1d4"],
    ["+1D4", "1d4+1d4", "1d4+1d2"],
    ["+1D6", "1d4+1d6", "1d4+1d3"],
    ["+2D6", "1d4+2d6", "1d4+1d6"],
  ])("expands DB %s and halves penalties toward negative infinity", (bonus, full, half) => {
    expect(resolveWeaponDamageExpression("1D4+DB", bonus)).toBe(full);
    expect(resolveWeaponDamageExpression("1D4 + halfDB", bonus)).toBe(half);
    expect(resolveWeaponDamageExpression("1D4+半DB", bonus)).toBe(half);
  });

  it("combines existing constants and rolls the expanded dice", () => {
    expect(resolveWeaponDamageExpression("1d4+2+DB", "-2")).toBe("1d4");
    expect(resolveWeaponDamageExpression("1d8+1d4", "0")).toBe("1d8+1d4");
    expect(rollDice(resolveWeaponDamageExpression("1d4+半DB", "+1D6"), { rng: sequenceRng([3, 2]) }).total).toBe(7);
  });

  it.each(["oops", "-1d4", "1d6+1", "100001"])("rejects invalid DB %s", (bonus) => {
    expect(() => resolveWeaponDamageExpression("1d6+DB", bonus)).toThrow();
  });
});

describe("CoC 7e percentile checks", () => {
  it("selects the lower bonus candidate and higher penalty candidate", () => {
    const bonus = rollPercentile({ bonusDice: 1, rng: sequenceRng([5, 7, 2]) });
    expect(bonus.candidates).toEqual([75, 25]);
    expect(bonus.total).toBe(25);

    const penalty = rollPercentile({ penaltyDice: 1, rng: sequenceRng([5, 7, 2]) });
    expect(penalty.total).toBe(75);
  });

  it("treats 00 and 0 as 100", () => {
    expect(rollDice("d100", { rng: sequenceRng([0, 0]) }).total).toBe(100);
  });

  it("resolves critical, difficulty, failure, and fumble thresholds", () => {
    expect(resolveCheck(1, 50).outcome).toBe("critical");
    expect(resolveCheck(10, 50, { requiredDifficulty: "extreme" })).toMatchObject({
      outcome: "extreme",
      success: true,
    });
    expect(resolveCheck(20, 50, { requiredDifficulty: "extreme" })).toMatchObject({
      outcome: "hard",
      success: false,
    });
    expect(resolveCheck(96, 49).outcome).toBe("fumble");
    expect(resolveCheck(96, 50).outcome).toBe("failure");
    expect(resolveCheck(100, 90).outcome).toBe("fumble");
  });

  it("rejects mutually exclusive bonus and penalty dice", () => {
    expect(() => rollPercentile({ bonusDice: 1, penaltyDice: 1 })).toThrow(/cannot/i);
  });

  it("rejects internally inconsistent wire results", () => {
    expect(
      diceRollResultSchema.safeParse({
        kind: "standard",
        expression: "1d6",
        count: 1,
        sides: 6,
        modifier: 0,
        rolls: [7],
        total: 7,
      }).success,
    ).toBe(false);
  });

  it("validates computed outcomes and required-difficulty success on the wire", () => {
    for (const [roll, target, requiredDifficulty] of [[1, 1, "extreme"], [20, 50, "extreme"], [25, 50, "hard"], [96, 49, "regular"], [96, 50, "regular"], [100, 100, "regular"]] as const) {
      const check = resolveCheck(roll, target, { requiredDifficulty });
      expect(checkResolutionSchema.safeParse(check).success).toBe(true);
      expect(checkResolutionSchema.safeParse({ ...check, success: !check.success }).success).toBe(false);
      expect(checkResolutionSchema.safeParse({ ...check, outcome: check.outcome === "regular" ? "hard" : "regular" }).success).toBe(false);
      expect(checkResolutionSchema.safeParse({ ...check, thresholds: { ...check.thresholds, regular: target === 100 ? 99 : target + 1 } }).success).toBe(false);
    }
  });

  it("rejects a forged nested percentile success before reducers receive it", () => {
    const result = rollPercentile({ target: 50, requiredDifficulty: "extreme", rng: sequenceRng([0, 2]) });
    expect(result.check).toMatchObject({ outcome: "hard", success: false });
    expect(diceRollResultSchema.safeParse({ ...result, check: { ...result.check, success: true } }).success).toBe(false);
    expect(() => rollPercentile({ requiredDifficulty: "hard" })).toThrow(/target/);
  });
});

describe("character creation house rules", () => {
  const legacy = { text: "公开说明", recommendedSkills: ["侦查"] };

  it("preserves old payloads without inserting optional defaults", () => {
    expect(characterBriefingSchema.parse(legacy)).toEqual(legacy);
    expect(resolveCharacterBriefingHouseRules(legacy)).toEqual({ enforceLimits: false, allowAttributeRerolls: 0, allowAttributeSwap: false });
    expect(resolveCharacterBriefingHouseRules({ characteristicBudget: 400 }).enforceLimits).toBe(true);
    expect(resolveCharacterBriefingHouseRules({ characteristicBudget: 400, enforceLimits: false }).enforceLimits).toBe(false);
    expect(characterBriefingSchema.parse({ ...legacy, enforceLimits: false, allowAttributeRerolls: -1, allowAttributeSwap: true })).toMatchObject({ enforceLimits: false, allowAttributeRerolls: -1, allowAttributeSwap: true });
  });

  it.each([-1, 0, 10])("accepts reroll allowance %s", (allowAttributeRerolls) => {
    expect(characterBriefingSchema.safeParse({ ...legacy, allowAttributeRerolls }).success).toBe(true);
  });

  it.each([-2, 11, 0.5])("rejects reroll allowance %s", (allowAttributeRerolls) => {
    expect(characterBriefingSchema.safeParse({ ...legacy, allowAttributeRerolls }).success).toBe(false);
  });

  it("detects contradictory bounds and an impossible minimum total", () => {
    expect(validateHouseRuleConsistency({ characteristicMin: 60, characteristicMax: 50 })).toHaveLength(1);
    expect(validateHouseRuleConsistency({ characteristicMin: 50, characteristicBudget: 399 })).toHaveLength(1);
    expect(validateHouseRuleConsistency({ characteristicMin: 50, characteristicMax: 50, characteristicBudget: 400 })).toEqual([]);
    expect(validateHouseRuleConsistency({ characteristicBudget: 800 })).toEqual([]);
    expect(characterBriefingSchema.safeParse({ ...legacy, characteristicMin: 50, characteristicBudget: 399, enforceLimits: false }).success).toBe(false);
    expect(historicalCharacterBriefingSchema.safeParse({ ...legacy, characteristicMin: 50, characteristicBudget: 399 }).success).toBe(true);
    expect(historicalCharacterBriefingSchema.safeParse({ ...legacy, characteristicMin: 60, characteristicMax: 50 }).success).toBe(false);
  });

  it("accepts an optional positive module revision", () => {
    expect(characterBriefingSchema.safeParse({ ...legacy, moduleRevision: 1 }).success).toBe(true);
    for (const moduleRevision of [0, -1, 1.5]) expect(characterBriefingSchema.safeParse({ ...legacy, moduleRevision }).success).toBe(false);
  });
});
