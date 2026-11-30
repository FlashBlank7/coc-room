import { afterEach, expect, it, vi } from "vitest";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniModule, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { planSoloKeeperActions } from "./solo-keeper-engine";
import { soloKeeperTurnOutputSchema, type SoloKeeperTurnOutput } from "./solo-keeper-contract";
import { TableAiEngine } from "./table-ai-engine";
import { draftTableInvestigatorAction } from "./table-investigator-provider";

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach(fn => fn()));
const room = { kind: "room" } as const;
async function fixture() {
  const repository = new MemoryRepository();
  const host = new RoomSessionV2({ room: { ...miniRoomRecord("host"), id: crypto.randomUUID() }, repository, displayName: "周文", transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
  await host.start(); cleanup.push(() => host.stop()); await host.initializeSharedTable(); await host.selectGameRole("keeper");
  await host.submitConfirmed({ type: "module.switched", audience: room, payload: { moduleId: miniModule.moduleId, revision: miniModule.revision, title: miniModule.metadata.title } });
  const npcId = crypto.randomUUID();
  await host.submitConfirmed({ type: "entity.upserted", audience: room, payload: { entity: { schemaVersion: 2, entityId: npcId, revision: 1, kind: "npc", name: "看守", description: "门边的看守", artifactIds: [], audience: room, data: {}, extensions: {} } } });
  const companions: string[] = [];
  for (const [index, name] of ["林默", "陈雨"].entries()) {
    const id = await host.createEmptyTableSeat(name); await host.assignAiSeat(id, "investigator", name); companions.push(id);
    await host.submitAsAiSeat(id, { type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: id, character: { ...miniInvestigator, id: "hearing-ai-" + index, name, ownerPeerId: host.getAiSeat(id)!.seatId } } });
  }
  const keeper = await host.createEmptyTableSeat("AI KP"); await host.assignAiSeat(keeper, "keeper", "AI KP");
  await host.selectGameRole("investigator");
  const human = [...host.authorityWorld.tableSeats.values()].find(s => s.occupantSeatId === host.localSeat.seatId)!;
  await host.submitConfirmed({ type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: human.tableSeatId, character: { ...miniInvestigator, id: "hearing-human", name: "周文", ownerPeerId: host.localSeat.seatId } } });
  const quote = "如果他愿意回答，我会留在门边和看守低声私下谈，不在走廊大喊。";
  await host.submitConfirmed({ type: "chat.message", audience: room, payload: { message: quote, format: "plain" } });
  const source = (await repository.listAuthorityEventsV2(host.room.id)).at(-1)!;
  const scope = { heardBy: [human.tableSeatId], hearingBasis: { eventId: source.eventId, quote } };
  const apply = async (turn: SoloKeeperTurnOutput) => {
    const events = await repository.listAuthorityEventsV2(host.room.id);
    const actions = await planSoloKeeperActions(turn, miniModule, host.authorityWorld, host.getAiSeat(keeper)!, { events });
    for (const action of actions) { expect(action.roll).toBeUndefined(); expect(action.rewardWrite).toBeUndefined(); await host.submitAsAiSeat(keeper, action.proposal, action.commandId); }
  };
  return { host, repository, human, keeper, companions, npcId, source, quote, scope, apply };
}

it("keeps human stage replay while two real investigator provider inputs cannot read unheard NPC, fact or clue", async () => {
  const f = await fixture();
  await f.apply({ narration: "", operations: [
    { kind: "observe", location: "同桌", text: "看守只对周文说：暗号是蓝鸟。", ...f.scope },
    { kind: "npc", npcId: f.npcId, text: "昨晚十点，暗号蓝鸟，没向其他人说过。", ...f.scope },
    { kind: "fact", text: "周文私下听见看守说暗号蓝鸟。", ...f.scope },
    { kind: "revealClue", clueId: miniModule.clues[0]!.id, title: "私语口供", text: "暗号蓝鸟", basis: "automatic", reason: "看守当面对周文说出", ...f.scope },
  ] });
  expect(f.host.authorityWorld.tableStory.viewpoint.locationsBySeat.size).toBe(0);
  for (const id of [f.host.localSeat.seatId, ...f.companions.map(s => f.host.getAiSeat(s)!.seatId)]) {
    const stage = f.host.projectForSeat(id).views.flatMap(v => v.view === "full" ? [v.event] : []);
    expect(JSON.stringify(stage)).toContain("暗号蓝鸟"); // public theatre, including human spectators
  }
  const inputs: { seatId: string; payload: string }[] = [];
  const engine = new TableAiEngine({ host: f.host, repository: f.repository, module: { ...miniModule, scenes: [], locations: [] }, provider: "codex", model: "test-only-no-model",
    runKeeper: async () => ({ narration: "你们听见公共的钟响。", operations: [] }),
    runInvestigator: (request, signal) => draftTableInvestigatorAction(request, signal, { native: false, runWeb: async (_route, payload) => {
      inputs.push({ seatId: request.context.identity!.seatId, payload: JSON.stringify(payload) });
      return [{ protocol_version: "1.0", request_id: request.requestId, type: "result", result: { reply: { spokenText: "我等候现场答复。" } } }];
    } }),
  }); cleanup.push(() => engine.dispose());
  await engine.start(); await vi.waitFor(() => expect(engine.snapshot.status).toBe("idle"), { timeout: 5_000 });
  for (const seat of f.companions) {
    const actual = inputs.filter(p => p.seatId === f.host.getAiSeat(seat)!.seatId);
    expect(actual.length).toBeGreaterThan(0);
    for (const input of actual) { expect(input.payload).not.toContain("暗号蓝鸟"); expect(input.payload).toContain("公共的钟响"); }
  }
  inputs.length = 0;
  await f.host.submitConfirmed({ type: "chat.message", audience: room, payload: { message: "我向大家转述：看守说昨夜十点有人唱歌。", format: "plain" } });
  await engine.observe(); await vi.waitFor(() => expect(engine.snapshot.status).toBe("idle"), { timeout: 5_000 });
  for (const seat of f.companions) {
    const actual = inputs.filter(p => p.seatId === f.host.getAiSeat(seat)!.seatId);
    expect(actual.length).toBeGreaterThan(0);
    for (const input of actual) { expect(input.payload).toContain("昨夜十点有人唱歌"); expect(input.payload).not.toContain("暗号蓝鸟"); }
  }
  await expect(f.apply({ narration: "", operations: [{ kind: "observe", location: "同桌", text: "过期私语", ...f.scope }] })).rejects.toThrow("当前有效");
}, 20_000);

