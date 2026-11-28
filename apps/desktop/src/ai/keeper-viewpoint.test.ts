import { afterEach, describe, expect, it } from "vitest";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniHostSeat, miniInvestigator, miniModule, miniRoomRecord, createMiniInvestigationWorld } from "../test/scenarios/mini-investigation";
import { buildSoloKeeperTurnRequest, planSoloKeeperActions } from "./solo-keeper-engine";
import type { SoloKeeperTurnOutput } from "./solo-keeper-contract";
import { buildTableInvestigatorContext } from "./table-investigator-provider";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function table() {
  const repository = new MemoryRepository();
  const host = new RoomSessionV2({ room: miniRoomRecord("host"), repository, displayName: "KP",
    transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
  await host.start(); cleanups.push(() => host.stop());
  await host.initializeSharedTable(); await host.selectGameRole("keeper");
  const investigators = [];
  for (let index = 0; index < 3; index++) {
    const tableSeatId = await host.createEmptyTableSeat(`调查员${index}`);
    await host.assignAiSeat(tableSeatId, "investigator", `调查员${index}`);
    const actor = host.getAiSeat(tableSeatId)!;
    const character = { ...miniInvestigator, id: `character-${index}`, name: `调查员${index}`, ownerPeerId: actor.seatId };
    await host.submitAsAiSeat(tableSeatId, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId, character } });
    investigators.push({ tableSeatId, actor, character });
  }
  const keeperId = await host.createEmptyTableSeat("AI KP");
  await host.assignAiSeat(keeperId, "keeper", "AI KP");
  const keeper = host.getAiSeat(keeperId)!;
  const events = () => repository.listAuthorityEventsV2(host.room.id);
  const plan = async (output: SoloKeeperTurnOutput) => planSoloKeeperActions(output, miniModule, host.authorityWorld, keeper, { events: await events() });
  const publish = async (output: SoloKeeperTurnOutput) => {
    const actions = await plan(output);
    for (const action of actions) await host.submitAsAiSeat(keeperId, action.proposal, action.commandId);
    return actions;
  };
  return { host, investigators, events, plan, publish };
}

