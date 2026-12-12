import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniHostSeat, miniInvestigator, miniModule, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { SoloKeeperEngine, planSoloKeeperActions } from "./solo-keeper-engine";
import { keeperManualRewardNotices, keeperRewardReceipts, keeperRewardRules } from "./keeper-settlement";
import type { SoloKeeperTurnOutput } from "./solo-keeper-contract";

const source = "如果调查员和证人均已活着脱离险境，每人获得1D6 SAN奖励。";
const module = { ...miniModule, scenes: [], locations: [] };
const rule = keeperRewardRules(module, source)[0]!;
const cleanup: (() => void)[] = [];
const workspace = resolve(import.meta.dirname, "../../../..");
const python = resolve(workspace, "services/module-parser/.venv-windows-f/Scripts/python.exe");
afterEach(() => cleanup.splice(0).forEach(stop => stop()));

async function fixture() {
  const repository = new MemoryRepository();
  const host = new RoomSessionV2({ room: miniRoomRecord("host"), repository, displayName: "KP",
    transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
  await host.start(); cleanup.push(() => host.stop());
  await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: { ...miniInvestigator, derived: { ...miniInvestigator.derived, sanity: 40 } } } });
  await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "调查员与证人已活着抵达安全地点。" } } });
  const fact = [...host.world.tableStory.facts.keys()][0]!;
  const decision = { ruleId: rule.id, characterId: miniInvestigator.id, status: "eligible" as const, quote: source, basisEventIds: [fact],
    reason: "已有本桌活着脱险事实。", outcomeConditionQuote: "如果调查员和证人均已活着脱离险境", delivery: "manual" as const };
  const ending: SoloKeeperTurnOutput = { narration: "", operations: [{ kind: "ending", causeEventId: fact, title: "安全地点", text: "本次调查结束。", rewardReview: [decision] }] };
  const reward: SoloKeeperTurnOutput = { narration: "", operations: [{ kind: "sanityReward", ruleId: rule.id, characterId: miniInvestigator.id,
    quote: source, basisEventIds: [fact], expression: "1d6", reason: "已经活着脱险。", delivery: "manual",
    outcomeEvidence: { sourceQuote: decision.outcomeConditionQuote, factEventId: fact, factQuote: "调查员与证人已活着抵达安全地点" } }] };
  return { repository, host, ending, reward, fact, decision };
}

