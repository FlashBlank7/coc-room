import { afterEach, describe, expect, it, vi } from "vitest";
import { rollDice, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { createSoloRoom, SoloRoomRuntime } from "../network/solo-session";
import {
  commitMiniInvestigationProposal as commit,
  createMiniInvestigationWorld,
  miniHostSeat,
  miniInvestigation,
  miniInvestigator,
  miniModule,
  miniPlayerSeat,
  miniRoomRecord,
} from "../test/scenarios/mini-investigation";
import { buildSoloKeeperTurnRequest, planSoloKeeperActions, soloKeeperAllowedChecks, soloKeeperSkillTarget, validateSoloKeeperOpening, SoloKeeperEngine } from "./solo-keeper-engine";
import type { SoloKeeperTurnOutput } from "./solo-keeper-contract";

vi.mock("./solo-keeper-provider", () => ({ draftSoloKeeperTurn: vi.fn() }));
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
const output = (narration = "雨水拍打窗户。"): SoloKeeperTurnOutput => ({ narration, operations: [] });
function worldWithCharacter(): RoomWorldStateV2 {
  return commit(createMiniInvestigationWorld(), miniPlayerSeat, {
    type: "character.updated", audience: { kind: "room" }, payload: { character: miniInvestigator },
  });
}
function authorized(world = worldWithCharacter()): RoomWorldStateV2 {
  const requested = commit(world, miniPlayerSeat, { type: "check.requested", audience: { kind: "room" }, payload: { requestId: "check-real", characterId: miniInvestigator.id, characterName: miniInvestigator.name, skillName: "侦查", reason: "检查底座" } });
  return commit(requested, miniHostSeat, { type: "check.authorized", audience: { kind: "room" }, payload: { requestId: "check-real", skillName: "侦查", target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "检查" } });
}
function event(sequence: number, message: string, role: "host" | "player" = "player"): RoomEventV2 {
  return { protocolVersion: 2, roomId: miniInvestigation.roomId, eventId: crypto.randomUUID(), sequence, sender: role === "host" ? miniHostSeat : miniPlayerSeat, occurredAt: new Date().toISOString(), audience: { kind: "room" }, type: "chat.message", payload: { message, format: "plain" } };
}
async function fixture() {
  const repository = new MemoryRepository();
  const host = new RoomSessionV2({ room: miniRoomRecord("host"), repository, displayName: "AI KP", transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
  await host.start();
  cleanups.push(() => host.stop());
  const options = { host, repository, module: { ...miniModule, scenes: [], locations: [] }, provider: "codex" as const, model: "" };
  return { host, repository, options };
}
async function waitCompleted(engine: SoloKeeperEngine, count = 1) {
  await vi.waitFor(() => expect(engine.snapshot.completedCount).toBe(count));
}

describe("solo keeper operations", () => {
  it("resolves SAN and unambiguous traditional aliases from real current values and lists exact allowed tokens", () => {
    const character = { ...miniInvestigator, derived: { ...miniInvestigator.derived, sanity: 37 } };
    for (const alias of ["SAN", "sanity", "理智", "心智", "心智检定", "理智檢定"]) expect(soloKeeperSkillTarget(character, alias)).toBe(37);
    expect(soloKeeperSkillTarget(character, "偵查檢定")).toBe(60);
    expect(soloKeeperSkillTarget(character, "圖書館使用")).toBe(50);
    expect(soloKeeperSkillTarget(character, "體質")).toBe(55);
    expect(soloKeeperSkillTarget(character, "靈感")).toBe(70);
    expect(soloKeeperSkillTarget(character, "幸運檢定")).toBe(50);
    expect(soloKeeperAllowedChecks(character)).toContainEqual({ skill: "SAN", target: 37 });
    expect(soloKeeperAllowedChecks(character)).toContainEqual({ skill: "侦查", target: 60 });
    const zero = { ...character, derived: { ...character.derived, sanity: 0 } };
    expect(soloKeeperSkillTarget(zero, "SAN")).toBeUndefined();
  });
  it("publishes bounded scene and blank-reveal clue copy without exposing keeper-only fields", async () => {
    const module = { ...miniModule, clues: miniModule.clues.map(clue => ({ ...clue, revealText: "" })) };
    const plans = await planSoloKeeperActions({ narration: "", operations: [
      { kind: "showScene", sceneId: module.scenes[0]!.id, text: miniInvestigation.publicOpening },
      { kind: "revealClue", clueId: module.clues[0]!.id, text: miniInvestigation.publicClueText, basis: "automatic", reason: "调查员已经翻开了唱片上的曲目表，无需检定" },
    ] }, module, worldWithCharacter(), miniHostSeat);
    const publicJson = JSON.stringify(plans);
    expect(publicJson).toContain(miniInvestigation.publicOpening);
    expect(publicJson).toContain(miniInvestigation.publicClueText);
    for (const secret of Object.values(miniInvestigation.secrets)) expect(publicJson).not.toContain(secret);
    expect(plans.map(plan => plan.proposal.type)).toEqual(["entity.upserted", "scene.focused", "artifact.upserted"]);
  });
  it("derives a real pending check from the current character and cannot invent dice or unknown targets", async () => {
    const plans = await planSoloKeeperActions({ narration: "请掷侦查。", operations: [{ kind: "check", characterId: miniInvestigator.id, skill: "侦查", difficulty: "hard", reason: "检查磨损" }] }, miniModule, worldWithCharacter(), miniHostSeat);
    expect(plans.map(plan => plan.proposal.type)).toEqual(["chat.message", "check.requested", "check.authorized"]);
    expect(plans[2]!.proposal).toMatchObject({ payload: { target: 60, requiredDifficulty: "hard" } });
    await expect(planSoloKeeperActions({ narration: "", operations: [{ kind: "check", characterId: miniInvestigator.id, skill: "虚构技能", difficulty: "regular", reason: "检查" }] }, miniModule, worldWithCharacter(), miniHostSeat)).rejects.toThrow("不能编造");
    await expect(planSoloKeeperActions({ narration: "", operations: [{ kind: "dice.result" }] } as unknown as SoloKeeperTurnOutput, miniModule, worldWithCharacter(), miniHostSeat)).rejects.toThrow();
  });
  it("approves the player's exact pending request and rejects duplicate authorizations before publishing", async () => {
    const world = commit(worldWithCharacter(), miniPlayerSeat, { type: "check.requested", audience: { kind: "room" }, payload: { requestId: "pending", characterId: miniInvestigator.id, characterName: miniInvestigator.name, skillName: "侦查", reason: "检查" } });
    const plans = await planSoloKeeperActions({ narration: "", operations: [{ kind: "check", requestId: "pending", characterId: miniInvestigator.id, skill: "侦查", difficulty: "regular", reason: "批准" }] }, miniModule, world, miniHostSeat);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.proposal).toMatchObject({ type: "check.authorized", payload: { requestId: "pending", target: 60 } });
    await expect(planSoloKeeperActions({ narration: "不能抢先发布这句。", operations: [{ kind: "check", requestId: "check-real", characterId: miniInvestigator.id, skill: "侦查", difficulty: "regular", reason: "重复" }] }, miniModule, authorized(), miniHostSeat)).rejects.toThrow("already authorized");
  });
  it("waits for a real roll before describing consequences or unlocking check-gated clues", async () => {
    const world = authorized();
    const reveal = { kind: "revealClue" as const, clueId: miniModule.clues[0]!.id, text: miniInvestigation.publicClueText, basis: "check" as const, requestId: "check-real", reason: "侦查成功" };
    await expect(planSoloKeeperActions({ narration: "", operations: [reveal] }, miniModule, world, miniHostSeat)).rejects.toThrow("实际成功");
    await expect(planSoloKeeperActions({ narration: "", operations: [{ kind: "checkOutcome", requestId: "check-real", text: "看到了细小刻字。" }] }, miniModule, world, miniHostSeat)).rejects.toThrow("实际掷骰");
    const rolled = commit(world, miniPlayerSeat, { type: "dice.result", audience: { kind: "room" }, payload: { reason: "检查底座", checkRequestId: "check-real", result: rollDice("1d100", { target: 60, requiredDifficulty: "regular", rng: () => 1 }) } });
    expect(rolled.checkAuthorizations.get("check-real")?.resolvedSuccess).toBe(true);
    const plans = await planSoloKeeperActions({ narration: "", operations: [{ kind: "checkOutcome", requestId: "check-real", text: "看到了细小刻字。" }, reveal] }, miniModule, rolled, miniHostSeat);
    expect(plans.map(plan => plan.proposal.type)).toEqual(["check.outcome.described", "artifact.upserted"]);
  });
  it("passes supported private scene material and real current state while excluding private chat from recent public activity", () => {
    const privateEvent = { ...event(2, "别处的私聊"), audience: { kind: "host" as const } };
    const publicEvent = event(3, "我去原稿里没有提到的花园看看。");
    const world = { ...worldWithCharacter(), lastSequence: 3 };
    const request = buildSoloKeeperTurnRequest({ module: miniModule, provider: "codex", model: "" }, "turn", { id: publicEvent.eventId, kind: "event", eventId: publicEvent.eventId }, world, [privateEvent, publicEvent]);
    expect(request.context.module.moduleId).toEqual(miniModule.moduleId);
    expect(request.context.module.scenes[0]?.description).toBe(miniModule.scenes[0]?.description);
    expect(request.context.world.investigators).toMatchObject([{ id: miniInvestigator.id, name: miniInvestigator.name, characteristics: miniInvestigator.characteristics, derived: miniInvestigator.derived }]);
    expect(request.context.recentPublicEvents).toEqual([publicEvent]);
    expect(JSON.stringify(request.context)).toContain(miniInvestigation.secrets.sceneSynopsis);
    expect(JSON.stringify(request.context)).not.toContain("别处的私聊");
  });
  it("rejects invented endings and honors changed module state", async () => {
    await expect(planSoloKeeperActions({ narration: "", operations: [{ kind: "ending", causeEventId: crypto.randomUUID(), title: "结束", text: "就这样结束了。" }] }, miniModule, worldWithCharacter(), miniHostSeat)).rejects.toThrow("已实际发生");
    const world = { ...worldWithCharacter(), activeModule: { moduleId: "different", revision: 1, title: "别的模组" } };
    await expect(planSoloKeeperActions(output(), miniModule, world, miniHostSeat)).rejects.toThrow("模组已变化");
  });
  it("uses supplied public labels or neutral fallbacks instead of private scene, clue and NPC names", async () => {
    const module = { ...miniModule,
      scenes: miniModule.scenes.map(scene => ({ ...scene, name: "最终结局：幽灵召唤" })),
      clues: miniModule.clues.map(clue => ({ ...clue, name: "真相：管家是杀人凶手" })),
      npcs: [{ id: "npc-hidden", name: "幕后凶手佐藤", description: "隐藏身份", role: "凶手", motivation: "杀人", traits: [], sourceRefs: [] }],
    };
    const plans = await planSoloKeeperActions({ narration: "", operations: [
      { kind: "showScene", sceneId: module.scenes[0]!.id, title: "后台唱片室", text: "雨声仍在继续。" },
      { kind: "npc", npcId: "npc-hidden", name: "门口的陌生人", text: "有人在吗？" },
      { kind: "revealClue", clueId: module.clues[0]!.id, title: "一张曲目表", text: "曲目顺序似乎被改动过。", basis: "automatic", reason: "桌面上可直接看到" },
    ] }, module, worldWithCharacter(), miniHostSeat);
    const json = JSON.stringify(plans);
    for (const spoiler of ["最终结局", "杀人凶手", "幕后凶手佐藤", "隐藏身份"]) expect(json).not.toContain(spoiler);
    for (const label of ["后台唱片室", "门口的陌生人", "一张曲目表"]) expect(json).toContain(label);
    const fallback = await planSoloKeeperActions({ narration: "", operations: [
      { kind: "showScene", sceneId: module.scenes[0]!.id, text: "雨声。" },
      { kind: "npc", npcId: "npc-hidden", text: "有人在吗？" },
      { kind: "revealClue", clueId: module.clues[0]!.id, text: "一张表格。", basis: "automatic", reason: "直接看到" },
    ] }, module, worldWithCharacter(), miniHostSeat);
    expect(JSON.stringify(fallback)).not.toContain("凶手");
    expect(JSON.stringify(fallback)).toContain("来访者");
  });
  it("anchors a published ending to a real incident event and preserves known room state", async () => {
    const world = commit(worldWithCharacter(), miniHostSeat, { type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "调查员在午夜前停止了唱片机。" } } });
    const causeEventId = [...world.tableStory.facts.keys()][0]!;
    const plans = await planSoloKeeperActions({ narration: "", operations: [{ kind: "ending", causeEventId, title: "唱针停下之后", text: "剧院终于安静下来。" }] }, miniModule, world, miniHostSeat);
    expect(plans).toHaveLength(1);
    expect(plans[0]!.proposal).toMatchObject({ type: "table.action", payload: { action: { kind: "story.ending", causeEventId } } });
  });
  it("supports a module-only save, includes existing optional source text, and omits attachment and local metadata", () => {
    const module = { ...miniModule, extensions: { privatePath: "F:/private/scenario.pdf", dataUrl: "data:image/png;base64,INLINE_SECRET" } };
    const base = { module, provider: "codex" as const, model: "" };
    const without = buildSoloKeeperTurnRequest(base, "turn", { kind: "start", id: "start" }, worldWithCharacter(), []);
    expect(without.context.sourceCoverage).toBe("structured-only");
    expect(without.context.originalSourceText).toBeUndefined();
    expect(JSON.stringify(without)).not.toContain("INLINE_SECRET"); expect(JSON.stringify(without)).not.toContain("F:/private");
    const withText = buildSoloKeeperTurnRequest({ ...base, sourceText: "已保存的同版本原文。" }, "turn", { kind: "start", id: "start" }, worldWithCharacter(), []);
    expect(withText.context.originalSourceText).toBeUndefined();
    expect(withText.context.retrieval?.evidence).toContainEqual(expect.objectContaining({ text: "已保存的同版本原文。", sourceId: null, start: 0 }));
    expect(withText.context.sourceCoverage).toBe("original-excerpt");
  });
  it("keeps conflicting previous-campaign hooks out of the selected scenario context and rejects a mismatched active module before provider work", () => {
    const character = { ...miniInvestigator, notes: "previous room: TIDE_HALL_SECRET", background: { ...miniInvestigator.background, personalDescription: "负责修理港口的潮汐仪和雾钟。今早来过潮汐馆。" }, extensions: { oldAdventure: "TIDE_HALL_EXTENSION" } };
    const world = { ...worldWithCharacter(), latestCharacters: new Map([[character.id, character]]), activeModule: { moduleId: miniModule.moduleId, revision: miniModule.revision, title: miniModule.metadata.title } };
    const historicalCharacter = { ...event(2, ""), type: "character.updated", payload: { character } } as RoomEventV2;
    const request = buildSoloKeeperTurnRequest({ module: miniModule, provider: "codex", model: "" }, "turn", { id: "start", kind: "start" }, world, [historicalCharacter]);
    const context = JSON.stringify(request.context);
    for (const oldHook of ["潮汐馆", "潮汐仪", "TIDE_HALL_SECRET", "TIDE_HALL_EXTENSION"]) expect(context).not.toContain(oldHook);
    expect(request.context.module.moduleId).toBe(miniModule.moduleId);
    expect(request.context.world.investigators[0]).toMatchObject({ name: character.name, occupation: character.occupation, derived: character.derived, allowedChecks: expect.arrayContaining([{ skill: "SAN", target: character.derived.sanity }]) });
    expect(() => buildSoloKeeperTurnRequest({ module: miniModule, provider: "codex", model: "" }, "turn", { id: "start", kind: "start" }, { ...world, activeModule: { moduleId: "wrong", revision: 1, title: "Wrong" } }, [])).toThrow("准确模组版本");
  });
  it("anchors an opening to the selected module's real scene and gracefully handles packages without scenes", () => {
    expect(() => validateSoloKeeperOpening(output("你来到另一个冒险的潮汐馆。"), miniModule, { id: "start", kind: "start" })).toThrow("开场必须");
    expect(() => validateSoloKeeperOpening({ narration: "", operations: [{ kind: "showScene", sceneId: "invented", text: "外部场景" }] }, miniModule, { id: "start", kind: "start" })).toThrow("真实 ID");
    expect(() => validateSoloKeeperOpening({ narration: miniInvestigation.publicOpening, operations: [{ kind: "showScene", sceneId: miniModule.scenes[0]!.id, title: "唱片室", text: miniInvestigation.publicOpening }] }, miniModule, { id: "start", kind: "start" })).not.toThrow();
    expect(() => validateSoloKeeperOpening(output("根据模组概述展开的开场。"), { ...miniModule, scenes: [], locations: [] }, { id: "start", kind: "start" })).not.toThrow();
  });
});

