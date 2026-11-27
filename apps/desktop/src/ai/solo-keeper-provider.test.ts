import { describe, expect, it, vi } from "vitest";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import type { SoloKeeperTurnRequest } from "./solo-keeper-contract";

const request = { requestId: "00000000-0000-4000-8000-000000000008", provider: "codex", model: "", context: { module: {}, world: {}, recentPublicEvents: [], trigger: { id: "start", kind: "start" } } } as unknown as SoloKeeperTurnRequest;
const envelope = (turn: unknown) => [{ protocol_version: "1.0", request_id: request.requestId, type: "result", result: { turn } }];

describe("dedicated solo keeper provider", () => {
  it("sends full keeper context only to dedicated route with Codex default", async () => {
    const runWeb = vi.fn().mockResolvedValue([{ protocol_version: "1.0", request_id: request.requestId, type: "progress", stage: "running" }, ...envelope({ narration: "门开着。", operations: [] })]);
    const controller = new AbortController();
    expect(await draftSoloKeeperTurn(request, controller.signal, { native: false, runWeb })).toEqual({ narration: "门开着。", operations: [] });
    expect(runWeb).toHaveBeenCalledWith("keeper-turn", { id: request.requestId, provider: "codex", model: "", context: JSON.stringify(request.context) }, controller.signal);
  });
  it("rejects tools and malformed/cross-request output without leaking provider text", async () => {
    for (const raw of [envelope({ narration: "SECRET", operations: [{ kind: "shell", command: "SECRET" }] }), [{ ...envelope({ narration: "SECRET", operations: [] })[0], request_id: "wrong" }], [{ type: "error", error: { message: "SECRET API KEY" } }]]) {
      await expect(draftSoloKeeperTurn(request, new AbortController().signal, { native: false, runWeb: vi.fn().mockResolvedValue(raw) })).rejects.toThrow("当前游戏进度已保留");
    }
  });
  it("normalizes strict-schema null optional fields before validating game ops", async () => {
    const operation = { kind: "check", characterId: "pc-one", skill: "侦查", difficulty: "regular", reason: "检查壁炉", requestId: null, bonusDice: null, penaltyDice: null, failureConsequence: null };
    const output = await draftSoloKeeperTurn(request, new AbortController().signal, { native: false, runWeb: vi.fn().mockResolvedValue(envelope({ narration: "", operations: [operation] })) });
    expect(output.operations[0]).not.toHaveProperty("requestId");
  });
  it("cancels native process immediately and discards late completion", async () => {
    const controller = new AbortController();
    const invokeNative = vi.fn().mockImplementation((command: string) => command === "cancel_keeper_turn" ? Promise.resolve(true) : new Promise(() => {}));
    const running = draftSoloKeeperTurn(request, controller.signal, { native: true, invokeNative });
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    expect(invokeNative).toHaveBeenCalledWith("cancel_keeper_turn", { requestId: request.requestId });
  });
  it("does not start a provider when already cancelled", async () => {
    const controller = new AbortController(); controller.abort();
    const runWeb = vi.fn();
    await expect(draftSoloKeeperTurn(request, controller.signal, { native: false, runWeb })).rejects.toMatchObject({ name: "AbortError" });
    expect(runWeb).not.toHaveBeenCalled();
  });
});