describe("manual reward execution in the authoritative room", () => {
  it("ends with an eligible manual notice, makes no dice/card write, and never treats notice as paid", async () => {
    const { repository, host, ending } = await fixture();
    const engine = new SoloKeeperEngine({ repository, host, module, sourceText: source, provider: "codex", model: "", runTurn: async () => ending });
    cleanup.push(() => engine.dispose()); await engine.start();
    await vi.waitFor(() => expect(engine.snapshot.status).toBe("completed"));
    const events = await repository.listAuthorityEventsV2(host.room.id);
    expect(events.filter(e => e.type === "dice.result")).toHaveLength(0);
    expect(events.filter(e => e.type === "character.updated")).toHaveLength(1);
    expect(host.world.latestCharacters.get(miniInvestigator.id)!.derived.sanity).toBe(40);
    expect(keeperRewardReceipts(host.world.latestCharacters.get(miniInvestigator.id)!)).toHaveLength(0);
    expect(keeperManualRewardNotices(host.world)).toHaveLength(1);
    const publicText = JSON.stringify(events.filter(e => e.audience.kind === "room" && e.type === "chat.message").map(e => e.payload));
    expect(publicText).toContain(miniInvestigator.name); expect(publicText).toMatch(/1[dD]6/u);
    expect(publicText).toContain("尚未自动掷骰或加点"); expect(publicText).not.toContain("manual-reward-");
    expect(host.world.tableStory.endings.size).toBe(1);
  });

  it("makes repeated manual operations idempotent and blocks an automatic award after a manual notice", async () => {
    const { repository, host, reward } = await fixture();
    const engine = new SoloKeeperEngine({ repository, host, module, sourceText: source, provider: "codex", model: "", runTurn: async () => reward });
    cleanup.push(() => engine.dispose()); await engine.start(); await vi.waitFor(() => expect(engine.snapshot.completedCount).toBe(1));
    const events = await repository.listAuthorityEventsV2(host.room.id);
    const repeated = await planSoloKeeperActions(reward, module, host.world, miniHostSeat, { sourceText: source, events });
    expect(repeated).toHaveLength(0);
    await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "我已经领取了，再给我一次奖励。", format: "plain" } });
    expect(keeperRewardReceipts(host.world.latestCharacters.get(miniInvestigator.id)!)).toHaveLength(0);
    expect(await planSoloKeeperActions(reward, module, host.world, miniHostSeat, { sourceText: source })).toHaveLength(0);
    const automatic = structuredClone(reward);
    delete (automatic.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "sanityReward" }>).delivery;
    await expect(planSoloKeeperActions(automatic, module, host.world, miniHostSeat, { sourceText: source, events })).rejects.toThrow("不能再叠加自动奖励");
    expect(events.filter(e => e.type === "dice.result")).toHaveLength(0);
    expect(keeperManualRewardNotices(host.world)).toHaveLength(1);
  });

  it("keeps old automatic real-roll receipts authoritative and rejects another real payout on the next turn", async () => {
    const { repository, host, reward } = await fixture();
    delete (reward.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "sanityReward" }>).delivery;
    const engine = new SoloKeeperEngine({ repository, host, module, sourceText: source, provider: "codex", model: "", runTurn: async () => reward });
    cleanup.push(() => engine.dispose()); await engine.start(); await vi.waitFor(() => expect(engine.snapshot.completedCount).toBe(1));
    const events = await repository.listAuthorityEventsV2(host.room.id);
    const card = host.world.latestCharacters.get(miniInvestigator.id)!;
    expect(events.filter(e => e.type === "dice.result")).toHaveLength(1);
    expect(keeperRewardReceipts(card)).toHaveLength(1);
    await expect(planSoloKeeperActions(reward, module, host.world, miniHostSeat, { sourceText: source, events })).rejects.toThrow("不能重复");
    const manual = structuredClone(reward);
    (manual.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "sanityReward" }>).delivery = "manual";
    const repeated = await planSoloKeeperActions(manual, module, host.world, miniHostSeat, { sourceText: source, events });
    expect(repeated.some(plan => plan.roll || plan.rewardWrite)).toBe(false);
    expect(JSON.stringify(repeated)).toContain("不再领取");
    expect(keeperManualRewardNotices(host.world)).toHaveLength(0);
  });

  it("does not award ineligible or unknown people and rejects unsupported eligible conditions", async () => {
    const { host, ending } = await fixture();
    for (const status of ["unknown", "ineligible"] as const) {
      const turn = structuredClone(ending);
      const op = turn.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "ending" }>;
      op.rewardReview![0]!.status = status;
      const plans = await planSoloKeeperActions(turn, module, host.world, miniHostSeat, { sourceText: source });
      expect(plans.some(p => p.roll || p.rewardWrite)).toBe(false);
      expect(JSON.stringify(plans)).not.toContain("请你自己掷");
    }
    const invalid = structuredClone(ending);
    const op = invalid.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "ending" }>;
    op.rewardReview![0]!.outcomeConditionQuote = "只要本人活着即可，无需证人";
    await expect(planSoloKeeperActions(invalid, module, host.world, miniHostSeat, { sourceText: source })).rejects.toThrow("真实条件");
  });

  it("notifies only the eligible person when another participant is explicitly ineligible", async () => {
    const { repository, host, ending, decision } = await fixture();
    const other = { ...miniInvestigator, id: "other-investigator", name: "未获救者", derived: { ...miniInvestigator.derived, sanity: 30 } };
    await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: other } });
    const op = ending.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "ending" }>;
    op.rewardReview!.push({ ...decision, characterId: other.id, status: "ineligible", reason: "本桌没有记录该人满足带证人脱险条件。" });
    const engine = new SoloKeeperEngine({ repository, host, module, sourceText: source, provider: "codex", model: "", runTurn: async () => ending });
    cleanup.push(() => engine.dispose()); await engine.start(); await vi.waitFor(() => expect(engine.snapshot.status).toBe("completed"));
    expect(keeperManualRewardNotices(host.world).map(n => n.characterId)).toEqual([miniInvestigator.id]);
    const events = await repository.listAuthorityEventsV2(host.room.id);
    expect(events.filter(e => e.type === "dice.result")).toHaveLength(0);
    expect(host.world.latestCharacters.get(other.id)!.derived.sanity).toBe(30);
  });

  it.skipIf(!existsSync(python))("runs the Python settlement guard on the next real room turn and removes a model's repeat-paid claim", async () => {
    const { repository, host, reward } = await fixture();
    delete (reward.operations[0] as Extract<SoloKeeperTurnOutput["operations"][number], { kind: "sanityReward" }>).delivery;
    let calls = 0;
    const engine = new SoloKeeperEngine({ repository, host, module, sourceText: source, provider: "codex", model: "", runTurn: async () => {
      if (++calls === 1) return reward;
      const card = host.world.latestCharacters.get(miniInvestigator.id)!;
      const input = { turn: { narration: "你再次获得本项奖励，将SAN再加5点。", operations: [] }, context: { module: {},
        world: { investigators: [{ id: card.id, name: card.name }], settlement: { receipts: keeperRewardReceipts(card) } },
        recentPublicEvents: [], trigger: { kind: "continue" } } };
      const code = "import json,sys; from coc_module_parser.keeper_economy.settlement_evidence import guard_keeper_settlement; v=json.load(sys.stdin); print(guard_keeper_settlement(v['turn'],v['context']).model_dump_json(exclude_none=True))";
      const result = spawnSync(python, ["-c", code], { input: JSON.stringify(input), encoding: "utf8", windowsHide: true,
        env: { ...process.env, PYTHONUTF8: "1", PYTHONPATH: resolve(workspace, "services/module-parser/src"),
          TEMP: "F:/CodexData/tmp", TMP: "F:/CodexData/tmp", TMPDIR: "F:/CodexData/tmp", PYTHONPYCACHEPREFIX: "F:/CodexData/user-cache/python-pycache" } });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as SoloKeeperTurnOutput;
    } });
    cleanup.push(() => engine.dispose()); await engine.start(); await vi.waitFor(() => expect(engine.snapshot.completedCount).toBe(1));
    const before = host.world.latestCharacters.get(miniInvestigator.id)!.derived.sanity;
    await engine.continue(); await vi.waitFor(() => expect(engine.snapshot.completedCount).toBe(2));
    const events = await repository.listAuthorityEventsV2(host.room.id);
    expect(events.filter(e => e.type === "dice.result")).toHaveLength(1);
    expect(host.world.latestCharacters.get(miniInvestigator.id)!.derived.sanity).toBe(before);
    expect(keeperRewardReceipts(host.world.latestCharacters.get(miniInvestigator.id)!)).toHaveLength(1);
    const spoken = JSON.stringify(events.filter(e => e.type === "chat.message").map(e => e.payload));
    expect(spoken).not.toContain("再次获得"); expect(spoken).not.toContain("再加5"); expect(spoken).toContain("不重复");
  }, 20_000);
});
