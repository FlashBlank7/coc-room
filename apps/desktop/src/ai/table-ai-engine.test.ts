import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniModule, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { TableAiEngine } from "./table-ai-engine";
import type { TableInvestigatorRequest } from "./table-investigator-provider";
import type { SoloKeeperTurnRequest } from "./solo-keeper-contract";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
async function fixture(module = false) {
  const repository = new MemoryRepository();
  const host = new RoomSessionV2({ room: miniRoomRecord("host"), repository, displayName: "真人KP",
    transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
  await host.start(); cleanups.push(() => host.stop());
  await host.initializeSharedTable(); await host.selectGameRole("keeper");
  if (module) await host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: miniModule.moduleId, revision: miniModule.revision, title: miniModule.metadata.title } });
  const investigatorSeat = await host.createEmptyTableSeat("AI调查员");
  await host.assignAiSeat(investigatorSeat, "investigator", "AI调查员");
  const actor = host.getAiSeat(investigatorSeat)!;
  const character = { ...miniInvestigator, ownerPeerId: actor.seatId };
  await host.submitAsAiSeat(investigatorSeat, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: investigatorSeat, character } });
  const options = { host, repository, provider: "codex" as const, model: "", ...(module ? { module: { ...miniModule, scenes: [], locations: [] } } : {}) };
  return { host, repository, investigatorSeat, actor, character, options };
}
function track(engine: TableAiEngine) { cleanups.push(() => engine.dispose()); return engine; }
async function idle(engine: TableAiEngine) { await vi.waitFor(() => { expect(engine.snapshot.status).toBe("idle"); expect(engine.snapshot.pendingCount).toBe(0); }); }

