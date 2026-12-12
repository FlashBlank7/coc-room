import { z } from "zod";
import { entityIdSchema } from "./common.js";

export interface CharacterBriefingHouseRuleBounds {
  readonly characteristicBudget?: number;
  readonly characteristicMin?: number;
  readonly characteristicMax?: number;
}

/** Budgets cap the sum of eight characteristics, excluding Luck. Disabled limits must still be coherent. */
export function validateHouseRuleConsistency(rules: CharacterBriefingHouseRuleBounds): string[] {
  const issues: string[] = [];
  if ((rules.characteristicMin ?? 0) > (rules.characteristicMax ?? 100)) issues.push("属性下限不能高于上限");
  if (rules.characteristicBudget !== undefined && (rules.characteristicMin ?? 0) * 8 > rules.characteristicBudget) issues.push("八项属性下限总和不能高于属性总点限制");
  return issues;
}

/** Only KP-confirmed public guidance crosses the room boundary. Omitted limits mean no house rule configured. */
const characterBriefingFieldsSchema = z.object({
  moduleId: entityIdSchema.optional(),
  moduleRevision: z.number().int().positive().optional(),
  text: z.string().max(8_000),
  characteristicBudget: z.number().int().min(1).max(800).optional(),
  characteristicMin: z.number().int().min(0).max(100).optional(),
  characteristicMax: z.number().int().min(1).max(100).optional(),
  skillBudget: z.number().int().min(0).max(10_000).optional(),
  skillMax: z.number().int().min(1).max(100).optional(),
  skillPointMode: z.literal("occupation-interest").optional(),
  occupationBudget: z.number().int().min(0).max(10_000).optional(),
  interestBudget: z.number().int().min(0).max(10_000).optional(),
  allowMythos: z.boolean().optional(),
  /** Omitted means limits are enforced when configured. */
  enforceLimits: z.boolean().optional(),
  /** Omitted means zero rerolls; -1 means unlimited. */
  allowAttributeRerolls: z.number().int().min(-1).max(10).optional(),
  /** Full-set rerolls are separate from individual attribute rerolls; -1 means unlimited. */
  allowFullSetRerolls: z.number().int().min(-1).max(10).optional(),
  /** Omitted means swapping is disabled. */
  allowAttributeSwap: z.boolean().optional(),
  recommendedSkills: z.array(z.string().trim().min(1).max(120)).max(40),
}).strict();

/** Historical event decoding retains the original acceptance rules. */
export const historicalCharacterBriefingSchema = characterBriefingFieldsSchema.superRefine((rules, context) => {
  if ((rules.characteristicMin ?? 0) > (rules.characteristicMax ?? 100)) context.addIssue({ code: z.ZodIssueCode.custom, path: ["characteristicMin"], message: "属性下限不能高于上限" });
});

export const characterBriefingSchema = characterBriefingFieldsSchema.superRefine((rules, context) => {
  for (const message of validateHouseRuleConsistency(rules)) context.addIssue({ code: z.ZodIssueCode.custom, path: ["characteristicMin"], message });
});
export type CharacterBriefingV1 = z.infer<typeof characterBriefingSchema>;

/** Unconfigured tables allow one full-set reroll. Explicit legacy limits, including zero, remain binding. */
export function resolveFullSetRerollLimit(briefing?: Pick<Partial<CharacterBriefingV1>, "allowFullSetRerolls" | "allowAttributeRerolls">): number {
  return briefing?.allowFullSetRerolls ?? briefing?.allowAttributeRerolls ?? 1;
}

/** Resolve UI/rules defaults without adding any fields to an archived briefing. */
export function resolveCharacterBriefingHouseRules(rules?: Partial<CharacterBriefingV1>) {
  const hasLimits = rules !== undefined && [
    rules.characteristicBudget, rules.characteristicMin, rules.characteristicMax,
    rules.skillBudget, rules.skillMax, rules.skillPointMode, rules.occupationBudget, rules.interestBudget,
  ].some(limit => limit !== undefined);
  return {
    enforceLimits: rules?.enforceLimits ?? (hasLimits || rules?.allowMythos === false),
    allowAttributeRerolls: rules?.allowAttributeRerolls ?? 0,
    allowAttributeSwap: rules?.allowAttributeSwap ?? false,
  };
}
