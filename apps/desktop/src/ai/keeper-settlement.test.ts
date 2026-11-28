import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { RoomEventV2 } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniHostSeat, miniInvestigator, miniModule, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { SoloKeeperEngine, planSoloKeeperActions } from "./solo-keeper-engine";
import { keeperRewardRules, keeperRewardReceipts, rewardCardProposal, validateRewardConditionQuote } from "./keeper-settlement";
import type { SoloKeeperTurnOutput, SoloKeeperTurnRequest } from "./solo-keeper-contract";
import { TableAiEngine } from "./table-ai-engine";

const sourceText = "如果调查员活着带证人脱离险境，每人获得1D6 SAN奖励。仅自己离开而未确认他人安危不能证明已救出证人。";
const module = { ...miniModule, scenes: [], locations: [] };
const rule = keeperRewardRules(module, sourceText)[0]!;
const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); });

async function fixture() {
  const repository = new MemoryRepository();
  const host = new RoomSessionV2({ room: miniRoomRecord("host"), repository, displayName: "KP",
    transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
  await host.start(); cleanups.push(() => host.stop());
  await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: {
    ...miniInvestigator, derived: { ...miniInvestigator.derived, sanity: miniInvestigator.derived.maxSanity - 1 },
  } } });
  await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "调查员和证人均已活着抵达街角，警方已经接手。" } } });
  const causeEventId = [...host.world.tableStory.facts.keys()][0]!;
  const reward: SoloKeeperTurnOutput = { narration: "结算本次生还奖励。", operations: [{ kind: "sanityReward", ruleId: rule.id,
    characterId: miniInvestigator.id, quote: sourceText, basisEventIds: [causeEventId], expression: "1d6", reason: "本桌已记录两人活着脱离险境",
    outcomeEvidence: { sourceQuote: "如果调查员活着带证人脱离险境", factEventId: causeEventId, factQuote: "调查员和证人均已活着抵达街角" } }] };
  const ending = (status: "eligible" | "ineligible" | "unknown" = "eligible"): SoloKeeperTurnOutput => ({ narration: "", operations: [{ kind: "ending", causeEventId,
    title: "街角", text: "这次调查结束。", rewardReview: [{ ruleId: rule.id, characterId: miniInvestigator.id, status, quote: sourceText,
      basisEventIds: [causeEventId], reason: status === "unknown" ? "尚无足够记录确认见证的情况，需要真人KP裁定。" : "与已记录的生还事实对照。",
      outcomeConditionQuote: "如果调查员活着带证人脱离险境" }] }] });
  return { repository, host, reward, ending, options: { repository, host, module, sourceText, provider: "codex" as const, model: "" } };
}