describe("solo keeper durable turn lifecycle", () => {
  it("repairs one rejected skill automatically using exact validation feedback and bounded real skill options", async () => {
    const { host, repository, options } = await fixture();
    await host.submitConfirmed({ type: "character.updated", audience: { kind: "room" }, payload: { character: { ...miniInvestigator, ownerPeerId: host.localSeat.seatId } } });
    const runTurn = vi.fn()
      .mockResolvedValueOnce({ narration: "这句无效，不得发布", operations: [{ kind: "check", characterId: miniInvestigator.id, skill: "不存在的技能", difficulty: "regular", reason: "检查" }] })
      .mockResolvedValueOnce({ narration: "请进行心智检定。", operations: [{ kind: "check", characterId: miniInvestigator.id, skill: "SAN", difficulty: "regular", reason: "面对异常" }] });
    const engine = new SoloKeeperEngine({ ...options, runTurn }); cleanups.push(() => engine.dispose());
    await engine.start(); await waitCompleted(engine);
    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(runTurn.mock.calls[1]![0].context.correction.reason).toContain("不存在的技能");
    expect(runTurn.mock.calls[1]![0].context.world.investigators[0].allowedChecks).toContainEqual({ skill: "SAN", target: miniInvestigator.derived.sanity });
    const events = await repository.listAuthorityEventsV2(host.room.id);
    expect(JSON.stringify(events)).not.toContain("这句无效");
    expect(events.find(event => event.type === "check.authorized")).toMatchObject({ payload: { skillName: "SAN", target: miniInvestigator.derived.sanity } });
  });
  it("stops after one failed automatic repair and retains precise correction for an explicit retry", async () => {
    const { options } = await fixture();
    const runTurn = vi.fn().mockResolvedValue({ narration: "", operations: [{ kind: "showScene", sceneId: "not-real", text: "房间" }] });
    const engine = new SoloKeeperEngine({ ...options, runTurn }); cleanups.push(() => engine.dispose());
    await engine.start(); await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
    expect(runTurn).toHaveBeenCalledTimes(2);
    runTurn.mockResolvedValue(output("已修正"));
    await engine.continue(); await waitCompleted(engine);
    expect(runTurn).toHaveBeenCalledTimes(3);
    expect(runTurn.mock.calls[2]![0].context.correction.reason).toContain("场景");
  });
  it("marks a real ending completed, suppresses later automatic triggers, and permits an explicit epilogue", async () => {
    const repository = new MemoryRepository();
    await repository.saveModule({ package: miniModule, sourceText: "" });
    const room = await createSoloRoom({ repository, module: miniModule, nickname: "玩家", character: miniInvestigator, provider: "codex", model: "" });
    const runtime = await SoloRoomRuntime.create({ room, repository, displayName: "玩家" });
    cleanups.push(() => runtime.stop());
    await runtime.start();
    const host = runtime.host;
    const options = { host, repository: runtime.hostRepository, module: miniModule, provider: "codex" as const, model: "" };
    await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "story.incident", text: "唱片机已被真正关闭。" } } });
    const causeEventId = [...host.world.tableStory.facts.keys()][0]!;
    const runTurn = vi.fn().mockResolvedValueOnce({ narration: "", operations: [{ kind: "showScene", sceneId: miniModule.scenes[0]!.id, text: "唱片室安静下来。" }, { kind: "ending", causeEventId, title: "寂静", text: "剧院恢复安静。" }] }).mockResolvedValue(output("尾声"));
    const engine = new SoloKeeperEngine({ ...options, runTurn }); cleanups.push(() => engine.dispose());
    await engine.start(); await waitCompleted(engine);
    expect(engine.snapshot.status).toBe("completed");
    // A later actual player event is journaled as observed, but no new model loop starts.
    await runtime.player.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "结束后说的话", format: "plain" } });
    await engine.observe(); expect(runTurn).toHaveBeenCalledOnce();
    await engine.continue();
    await waitCompleted(engine, 2);
    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(engine.snapshot.status).toBe("idle");
  });
  it("responds once to real authenticated player chat, waits for the player's roll, and restores without replaying triggers", async () => {
    const repository = new MemoryRepository();
    await repository.saveModule({ package: miniModule, sourceText: "" });
    const room = await createSoloRoom({ repository, module: miniModule, nickname: "玩家", character: miniInvestigator, provider: "codex", model: "" });
    const runtime = await SoloRoomRuntime.create({ room, repository, displayName: "玩家" });
    cleanups.push(() => runtime.stop());
    await runtime.start();
    const runTurn = vi.fn().mockImplementation(async request => {
      const trigger = request.context.trigger;
      if (trigger.kind === "start") return { narration: "你来到剧院后台。", operations: [{ kind: "showScene", sceneId: miniModule.scenes[0]!.id, title: "唱片室", text: miniInvestigation.publicOpening }] };
      const event = request.context.recentPublicEvents.find((event: RoomEventV2) => event.eventId === trigger.eventId) as RoomEventV2;
      if (event.type === "chat.message") return { narration: "请进行侦查检定。", operations: [{ kind: "check", characterId: miniInvestigator.id, skill: "侦查", difficulty: "regular", reason: "检查底座" }] };
      if (event.type === "dice.result" && event.payload.checkRequestId) return { narration: "", operations: [{ kind: "checkOutcome", requestId: event.payload.checkRequestId, text: "你根据实际骰子结果确认了底座上的痕迹。" }] };
      throw new Error("Unexpected trigger");
    });
    const engineOptions = { host: runtime.host, repository: runtime.hostRepository, module: miniModule, provider: "codex" as const, model: "", runTurn };
    const engine = new SoloKeeperEngine(engineOptions);
    cleanups.push(() => engine.dispose());
    runtime.onHostWorld = () => { void engine.observe(); };
    await engine.start(); await waitCompleted(engine);
    await runtime.player.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "我检查唱片机底座。", format: "plain" } });
    await waitCompleted(engine, 2);
    const requestId = [...runtime.host.world.checkRequests.keys()][0]!;
    expect(runtime.host.world.checkAuthorizations.get(requestId)?.resolvedByEventId).toBeUndefined();
    expect((await runtime.hostRepository.listAuthorityEventsV2(room.id)).some(event => event.type === "dice.result")).toBe(false);
    await runtime.player.rollDiceConfirmed({ expression: "1d100", reason: "检查唱片机底座", checkRequestId: requestId, bonusDice: 0, penaltyDice: 0, target: 60, requiredDifficulty: "regular" });
    await waitCompleted(engine, 3);
    expect(runtime.host.world.checkOutcomes.has(requestId)).toBe(true);
    const eventsBefore = await runtime.hostRepository.listAuthorityEventsV2(room.id);
    expect(eventsBefore.filter(event => event.type === "dice.result")).toHaveLength(1);
    expect(runTurn).toHaveBeenCalledTimes(3);
    engine.dispose();
    const restored = new SoloKeeperEngine(engineOptions);
    cleanups.push(() => restored.dispose());
    runtime.onHostWorld = () => { void restored.observe(); };
    await restored.start(); await restored.observe();
    expect(restored.snapshot.completedCount).toBe(3);
    expect(runTurn).toHaveBeenCalledTimes(3);
    expect(await runtime.hostRepository.listAuthorityEventsV2(room.id)).toHaveLength(eventsBefore.length);
  });
  it("commits through the real host exactly once, restores without repeating opening, and never loops on host output", async () => {
    const { host, repository, options } = await fixture();
    const runTurn = vi.fn().mockResolvedValue(output());
    const engine = new SoloKeeperEngine({ ...options, runTurn });
    cleanups.push(() => engine.dispose());
    await engine.start(); await waitCompleted(engine);
    await engine.observe(); await engine.observe();
    expect(runTurn).toHaveBeenCalledOnce();
    expect((await repository.listAuthorityEventsV2(host.room.id)).filter(event => event.type === "chat.message")).toHaveLength(1);
    engine.dispose();
    const restored = new SoloKeeperEngine({ ...options, runTurn });
    cleanups.push(() => restored.dispose());
    await restored.start(); await restored.observe();
    expect(restored.snapshot.completedCount).toBe(1);
    expect(runTurn).toHaveBeenCalledOnce();
  });
  it("preflights invalid actions atomically so an invalid plan cannot leak its narration", async () => {
    const { repository, host, options } = await fixture();
    const engine = new SoloKeeperEngine({ ...options, runTurn: async () => ({ narration: "这句不能发布", operations: [{ kind: "showScene", sceneId: "missing", text: "不存在" }] }) });
    cleanups.push(() => engine.dispose());
    await engine.start();
    await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
    expect(await repository.listAuthorityEventsV2(host.room.id)).toHaveLength(0);
  });
  it("pauses and resumes without publishing a cancelled provider reply or allowing two requests in flight", async () => {
    const { host, options, repository } = await fixture();
    let settle!: (output: SoloKeeperTurnOutput) => void;
    let inFlight = 0;
    let maximum = 0;
    const runTurn = vi.fn().mockImplementation(() => {
      inFlight++; maximum = Math.max(maximum, inFlight);
      return new Promise<SoloKeeperTurnOutput>(resolve => { settle = value => { inFlight--; resolve(value); }; });
    });
    const engine = new SoloKeeperEngine({ ...options, runTurn });
    cleanups.push(() => engine.dispose());
    await engine.start(); await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
    await engine.pause();
    await engine.resume();
    expect(runTurn).toHaveBeenCalledOnce();
    settle(output("被中止的旧回复"));
    await vi.waitFor(() => expect(runTurn).toHaveBeenCalledTimes(2));
    settle(output("继续后的新回复")); await waitCompleted(engine);
    const json = JSON.stringify(await repository.listAuthorityEventsV2(host.room.id));
    expect(json).not.toContain("被中止的旧回复"); expect(json).toContain("继续后的新回复");
    expect(maximum).toBe(1);
  });
  it("recovers a crash after authoritative commit without reposting any committed operation", async () => {
    const { host, options, repository } = await fixture();
    const originalSet = repository.setSetting.bind(repository);
    let failed = false;
    vi.spyOn(repository, "setSetting").mockImplementation(async (key, value) => {
      const events = await repository.listAuthorityEventsV2(host.room.id);
      if (events.length > 0 && !failed) { failed = true; throw new Error("simulated crash after commit"); }
      return originalSet(key, value);
    });
    const runTurn = vi.fn().mockResolvedValue({ narration: "已提交的第一句", operations: [{ kind: "fact", text: "灯熄灭了。" }] });
    const engine = new SoloKeeperEngine({ ...options, runTurn });
    cleanups.push(() => engine.dispose());
    await engine.start(); await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
    expect(await repository.listAuthorityEventsV2(host.room.id)).toHaveLength(1);
    engine.dispose();
    const restored = new SoloKeeperEngine({ ...options, runTurn });
    cleanups.push(() => restored.dispose());
    await restored.start(); await restored.continue(); await waitCompleted(restored);
    expect(runTurn).toHaveBeenCalledOnce();
    const events = await repository.listAuthorityEventsV2(host.room.id);
    expect(events).toHaveLength(2);
    expect(events.filter(event => event.type === "chat.message")).toHaveLength(1);
    expect(host.world.tableStory.facts.size).toBe(1);
  });
  it("rejects stale responses after a changed room and regenerates on explicit continue", async () => {
    const { host, options, repository } = await fixture();
    let settle!: (output: SoloKeeperTurnOutput) => void;
    const runTurn = vi.fn().mockImplementationOnce(() => new Promise(resolve => { settle = resolve; })).mockResolvedValue(output("依据新现场裁定"));
    const engine = new SoloKeeperEngine({ ...options, runTurn });
    cleanups.push(() => engine.dispose());
    await engine.start(); await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
    await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "实际现场改变了", format: "plain" } });
    settle(output("过时的裁定")); await vi.waitFor(() => expect(engine.snapshot.status).toBe("error"));
    expect(JSON.stringify(await repository.listAuthorityEventsV2(host.room.id))).not.toContain("过时的裁定");
    await engine.continue(); await waitCompleted(engine);
    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(runTurn.mock.calls[1]![0].context.recentPublicEvents[0].payload.message).toBe("实际现场改变了");
  });
  it("cancels pending work durably and starts a new explicit continuation", async () => {
    const { options, repository, host } = await fixture();
    let settle!: (output: SoloKeeperTurnOutput) => void;
    const runTurn = vi.fn().mockImplementationOnce(() => new Promise(resolve => { settle = resolve; })).mockResolvedValue(output("新的回合"));
    const engine = new SoloKeeperEngine({ ...options, runTurn });
    cleanups.push(() => engine.dispose());
    await engine.start(); await vi.waitFor(() => expect(runTurn).toHaveBeenCalledOnce());
    await engine.cancel(); settle(output("已取消的回复"));
    await vi.waitFor(() => expect(engine.snapshot.status).toBe("paused"));
    await engine.continue(); await waitCompleted(engine);
    expect(JSON.stringify(await repository.listAuthorityEventsV2(host.room.id))).not.toContain("已取消的回复");
    expect(runTurn).toHaveBeenCalledTimes(2);
  });
});
