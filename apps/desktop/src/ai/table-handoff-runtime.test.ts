import { afterEach, expect, it, vi } from "vitest";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniModule, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { TableAiEngine } from "./table-ai-engine";
import type { TableInvestigatorRequest } from "./table-investigator-provider";
import type { SoloKeeperTurnRequest } from "./solo-keeper-contract";
import type { InvestigatorAction } from "./table-handoff";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });
async function fixture() {
  const repository = new MemoryRepository();
  const host = new RoomSessionV2({ room: miniRoomRecord("host"), repository, displayName: "周文",
    transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
  await host.start(); cleanup.push(() => host.stop());
  await host.initializeSharedTable(); await host.selectGameRole("investigator");
  const human = [...host.authorityWorld.tableSeats.values()].find(s => s.occupantSeatId === host.localSeat.seatId)!;
  await host.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: human.tableSeatId,
    character: { ...miniInvestigator, id: "human-character", name: "周文", ownerPeerId: host.localSeat.seatId } } });
  const ids: string[] = [];
  for (const [name, occupation] of [["林医生", "医生"], ["何记者", "记者"]]) {
    const id = await host.createEmptyTableSeat(name!); await host.assignAiSeat(id, "investigator", name!);
    await host.submitAsAiSeat(id, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: id,
      character: { ...miniInvestigator, id: `${id}-card`, name: name!, occupation: occupation!, ownerPeerId: host.getAiSeat(id)!.seatId } } });
    ids.push(id);
  }
  const keeper = await host.createEmptyTableSeat("AI KP"); await host.assignAiSeat(keeper, "keeper", "AI KP");
  await host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: miniModule.moduleId, revision: miniModule.revision, title: miniModule.metadata.title } });
  const options = { host, repository, module: { ...miniModule, scenes: [], locations: [] }, provider: "codex" as const, model: "", turnTaking: "keeper-handoff" as const };
  const track = (engine: TableAiEngine) => { cleanup.push(() => engine.dispose()); return engine; };
  const say = (message: string) => host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } });
  return { repository, host, human, ids, keeper, options, track, say };
}
async function idle(engine: TableAiEngine) { await vi.waitFor(() => { expect(engine.snapshot.status).toBe("idle"); expect(engine.snapshot.pendingCount).toBe(0); }); }

it.each([["检查呼吸", "找电话"], ["问访客", "查伤口"]])("preserves old unslept r1/r3 useful attempts %s / %s while the human owes dice", async (doctor, reporter) => {
  const f = await fixture();
  const spoken: string[] = [];
  let keeperCalls = 0;
  const runKeeper = vi.fn(async () => ({ narration: "周文，请先掷侦查。", operations: keeperCalls++ ? [] : [{ kind: "check" as const, characterId: "human-character", skill: "侦查", difficulty: "regular" as const, reason: "看门口" }] }));
  const runInvestigator = async (request: TableInvestigatorRequest) => {
    const message = request.context.actor.occupation === "医生" ? `我先${doctor}。` : `我先${reporter}。`;
    spoken.push(message); return message;
  };
  const engine = f.track(new TableAiEngine({ ...f.options, runKeeper, runInvestigator }));
  await engine.start(); await idle(engine);
  expect(spoken).toEqual(expect.arrayContaining([`我先${doctor}。`, `我先${reporter}。`]));
  const humanRequest = [...f.host.authorityWorld.checkRequests.values()].find(request => request.characterId === "human-character")!;
  expect(humanRequest).toBeDefined(); expect(f.host.authorityWorld.checkAuthorizations.get(humanRequest.requestId)?.resolvedByEventId).toBeUndefined();
});

