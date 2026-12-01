import { afterEach, expect, it } from "vitest";
import type { ModulePackageV1, RoomEventProposalV2 } from "@coc-room/protocol";
import { npcMeleeHitsV2, resolveCheck } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniModule, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { planSoloKeeperActions } from "./solo-keeper-engine";
import { soloKeeperTurnOutputSchema, type SoloKeeperTurnOutput } from "./solo-keeper-contract";
import { selectNpcRollAuthorizations } from "./keeper-npc-opposition";

const room = { kind: "room" } as const;
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(fn => fn()));
const source = "加德納的軀殼，幻夢境的怪物\nSTR 90、POW 90、CON 110\n閃避 17\n另一守卫\nPOW 45\n閃避 25\n";
const npc = { id: "corpse", name: "加德納的軀殼，幻夢境的怪物", description: "", sourceRefs: [], role: "", motivation: "", traits: [], character: { characteristics: { POW: 90 }, skills: { 閃避: 17 } } };
const module: ModulePackageV1 = { ...miniModule, npcs: [npc, { ...npc, id: "guard", name: "另一守卫", character: { characteristics: { POW: 45 }, skills: { 閃避: 25 } } }] };

async function fixture() {
  const repository = new MemoryRepository();
  const host = new RoomSessionV2({ room: { ...miniRoomRecord("host"), id: crypto.randomUUID() }, repository, displayName: "操作员", transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
  await host.start(); cleanup.push(() => host.stop()); await host.initializeSharedTable(); await host.selectGameRole("keeper");
  await host.submitConfirmed({ type: "module.switched", audience: room, payload: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } });
  const seats: string[] = [];
  for (let i = 0; i < 3; i++) {
    const id = await host.createEmptyTableSeat("调查员" + i); await host.assignAiSeat(id, "investigator", "调查员" + i); seats.push(id);
    await host.submitAsAiSeat(id, { type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: id, character: { ...miniInvestigator, id: "pc-" + i, name: "调查员" + i, ownerPeerId: host.getAiSeat(id)!.seatId } } });
  }
  const keeper = await host.createEmptyTableSeat("AI KP"); await host.assignAiSeat(keeper, "keeper", "AI KP"); await host.selectGameRole("investigator");
  await host.submitAsAiSeat(keeper, { type: "entity.upserted", audience: room, payload: { entity: { schemaVersion: 2, entityId: crypto.randomUUID(), revision: 1, kind: "npc", name: "那具躯体", description: "", artifactIds: [], audience: room, data: { soloModuleNpcId: npc.id }, extensions: {} } } });
  const events = () => repository.listAuthorityEventsV2(host.room.id);
  const plan = async (turn: SoloKeeperTurnOutput) => planSoloKeeperActions(turn, module, host.authorityWorld, host.getAiSeat(keeper)!, { events: await events(), sourceText: source });
  const apply = async (turn: SoloKeeperTurnOutput) => {
    for (const action of await plan(turn)) {
      if (action.roll) await host.rollAsAiSeat(keeper, action.roll, action.commandId);
      else await host.submitAsAiSeat(keeper, action.proposal, action.commandId);
    }
  };
  const menu = async (text = source, mod = module) => selectNpcRollAuthorizations(host.authorityWorld, mod, await events(), text);
  const request = async (indices = [0, 1, 2], narration = "三人对抗那具躯体的失梦之歌。那具躯体意志90，由主持代掷1d100。") => {
    await apply({ narration, operations: indices.map(i => ({ kind: "check" as const, characterId: "pc-" + i, skill: "意志", difficulty: "regular" as const, reason: "对抗那具躯体的尖啸" })) });
  };
  const roll = async (indices = [0, 1, 2]) => {
    for (const i of indices) {
      const req = [...host.authorityWorld.checkRequests.values()].reverse().find(r => r.characterId === "pc-" + i)!;
      await host.rollAsAiSeat(seats[i]!, { expression: "1d100", reason: req.reason, target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, checkRequestId: req.requestId });
    }
  };
  return { host, repository, keeper, seats, events, plan, apply, menu, request, roll };
}