describe("actual room SAN reward settlement", () => {
  it("keeps separate reward clauses, filters bonus dice and non-SAN rewards, respects CRLF blank lines, and uses opaque public receipts", () => {
    const source = "社交检定获得奖励骰。SAN检定会获得奖励骰。SAN检定得到奖励投骰。找到财物奖励10元。\r\n \r\n如果任务完成，每人恢复1d6 SAN奖励。若另有救援，每人恢复1d3 SAN奖励。\r\n\t\r\n后面是无关资料。";
    const rules = keeperRewardRules(module, source);
    expect(rules).toHaveLength(2);
    for (const item of rules) {
      expect(item.clause).not.toContain("奖励骰"); expect(item.text).not.toContain("无关资料");
      expect(item.text).toBe(source.slice(item.start, item.end));
      expect(item.id).not.toContain(module.moduleId); expect(item.id).not.toContain(`${item.start}:`);
    }
    expect(rules[0]!.id).not.toBe(rules[1]!.id);
    expect(rules[0]!.clause).not.toBe(rules[1]!.clause);
  });

  it.skipIf(!process.env.COC_RETRIEVAL_REAL_SOURCE)("checks local real-source candidate scope without copying its content into test artifacts", () => {
    const source = readFileSync(process.env.COC_RETRIEVAL_REAL_SOURCE!, "utf8");
    const rules = keeperRewardRules(module, source);
    expect(rules).toHaveLength(1);
    expect(rules[0]!.text).toMatch(/1D6/u);
    expect(rules[0]!.text).not.toMatch(/獎勵骰|奖励骰/u);
    expect(rules[0]!.text.length).toBeLessThan(1600);
    expect(rules[0]!.requiresOutcomeEvidence).toBe(true);
    expect(rules[0]!.outcomeContext).toMatch(/場景已經結束/u);
  });
  it("rolls in the authoritative room, caps and writes the real card, reads it on the next turn and never pays twice", async () => {
    const { options, host, repository, reward, ending } = await fixture();
    const requests: SoloKeeperTurnRequest[] = [];
    const engine = new SoloKeeperEngine({ ...options, runTurn: async request => { requests.push(request); return requests.length === 1 ? reward : ending(); } });
    cleanups.push(() => engine.dispose()); await engine.start();
    await vi.waitFor(() => expect(engine.snapshot.completedCount).toBe(1));
    const events = await repository.listAuthorityEventsV2(host.room.id);
    const rolls = events.filter((event): event is Extract<RoomEventV2, { type: "dice.result" }> => event.type === "dice.result");
    expect(rolls).toHaveLength(1);
    expect(rolls[0]!.payload.result.expression).toBe("1d6");
    const card = host.world.latestCharacters.get(miniInvestigator.id)!;
    expect(card.derived.sanity).toBe(card.derived.maxSanity);
    expect(keeperRewardReceipts(card)).toMatchObject([{ rollEventId: rolls[0]!.eventId, amount: rolls[0]!.payload.result.total, after: card.derived.maxSanity }]);
    await expect(planSoloKeeperActions(reward, module, host.world, miniHostSeat, { sourceText, events })).rejects.toThrow("不能重复");
    await engine.continue(); await vi.waitFor(() => expect(engine.snapshot.status).toBe("completed"));
    expect(requests[1]!.context.world.settlement!.receipts).toHaveLength(1);
    expect(host.world.tableStory.endings.size).toBe(1);
    await engine.continue(); await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
    expect((await repository.listAuthorityEventsV2(host.room.id)).filter(event => event.type === "dice.result")).toHaveLength(1);
    expect(host.world.latestCharacters.get(card.id)!.derived.sanity).toBe(card.derived.maxSanity);
  });

  it("stops premature ending, invented source, missing fact evidence and combining reward with ending before publishing", async () => {
    const { host, reward, ending } = await fixture();
    const evidence = { sourceText };
    await expect(planSoloKeeperActions(ending(), module, host.world, miniHostSeat, evidence)).rejects.toThrow("尚未掷骰写卡");
    const noReview = ending(); delete (noReview.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "ending" }>).rewardReview;
    await expect(planSoloKeeperActions(noReview, module, host.world, miniHostSeat, evidence)).rejects.toThrow("逐一核对");
    await expect(planSoloKeeperActions({ narration: "", operations: [...reward.operations, ...ending().operations] }, module, host.world, miniHostSeat, evidence)).rejects.toThrow("下一回合");
    const operation = reward.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "sanityReward" }>;
    await expect(planSoloKeeperActions({ ...reward, operations: [{ ...operation, quote: "击败怪物才算胜利奖励1d6" }] }, module, host.world, miniHostSeat, evidence)).rejects.toThrow("准确原句");
    await expect(planSoloKeeperActions({ ...reward, operations: [{ ...operation, basisEventIds: [crypto.randomUUID()] }] }, module, host.world, miniHostSeat, evidence)).rejects.toThrow("已经记录的事实");
    expect(host.world.tableStory.endings.size).toBe(0);
  });

  it("keeps uncertain withdrawal unawarded with private evidence for the human Keeper", async () => {
    const { host, ending } = await fixture();
    const plans = await planSoloKeeperActions(ending("unknown"), module, host.world, miniHostSeat, { sourceText });
    const note = plans.find(plan => plan.proposal.type === "artifact.upserted")!;
    expect(note.proposal.audience).toEqual({ kind: "host" });
    expect(JSON.stringify(note.proposal)).toContain(sourceText);
    const publicPlans = plans.filter(plan => plan.proposal.audience.kind === "room");
    expect(JSON.stringify(publicPlans)).not.toContain(sourceText);
    expect(JSON.stringify(publicPlans)).toContain("真人KP");
    expect(plans.some(plan => plan.roll || plan.rewardWrite)).toBe(false);
    expect(plans.at(-1)!.proposal).toMatchObject({ payload: { action: { kind: "story.ending" } } });
  });

  it("recovers a pause after the real roll without rerolling or double-writing", async () => {
    const { options, host, repository, reward, ending } = await fixture();
    let first!: SoloKeeperEngine;
    const roll = host.rollDiceConfirmed.bind(host);
    const spy = vi.spyOn(host, "rollDiceConfirmed").mockImplementation(async (...args) => { const result = await roll(...args); await first.pause(); return result; });
    first = new SoloKeeperEngine({ ...options, runTurn: async () => reward });
    await first.start(); await vi.waitFor(() => expect(first.snapshot.status).toBe("paused"));
    await vi.waitFor(async () => expect((await repository.listAuthorityEventsV2(host.room.id)).filter(event => event.type === "dice.result")).toHaveLength(1));
    first.dispose(); spy.mockRestore();
    const resumed = new SoloKeeperEngine({ ...options, runTurn: async () => ending() });
    cleanups.push(() => resumed.dispose()); await resumed.start(); await resumed.resume();
    await vi.waitFor(() => expect(resumed.snapshot.completedCount).toBe(1));
    expect(keeperRewardReceipts(host.world.latestCharacters.get(miniInvestigator.id)!)).toHaveLength(1);
    expect((await repository.listAuthorityEventsV2(host.room.id)).filter(event => event.type === "dice.result")).toHaveLength(1);
    await resumed.continue(); await vi.waitFor(() => expect(resumed.snapshot.status).toBe("completed"));
  });

  it("rejects a card write with no real dice event", async () => {
    const { host } = await fixture();
    expect(() => rewardCardProposal({ ruleId: rule.id, characterId: miniInvestigator.id, rollCommandId: crypto.randomUUID(), expression: "1d6" }, host.world, [])).toThrow("真实骰子");
  });

  it("requires original outcome prerequisites and exact achieved-fact quotes, while allowing rewards for survival alone", async () => {
    const { host, repository, reward } = await fixture();
    const op = reward.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "sanityReward" }>;
    const missing = { ...op }; delete missing.outcomeEvidence;
    await expect(planSoloKeeperActions({ narration: "", operations: [missing] }, module, host.world, miniHostSeat, { sourceText })).rejects.toThrow("结果前提");
    await expect(planSoloKeeperActions({ narration: "", operations: [{ ...op, outcomeEvidence: { ...op.outcomeEvidence!, sourceQuote: "每人获得1D6 SAN" } }] }, module, host.world, miniHostSeat, { sourceText })).rejects.toThrow("不能只截取奖励句");
    await expect(planSoloKeeperActions({ narration: "", operations: [{ ...op, outcomeEvidence: { ...op.outcomeEvidence!, factQuote: "已经完成全部任务" } }] }, module, host.world, miniHostSeat, { sourceText })).rejects.toThrow("不能补写未达成");
    const plain = "每位存活调查员获得1d6 SAN奖励。";
    const plainRule = keeperRewardRules(module, plain)[0]!;
    expect(plainRule.requiresOutcomeEvidence).toBe(false);
    const engine = new SoloKeeperEngine({ host, repository, module, sourceText: plain, provider: "codex", model: "", runTurn: async () => ({ narration: "", operations: [{
      ...missing, ruleId: plainRule.id, quote: plain,
    }] }) });
    cleanups.push(() => engine.dispose()); await engine.start(); await vi.waitFor(() => expect(engine.snapshot.completedCount).toBe(1));
    expect((await repository.listAuthorityEventsV2(host.room.id)).filter(event => event.type === "dice.result")).toHaveLength(1);
  });

  it("retains source resolution alternatives earlier on a PDF page and requires a real source condition when withholding", async () => {
    const { host, ending } = await fixture();
    const source = "[PDF physical page 8]\n若中断仪式即算达成；或让所有参与者完成封印也可结束。\n\n" + "过去经历的回顾。\n\n".repeat(100)
      + "因为你达成了目标。每位存活者获得1d6 SAN奖励。";
    const candidate = keeperRewardRules(module, source)[0]!;
    expect(candidate.outcomeContext).toContain("若中断仪式即算达成");
    expect(candidate.text).not.toContain("若中断仪式即算达成");
    expect(() => validateRewardConditionQuote(candidate, "让所有参与者完成封印也可结束")).not.toThrow();
    const output = ending("unknown");
    const operation = output.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "ending" }>;
    operation.rewardReview = [{ ...operation.rewardReview![0]!, ruleId: candidate.id, quote: candidate.clause, outcomeConditionQuote: "必须击败全部对手才有奖励" }];
    await expect(planSoloKeeperActions(output, module, host.world, miniHostSeat, { sourceText: source })).rejects.toThrow("自行增加条件");
    operation.rewardReview[0]!.outcomeConditionQuote = "若中断仪式即算达成";
    const plans = await planSoloKeeperActions(output, module, host.world, miniHostSeat, { sourceText: source });
    expect(plans.at(-1)!.proposal).toMatchObject({ payload: { action: { kind: "story.ending" } } });
  });

  it("settles independent reward clauses for multiple real characters without losing receipts or sharing dice", async () => {
    const { host, repository } = await fixture();
    const extra = { ...miniInvestigator, id: "second-investigator" };
    await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: extra } });
    const source = "任务完成后每人获得1d6 SAN奖励。额外救援后每人获得1d3 SAN奖励。";
    const rules = keeperRewardRules(module, source);
    const fact = [...host.world.tableStory.facts.keys()][0]!;
    const reward: SoloKeeperTurnOutput = { narration: "", operations: rules.flatMap((candidate, index) => [miniInvestigator.id, extra.id].map(characterId => ({
      kind: "sanityReward" as const, ruleId: candidate.id, characterId, quote: candidate.clause,
      basisEventIds: [fact], expression: index ? "1d3" : "1d6", reason: "按本桌已经确认的条件结算对应条款。",
    }))) };
    const engine = new SoloKeeperEngine({ host, repository, module, sourceText: source, provider: "codex", model: "", runTurn: async () => reward });
    cleanups.push(() => engine.dispose()); await engine.start();
    await vi.waitFor(() => expect(engine.snapshot.completedCount).toBe(1));
    expect((await repository.listAuthorityEventsV2(host.room.id)).filter(event => event.type === "dice.result")).toHaveLength(4);
    expect(keeperRewardReceipts(host.world.latestCharacters.get(miniInvestigator.id)!)).toHaveLength(2);
    expect(keeperRewardReceipts(host.world.latestCharacters.get(extra.id)!)).toHaveLength(2);
  });

  it("uses the ordinary shared AI-KP chain, repairs a missing review once, and keeps reward source out of investigator projection", async () => {
    const repository = new MemoryRepository();
    const host = new RoomSessionV2({ room: miniRoomRecord("host"), repository, displayName: "真人KP",
      transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
    await host.start(); cleanups.push(() => host.stop());
    await host.initializeSharedTable(); await host.selectGameRole("keeper");
    await host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } });
    const keeperSeat = await host.createEmptyTableSeat("AI KP"); await host.assignAiSeat(keeperSeat, "keeper", "AI KP");
    const investigatorSeat = await host.createEmptyTableSeat("AI调查员"); await host.assignAiSeat(investigatorSeat, "investigator", "AI调查员");
    const actor = host.getAiSeat(investigatorSeat)!;
    const character = { ...miniInvestigator, ownerPeerId: actor.seatId, derived: { ...miniInvestigator.derived, sanity: 40 } };
    await host.submitAsAiSeat(investigatorSeat, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: investigatorSeat, character } });
    await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "调查员带着证人活着抵达街角。" } } });
    const fact = [...host.authorityWorld.tableStory.facts.keys()][0]!;
    const requests: SoloKeeperTurnRequest[] = [];
    const engine = new TableAiEngine({ host, repository, module, sourceText, provider: "codex", model: "",
      runInvestigator: async () => "我确认交接并结束这次调查。",
      runKeeper: async request => {
        requests.push(request);
        if (requests.length === 1) return { narration: "结算奖励。", operations: [{ kind: "sanityReward", ruleId: rule.id, characterId: character.id,
          quote: sourceText, basisEventIds: [fact], expression: "1d6", reason: "事实确认生还与救援",
          outcomeEvidence: { sourceQuote: "如果调查员活着带证人脱离险境", factEventId: fact, factQuote: "调查员带着证人活着抵达街角" } }] };
        return { narration: "", operations: [{ kind: "ending", causeEventId: fact, title: "交接", text: "调查结束。",
          ...(requests.length === 2 ? {} : { rewardReview: [{ ruleId: rule.id, characterId: character.id, quote: sourceText, basisEventIds: [fact], status: "eligible", reason: "资格符合且真实写卡已回读。" }] }) }] };
      } });
    cleanups.push(() => engine.dispose()); await engine.start(); await vi.waitFor(() => expect(engine.snapshot.status).toBe("completed"));
    expect(requests).toHaveLength(3); expect(requests[2]!.context.correction?.reason).toContain("逐一核对");
    const rolls = (await repository.listAuthorityEventsV2(host.room.id)).filter((event): event is Extract<RoomEventV2, { type: "dice.result" }> => event.type === "dice.result");
    expect(rolls).toHaveLength(1);
    expect(host.authorityWorld.latestCharacters.get(character.id)!.derived.sanity).toBe(40 + rolls[0]!.payload.result.total);
    expect(requests[1]!.context.world.settlement!.receipts).toHaveLength(1);
    const view = host.projectForSeat(actor.seatId);
    expect(JSON.stringify(view)).not.toContain(sourceText);
    expect(JSON.stringify(view.world.latestCharacters.get(character.id)!.extensions)).not.toContain(module.moduleId);
    expect(Object.keys(keeperRewardReceipts(view.world.latestCharacters.get(character.id)!)[0]!).sort()).toEqual(["after", "amount", "before", "characterId", "rollEventId", "roomId", "ruleId"]);
  });
});