it("rejects empty, forged, broader, fact and outer narration scopes without moving anyone", async () => {
  const f = await fixture();
  expect(() => soloKeeperTurnOutputSchema.parse({ narration: "暗号蓝鸟", operations: [{ kind: "observe", location: "同桌", text: "私语", ...f.scope }] })).toThrow();
  expect(() => soloKeeperTurnOutputSchema.parse({ narration: "", operations: [{ kind: "observe", location: "同桌", text: "私语", ...f.scope }, { kind: "fact", text: "暗号蓝鸟" }] })).toThrow();
  expect(() => soloKeeperTurnOutputSchema.parse({ narration: "", operations: [{ kind: "observe", location: "同桌", text: "私语", ...f.scope, heardBy: [] }] })).toThrow();
  await expect(f.apply({ narration: "", operations: [{ kind: "observe", location: "同桌", text: "私语", ...f.scope, hearingBasis: { ...f.scope.hearingBasis, quote: "低声" } }] })).rejects.toThrow("私语全文");
  await expect(f.apply({ narration: "", operations: [{ kind: "observe", location: "同桌", text: "私语", ...f.scope, heardBy: [...f.scope.heardBy, f.companions[0]!] }] })).rejects.toThrow("超出本人授权");
  await expect(f.apply({ narration: "", operations: [{ kind: "observe", location: "另一个房间", text: "私语", ...f.scope }] })).rejects.toThrow("交集为空");
  await expect(f.host.submitConfirmed({ type: "chat.message", audience: room, perceivedAt: "同桌", ...f.scope, payload: { message: "自行伪造KP范围", format: "plain" } })).rejects.toThrow("只有KP");
  await expect(f.apply({ narration: "", operations: [{ kind: "viewpoint", location: "门边", tableSeatIds: [f.human.tableSeatId], basis: [{ tableSeatId: f.human.tableSeatId, eventId: f.source.eventId, quote: f.quote }] }] })).rejects.toThrow("条件");
  expect(f.host.authorityWorld.tableStory.viewpoint.locationsBySeat.size).toBe(0);
});

it("uses the nonempty intersection of authorized listeners and those actually present", async () => {
  const f = await fixture();
  const away = f.companions[1]!;
  await f.host.submitAsAiSeat(away, { type: "chat.message", audience: room, payload: { message: "我走到远处。", format: "plain" } });
  const moved = (await f.repository.listAuthorityEventsV2(f.host.room.id)).at(-1)!;
  await f.apply({ narration: "", operations: [{ kind: "viewpoint", location: "远处", tableSeatIds: [away], basis: [{ tableSeatId: away, eventId: moved.eventId, quote: "我走到远处。" }] }] });
  const audience = room;
  const quote = "我私下和指定的同伴问看守，请他向在场的人低声答复。";
  await f.host.submitConfirmed({ type: "chat.message", audience, payload: { message: quote, format: "plain", whisperTo: [f.human.tableSeatId, ...f.companions] } });
  const source = (await f.repository.listAuthorityEventsV2(f.host.room.id)).at(-1)!;
  expect(source.type).toBe("chat.message");
  expect(source.audience).toEqual(audience);
  expect([...f.host.authorityWorld.tableStory.hearingAuthorizations.keys()]).toContain(source.eventId);
  await f.apply({ narration: "", operations: [{ kind: "observe", location: "同桌", text: "在场者听见回答青灯。", heardBy: [f.human.tableSeatId, ...f.companions], hearingBasis: { eventId: source.eventId, quote } }] });
  const answer = (await f.repository.listAuthorityEventsV2(f.host.room.id)).at(-1)!;
  expect(answer.audience).toEqual(audience);
  expect(f.host.authorityWorld.tableStory.witnessesByEvent.get(answer.eventId)).toEqual(expect.arrayContaining([f.host.localSeat.seatId, f.host.getAiSeat(f.companions[0]!)!.seatId]));
  expect(f.host.authorityWorld.tableStory.witnessesByEvent.get(answer.eventId)).not.toContain(f.host.getAiSeat(away)!.seatId);
});
