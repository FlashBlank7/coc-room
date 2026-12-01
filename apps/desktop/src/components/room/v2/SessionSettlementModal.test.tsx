// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { readChargenExtension, sessionSkillSuccessKey, writeChargenExtension, type Coc7Character, type RoomEventProposalV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { commitMiniInvestigationProposal, createMiniInvestigationWorld, miniHostSeat, miniInvestigator, miniPlayerSeat } from "../../../test/scenarios/mini-investigation";
import { SessionSettlementModal, type SessionSettlementModalProps } from "./SessionSettlementModal";
import type { CharacterAssistAction } from "../../../ai/scoped-character-completion";
import { weaponCatalog } from "../../../lib/rules/weapon-catalog";
import { rewardCardProposal } from "../../../ai/keeper-settlement";

afterEach(cleanup);
const sessionId = "room-mini-investigation";
const sequence = (...values: number[]) => { let index = 0; return vi.fn(() => { if (index >= values.length) throw new Error("unexpected RNG call"); return values[index++]!; }); };
function card(sanity = 99): Coc7Character {
  const value = structuredClone(miniInvestigator);
  value.derived.sanity = sanity; value.skills[0]!.value = 85;
  value.notes = "PRIVATE-NOTES";
  value.extensions["private-test"] = { secret: "PRIVATE-EXTENSION" };
  return writeChargenExtension(value, old => ({ ...old, sessionSkillSuccesses: Object.fromEntries(value.skills.map((skill, index) => [sessionSkillSuccessKey(sessionId, skill.id), {
    skillId: skill.id, skillName: skill.name, highestDegree: index ? "regular" : "hard", sessionId, eventId: `success-${index}`, recordedAt: "2026-12-01T00:00:00Z",
  }])) }));
}
function initial(value = card()): RoomWorldStateV2 {
  // The ledger is seeded as a completed-session fixture. Every UI write below
  // goes through the actual protocol reducer and its revision/retirement guards.
  let world = createMiniInvestigationWorld();
  world = { ...world, latestCharacters: new Map([[value.id, value]]) };
  world = commitMiniInvestigationProposal(world, miniHostSeat, { type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId: "seat-investigator", name: "调查员" } });
  world = commitMiniInvestigationProposal(world, miniPlayerSeat, { type: "table.seat.claimed", audience: { kind: "room" }, payload: { tableSeatId: "seat-investigator" } });
  return commitMiniInvestigationProposal(world, miniHostSeat, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: "seat-investigator", character: value } });
}
function mount(options: Partial<SessionSettlementModalProps> & { initialWorld?: RoomWorldStateV2; keeper?: boolean; failWrite?: (proposal: RoomEventProposalV2) => void } = {}) {
  let world = options.initialWorld ?? initial();
  let setWorld: (world: RoomWorldStateV2) => void;
  const sender = options.keeper ? miniHostSeat : miniPlayerSeat;
  const submit = vi.fn(async (proposal: RoomEventProposalV2) => {
    options.failWrite?.(proposal);
    world = commitMiniInvestigationProposal(world, sender, proposal); setWorld(world); return "accepted";
  });
  const session = { localSeat: sender, isHost: Boolean(options.keeper), canKeep: Boolean(options.keeper), get world() { return world; }, submitConfirmed: submit } as unknown as RoomSessionV2;
  const defaults = { session, sessionId, module: { title: "死去的房客", moduleId: "the-dead-boarder", revision: 1 }, publicEnding: "调查员阻止了仪式，平安离开。", onClose: vi.fn() };
  function Harness() { const [current, update] = useState(world); setWorld = update; return <SessionSettlementModal {...defaults} {...options} world={current}/>; }
  const view = render(<Harness/>);
  return { ...view, submit, world: () => world, character: () => world.latestCharacters.get(miniInvestigator.id)!, external: (next: RoomWorldStateV2) => act(() => { world = next; setWorld(world); }) };
}
const step = (label: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(label) }));
async function idle() { await waitFor(() => expect((screen.getByRole("button", { name: "关闭清算" }) as HTMLButtonElement).disabled).toBe(false)); }

