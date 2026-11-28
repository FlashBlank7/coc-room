import { describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2 } from "@coc-room/protocol";
import { miniInvestigator, miniPlayerSeat } from "../test/scenarios/mini-investigation";
import { buildTableInvestigatorContext, draftTableInvestigatorAction, type TableInvestigatorRequest } from "./table-investigator-provider";

const request = (): TableInvestigatorRequest => ({ requestId: crypto.randomUUID(), provider: "codex", model: "gpt-6.2-sol",
  context: buildTableInvestigatorContext(createRoomWorldStateV2(), [], miniPlayerSeat, miniInvestigator) });
describe("AI investigator provider boundary", () => {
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
    const character = { ...miniInvestigator, notes: "PAST_ROOM_SECRET", extensions: { module: "PRIVATE_MODULE" }, background: { ...miniInvestigator.background, meaningfulLocations: "OLD_LOCATION" } };
    const context = buildTableInvestigatorContext(createRoomWorldStateV2(), [], miniPlayerSeat, character);
    expect(JSON.stringify(context)).not.toMatch(/PAST_ROOM_SECRET|PRIVATE_MODULE|OLD_LOCATION/);
    expect(context.actor.allowedChecks).toContainEqual({ skill: "侦查", target: 60 });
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
