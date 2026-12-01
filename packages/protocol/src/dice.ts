import { z } from "zod";

export type RandomIntSource = (maxExclusive: number) => number;
export type CheckDifficulty = "regular" | "hard" | "extreme";
export type CheckOutcome =
  | "critical"
  | "extreme"
  | "hard"
  | "regular"
  | "failure"
  | "fumble";

export interface ParsedDiceExpression {
  readonly normalized: string;
  readonly count: number;
  readonly sides: number;
  readonly modifier: number;
  /** Present only when the expression contains multiple dice groups. */
  readonly terms?: readonly { readonly count: number; readonly sides: number }[];
}

export const checkResolutionSchema = z
  .object({
    roll: z.number().int().min(1).max(100),
    target: z.number().int().min(1).max(100),
    requiredDifficulty: z.enum(["regular", "hard", "extreme"]),
    outcome: z.enum(["critical", "extreme", "hard", "regular", "failure", "fumble"]),
    success: z.boolean(),
    thresholds: z
      .object({
        regular: z.number().int().min(1).max(100),
        hard: z.number().int().min(0).max(50),
        extreme: z.number().int().min(0).max(20),
      })
      .strict(),
  })
  .strict()
  .superRefine((check, context) => {
    const expected = {
      regular: check.target,
      hard: Math.floor(check.target / 2),
      extreme: Math.floor(check.target / 5),
    };
    for (const key of ["regular", "hard", "extreme"] as const) {
      if (check.thresholds[key] !== expected[key]) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["thresholds", key],
          message: `${key} threshold is inconsistent with target`,
        });
      }
    }
    const outcome = checkOutcome(check.roll, check.target);
    if (check.outcome !== outcome) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["outcome"], message: "outcome is inconsistent with roll and target" });
    }
    if (check.success !== checkSucceeded(outcome, check.requiredDifficulty)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["success"], message: "success is inconsistent with roll, target and required difficulty" });
    }
  });