it("includes regular successful skills, requires manual approval, and replays SAN cap + independent loss when undoing one growth", async () => {
  const rng = sequence(0, 0, 6, 2, 3); // 100, +7 => 92; mastery 3+4 SAN, absorbed at 99.
  const view = mount({ rng });
  step("2. 技能成长");
  expect(screen.getByLabelText(/图书馆使用 50%/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "检定所选技能" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("成功难度筛选"), { target: { value: "hard" } });
  expect(screen.queryByLabelText(/图书馆使用 50%/)).toBeNull();
  fireEvent.click(screen.getByLabelText(/侦查 85%/));
  fireEvent.click(screen.getByRole("button", { name: "检定所选技能" })); await idle();
  expect(view.character().skills[0]!.value).toBe(92); expect(view.character().derived.sanity).toBe(99);
  expect(rng).toHaveBeenCalledTimes(5);
  expect(view.submit.mock.calls[0]![0]).toMatchObject({ type: "character.updated", payload: { expectedCharacterRevision: 3, expectedSeatEpoch: 3 } });
  step("1. 伤痕与理智");
  fireEvent.change(screen.getByLabelText("独立 SAN 调整"), { target: { value: "-5" } });
  fireEvent.click(screen.getByRole("button", { name: "记录 SAN 调整" })); await idle();
  expect(view.character().derived.sanity).toBe(94);
  fireEvent.click(within(screen.getByText(/侦查：1D100=100/).closest("li")!).getByRole("button", { name: /回退此项/ })); await idle();
  expect(view.character().skills[0]!.value).toBe(85); expect(view.character().derived.sanity).toBe(94);
  const ops = readChargenExtension(view.character())!.settlementHistory![0]!.operations;
  expect(ops.filter(op => op.reverted).map(op => op.kind)).toEqual(["skill_growth", "mastery_san_reward"]);
  expect(ops.find(op => op.kind === "san_delta")?.reverted).toBeUndefined();
});

it("atomically rolls back a selected growth batch while keeping a later external room SAN change", async () => {
  const view = mount({ rng: sequence(0, 0, 6, 2, 3, 0, 0, 1) });
  step("2. 技能成长");
  fireEvent.click(screen.getByLabelText(/侦查 85%/)); fireEvent.click(screen.getByLabelText(/图书馆使用 50%/));
  fireEvent.click(screen.getByRole("button", { name: "检定所选技能" })); await idle();
  const latest = view.world();
  const changed = { ...view.character(), derived: { ...view.character().derived, sanity: 93 }, skills: [
    view.character().skills[0]!, { ...view.character().skills[1]!, value: 60 }, { id: "new-skill", name: "新技能", baseValue: 1, value: 30, checked: false },
  ] };
  view.external(commitMiniInvestigationProposal(latest, miniHostSeat, { type: "character.updated", audience: { kind: "room" }, payload: { character: changed, expectedCharacterRevision: latest.characterRevisions.get(changed.id), expectedSeatEpoch: latest.seatEpochs.get("seat-investigator") } }));
  const count = view.submit.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "重置全部成长" })); await idle();
  expect(view.submit).toHaveBeenCalledTimes(count+1);
  expect(view.character().skills.map(skill => skill.value)).toEqual([85, 60, 30]); expect(view.character().derived.sanity).toBe(93);
});