describe("ordinary shared table AI runtime", () => {
  it("plays one investigator attempt with a human KP, without hidden knowledge or autonomous chatter, then resumes safely", async () => {
    const f = await fixture();
    const unpinnedKeeper = await f.host.createEmptyTableSeat("等待模组的AI KP");
    await f.host.assignAiSeat(unpinnedKeeper, "keeper", "等待模组的AI KP");
    await f.host.submitConfirmed({ type: "artifact.upserted", audience: { kind: "host" }, payload: { artifact: {
      schemaVersion: 2, artifactId: "secret-card", revision: 1, kind: "clue", title: "KP_SECRET_TITLE", body: "KP_SECRET_BODY", description: "", attachments: [], audience: { kind: "host" }, archived: false, locked: true, extensions: {} } } });
    await f.host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "你来到剧院后门。", format: "plain" } });
    let received: TableInvestigatorRequest | undefined;
    const runInvestigator = vi.fn(async (request: TableInvestigatorRequest) => { received = request; return "我想仔细检查门上的痕迹。"; });
    const runKeeper = vi.fn();
    const engine = track(new TableAiEngine({ ...f.options, runInvestigator, runKeeper }));
    await engine.start(); await idle(engine);
    expect(runInvestigator).toHaveBeenCalledOnce(); expect(runKeeper).not.toHaveBeenCalled();
    const json = JSON.stringify(received);
    expect(json).toContain("你来到剧院后门"); expect(json).not.toContain("KP_SECRET"); expect(json).not.toContain('"module"');
    const identity = received!.context.identity!;
    expect(identity).toMatchObject({ roomId: f.host.room.id, seatId: f.actor.seatId,
      tableSeatId: f.investigatorSeat, assignmentId: f.actor.extensions.tableAiAssignmentId });
    expect(identity.agentId).toBe(JSON.stringify([f.host.room.id, f.actor.seatId, f.actor.extensions.tableAiAssignmentId]));
    const events = await f.repository.listAuthorityEventsV2(f.host.room.id);
    const aiMessage = events.find(event => event.type === "chat.message" && event.sender.seatId === f.actor.seatId)!;
    expect(aiMessage.sender).toMatchObject({ role: "player", gameRole: "investigator" });
    await engine.observe(); await idle(engine); expect(runInvestigator).toHaveBeenCalledOnce();
    const duplicate = track(new TableAiEngine({ ...f.options, runInvestigator, runKeeper }));
    await expect(duplicate.start()).rejects.toThrow("另一个窗口");
    engine.dispose();
    const restarted = track(new TableAiEngine({ ...f.options, runInvestigator, runKeeper }));
    await restarted.start(); await idle(restarted); expect(runInvestigator).toHaveBeenCalledOnce();
    await restarted.continue(); await idle(restarted); expect(runInvestigator).toHaveBeenCalledTimes(2);
    expect(received!.context.identity).toEqual(identity);
  });
  it("rolls a real human-KP authorization from the live card once, including after journal/commit crash", async () => {
    const f = await fixture();
    await f.host.submitConfirmed({ type: "check.requested", audience: { kind: "room" }, payload: { requestId: "human-check", characterId: f.character.id, characterName: f.character.name, skillName: "侦查", reason: "检查后门" } });
    await f.host.submitConfirmed({ type: "check.authorized", audience: { kind: "room" }, payload: { requestId: "human-check", skillName: "侦查", target: 60, requiredDifficulty: "hard", bonusDice: 0, penaltyDice: 0, note: "看一看" } });
    const original = f.host.rollAsAiSeat.bind(f.host);
    const roll = vi.spyOn(f.host, "rollAsAiSeat").mockImplementationOnce(async (...args) => { await original(...args); throw new Error("crash after authoritative commit"); }).mockImplementation(original);
    const runInvestigator = vi.fn(async () => "我等KP说明结果。");
    const engine = track(new TableAiEngine({ ...f.options, runInvestigator }));
    await engine.start(); await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
    expect(f.host.authorityWorld.checkAuthorizations.get("human-check")?.resolvedByEventId).toBeTruthy();
    engine.dispose();
    const restarted = track(new TableAiEngine({ ...f.options, runInvestigator }));
    await restarted.start(); expect(restarted.snapshot.status).toBe("error");
    await restarted.continue(); await idle(restarted);
    expect(roll).toHaveBeenCalledOnce(); expect(runInvestigator).not.toHaveBeenCalled();
    expect((await f.repository.listAuthorityEventsV2(f.host.room.id)).filter(event => event.type === "dice.result")).toHaveLength(1);
  });
  it("pins the real scenario for one deterministic AI KP, includes actual player actions and settles approved rolls in a bounded round", async () => {
    const f = await fixture(true);
    const keeperSeat = await f.host.createEmptyTableSeat("AI KP 1"); await f.host.assignAiSeat(keeperSeat, "keeper", "AI KP 1");
    const otherKeeper = await f.host.createEmptyTableSeat("AI KP 2"); await f.host.assignAiSeat(otherKeeper, "keeper", "AI KP 2");
    const keeperRequests: SoloKeeperTurnRequest[] = [];
    const runKeeper = vi.fn(async (request: SoloKeeperTurnRequest) => {
      keeperRequests.push(request);
      const n = keeperRequests.length;
      if (n === 2) return { narration: "请掷侦查。", operations: [{ kind: "check" as const, characterId: f.character.id, skill: "侦查", difficulty: "regular" as const, reason: "检查门锁" }] };
      if (n === 3) return { narration: "我看到你的真实骰子结果了。", operations: [{ kind: "checkOutcome" as const, requestId: [...f.host.authorityWorld.checkRequests.keys()][0]!, text: "依据实际骰子结算。" }] };
      return { narration: "你站在剧院后门，准备怎么办？", operations: [] };
    });
    const runInvestigator = vi.fn(async () => "我凑近检查门锁。");
    const engine = track(new TableAiEngine({ ...f.options, runKeeper, runInvestigator }));
    await engine.start(); await idle(engine);
    expect(runKeeper).toHaveBeenCalledTimes(3); expect(runInvestigator).toHaveBeenCalledOnce();
    expect(keeperRequests[0]!.context.module.moduleId).toBe(miniModule.moduleId);
    expect(new Set(keeperRequests.map(request => request.context.tableRole!.seatId)).size).toBe(1);
    expect(keeperRequests[0]!.context.tableRole).toMatchObject({ roomId: f.host.room.id,
      agentId: expect.any(String), tableSeatId: expect.any(String), assignmentId: expect.any(String) });
    expect(JSON.stringify(keeperRequests[1])).toContain("我凑近检查门锁");
    expect(keeperRequests[2]!.context.recentPublicEvents.some(event => event.type === "dice.result")).toBe(true);
    await engine.observe(); await idle(engine); expect(runKeeper).toHaveBeenCalledTimes(3);
  });
  it("aborts a thinking action immediately, preserves pause across restart, and discards late provider completion", async () => {
    const f = await fixture();
    let complete!: (value: string) => void;
    const runInvestigator = vi.fn(() => new Promise<string>(resolve => { complete = resolve; }));
    const engine = track(new TableAiEngine({ ...f.options, runInvestigator }));
    await engine.start(); await vi.waitFor(() => expect(runInvestigator).toHaveBeenCalledOnce());
    await engine.pause(); complete("不应发布");
    await vi.waitFor(() => expect(engine.snapshot.status).toBe("paused"));
    engine.dispose();
    const restarted = track(new TableAiEngine({ ...f.options, runInvestigator: async () => "现在再行动。" }));
    await restarted.start(); expect(restarted.snapshot.status).toBe("paused");
    expect((await f.repository.listAuthorityEventsV2(f.host.room.id)).some(event => event.type === "chat.message" && event.payload.message === "不应发布")).toBe(false);
    await restarted.resume(); await idle(restarted);
  });
  it("discards an old model action if the same stable AI seat was vacated and assigned again", async () => {
    const f = await fixture();
    let complete!: (value: string) => void;
    const runInvestigator = vi.fn().mockImplementationOnce(() => new Promise<string>(resolve => { complete = resolve; })).mockResolvedValue("我以新入座的身份观察现场。");
    const engine = track(new TableAiEngine({ ...f.options, runInvestigator }));
    await engine.start(); await vi.waitFor(() => expect(runInvestigator).toHaveBeenCalledOnce());
    const oldGeneration = f.host.getAiSeat(f.investigatorSeat)!.extensions.tableAiAssignmentId;
    await f.host.submitConfirmed({ type: "table.seat.released", audience: { kind: "room" }, payload: { tableSeatId: f.investigatorSeat } });
    await f.host.assignAiSeat(f.investigatorSeat, "investigator", "新入座AI");
    expect(f.host.getAiSeat(f.investigatorSeat)!.extensions.tableAiAssignmentId).not.toBe(oldGeneration);
    complete("旧任玩家的过时行动"); await idle(engine);
    expect((await f.repository.listAuthorityEventsV2(f.host.room.id)).some(event => event.type === "chat.message" && event.payload.message === "旧任玩家的过时行动")).toBe(false);
    await engine.continue(); await idle(engine); expect(runInvestigator).toHaveBeenCalledTimes(2);
  });
  it("waits for the browser to acknowledge lock release before reopening the same room", async () => {
    const f = await fixture();
    let held = false;
    let acknowledge: (() => void) | undefined;
    const request = vi.fn(async (_name: string, _options: unknown, callback: (lock: unknown) => Promise<void>) => {
      if (held) return callback(null);
      held = true;
      await callback({ name: "room-lock", mode: "exclusive" });
      await new Promise<void>(resolve => { acknowledge = () => { held = false; acknowledge = undefined; resolve(); }; });
    });
    vi.stubGlobal("window", {}); vi.stubGlobal("navigator", { locks: { request } });
    const first = track(new TableAiEngine({ ...f.options, runInvestigator: async () => "我先观察现场。" }));
    const second = track(new TableAiEngine({ ...f.options, runInvestigator: async () => "我继续观察现场。" }));
    try {
      await first.start(); await idle(first); first.dispose();
      await vi.waitFor(() => expect(acknowledge).toBeTypeOf("function"));
      const starting = second.start().then(() => true, () => false);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(request).toHaveBeenCalledOnce();
      acknowledge!();
      expect(await starting).toBe(true); await idle(second); expect(request).toHaveBeenCalledTimes(2);
      second.dispose();
      await vi.waitFor(() => expect(acknowledge).toBeTypeOf("function")); acknowledge!();
    } finally { first.dispose(); second.dispose(); acknowledge?.(); vi.unstubAllGlobals(); }
  });
});
