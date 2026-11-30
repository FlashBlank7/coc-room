import { describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, roomEventV2Schema } from "@coc-room/protocol";
import { miniInvestigator, miniPlayerSeat } from "../test/scenarios/mini-investigation";
import { buildTableInvestigatorContext, draftTableInvestigatorAction, draftTableInvestigatorTurn, economyInvestigatorView, type TableInvestigatorRequest } from "./table-investigator-provider";

const request = (): TableInvestigatorRequest => ({ requestId: crypto.randomUUID(), provider: "codex", model: "gpt-6.2-sol",
  context: buildTableInvestigatorContext(createRoomWorldStateV2(), [], miniPlayerSeat, miniInvestigator) });
describe("AI investigator provider boundary", () => {
  it("preserves opt-in voluntary sleep while the original text API and unflagged turns remain compatible", async () => {
    const input = request();
    input.context.turnHandoff = { enabled: true, allowSilentWait: true, visibleBasis: [] };
    const sleep = { plan: "守在门边等答复", basis: { eventId: crypto.randomUUID(), quote: "老人坐着等候。" } };
    const deps = { native: false, runWeb: async () => [{ protocol_version: "1.0", request_id: input.requestId, type: "result", result: { reply: { spokenText: "我守在门边。", sleep } } }] };
    expect(await draftTableInvestigatorTurn(input, new AbortController().signal, deps)).toEqual({ message: "我守在门边。", sleep });
    expect(await draftTableInvestigatorAction(input, new AbortController().signal, deps)).toBe("我守在门边。");
    const quiet = { native: false, runWeb: async () => [{ protocol_version: "1.0", request_id: input.requestId, type: "result", result: { reply: { spokenText: "", sleep } } }] };
    expect(await draftTableInvestigatorTurn(input, new AbortController().signal, quiet)).toEqual({ message: "", sleep });
    input.context.turnHandoff.allowSilentWait = false;
    await expect(draftTableInvestigatorTurn(input, new AbortController().signal, quiet)).rejects.toThrow();
    delete input.context.turnHandoff;
    expect(await draftTableInvestigatorTurn(input, new AbortController().signal, deps)).toBe("我守在门边。");
  });
  it("retains an earlier human decision and the original visibility in the economy view", () => {
    const context = request().context;
    context.table.push({ seatId: "human", name: "林", role: "investigator", controller: "human", isSelf: false });
    context.messages.push({ speaker: "林", seatId: "human", role: "investigator", text: "我留在门口。", visibility: "private-to-this-seat", isSelf: false });
    for (let n = 0; n < 8; n++) context.messages.push({ speaker: "陈", seatId: "other", role: "investigator", text: "现场消息" + n, visibility: "local", isSelf: false });
    const view = economyInvestigatorView(context);
    expect(view.messages[0]).toEqual({ speaker: "林", text: "我留在门口。", visibility: "private-to-this-seat" });
    expect(view.messages).toHaveLength(7);
    expect(view).not.toHaveProperty("module");
    expect(view).not.toHaveProperty("keeperGuides");
  });
  it("uses the real selected provider with a narrow roleplay payload and rejects crossed request identities", async () => {
    const input = request();
    const runWeb = vi.fn(async () => [{ protocol_version: "1.0", request_id: input.requestId, type: "result", result: { reply: { spokenText: "我试着检查门锁。", stageDirection: "靠近门边" } } }]);
    const signal = new AbortController().signal;
    expect(await draftTableInvestigatorAction(input, signal, { native: false, runWeb })).toBe("靠近门边\n我试着检查门锁。");
    expect(runWeb).toHaveBeenCalledWith("npc-reply", expect.objectContaining({ provider: "codex", model: "gpt-6.2-sol" }), signal);
    expect(JSON.stringify(runWeb.mock.calls)).not.toContain("source_path");
    await expect(draftTableInvestigatorAction(input, signal, { native: false, runWeb: vi.fn(async () => [{ protocol_version: "1.0", request_id: "another", type: "result", result: { reply: { spokenText: "PROVIDER_SECRET" } } }]) })).rejects.toThrow("当前进度已保留");
  });
  it("drops arbitrary character campaign notes and extension contents", () => {
    const character = { ...miniInvestigator, notes: "PAST_ROOM_SECRET", extensions: { module: "PRIVATE_MODULE" }, background: { ...miniInvestigator.background, meaningfulLocations: "OLD_LOCATION", traits: "谨慎而关心队友", personalDescription: "遇到伤者先确认呼吸" } };
    const context = buildTableInvestigatorContext(createRoomWorldStateV2(), [], miniPlayerSeat, character);
    expect(JSON.stringify(context)).not.toMatch(/PAST_ROOM_SECRET|PRIVATE_MODULE|OLD_LOCATION/);
    expect(context.actor.allowedChecks).toContainEqual({ skill: "侦查", target: 60 });
    expect(context.actor.personality).toEqual({ traits: "谨慎而关心队友", personalDescription: "遇到伤者先确认呼吸" });
  });
  it("preserves a silent visible action while rejecting empty or malformed investigator turns", async () => {
    const input = request();
    const run = (reply: unknown) => draftTableInvestigatorAction(input, new AbortController().signal, { native: false,
      runWeb: async () => [{ protocol_version: "1.0", request_id: input.requestId, type: "result", result: { reply } }] });
    await expect(run({ spokenText: "", stageDirection: " 我留在门外，试着观察呼吸。 " })).resolves.toBe("我留在门外，试着观察呼吸。");
    for (const reply of [{ spokenText: "", stageDirection: null }, { spokenText: "  ", stageDirection: " \n " }, { spokenText: "", stageDirection: 42 }, { spokenText: "", stageDirection: "动".repeat(2_001) }]) {
      await expect(run(reply)).rejects.toThrow("当前进度已保留");
    }
  });
  it("keeps public and directed knowledge distinct and identifies who already acted", async () => {
    const world = { ...createRoomWorldStateV2(), tableSeats: new Map([["human", { tableSeatId: "human", name: "真人同伴", keeperSeatId: "kp", occupantSeatId: "human-player", occupantKind: "human" as const, gameRole: "investigator" as const }]]) };
    const event = (message: string, privateMessage: boolean) => roomEventV2Schema.parse({ protocolVersion: 2, roomId: "room", eventId: crypto.randomUUID(), sequence: privateMessage ? 2 : 1,
      occurredAt: new Date().toISOString(), type: "chat.message", sender: { ...miniPlayerSeat, seatId: "human-player", displayName: "真人同伴", gameRole: "investigator" },
      audience: privateMessage ? { kind: "seats", seatIds: [miniPlayerSeat.seatId] } : { kind: "room" }, payload: { message, format: "plain" } });
    const context = buildTableInvestigatorContext(world, [event("我来问管理员。", false), event("DIRECTED_ONLY", true)], miniPlayerSeat, miniInvestigator);
    expect(context.messages).toMatchObject([{ seatId: "human-player", role: "investigator", visibility: "public", isSelf: false }, { visibility: "private-to-this-seat", text: "DIRECTED_ONLY" }]);
    expect(context.table).toContainEqual({ seatId: "human-player", name: "真人同伴", role: "investigator", controller: "human", isSelf: false });
    const input = { ...request(), context };
    const runWeb = vi.fn(async () => [{ protocol_version: "1.0", request_id: input.requestId, type: "result", result: { reply: { spokenText: "我等你问完。" } } }]);
    await draftTableInvestigatorAction(input, new AbortController().signal, { native: false, runWeb });
    const payload = runWeb.mock.calls[0] as unknown as [string, { npcCard: { role: string }; messages: { content: string }[] }];
    expect(payload[1].npcCard.role).toContain("不能复述或暗示 private-to-this-seat");
    expect(payload[1].messages[0]!.content).toContain("真人已经选定的工作留给真人");
  });
  it("cancels a running native roleplay without waiting for its late process", async () => {
    const controller = new AbortController();
    const invokeNative = vi.fn((command: string) => command === "cancel_npc_reply" ? Promise.resolve(true) : new Promise<unknown>(() => {}));
    const input = request();
    const running = draftTableInvestigatorAction(input, controller.signal, { native: true, invokeNative: invokeNative as never });
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    expect(invokeNative).toHaveBeenCalledWith("cancel_npc_reply", { requestId: input.requestId });
  });
});