it("preserves an external explicit SAN assignment after undoing a capped mastery reward", async () => {
  const view = mount({ initialWorld: initial(card(95)), rng: sequence(0, 0, 6, 2, 3) });
  step("2. 技能成长");
  fireEvent.click(screen.getByLabelText(/侦查 85%/));
  fireEvent.click(screen.getByRole("button", { name: "检定所选技能" })); await idle();
  expect(view.character().derived.sanity).toBe(99);
  const latest = view.world(), changed = { ...view.character(), derived: { ...view.character().derived, sanity: 92 } };
  view.external(commitMiniInvestigationProposal(latest, miniHostSeat, { type: "character.updated", audience: { kind: "room" }, payload: {
    character: changed, expectedCharacterRevision: latest.characterRevisions.get(changed.id), expectedSeatEpoch: latest.seatEpochs.get("seat-investigator"),
  } }));
  fireEvent.click(within(screen.getByText(/侦查：1D100=100/).closest("li")!).getByRole("button", { name: /回退此项/ })); await idle();
  expect(view.character().derived.sanity).toBe(92);
  expect(view.character().skills[0]!.value).toBe(85);
  const operations = readChargenExtension(view.character())!.settlementHistory![0]!.operations;
  expect(operations.find(op => op.kind === "san_set")).toMatchObject({ beforeValue: 99, setValue: 92 });
  expect(operations.filter(op => op.reverted).map(op => op.kind)).toEqual(["skill_growth", "mastery_san_reward"]);
});

it("rolls a real SAN formula, caps by Mythos, prevents duplicate award after reopen, and can undo it", async () => {
  const pc = card(84); pc.skills.push({ id: "cthulhu-mythos", name: "克苏鲁神话", value: 10, baseValue: 0, checked: false }); pc.derived.maxSanity = 99;
  const view = mount({ initialWorld: initial(pc), rng: sequence(5, 4), sanRewardFormula: "2D6" });
  fireEvent.click(screen.getByRole("button", { name: "领取结团 SAN 奖励" })); await idle();
  expect(view.character().derived.sanity).toBe(89);
  expect((screen.getByRole("button", { name: "领取结团 SAN 奖励" }) as HTMLButtonElement).disabled).toBe(true);
  const saved = view.world(); view.unmount(); const reopened = mount({ initialWorld: saved });
  expect((screen.getByRole("button", { name: "领取结团 SAN 奖励" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /回退此项/ })); await idle();
  expect(reopened.character().derived.sanity).toBe(84);
});

it("uses public-only title AI input and classifies an explicit adapted source without granting official gold", async () => {
  const assist = vi.fn(async (_request: CharacterAssistAction) => ({ titles: ["破晓见证者", "旧宅归人", "无声守望者"] }));
  const archive = vi.fn(async (_before: Coc7Character, _after: Coc7Character) => undefined);
  const view = mount({ executeTitleAssist: assist, publicFacts: ["将典籍交还图书馆。"], module: { title: "死去的房客", sourceTier: "module", moduleId: "adapted-module" }, onArchiveOwn: archive });
  step("4. 称号与纪念");
  fireEvent.click(screen.getByRole("button", { name: /AI 总结本局称号/ })); await idle();
  expect(assist.mock.calls[0]![0]).toEqual({ action: "session-titles", actionInput: { moduleTitle: "死去的房客", publicEnding: "调查员阻止了仪式，平安离开。", publicFacts: ["将典籍交还图书馆。"], characterName: "林默", occupation: "调查记者", publicHighlights: [] } });
  expect(JSON.stringify(assist.mock.calls)).not.toContain("PRIVATE");
  fireEvent.click(screen.getByRole("button", { name: "授予「破晓见证者」" })); await idle();
  expect(readChargenExtension(view.character())?.titles?.[0]).toMatchObject({ label: "破晓见证者", sourceTier: "module", grantKind: "settlement", equipped: true, sourceTitle: "死去的房客" });
  expect(archive).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "存回我的角色库" })); await idle();
  expect(archive).toHaveBeenCalledTimes(1);
  expect(archive.mock.calls[0]![1]).not.toBe(view.character());
});

