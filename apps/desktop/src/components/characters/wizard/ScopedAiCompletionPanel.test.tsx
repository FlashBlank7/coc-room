// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { coc7CharacterSchema, writeChargenExtension, type Coc7Character } from "@coc-room/protocol";
import { miniInvestigator } from "../../../test/scenarios/mini-investigation";
import { createWeaponInstanceFromCatalog } from "../../../lib/rules/weapon-catalog";
import {
  discardScopedAiCompletion, readableCharacterChanges, ScopedAiCompletionPanel, type ScopedAiCompletionPanelProps,
} from "./ScopedAiCompletionPanel";

const allScopes = { identity: true, characteristics: true, occupationAndSkills: true, weaponsAndGear: true, backstory: true };
afterEach(() => {
  cleanup();
  discardScopedAiCompletion("readable-preview");
  discardScopedAiCompletion("locked-rule-preview");
});

const completeWith = (candidate: Coc7Character): NonNullable<ScopedAiCompletionPanelProps["requestCompletion"]> => async request => ({
  character: candidate, preview: candidate, binding: request, diff: [], ruleAdjustments: [], suggestions: [], unknownWeaponIds: ["unknown-private-weapon"],
});

function detailedCandidate() {
  const weapon = { ...createWeaponInstanceFromCatalog("small-knife"), instanceId: "weapon-private-instance" };
  return coc7CharacterSchema.parse(writeChargenExtension({
    ...structuredClone(miniInvestigator), name: "新的调查员", age: 35,
    characteristics: { ...miniInvestigator.characteristics, str: 60 },
    derived: { ...miniInvestigator.derived, hitPoints: 8, maxHitPoints: 12 },
    skills: [{ id: "skill-private-spot", name: "侦查", baseValue: 25, value: 55, checked: false }],
    creation: { occupationFormula: "edu4", occupationBudget: 260, interestBudget: 140,
      occupationSkillIds: ["skill-private-spot"], allocations: { "skill-private-spot": { occupation: 30, interest: 0 } } },
    inventory: [{ id: "inventory-private-notebook", name: "笔记本", quantity: 2, description: "记录调查见闻", equipped: false }],
    background: { ...miniInvestigator.background, treasuredPossessions: "家人的合照" },
  }, extension => ({ ...extension, characteristicMethod: "ai", baseCharacteristics: { ...miniInvestigator.characteristics },
    occupationRef: { packId: "pack-private", profileId: "profile-private", era: "modern" },
    ageAdjustment: { baseAge: 29, appliedAge: 35, eduChecks: [{ d100: 80, improved: true, gain: 3 }], deductions: {} },
    weapons: [{ ...weapon, snapshot: { ...weapon.snapshot, skillId: "skill-private-spot" } }],
  })));
}

it("projects typed statistics, skill purchases, equipment and age checks into Chinese card values without ids", () => {
  const before = { ...structuredClone(miniInvestigator), skills: [{ id: "skill-private-spot", name: "侦查", baseValue: 25, value: 40, checked: false }] };
  const candidate = detailedCandidate();
  const snapshot = structuredClone(before);
  const rows = readableCharacterChanges(before, candidate, allScopes);
  expect(rows).toEqual(expect.arrayContaining([
    { label: "力量", before: 45, after: 60 },
    { label: "侦查", before: "40%", after: "55%" },
    { label: "职业点公式", before: undefined, after: "教育 × 4" },
    { label: "侦查职业投入", before: undefined, after: 30 },
    { label: "当前生命", before: 10, after: 8 },
    { label: "生命上限", before: 10, after: 12 },
  ]));
  expect(rows.find(row => row.label === "年龄调整记录")?.after).toContain("教育增强第 1 次：骰点 80，增加 3");
  expect(rows.find(row => row.label === "物品：笔记本")?.after).toBe("笔记本 × 2；记录调查见闻");
  expect(rows.find(row => row.label === "武器：小刀")?.after).toContain("小刀（近战）；侦查；伤害");
  const visibleText = rows.map(row => `${row.label} ${row.before ?? ""} ${row.after ?? ""}`).join("\n");
  expect(visibleText).not.toMatch(/skill-private|inventory-private|weapon-private|pack-private|profile-private|edu4|baseValue|hitPoints|instanceId|profileId/);
  expect(rows.every(row => [row.before, row.after].every(value => value === null || typeof value !== "object"))).toBe(true);
  expect(before).toEqual(snapshot);
});

it("renders a readable final diff and adopts it only after the explicit result button", async () => {
  const candidate = detailedCandidate(), onChange = vi.fn();
  render(<ScopedAiCompletionPanel character={miniInvestigator} draftId="readable-preview" onChange={onChange}
    initialScopes={allScopes} requestCompletion={completeWith(candidate)} />);
  fireEvent.click(screen.getByRole("button", { name: "生成补全草稿" }));
  const table = await screen.findByRole("table", { name: "补全变更一览" });
  expect(within(table).getByRole("row", { name: "力量 45 60" })).toBeVisible();
  expect(table.textContent).toContain("笔记本 × 2");
  expect(table.textContent).toContain("小刀（近战）");
  expect(table.textContent).not.toMatch(/skill-private|inventory-private|weapon-private|pack-private|profile-private|baseValue|hitPoints|\{\s*"/);
  expect(screen.getByText(/有 1 件武器无法识别/)).toBeVisible();
  expect(screen.queryByText(/unknown-private-weapon/)).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "采用这份补全结果" }));
  expect(onChange).toHaveBeenCalledOnce();
  expect(onChange).toHaveBeenCalledWith(candidate);
});

it("keeps confirmed rule changes visible when the AI skill scope was locked", async () => {
  const before: Coc7Character = { ...structuredClone(miniInvestigator), age: 91,
    skills: [{ id: "linked-private-language", name: "母语", specialization: "日语", baseSource: "edu", baseValue: 10, value: 15, checked: false }] };
  const candidate = coc7CharacterSchema.parse({ ...before, name: "身份补写后的调查员" });
  const onChange = vi.fn();
  render(<ScopedAiCompletionPanel character={before} draftId="locked-rule-preview" onChange={onChange}
    initialScopes={{ identity: true, characteristics: false, occupationAndSkills: false, weaponsAndGear: false, backstory: false }}
    requestCompletion={completeWith(candidate)} />);
  fireEvent.click(screen.getByRole("button", { name: "生成补全草稿" }));
  const table = await screen.findByRole("table", { name: "补全变更一览" });
  expect(within(table).queryByText("母语（日语）")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "应用所选规则" }));
  expect(within(table).getByRole("row", { name: "母语（日语）（规则调整已确认） 15% 70%" })).toBeVisible();
  expect(within(table).getByRole("row", { name: "母语（日语）基础值（规则调整已确认） 10% 65%" })).toBeVisible();
  expect(table.textContent).not.toContain("linked-private-language");
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "采用这份补全结果" }));
  expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ skills: [expect.objectContaining({ baseValue: 65, value: 70 })] }));
});