it("uses one authority-generated NPC die after three real PC dice, records binding, and never rerolls it", async () => {
  const f = await fixture(); await f.request(); expect(await f.menu()).toEqual([]); await f.roll();
  const [grant] = await f.menu(); expect(grant).toBeDefined(); expect(grant!.requestIds).toHaveLength(3);
  expect(grant!.npcName).toBe("那具躯体"); expect(grant!.npcName).not.toContain("幻夢境");
  expect(source.slice(grant!.sourceStart, grant!.sourceEnd)).toBe("POW 90");
  const actions = await f.plan({ narration: "", operations: [{ kind: "npcRoll", authorizationId: grant!.authorizationId }] });
  expect(actions).toHaveLength(2); await f.host.submitAsAiSeat(f.keeper, actions[0]!.proposal, actions[0]!.commandId);
  const action = actions[1]!;
  await expect(f.host.rollAsAiSeat(f.seats[0]!, action.roll!)).rejects.toThrow("只能由当前KP");
  await expect(f.host.rollAsAiSeat(f.keeper, { ...action.roll!, target: 99 })).rejects.toThrow("授权");
  await f.host.rollAsAiSeat(f.keeper, action.roll!, action.commandId);
  await f.host.rollAsAiSeat(f.keeper, action.roll!, action.commandId); // command idempotency
  await expect(f.host.rollAsAiSeat(f.keeper, action.roll!)).rejects.toThrow("不得重投");
  const actual = (await f.events()).filter(e => e.type === "dice.result" && e.payload.npcAuthorizationId === grant!.authorizationId);
  expect(actual).toHaveLength(1); expect(actual[0]!.sender.seatId).toBe(f.host.getAiSeat(f.keeper)!.seatId);
  const receipt = f.host.authorityWorld.tableStory.npcRollReceipts.get(grant!.authorizationId)!;
  expect(receipt).toMatchObject({ eventId: actual[0]!.eventId, npcId: npc.id, target: 90, requestIds: grant!.requestIds });
  expect(receipt.roll).toBeGreaterThanOrEqual(1); expect(receipt.roll).toBeLessThanOrEqual(100); expect(await f.menu()).toEqual([]);
  const retry = await f.plan({ narration: "", operations: [{ kind: "npcRoll", authorizationId: grant!.authorizationId }] });
  expect(retry.every(a => !a.roll)).toBe(true);
});

it("never borrows two old PCs into a later one-PC encounter, and binds an explicit new single-PC request alone", async () => {
  const f = await fixture(); await f.request(); await f.roll(); const old = (await f.menu())[0]!;
  await f.request([0], "新一轮尖啸，三人对抗那具躯体。那具躯体意志90，主持代掷1d100。"); await f.roll([0]); expect(await f.menu()).toEqual([]);
  await f.request([0], "调查员0独自对抗那具躯体的新一轮尖啸。那具躯体意志90，主持代掷1d100。"); await f.roll([0]);
  const [fresh] = await f.menu(); expect(fresh!.requestIds).toHaveLength(1); expect(old.requestIds).not.toContain(fresh!.requestIds[0]);
});

it("rejects absent, mismatched or borrowed source statistics and ambiguous NPC identities", async () => {
  const f = await fixture(); await f.request(); await f.roll();
  expect(await f.menu("")).toEqual([]); expect(await f.menu(source.replace("POW 90", "POW 91"))).toEqual([]);
  expect(await f.menu("刚才提到了加德納的軀殼，幻夢境的怪物。\n另一守卫\nPOW 90\n")).toEqual([]);
  expect(await f.menu(source, { ...module, revision: module.revision + 1 })).toEqual([]);
  await f.request([0], "另一守卫和那具躯体意志90，主持代掷1d100。"); await f.roll([0]); expect(await f.menu()).toEqual([]);
  await f.request([0], "对方意志90，主持代掷1d100。"); await f.roll([0]); expect(await f.menu()).toEqual([]);
});