it("supports hand-written official titles and retries only the local archive after a local conflict", async () => {
  const archive = vi.fn().mockRejectedValueOnce(new Error("本地版本冲突")).mockResolvedValue(undefined);
  const view = mount({ onArchiveOwn: archive }); step("4. 称号与纪念");
  fireEvent.change(screen.getByLabelText("手写结团称号"), { target: { value: "旧宅归人" } });
  fireEvent.click(screen.getByRole("button", { name: "授予手写称号" })); await idle();
  expect(readChargenExtension(view.character())?.titles?.[0]?.sourceTier).toBe("official");
  const count = view.submit.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "存回我的角色库" })); await idle();
  expect(screen.getByRole("status").textContent).toBe("本地版本冲突");
  fireEvent.click(screen.getByRole("button", { name: "存回我的角色库" })); await idle();
  expect(view.submit).toHaveBeenCalledTimes(count); expect(archive).toHaveBeenCalledTimes(2);
});

it("detaches a retiring investigator with CAS, retains the dossier, and clones a fresh full-resource identity", async () => {
  const cloned = vi.fn(async (_pc: Coc7Character) => undefined);
  const view = mount({ onCloneFresh: cloned });
  fireEvent.change(screen.getByLabelText("永久伤疤"), { target: { value: "左手留有烧伤。" } });
  fireEvent.change(screen.getByLabelText("恐惧症与躁狂症"), { target: { value: "害怕钟声。" } });
  fireEvent.change(screen.getByLabelText("永久力量"), { target: { value: "40" } });
  fireEvent.change(screen.getByLabelText("角色去向"), { target: { value: "retired" } });
  fireEvent.click(screen.getByRole("button", { name: "保存伤痕与去向" })); await idle();
  expect(view.world().tableSeats.get("seat-investigator")?.characterId).toBeUndefined();
  expect(view.submit.mock.calls.map(([proposal]) => proposal.type)).toEqual(["table.seat.character.assigned", "character.updated"]);
  expect(view.submit.mock.calls[1]![0]).toMatchObject({ payload: { expectedCharacterRevision: 4 } });
  expect(view.character().characteristics.str).toBe(40);
  expect(readChargenExtension(view.character())?.retirement?.kind).toBe("retired");
  step("4. 称号与纪念");
  fireEvent.click(screen.getByRole("button", { name: "以此卡为模板新建角色" })); await idle();
  const fresh = cloned.mock.calls[0]![0];
  expect(fresh.id).not.toBe(view.character().id); expect(readChargenExtension(fresh)?.retirement).toBeUndefined();
  expect(fresh.background.injuriesAndScars).toBe(""); expect(fresh.background.phobiasAndManias).toBe("");
  expect(fresh.derived.hitPoints).toBe(fresh.derived.maxHitPoints); expect(fresh.derived.magicPoints).toBe(fresh.derived.maxMagicPoints);
});

it("does not write a teammate library automatically and exports only a sanitized commemorative card and public plaque", async () => {
  const collect = vi.fn(async (_pc: Coc7Character) => undefined), archive = vi.fn(async () => undefined);
  const view = mount({ keeper: true, onCollectTeammate: collect, onArchiveOwn: archive }); step("4. 称号与纪念");
  expect(screen.queryByRole("button", { name: "存回我的角色库" })).toBeNull();
  expect(collect).not.toHaveBeenCalled(); expect(archive).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "收藏队友纪念快照" })); await idle();
  expect(JSON.stringify(collect.mock.calls)).not.toContain("PRIVATE");
  fireEvent.click(screen.getByRole("button", { name: "发布公开结团铭牌（KP）" })); await idle();
  expect(JSON.stringify(view.submit.mock.calls)).not.toContain("PRIVATE");
  const plaque = [...view.world().artifacts.values()][0]!;
  expect(plaque.audience.kind).toBe("room"); expect(plaque.body).toContain("林默");
});

