import { describe, expect, it } from "vitest";
import { SYNTHETIC_FIXTURE, TIER_CONFIG, checkRulingValid, leaksKeeperSecret, sliceContext } from "./index";
describe("BYOK tier slicer", () => {
  it("keeps configured context bounds and rolling history", () => {
    for (const tier of ["light", "standard", "theater"] as const) {
      const history = Array.from({ length: 30 }, (_, i) => `h${i}`);
      const context = sliceContext(SYNTHETIC_FIXTURE, tier, history, 1);
      expect(context.length).toBeLessThanOrEqual(TIER_CONFIG[tier].sliceChars);
      expect(context).toContain(`h${29}`);
    }
  });
  it("does not expose the synthetic keeper secret", () => {
    expect(leaksKeeperSecret("铜门发出低沉回声，守夜人要求先观察。" )).toBe(false);
    expect(leaksKeeperSecret(SYNTHETIC_FIXTURE.keeperSecret)).toBe(true);
  });
  it("recognises check rulings", () => { expect(checkRulingValid("侦查检定 1d100=42，成功。" )).toBe(true); });
});