it("invalidates an unrolled permission after a real intervention and refuses old unbound free dice", async () => {
  const f = await fixture(); await f.request(); await f.roll(); const [grant] = await f.menu();
  const actions = await f.plan({ narration: "", operations: [{ kind: "npcRoll", authorizationId: grant!.authorizationId }] });
  await f.host.submitAsAiSeat(f.keeper, actions[0]!.proposal, actions[0]!.commandId);
  await f.host.submitConfirmed({ type: "chat.message", audience: room, payload: { message: "我离开这里，走进另一个房间。", format: "plain" } });
  await expect(f.host.rollAsAiSeat(f.keeper, actions[1]!.roll!)).rejects.toThrow("实际事件介入"); expect(await f.menu()).toEqual([]);
  const g = await fixture(); await g.request(); await g.roll(); await g.host.rollAsAiSeat(g.keeper, { expression: "1d100", reason: "对方意志", target: 90, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0 }); expect(await g.menu()).toEqual([]);
});

it("rejects model-supplied results or targets and direct dice event injection", async () => {
  for (const extra of [{ target: 90 }, { result: 4 }]) expect(() => soloKeeperTurnOutputSchema.parse({ narration: "", operations: [{ kind: "npcRoll", authorizationId: "test", ...extra }] })).toThrow();
  const f = await fixture(); await f.request(); await f.roll();
  const die = (await f.events()).find(e => e.type === "dice.result")!;
  await expect(f.host.submitAsAiSeat(f.keeper, { type: "dice.result", audience: room, payload: die.payload } as RoomEventProposalV2)).rejects.toThrow();
});

it("compares both real success degrees: ties favor a counterattacked attacker, or a dodging defender; failed attacks miss", () => {
  const regular = resolveCheck(40, 60), hard = resolveCheck(25, 60), failed = resolveCheck(80, 60);
  expect(npcMeleeHitsV2(regular, regular, "fightBack")).toBe(true);
  expect(npcMeleeHitsV2(regular, regular, "maneuver")).toBe(true);
  expect(npcMeleeHitsV2(regular, regular, "dodge")).toBe(false);
  expect(npcMeleeHitsV2(regular, hard, "fightBack")).toBe(false);
  expect(npcMeleeHitsV2(hard, regular, "dodge")).toBe(true);
  expect(npcMeleeHitsV2(failed, failed, "fightBack")).toBe(false);
});

it("checks the room's mixed damage expression and each real component independently of any encounter", async () => {
  const f = await fixture();
  const sample = (expression: string) => f.host.rollAsAiSeat(f.keeper, {expression, reason:"独立骰式能力检查", bonusDice:0,penaltyDice:0});
  await expect(sample("1D6+")).rejects.toThrow(/Invalid dice expression/u);
  await sample("1D6+1D4");
  await sample("1D6");
  await sample("1D4");
  const rolls = (await f.events()).flatMap(e => e.type === "dice.result" && e.payload.result.kind === "standard" ? [e.payload.result] : []);
  expect(rolls.map(r => r.expression)).toEqual(["1d6+1d4", "1d6", "1d4"]);
  const [mixed, ...single] = rolls;
  expect(mixed!.terms?.map(term => [term.count, term.sides])).toEqual([[1, 6], [1, 4]]);
  for (const term of mixed!.terms!) {
    expect(term.rolls).toHaveLength(1);
    expect(term.rolls[0]).toBeGreaterThanOrEqual(1);
    expect(term.rolls[0]).toBeLessThanOrEqual(term.sides);
  }
  expect(mixed!.total).toBe(mixed!.terms!.reduce((sum, term) => sum + term.rolls[0]!, 0));
  for (const r of single) { expect(r.total).toBeGreaterThanOrEqual(1); expect(r.total).toBeLessThanOrEqual(r.sides); }
});