it("archives only held items, with separate permanent weapon snapshots and tome text", async () => {
  const world = initial();
  const withLoot: RoomWorldStateV2 = { ...world, tableInventory: { ...world.tableInventory, items: {
    weapon: { itemId: "weapon", name: "旧左轮", description: "一把左轮。", holder: { kind: "seat", tableSeatId: "seat-investigator" } },
    tome: { itemId: "tome", name: "旧典籍", description: "受潮的书。", holder: { kind: "seat", tableSeatId: "seat-investigator" } },
    elsewhere: { itemId: "elsewhere", name: "远处宝物", description: "", holder: { kind: "location", locationId: "elsewhere" } },
  } } };
  const view = mount({ initialWorld: withLoot }); step("3. 战利品归档");
  expect(screen.queryByLabelText("远处宝物")).toBeNull();
  fireEvent.click(screen.getByLabelText("旧左轮")); fireEvent.click(screen.getByLabelText("旧典籍"));
  fireEvent.change(screen.getByLabelText("旧左轮归档位置"), { target: { value: "weapon" } });
  const select = screen.getByLabelText("旧左轮武器规则") as HTMLSelectElement;
  fireEvent.change(select, { target: { value: select.options[1]!.value } });
  fireEvent.change(screen.getByLabelText("旧典籍归档位置"), { target: { value: "tome" } });
  fireEvent.click(screen.getByRole("button", { name: "保存所选战利品" })); await idle();
  expect(readChargenExtension(view.character())?.weapons?.[0]).toMatchObject({ snapshot: { name: "旧左轮" } });
  expect(readChargenExtension(view.character())?.weapons?.[0]?.instanceId.length).toBeLessThan(128);
  expect(view.character().background.arcaneTomesSpellsAndArtifacts).toContain("旧典籍：受潮的书。");
  expect(view.world().tableInventory.items.weapon?.holder).toEqual({ kind: "seat", tableSeatId: "seat-investigator" });
});

it("retains the opening held-loot snapshot for Step 3 after retiring in Step 1", async () => {
  const world = initial();
  const view = mount({ initialWorld: { ...world, tableInventory: { ...world.tableInventory, items: {
    keepsake: { itemId: "keepsake", name: "旧宅钥匙", description: "最后带出的钥匙。", holder: { kind: "seat", tableSeatId: "seat-investigator" } },
  } } } });
  fireEvent.change(screen.getByLabelText("角色去向"), { target: { value: "retired" } });
  fireEvent.click(screen.getByRole("button", { name: "保存伤痕与去向" })); await idle();
  expect(view.world().tableSeats.get("seat-investigator")?.characterId).toBeUndefined();
  step("3. 战利品归档");
  fireEvent.click(screen.getByLabelText("旧宅钥匙"));
  fireEvent.click(screen.getByRole("button", { name: "保存所选战利品" })); await idle();
  expect(view.character().inventory).toEqual([expect.objectContaining({ name: "旧宅钥匙", description: "最后带出的钥匙。" })]);
  expect(readChargenExtension(view.character())?.retirement?.kind).toBe("retired");
  expect(view.submit.mock.calls.map(([proposal]) => proposal.type)).toEqual(["table.seat.character.assigned", "character.updated", "character.updated"]);
});

it("rejects archiving opening loot transferred away after retirement", async () => {
  const world = initial();
  const view = mount({ initialWorld: { ...world, tableInventory: { ...world.tableInventory, items: {
    keepsake: { itemId: "keepsake", name: "旧宅钥匙", description: "最后带出的钥匙。", holder: { kind: "seat", tableSeatId: "seat-investigator" } },
  } } } });
  fireEvent.change(screen.getByLabelText("角色去向"), { target: { value: "retired" } });
  fireEvent.click(screen.getByRole("button", { name: "保存伤痕与去向" })); await idle();
  const latest = view.world();
  view.external({ ...latest, tableInventory: { ...latest.tableInventory, items: {
    keepsake: { ...latest.tableInventory.items.keepsake!, holder: { kind: "location", locationId: "elsewhere" } },
  } } });
  step("3. 战利品归档");
  fireEvent.click(screen.getByLabelText("旧宅钥匙"));
  const count = view.submit.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "保存所选战利品" })); await idle();
  expect(view.submit).toHaveBeenCalledTimes(count);
  expect(view.character().inventory).toHaveLength(0);
  expect(screen.getByRole("status").textContent).toBe("物品持有人已变化，请重新选择。");
});