it.each(["我守着老人，等周文问完再行动。", ""])("persists a cited wait across restart and wakes only the called seat (public speech %j)", async (message) => {
  const f = await fixture();
  let askDoctor = false;
  const keeperInputs: SoloKeeperTurnRequest[] = [];
  const runKeeper = vi.fn(async (request: SoloKeeperTurnRequest) => {
    keeperInputs.push(request);
    const target = askDoctor ? f.ids[0]! : f.human.tableSeatId;
    const quote = askDoctor ? "林医生，请说说你的观察。" : "周文，你准备问老人什么？";
    return { narration: quote, operations: [], next: { kind: "seat" as const, tableSeatId: target, quote } };
  });
  const calls: string[] = [];
  const runInvestigator = async (request: TableInvestigatorRequest): Promise<InvestigatorAction> => {
    calls.push(request.context.identity!.tableSeatId);
    const basis = request.context.turnHandoff!.visibleBasis.at(-1)!;
    return { message, sleep: { plan: "陪老人留在原位等待", basis: { eventId: basis.eventId, quote: basis.text } } };
  };
  const first = f.track(new TableAiEngine({ ...f.options, runKeeper, runInvestigator }));
  await first.start(); await idle(first);
  expect(calls).toHaveLength(2); expect(keeperInputs.every(r => r.context.world.turnHandoffEnabled)).toBe(true);
  const posted = (await f.repository.listAuthorityEventsV2(f.host.room.id)).filter(event =>
    event.type === "chat.message" && f.ids.some(id => f.host.getAiSeat(id)?.seatId === event.sender.seatId));
  expect(posted).toHaveLength(message ? 2 : 0);
  first.dispose();
  const second = f.track(new TableAiEngine({ ...f.options, runKeeper, runInvestigator }));
  await second.start(); await idle(second);
  const before = runKeeper.mock.calls.length;
  await f.say("我继续等老人答复。"); await second.observe(); await idle(second);
  expect(calls).toHaveLength(2);
  expect(runKeeper.mock.calls.length - before).toBe(1);
  askDoctor = true;
  await f.say("我把刚才的问题再说清楚。"); await second.observe(); await idle(second);
  expect(calls.slice(2)).toEqual([f.ids[0]]);
});

it("rolls a sleeping member's real authorization first and invalidates its old plan on reassignment", async () => {
  const f = await fixture();
  const runInvestigator = vi.fn(async (request: TableInvestigatorRequest): Promise<InvestigatorAction> => {
    const basis = request.context.turnHandoff!.visibleBasis.at(-1)!;
    return { message: "我留在门口等答复。", sleep: { plan: "守门", basis: { eventId: basis.eventId, quote: basis.text } } };
  });
  const engine = f.track(new TableAiEngine({ ...f.options, runKeeper: async () => ({ narration: "老人坐在桌边。", operations: [] }), runInvestigator }));
  await engine.start(); await idle(engine);
  const id = f.ids[0]!, actor = f.host.getAiSeat(id)!, characterId = f.host.authorityWorld.tableSeats.get(id)!.characterId!;
  await f.host.submitAsAiSeat(id, { type: "check.requested", audience: { kind: "room" }, payload: { requestId: "wake-roll", characterId, characterName: "林医生", skillName: "侦查", reason: "检查门边" } });
  await f.host.submitAsAiSeat(f.keeper, { type: "check.authorized", audience: { kind: "room" }, payload: { requestId: "wake-roll", target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "照常掷骰" } });
  await engine.continue(); await idle(engine);
  expect((await f.repository.listAuthorityEventsV2(f.host.room.id)).filter(e => e.type === "dice.result" && e.sender.seatId === actor.seatId)).toHaveLength(1);
  await f.host.submitConfirmed({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId: id } });
  await f.host.assignAiSeat(id, "investigator", "林医生");
  const replacement = f.host.getAiSeat(id)!;
  await f.host.submitAsAiSeat(id, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: id, character: { ...miniInvestigator, id: "replacement", name: "林医生", ownerPeerId: replacement.seatId } } });
  const before = runInvestigator.mock.calls.length;
  await engine.continue(); await idle(engine);
  expect(runInvestigator.mock.calls.slice(before).some(([request]) => request.context.identity!.tableSeatId === id)).toBe(true);
});