describe("Keeper local observations and natural movement", () => {
  it("coalesces consecutive local paragraphs, preserves operation and location boundaries, and removes immediate duplicates", async () => {
    const plans = await planSoloKeeperActions({ narration: "", operations: [
      { kind: "observe", location: "邻居家", text: "她把门打开。" },
      { kind: "observe", location: "邻居家", text: "她说：\n昨夜我听见脚步。" },
      { kind: "observe", location: "邻居家", text: "她说：\n昨夜我听见脚步。" },
      { kind: "fact", text: "房门已经打开。", perceivedAt: "邻居家" },
      { kind: "observe", location: "邻居家", text: "她指向门外。" },
      { kind: "observe", location: "走廊", text: "门外只有低语。" },
      { kind: "observe", location: "邻居家", text: "她收起手。" },
    ] }, miniModule, createMiniInvestigationWorld(), miniHostSeat);
    expect(plans.map(item => item.proposal.type)).toEqual(["chat.message", "table.action", "chat.message", "chat.message", "chat.message"]);
    expect(plans[0]!.proposal).toMatchObject({ perceivedAt: "邻居家", payload: { message: "她把门打开。\n\n她说：\n昨夜我听见脚步。" } });
    expect(plans.slice(2).map(item => item.proposal.perceivedAt)).toEqual(["邻居家", "走廊", "邻居家"]);
  });

  it("caps merged public cards at the real chat limit", async () => {
    const plans = await planSoloKeeperActions({ narration: "", operations: [
      { kind: "observe", location: "走廊", text: "甲".repeat(8_000) },
      { kind: "observe", location: "走廊", text: "乙".repeat(8_000) },
      { kind: "observe", location: "走廊", text: "丙".repeat(8_000) },
    ] }, miniModule, createMiniInvestigationWorld(), miniHostSeat);
    expect(plans).toHaveLength(2);
    expect(plans[0]!.proposal).toMatchObject({ payload: { message: "甲".repeat(8_000) + "\n\n" + "乙".repeat(8_000) } });
  });

  it("records only each speaker's movement before a mixed reply and scopes every expanded operation", async () => {
    const f = await table();
    const [neighbor, hall, hall2] = f.investigators;
    const quote = "我走进邻居家，向她询问。";
    await f.host.submitAsAiSeat(neighbor!.tableSeatId, { type: "chat.message", audience: { kind: "room" }, payload: { message: quote, format: "plain" } });
    const eventId = (await f.events()).at(-1)!.eventId;
    await f.publish({ narration: "WIDE_PRIVATE_MIX", operations: [
      { kind: "viewpoint", location: "邻居家", tableSeatIds: [neighbor!.tableSeatId], basis: [{ tableSeatId: neighbor!.tableSeatId, eventId, quote }] },
      { kind: "observe", location: "邻居家", text: "LOCAL_NEIGHBOR_SECRET" },
      { kind: "observe", location: "同桌", text: "LOCAL_HALL_MURMUR" },
      { kind: "revealClue", clueId: miniModule.clues[0]!.id, title: "LOCAL_CLUE", text: "LOCAL_CLUE_BODY", basis: "automatic", reason: "她递来纸条。", perceivedAt: "邻居家" },
    ] });
    const events = await f.events();
    const context = (investigator: typeof f.investigators[number]) => {
      const projected = f.host.projectForSeat(investigator.actor.seatId);
      return JSON.stringify(buildTableInvestigatorContext(projected.world, projected.views.flatMap(view => view.view === "full" ? [view.event] : []), investigator.actor, investigator.character));
    };
    expect(context(neighbor!)).toContain("LOCAL_NEIGHBOR_SECRET");
    expect(context(neighbor!)).toContain("LOCAL_CLUE_BODY");
    expect(context(neighbor!)).not.toContain("LOCAL_HALL_MURMUR");
    for (const investigator of [hall!, hall2!]) {
      expect(context(investigator)).toContain("LOCAL_HALL_MURMUR");
      for (const secret of ["LOCAL_NEIGHBOR_SECRET", "LOCAL_CLUE_BODY", "WIDE_PRIVATE_MIX"]) expect(context(investigator)).not.toContain(secret);
    }
    expect(f.host.authorityWorld.tableStory.viewpoint.locationsBySeat.has(hall!.actor.seatId)).toBe(false);
    expect(events.find(event => event.type === "artifact.upserted" && event.payload.artifact.title === "LOCAL_CLUE")?.perceivedAt).toBe("邻居家");
    const request = buildSoloKeeperTurnRequest({ module: miniModule, provider: "codex", model: "" }, "turn", { id: "continue", kind: "continue" }, f.host.authorityWorld, events);
    expect(request.context.world.viewpoint?.locationsBySeat[neighbor!.actor.seatId]).toBe("邻居家");
  });

  it("rejects invitations, someone else's movement and fabricated citations before publication", async () => {
    const f = await table();
    const [speaker, other] = f.investigators;
    const quote = "我建议你去邻居家。";
    await f.host.submitAsAiSeat(speaker!.tableSeatId, { type: "chat.message", audience: { kind: "room" }, payload: { message: quote, format: "plain" } });
    const eventId = (await f.events()).at(-1)!.eventId;
    const movement = (tableSeatId: string, citedId = eventId): SoloKeeperTurnOutput => ({ narration: "绝不能提前发出。", operations: [
      { kind: "viewpoint", location: "邻居家", tableSeatIds: [tableSeatId], basis: [{ tableSeatId, eventId: citedId, quote }] },
    ] });
    const before = f.host.authorityWorld.lastSequence;
    await expect(f.plan(movement(speaker!.tableSeatId))).rejects.toThrow("提议");
    await expect(f.plan(movement(other!.tableSeatId))).rejects.toThrow("不能代替");
    await expect(f.plan(movement(speaker!.tableSeatId, crypto.randomUUID()))).rejects.toThrow("真实事件");
    expect(f.host.authorityWorld.lastSequence).toBe(before);
    await f.host.submitAsAiSeat(speaker!.tableSeatId, { type: "chat.message", audience: { kind: "room" }, payload: { message: "我不去邻居家。", format: "plain" } });
    const refused = (await f.events()).at(-1)!;
    await expect(f.plan({ narration: "", operations: [{ kind: "viewpoint", location: "邻居家", tableSeatIds: [speaker!.tableSeatId],
      basis: [{ tableSeatId: speaker!.tableSeatId, eventId: refused.eventId, quote: "去邻居家" }] }] })).rejects.toThrow("否定");
  });

  it("reunites only after an actual new arrival and does not grant missed earlier observations", async () => {
    const f = await table();
    const [traveler, waiter] = f.investigators;
    const move = async (location: string) => {
      const quote = `我走进${location}。`;
      await f.host.submitAsAiSeat(traveler!.tableSeatId, { type: "chat.message", audience: { kind: "room" }, payload: { message: quote, format: "plain" } });
      const eventId = (await f.events()).at(-1)!.eventId;
      return { kind: "viewpoint" as const, location, tableSeatIds: [traveler!.tableSeatId], basis: [{ tableSeatId: traveler!.tableSeatId, eventId, quote }] };
    };
    const outward = await move("邻居家");
    await f.publish({ narration: "", operations: [outward, { kind: "observe", location: "邻居家", text: "MISSED_NEIGHBOR_DETAIL" }] });
    const returnMove = await move("同桌");
    await f.publish({ narration: "", operations: [returnMove, { kind: "observe", location: "同桌", text: "REUNION_VISIBLE" }] });
    const projected = f.host.projectForSeat(waiter!.actor.seatId);
    const json = JSON.stringify(buildTableInvestigatorContext(projected.world, projected.views.flatMap(view => view.view === "full" ? [view.event] : []), waiter!.actor, waiter!.character));
    expect(json).toContain("REUNION_VISIBLE");
    expect(json).not.toContain("MISSED_NEIGHBOR_DETAIL");
    expect(f.host.authorityWorld.tableStory.viewpoint.locationsBySeat.get(traveler!.actor.seatId)).toBe("同桌");
    await expect(f.plan({ narration: "", operations: [outward] })).rejects.toThrow("当前移动之后");
  });

  it("accepts actual self-arrival despite an unrelated later invitation and normalizes a late viewpoint over observations only", async () => {
    const f = await table();
    const [traveler, waiter] = f.investigators;
    const message = "我起身道谢，自己回到三楼走廊，走到同伴面前。我只告诉他：太太开门见过我了，细节我想让她亲自向警方说。然后我等同伴回应。";
    await f.host.submitAsAiSeat(traveler!.tableSeatId, { type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } });
    const source = (await f.events()).at(-1)!;
    const movement = { kind: "viewpoint" as const, location: "三楼走廊", tableSeatIds: [traveler!.tableSeatId],
      basis: [{ tableSeatId: traveler!.tableSeatId, eventId: source.eventId, quote: "自己回到三楼走廊，走到同伴面前" }] };
    const plans = await f.publish({ narration: "", operations: [
      { kind: "observe", location: "同桌", text: "OLD_LOCAL_ONLY" },
      { kind: "observe", location: "三楼走廊", text: "ARRIVAL_LOCAL_ONLY" },
      movement,
    ] });
    expect(plans.map(plan => plan.proposal.type)).toEqual(["table.action", "chat.message", "chat.message"]);
    expect(plans[0]!.proposal).toMatchObject({ payload: { action: { kind: "story.viewpoint", basisEventIds: [source.eventId] } } });
    const read = (person: typeof traveler) => {
      const projected = f.host.projectForSeat(person!.actor.seatId);
      return JSON.stringify(buildTableInvestigatorContext(projected.world, projected.views.flatMap(view => view.view === "full" ? [view.event] : []), person!.actor, person!.character));
    };
    expect(read(traveler)).toContain("ARRIVAL_LOCAL_ONLY");
    expect(read(traveler)).not.toContain("OLD_LOCAL_ONLY");
    expect(read(waiter)).toContain("OLD_LOCAL_ONLY");
    expect(read(waiter)).not.toContain("ARRIVAL_LOCAL_ONLY");
  });

  it("does not normalize a move across game operations or turn a multi-stop journey into one arrival", async () => {
    const f = await table();
    const traveler = f.investigators[0]!;
    const quote = "我走进邻居家。";
    await f.host.submitAsAiSeat(traveler.tableSeatId, { type: "chat.message", audience: { kind: "room" }, payload: { message: quote, format: "plain" } });
    const source = (await f.events()).at(-1)!;
    const movement = { kind: "viewpoint" as const, location: "邻居家", tableSeatIds: [traveler.tableSeatId],
      basis: [{ tableSeatId: traveler.tableSeatId, eventId: source.eventId, quote }] };
    await expect(f.plan({ narration: "不得提前发布", operations: [{ kind: "fact", text: "必须保持先后顺序的裁定" }, movement] })).rejects.toThrow("不能跨越");
    await expect(f.plan({ narration: "", operations: [movement, { kind: "observe", location: "邻居家", text: "中途观察" }, movement] })).rejects.toThrow("多次移动");
    expect(f.host.authorityWorld.lastSequence).toBe(source.sequence);
  });

  it("accepts a camera-only cut through the production provider and authority without moving people or sharing prior knowledge", async () => {
    const f = await table();
    const traveler = f.investigators[0]!;
    const quote = "我走进邻居家。";
    await f.host.submitAsAiSeat(traveler.tableSeatId, { type: "chat.message", audience: { kind: "room" }, payload: { message: quote, format: "plain" } });
    const source = (await f.events()).at(-1)!;
    await f.publish({ narration: "", operations: [{ kind: "viewpoint", location: "邻居家", tableSeatIds: [traveler.tableSeatId],
      basis: [{ tableSeatId: traveler.tableSeatId, eventId: source.eventId, quote }] }] });
    const positions = [...f.host.authorityWorld.tableStory.viewpoint.locationsBySeat];
    const request = buildSoloKeeperTurnRequest({ module: miniModule, provider: "codex", model: "" }, crypto.randomUUID(), { kind: "continue", id: "camera" }, f.host.authorityWorld, await f.events());
    const raw = { narration: "", operations: [
      { kind: "observe", location: "邻居家", text: "CAMERA_LOCAL_SECRET" },
      { kind: "observe", location: "同桌", text: "CAMERA_HALL_ONLY" },
      { kind: "fact", text: "CAMERA_LOCAL_FACT", perceivedAt: "邻居家" },
      { kind: "viewpoint", location: "同桌", tableSeatIds: [], basis: [] },
    ] };
    const output = await draftSoloKeeperTurn(request, new AbortController().signal, { native: false,
      runWeb: async () => [{ protocol_version: "1.0", request_id: request.requestId, type: "result", result: { turn: raw } }] });
    const plans = await f.publish(output);
    expect(plans.map(plan => plan.proposal.type)).toEqual(["chat.message", "chat.message", "table.action", "table.action"]);
    expect(f.host.authorityWorld.tableStory.viewpoint.location).toBe("同桌");
    expect([...f.host.authorityWorld.tableStory.viewpoint.locationsBySeat]).toEqual(positions);
    const waiter = f.investigators[1]!;
    const projected = f.host.projectForSeat(waiter.actor.seatId);
    const context = JSON.stringify(buildTableInvestigatorContext(projected.world, projected.views.flatMap(view => view.view === "full" ? [view.event] : []), waiter.actor, waiter.character));
    expect(context).toContain("CAMERA_HALL_ONLY");
    expect(context).not.toContain("CAMERA_LOCAL_SECRET");
    expect(context).not.toContain("CAMERA_LOCAL_FACT");
    expect(await f.plan({ narration: "", operations: [{ kind: "viewpoint", location: "同桌", tableSeatIds: [], basis: [] }] })).toEqual([]);
    await expect(f.plan({ narration: "", operations: [{ kind: "viewpoint", location: "没有人到过的密室", tableSeatIds: [], basis: [] }] })).rejects.toThrow("实际所在");
    for (const changed of [
      { tableSeatIds: [traveler.tableSeatId], basis: [] },
      { tableSeatIds: [], basis: [{ tableSeatId: traveler.tableSeatId, eventId: source.eventId, quote }] },
    ]) await expect(f.plan({ narration: "", operations: [{ kind: "viewpoint", location: "同桌", ...changed }] })).rejects.toThrow();
  });
});