it("keeps one title per settlement and enables public title AI for a table without a module", async () => {
  const assist = vi.fn(async (_request: CharacterAssistAction) => ({ titles: ["破晓见证者", "旧宅归人", "无声守望者"] }));
  const view = mount({ module: undefined, roomTitle: "周末调查桌", executeTitleAssist: assist }); step("4. 称号与纪念");
  fireEvent.change(screen.getByLabelText("手写结团称号"), { target: { value: "第一称号" } });
  fireEvent.click(screen.getByRole("button", { name: "授予手写称号" })); await idle();
  const firstId = readChargenExtension(view.character())!.titles![0]!.id;
  fireEvent.change(screen.getByLabelText("手写结团称号"), { target: { value: "修订称号" } });
  fireEvent.click(screen.getByRole("button", { name: "授予手写称号" })); await idle();
  expect(readChargenExtension(view.character())?.titles).toHaveLength(1);
  expect(readChargenExtension(view.character())?.titles?.[0]).toMatchObject({ id: firstId, label: "修订称号", sourceTier: "custom", sourceTitle: expect.stringContaining("周末调查桌") });
  fireEvent.click(screen.getByRole("button", { name: "✨ AI 总结本局称号" })); await idle();
  expect(assist.mock.calls[0]![0].actionInput).toMatchObject({ moduleTitle: expect.stringContaining("周末调查桌") });
});

it("retains a retirement draft after the second CAS fails and retries the unseated dossier", async () => {
  let fail = true;
  const view = mount({ failWrite: proposal => {
    if (proposal.type === "character.updated" && readChargenExtension(proposal.payload.character)?.retirement && fail) { fail = false; throw new Error("暂时未能保存退场档案"); }
  } });
  fireEvent.change(screen.getByLabelText("角色去向"), { target: { value: "deceased" } });
  fireEvent.change(screen.getByLabelText("永久伤疤"), { target: { value: "最终一战的伤口。" } });
  fireEvent.click(screen.getByRole("button", { name: "保存伤痕与去向" })); await idle();
  expect(view.world().tableSeats.get("seat-investigator")?.characterId).toBeUndefined();
  expect(readChargenExtension(view.character())?.retirement).toBeUndefined();
  expect((screen.getByLabelText("永久伤疤") as HTMLTextAreaElement).value).toBe("最终一战的伤口。");
  fireEvent.click(screen.getByRole("button", { name: "保存伤痕与去向" })); await idle();
  expect(view.submit.mock.calls.filter(([proposal]) => proposal.type === "table.seat.character.assigned")).toHaveLength(1);
  expect(readChargenExtension(view.character())?.retirement?.kind).toBe("deceased");
  expect(view.character().background.injuriesAndScars).toBe("最终一战的伤口。");
});