export const standardDiceResultSchema = z
  .object({
    kind: z.literal("standard"),
    expression: z.string(),
    count: z.number().int().min(1).max(100),
    sides: z.number().int().min(2).max(1_000),
    modifier: z.number().int().min(-100_000).max(100_000),
    rolls: z.array(z.number().int().positive()).min(1).max(100),
    total: z.number().int(),
    /** Compound groups retain their individual die sizes; legacy fields remain aggregate values. */
    terms: z.array(z.object({
      count: z.number().int().min(1).max(100),
      sides: z.number().int().min(2).max(1_000),
      rolls: z.array(z.number().int().positive()).min(1).max(100),
    }).strict()).min(2).max(100).optional(),
  })
  .strict()
  .superRefine((result, context) => {
    let parsed: ParsedDiceExpression;
    try {
      parsed = parseDiceExpression(result.expression);
    } catch {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["expression"], message: "invalid dice expression" });
      return;
    }
    for (const key of ["count", "sides", "modifier"] as const) {
      if (result[key] !== parsed[key]) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} is inconsistent with expression` });
      }
    }
    if (parsed.terms === undefined) {
      if (result.terms !== undefined) context.addIssue({ code: z.ZodIssueCode.custom, path: ["terms"], message: "single-group expressions must omit terms" });
    } else if (result.terms === undefined || result.terms.length !== parsed.terms.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["terms"], message: "dice groups are inconsistent with expression" });
    } else {
      parsed.terms.forEach((term, index) => {
        const actual = result.terms![index]!;
        if (actual.count !== term.count || actual.sides !== term.sides || actual.rolls.length !== term.count || actual.rolls.some((roll) => roll > term.sides)) {
          context.addIssue({ code: z.ZodIssueCode.custom, path: ["terms", index], message: "dice group is inconsistent with expression or rolls" });
        }
      });
      const flattened = result.terms.flatMap((term) => term.rolls);
      if (flattened.length !== result.rolls.length || flattened.some((roll, index) => result.rolls[index] !== roll)) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["rolls"], message: "rolls must match ordered dice groups" });
      }
    }
    if (result.rolls.length !== result.count) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rolls"],
        message: "roll count does not match expression count",
      });
    }
    result.rolls.forEach((roll, index) => {
      if (roll > result.sides) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rolls", index],
          message: "roll exceeds die sides",
        });
      }
    });
    const expectedTotal = result.rolls.reduce((sum, roll) => sum + roll, result.modifier);
    if (result.total !== expectedTotal) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["total"],
        message: "total is inconsistent with rolls and modifier",
      });
    }
  });

export const percentileDiceResultSchema = z
  .object({
    kind: z.literal("percentile"),
    expression: z.literal("1d100"),
    bonusDice: z.number().int().min(0).max(2),
    penaltyDice: z.number().int().min(0).max(2),
    unitsDie: z.number().int().min(0).max(9),
    tensDice: z.array(z.number().int().min(0).max(9)).min(1).max(3),
    candidates: z.array(z.number().int().min(1).max(100)).min(1).max(3),
    total: z.number().int().min(1).max(100),
    check: checkResolutionSchema.optional(),
  })
  .strict()
  .superRefine((result, context) => {
    if (result.bonusDice > 0 && result.penaltyDice > 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["penaltyDice"],
        message: "bonusDice and penaltyDice cannot both be positive",
      });
    }
    const expectedLength = 1 + result.bonusDice + result.penaltyDice;
    if (result.tensDice.length !== expectedLength || result.candidates.length !== expectedLength) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["candidates"],
        message: "candidate count is inconsistent with bonus and penalty dice",
      });
    }
    const expectedCandidates = result.tensDice.map((tens) => {
      const candidate = tens * 10 + result.unitsDie;
      return candidate === 0 ? 100 : candidate;
    });
    if (expectedCandidates.some((candidate, index) => result.candidates[index] !== candidate)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["candidates"],
        message: "candidates are inconsistent with tens and units dice",
      });
    }
    const expectedTotal =
      result.bonusDice > 0
        ? Math.min(...expectedCandidates)
        : result.penaltyDice > 0
          ? Math.max(...expectedCandidates)
          : expectedCandidates[0];
    if (result.total !== expectedTotal) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["total"],
        message: "total is inconsistent with percentile candidates",
      });
    }
    if (result.check !== undefined && result.check.roll !== result.total) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["check", "roll"],
        message: "check roll must match percentile total",
      });
    }
  });

export const diceRollResultSchema = z.union([
  standardDiceResultSchema,
  percentileDiceResultSchema,
]);

export type CheckResolution = z.infer<typeof checkResolutionSchema>;
export type StandardDiceResult = z.infer<typeof standardDiceResultSchema>;
export type PercentileDiceResult = z.infer<typeof percentileDiceResultSchema>;
export type DiceRollResult = z.infer<typeof diceRollResultSchema>;

const DICE_GROUP = /^(\d*)d(\d+)$/i;

export function parseDiceExpression(expression: string): ParsedDiceExpression {
  const compact = expression.replace(/\s+/g, "");
  // A 64-character wire expression can grow when implicit counts are spelled
  // out in the durable result. Allow every normalized form of up to 100 dice.
  if (compact.length > 1024) throw new Error("Dice expression is too long");
  const tokens = compact.match(/[+-]?[^+-]+/g);
  if (tokens === null || tokens.join("") !== compact) {
    throw new Error(`Invalid dice expression: ${expression}`);
  }
  const terms: { count: number; sides: number }[] = [];
  let modifier = 0;
  for (const [index, token] of tokens.entries()) {
    const match = DICE_GROUP.exec(token.startsWith("+") ? token.slice(1) : token);
    if (match !== null && !(index === 0 && token.startsWith("+"))) {
      const count = match[1] === "" ? 1 : Number(match[1]);
      const sides = Number(match[2]);
      if (!Number.isSafeInteger(count) || count < 1 || count > 100) throw new RangeError("Dice count must be an integer between 1 and 100");
      if (!Number.isSafeInteger(sides) || sides < 2 || sides > 1_000) throw new RangeError("Die sides must be an integer between 2 and 1000");
      terms.push({ count, sides });
    } else if (index > 0 && /^[+-]\d+$/.test(token)) {
      const value = Number(token);
      if (!Number.isSafeInteger(value) || Math.abs(value) > 100_000) throw new RangeError("Dice modifier must be an integer between -100000 and 100000");
      modifier += value;
    } else {
      throw new Error(`Invalid dice expression: ${expression}`);
    }
  }
  const count = terms.reduce((sum, term) => sum + term.count, 0);
  if (count < 1 || count > 100) throw new RangeError("Total dice count must be between 1 and 100");
  if (Math.abs(modifier) > 100_000) throw new RangeError("Dice modifier must be an integer between -100000 and 100000");
  const sides = Math.max(...terms.map((term) => term.sides));
  const modifierSuffix = modifier === 0 ? "" : modifier > 0 ? `+${modifier}` : String(modifier);
  return {
    normalized: `${terms.map((term) => `${term.count}d${term.sides}`).join("+")}${modifierSuffix}`,
    count,
    sides,
    modifier,
    ...(terms.length > 1 ? { terms } : {}),
  };
}

/** Half DB rounds fixed penalties down (-1 stays -1); dice are halved by count, then by sides. */
export function resolveWeaponDamageExpression(template: string, damageBonus: string): string {
  const compact = template.replace(/\s+/g, "");
  if (!/\+(?:halfDB|半DB|DB)/i.test(compact)) return parseDiceExpression(compact).normalized;
  const bonus = damageBonus.replace(/\s+/g, "");
  const fixed = /^[+-]?\d+$/.test(bonus) ? Number(bonus) : undefined;
  const dice = /^\+?(\d*)d(\d+)$/i.exec(bonus);
  if (fixed === undefined && dice === null) throw new Error(`Invalid damage bonus: ${damageBonus}`);
  if (fixed !== undefined && (!Number.isSafeInteger(fixed) || Math.abs(fixed) > 100_000)) throw new RangeError("Invalid fixed damage bonus");
  const parsedBonus = dice === null ? undefined : parseDiceExpression(`${dice[1] || "1"}d${dice[2]}`);
  const expanded = compact.replace(/\+(halfDB|半DB|DB)/gi, (_match, token: string) => {
    const half = token.toLowerCase() !== "db";
    if (fixed !== undefined) {
      const value = half ? Math.floor(fixed / 2) : fixed;
      return value === 0 ? "" : value > 0 ? `+${value}` : String(value);
    }
    const { count, sides } = parsedBonus!;
    if (!half) return `+${count}d${sides}`;
    if (count % 2 === 0) return `+${count / 2}d${sides}`;
    if (count === 1 && sides % 2 === 0 && sides >= 4) return `+1d${sides / 2}`;
    throw new Error("Half damage bonus requires an even dice count or one even-sided die of at least four sides");
  });
  return parseDiceExpression(expanded).normalized;
}

/**
 * Cryptographically secure, unbiased integer generation for browser, Worker, and
 * Tauri webview runtimes. Tests should inject a deterministic RandomIntSource.
 */
export const secureRandomInt: RandomIntSource = (maxExclusive) => {
  if (!Number.isSafeInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > 0x1_0000_0000) {
    throw new RangeError("maxExclusive must be an integer between 1 and 2^32");
  }
  if (globalThis.crypto?.getRandomValues === undefined) {
    throw new Error("A Web Crypto implementation is required for secure dice rolls");
  }

  const range = 0x1_0000_0000;
  const cutoff = range - (range % maxExclusive);
  const buffer = new Uint32Array(1);
  do {
    globalThis.crypto.getRandomValues(buffer);
  } while ((buffer[0] ?? range) >= cutoff);
  return (buffer[0] ?? 0) % maxExclusive;
};

function nextRandom(rng: RandomIntSource, maxExclusive: number): number {
  const value = rng(maxExclusive);
  if (!Number.isSafeInteger(value) || value < 0 || value >= maxExclusive) {
    throw new RangeError(`Random source must return an integer in [0, ${maxExclusive})`);
  }
  return value;
}

export interface ResolveCheckOptions {
  readonly requiredDifficulty?: CheckDifficulty;
}

function checkOutcome(roll: number, target: number): CheckOutcome {
  if (roll === 1) return "critical";
  if (roll === 100 || (target < 50 && roll >= 96)) return "fumble";
  if (roll <= Math.floor(target / 5)) return "extreme";
  if (roll <= Math.floor(target / 2)) return "hard";
  return roll <= target ? "regular" : "failure";
}

function checkSucceeded(outcome: CheckOutcome, difficulty: CheckDifficulty): boolean {
  const rank = { critical: 4, extreme: 3, hard: 2, regular: 1, failure: 0, fumble: 0 };
  return rank[outcome] >= { regular: 1, hard: 2, extreme: 3 }[difficulty];
}

export function resolveCheck(
  roll: number,
  target: number,
  options: ResolveCheckOptions = {},
): CheckResolution {
  if (!Number.isInteger(roll) || roll < 1 || roll > 100) {
    throw new RangeError("roll must be an integer between 1 and 100");
  }
  if (!Number.isInteger(target) || target < 1 || target > 100) {
    throw new RangeError("target must be an integer between 1 and 100");
  }

  const thresholds = {
    regular: target,
    hard: Math.floor(target / 2),
    extreme: Math.floor(target / 5),
  };
  const requiredDifficulty = options.requiredDifficulty ?? "regular";
  if (!["regular", "hard", "extreme"].includes(requiredDifficulty)) throw new RangeError("Invalid required difficulty");
  const outcome = checkOutcome(roll, target);

  return {
    roll,
    target,
    requiredDifficulty,
    outcome,
    success: checkSucceeded(outcome, requiredDifficulty),
    thresholds,
  };
}

export interface RollPercentileOptions extends ResolveCheckOptions {
  readonly rng?: RandomIntSource;
  readonly bonusDice?: number;
  readonly penaltyDice?: number;
  readonly target?: number;
}

export function rollPercentile(options: RollPercentileOptions = {}): PercentileDiceResult {
  const rng = options.rng ?? secureRandomInt;
  const bonusDice = options.bonusDice ?? 0;
  const penaltyDice = options.penaltyDice ?? 0;
  if (options.requiredDifficulty !== undefined && options.target === undefined) throw new Error("requiredDifficulty requires a target");

  if (!Number.isInteger(bonusDice) || bonusDice < 0 || bonusDice > 2) {
    throw new RangeError("bonusDice must be an integer between 0 and 2");
  }
  if (!Number.isInteger(penaltyDice) || penaltyDice < 0 || penaltyDice > 2) {
    throw new RangeError("penaltyDice must be an integer between 0 and 2");
  }
  if (bonusDice > 0 && penaltyDice > 0) {
    throw new Error("Bonus and penalty dice cannot be applied to the same roll");
  }

  const unitsDie = nextRandom(rng, 10);
  const extraDice = bonusDice + penaltyDice;
  const tensDice = Array.from({ length: 1 + extraDice }, () => nextRandom(rng, 10));
  const candidates = tensDice.map((tens) => {
    const value = tens * 10 + unitsDie;
    return value === 0 ? 100 : value;
  });
  const total = bonusDice > 0 ? Math.min(...candidates) : penaltyDice > 0 ? Math.max(...candidates) : candidates[0];
  if (total === undefined) {
    throw new Error("Percentile roll did not produce a candidate");
  }

  const result: PercentileDiceResult = {
    kind: "percentile",
    expression: "1d100",
    bonusDice,
    penaltyDice,
    unitsDie,
    tensDice,
    candidates,
    total,
    ...(options.target === undefined
      ? {}
      : { check: resolveCheck(total, options.target, { requiredDifficulty: options.requiredDifficulty }) }),
  };
  return percentileDiceResultSchema.parse(result);
}

export interface RollDiceOptions extends RollPercentileOptions {}

export function rollDice(expression: string, options: RollDiceOptions = {}): DiceRollResult {
  const parsed = parseDiceExpression(expression);
  const bonusDice = options.bonusDice ?? 0;
  const penaltyDice = options.penaltyDice ?? 0;

  if (parsed.terms === undefined && parsed.count === 1 && parsed.sides === 100 && parsed.modifier === 0) {
    return rollPercentile(options);
  }
  if (bonusDice !== 0 || penaltyDice !== 0 || options.target !== undefined || options.requiredDifficulty !== undefined) {
    throw new Error("Bonus/penalty dice and CoC checks require an unmodified 1d100 expression");
  }

  const rng = options.rng ?? secureRandomInt;
  const terms = parsed.terms?.map((term) => ({ ...term, rolls: Array.from({ length: term.count }, () => nextRandom(rng, term.sides) + 1) }));
  const rolls = terms === undefined ? Array.from({ length: parsed.count }, () => nextRandom(rng, parsed.sides) + 1) : terms.flatMap((term) => term.rolls);
  const total = rolls.reduce((sum, roll) => sum + roll, parsed.modifier);
  return standardDiceResultSchema.parse({
    kind: "standard",
    expression: parsed.normalized,
    count: parsed.count,
    sides: parsed.sides,
    modifier: parsed.modifier,
    rolls,
    total,
    ...(terms === undefined ? {} : { terms }),
  });
}