it("preserves weapon ammunition on repeat archive and moves a held item between categories without copies", async () => {
  const world = initial(), gun = weaponCatalog.find(entry => entry.capacity !== null && entry.capacity > 0)!;
  const itemId = "a".repeat(128);
  const view = mount({ initialWorld: { ...world, tableInventory: { ...world.tableInventory, items: {
    [itemId]: { itemId, name: "纪念枪械", description: "旧物。", holder: { kind: "seat", tableSeatId: "seat-investigator" } },
  } } } });
  step("3. 战利品归档");
  const chooseWeapon = async () => {
    fireEvent.click(screen.getByLabelText("纪念枪械"));
    fireEvent.change(screen.getByLabelText("纪念枪械归档位置"), { target: { value: "weapon" } });
    fireEvent.change(screen.getByLabelText("纪念枪械武器规则"), { target: { value: gun.id } });
    fireEvent.click(screen.getByRole("button", { name: "保存所选战利品" })); await idle();
  };
  await chooseWeapon();
  const spent = writeChargenExtension(view.character(), old => ({ ...old, weapons: old.weapons!.map(weapon => ({ ...weapon, snapshot: { ...weapon.snapshot, ammo: 0 } })) }));
  const latest = view.world();
  view.external(commitMiniInvestigationProposal(latest, miniHostSeat, { type: "character.updated", audience: { kind: "room" }, payload: { character: spent, expectedCharacterRevision: latest.characterRevisions.get(spent.id), expectedSeatEpoch: latest.seatEpochs.get("seat-investigator") } }));
  await chooseWeapon();
  expect(readChargenExtension(view.character())?.weapons).toHaveLength(1);
  expect(readChargenExtension(view.character())?.weapons?.[0]?.snapshot.ammo).toBe(0);
  expect(readChargenExtension(view.character())?.weapons?.[0]?.instanceId.length).toBeLessThan(128);
  fireEvent.click(screen.getByLabelText("纪念枪械"));
  fireEvent.click(screen.getByRole("button", { name: "保存所选战利品" })); await idle();
  expect(readChargenExtension(view.character())?.weapons).toHaveLength(0); expect(view.character().inventory).toHaveLength(1);
  fireEvent.click(screen.getByLabelText("纪念枪械"));
  fireEvent.change(screen.getByLabelText("纪念枪械归档位置"), { target: { value: "tome" } });
  fireEvent.click(screen.getByRole("button", { name: "保存所选战利品" })); await idle();
  expect(view.character().inventory).toHaveLength(0); expect(view.character().background.arcaneTomesSpellsAndArtifacts).toContain("纪念枪械");
});

it("keeps a conflicting characteristic draft while preserving unrelated live edits and requires an actual reward formula", async () => {
  const view = mount();
  expect((screen.getByRole("button", { name: "领取结团 SAN 奖励" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByLabelText("结团 SAN 奖励") as HTMLInputElement).readOnly).toBe(true);
  fireEvent.change(screen.getByLabelText("永久力量"), { target: { value: "40" } });
  const latest = view.world(), changed = { ...view.character(), characteristics: { ...view.character().characteristics, str: 35 } };
  view.external(commitMiniInvestigationProposal(latest, miniHostSeat, { type: "character.updated", audience: { kind: "room" }, payload: { character: changed, expectedCharacterRevision: latest.characterRevisions.get(changed.id), expectedSeatEpoch: latest.seatEpochs.get("seat-investigator") } }));
  fireEvent.click(screen.getByRole("button", { name: "保存伤痕与去向" })); await idle();
  expect(view.submit).not.toHaveBeenCalled(); expect(view.character().characteristics.str).toBe(35);
  expect((screen.getByLabelText("永久力量") as HTMLInputElement).value).toBe("40");
  expect(screen.getByRole("status").textContent).toContain("草稿已保留");
});

it("shares SAN reward deduplication with the keeper entry in both directions", async () => {
  const received = card(80);
  received.extensions["cocRoom.keeperSanityRewards.v1"] = [{ ruleId: "keeper-rule", roomId: sessionId, characterId: received.id, rollEventId: "keeper-roll", before: 75, after: 80, amount: 5 }];
  const old = initial(received);
  const priorKeeper = mount({ initialWorld: { ...old, sharedTable: true }, sanRewardFormula: "5" });
  expect((screen.getByRole("button", { name: "领取结团 SAN 奖励" }) as HTMLButtonElement).disabled).toBe(true);
  expect(priorKeeper.submit).not.toHaveBeenCalled(); priorKeeper.unmount();
  const fresh = initial(card(80));
  const workbench = mount({ initialWorld: { ...fresh, sharedTable: true }, sanRewardFormula: "5" });
  fireEvent.click(screen.getByRole("button", { name: "领取结团 SAN 奖励" })); await idle();
  expect(workbench.character().derived.sanity).toBe(85);
  // Empty dice history proves dedup happens before attempting another award roll.
  expect(() => rewardCardProposal({ ruleId: "different-keeper-rule", characterId: workbench.character().id, rollCommandId: "unneeded-roll", expression: "1d6" }, workbench.world(), [])).toThrow("本局理智奖励已通过结团清算发放");
});
