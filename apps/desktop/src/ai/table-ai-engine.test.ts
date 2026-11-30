import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniModule, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { TableAiEngine } from "./table-ai-engine";
import type { TableInvestigatorRequest } from "./table-investigator-provider";
import type { SoloKeeperTurnRequest } from "./solo-keeper-contract";
import { buildTableInvestigatorContext, draftTableInvestigatorAction } from "./table-investigator-provider";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import type { WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";
import type { RoomEventProposalV2 } from "@coc-room/protocol";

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
  it("corrects a duplicate clue before asking a second model to select its readers", async () => {
    const f = await fixture(true);
    const clue = miniModule.clues[0]!;
    const originalAudience = { kind: "seats" as const, seatIds: [f.actor.seatId] };
    const keeper = await f.host.createEmptyTableSeat("主持");
    await f.host.assignAiSeat(keeper, "keeper", "主持");
    const second = await f.host.createEmptyTableSeat("同伴");
    await f.host.assignAiSeat(second, "investigator", "同伴");
    await f.host.submitAsAiSeat(second, { type: "table.seat.character.assigned", audience: {kind: "room"},
      payload: { tableSeatId: second, character: { ...f.character, id: "another-character", name: "方平", ownerPeerId: f.host.getAiSeat(second)!.seatId } } });
    await f.host.submitConfirmed({type: "artifact.upserted", audience: originalAudience, payload: {artifact: {
      schemaVersion: 2, artifactId: "previous-clue-card", revision: 1, kind: "clue", title: "旧卡",
      description: "", body: "已发送的原句", attachments: [], audience: originalAudience, locked: true, archived: true,
      extensions: {sourceRef: {moduleId: miniModule.moduleId, revision: miniModule.revision, id: clue.id}},
    }}});
    const route = vi.fn(async () => { throw new Error("不应向模型请求听众"); });
    const decisions: string[] = [];
    const engine = track(new TableAiEngine({...f.options, reviewedPerceptionPlan: route,
      runKeeper: async request => {
        decisions.push(request.context.correction?.reason ?? "");
        if (request.context.correction) return {narration: "灯还亮着。", operations: []};
        return {narration: "", operations: [{kind: "revealClue", clueId: clue.id, basis: "automatic", reason: "就在眼前。", text: "只给方平的秘密。"}]};
      }, runInvestigator: async () => "我等在这里。"}));
    await engine.start(); await idle(engine);
    expect(route).not.toHaveBeenCalled();
    expect(decisions).toContain("该线索已经存在，请沿用已公开的卡片");
    expect(f.host.authorityWorld.artifacts.get("previous-clue-card")!.audience).toEqual(originalAudience);
    const history = await f.repository.listAuthorityEventsV2(f.host.room.id);
    expect(history.filter(e => e.type === "artifact.upserted")).toHaveLength(1);
    expect(JSON.stringify(history)).not.toContain("只给方平的秘密。");
  });
  it("lets a companion declare alongside an ordinary human action, then gives both declarations to the Keeper once", async () => {
    const f = await fixture(true);
    const keeper = await f.host.createEmptyTableSeat("AI KP");
    await f.host.assignAiSeat(keeper, "keeper", "AI KP");
    await f.host.selectGameRole("investigator");
    const order: string[] = [];
    const keeperInputs: SoloKeeperTurnRequest[] = [];
    const engine = track(new TableAiEngine({ ...f.options, turnTaking: "shared-declarations",
      runKeeper: async request => { order.push("KP"); keeperInputs.push(request); return { narration: "你们看见一张桌子。", operations: [] }; },
      runInvestigator: async () => { order.push("队友"); return "我在他旁边照亮桌面。"; } }));
    await engine.start(); await idle(engine);
    order.length = 0;
    const chat = async (message: string) => {
      await f.host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { format: "plain", message } });
      await engine.observe(); await idle(engine);
    };
    await chat("我翻开桌上的登记簿。");
    expect(order).toEqual(["队友", "KP"]);
    const record = JSON.stringify(keeperInputs.at(-1)!.context.recentPublicEvents);
    expect(record).toContain("我翻开桌上的登记簿。");
    expect(record).toContain("我在他旁边照亮桌面。");
    order.length = 0;
    await chat("我低声问看守，你昨晚听见了什么？");
    expect(order[0]).toBe("KP");
  });
  it.each(["spotlight", "keeper-handoff"] as const)("opens with both companions, rotates ordinary scenes and lets the addressee answer in %s", async turnTaking => {
    const f = await fixture(true);
    const secondSeat = await f.host.createEmptyTableSeat("佩雯");
    await f.host.assignAiSeat(secondSeat, "investigator", "佩雯");
    const second = f.host.getAiSeat(secondSeat)!;
    await f.host.submitAsAiSeat(secondSeat, { type: "table.seat.character.assigned", audience: { kind: "room" },
      payload: { tableSeatId: secondSeat, character: { ...f.character, id: "second-character", name: "佩雯", ownerPeerId: second.seatId } } });
    const keeperSeat = await f.host.createEmptyTableSeat("AI KP");
    await f.host.assignAiSeat(keeperSeat, "keeper", "AI KP");
    const spoken: string[] = [];
    const engine = track(new TableAiEngine({ ...f.options, turnTaking, rotateConversation: turnTaking === "keeper-handoff",
      runKeeper: async () => ({ narration: "一声钟响。", operations: [] }),
      runInvestigator: async request => { spoken.push(request.context.identity!.seatId); return "我留意四周。"; } }));
    await engine.start(); await idle(engine);
    expect(new Set(spoken.splice(0))).toEqual(new Set([f.actor.seatId, second.seatId]));
    async function say(message: string) {
      await f.host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message, format: "plain" } });
      await engine.observe(); await idle(engine);
      return spoken.splice(0);
    }
    const before = await say("我看看窗外。"), after = await say("我打开笔记本。");
    expect(before).toHaveLength(1); expect(after).toHaveLength(1);
    expect(new Set([...before, ...after])).toEqual(new Set([f.actor.seatId, second.seatId]));
    expect(await say("佩雯，你怎么想？")).toEqual([second.seatId]);
    expect(new Set(await say("你们各自觉得呢？"))).toEqual(new Set([f.actor.seatId, second.seatId]));
  });
  it.each([
    ["deepseek", undefined, "deepseek-v4-pro"],
    ["deepseek", "deepseek-flash", "deepseek-flash"],
    ["codex", "deepseek-flash", "deepseek-v4-pro"],
  ] as const)("routes %s teammate inference with override %s without changing keeper dispatch", async (provider, investigatorModel, expected) => {
    const f = await fixture(true);
    const keeperSeat = await f.host.createEmptyTableSeat("AI KP");
    await f.host.assignAiSeat(keeperSeat, "keeper", "AI KP");
    await f.host.selectGameRole("investigator");
    const human = [...f.host.authorityWorld.tableSeats.values()].find(seat => seat.occupantSeatId === f.host.localSeat.seatId)!;
    await f.host.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: human.tableSeatId,
      character: { ...f.character, id: "human-card", ownerPeerId: f.host.localSeat.seatId } } });
    const runKeeper = vi.fn(async (_request: SoloKeeperTurnRequest) => ({ narration: "门开着。", operations: [] }));
    const runInvestigator = vi.fn(async (_request: TableInvestigatorRequest) => "我看看门锁。");
    const mainModel = provider === "codex" ? "gpt-6.2-sol" : "deepseek-v4-pro";
    const engine = track(new TableAiEngine({ ...f.options, provider, model: mainModel, investigatorModel, runKeeper, runInvestigator }));
    await engine.start(); await idle(engine);
    expect(runKeeper).toHaveBeenCalled();
    for (const [request] of runKeeper.mock.calls) expect(request).toMatchObject({ provider, model: mainModel });
    expect(runInvestigator).toHaveBeenCalledOnce();
    expect(runInvestigator.mock.calls[0]![0]).toMatchObject({ provider, model: provider === "codex" ? mainModel : expected, context: { identity: { seatId: f.actor.seatId } } });
    expect(runInvestigator.mock.calls.some(([request]) => request.context.identity?.seatId === f.host.localSeat.seatId)).toBe(false);
  });

  it.each([false, true])("keeps designated DeepSeek models through actual provider serialization (native=%s)", async native => {
    const f = await fixture(true);
    const keeperSeat = await f.host.createEmptyTableSeat("AI KP");
    await f.host.assignAiSeat(keeperSeat, "keeper", "AI KP");
    const dispatched: { route: string; provider: unknown; model: unknown }[] = [];
    const envelope = (route: string, payload: Record<string, unknown>) => {
      dispatched.push({ route, provider: payload.provider, model: payload.model });
      return [{ protocol_version: "1.0", request_id: payload.id, type: "result", result: route.includes("keeper")
        ? { turn: { narration: "门开着。", operations: [] } } : { reply: { spokenText: "我检查门锁。" } } }];
    };
    const runWeb: WebDevelopmentAiBridgeRunner = async (route, payload) => envelope(route, payload);
    const invokeNative = async (command: string, args: Record<string, unknown>) => envelope(command, args.request as Record<string, unknown>);
    const dependencies = { native, runWeb, invokeNative: invokeNative as never };
    const engine = track(new TableAiEngine({ ...f.options, provider: "deepseek", model: "deepseek-v4-pro", investigatorModel: "deepseek-flash",
      runKeeper: (request, signal) => draftSoloKeeperTurn(request, signal, dependencies),
      runInvestigator: (request, signal) => draftTableInvestigatorAction(request, signal, dependencies) }));
    await engine.start(); await idle(engine);
    const keeper = dispatched.filter(call => call.route.includes("keeper"));
    const investigator = dispatched.filter(call => call.route.includes("npc"));
    expect(keeper.length).toBeGreaterThan(0);
    expect(keeper.every(call => call.provider === "deepseek" && call.model === "deepseek-v4-pro")).toBe(true);
    expect(investigator).toEqual([{ route: native ? "run_npc_reply" : "npc-reply", provider: "deepseek", model: "deepseek-flash" }]);
  });

  it("reads a changed teammate model on the next action without replacing the engine or changing the KP model", async () => {
    const f = await fixture(true);
    const keeperSeat = await f.host.createEmptyTableSeat("AI KP");
    await f.host.assignAiSeat(keeperSeat, "keeper", "AI KP");
    let teammateModel = "deepseek-v4-pro";
    const runKeeper = vi.fn(async (_request: SoloKeeperTurnRequest) => ({ narration: "请继续。", operations: [] }));
    const runInvestigator = vi.fn(async (_request: TableInvestigatorRequest) => "我看看门锁。");
    const engine = track(new TableAiEngine({ ...f.options, provider: "deepseek", model: "deepseek-v4-pro", investigatorModel: () => teammateModel, runKeeper, runInvestigator }));
    await engine.start(); await idle(engine);
    expect(runInvestigator.mock.calls[0]![0].model).toBe("deepseek-v4-pro");
    teammateModel = "deepseek-flash";
    await engine.continue(); await idle(engine);
    expect(runInvestigator.mock.calls[1]![0]).toMatchObject({ provider: "deepseek", model: "deepseek-flash" });
    for (const [request] of runKeeper.mock.calls) expect(request).toMatchObject({ provider: "deepseek", model: "deepseek-v4-pro" });
  });

  it("uses confirmed map entry IDs for same-named locations and scopes explicit releases at reveal time", async () => {
    const f = await fixture();
    const room = { kind: "room" } as const;
    const other = await f.host.createEmptyTableSeat("第二名调查员");
    await f.host.assignAiSeat(other, "investigator", "第二名调查员");
    const second = f.host.getAiSeat(other)!;
    await f.host.submitAsAiSeat(other, { type: "table.seat.character.assigned", audience: room, payload: {
      tableSeatId: other, character: { ...f.character, id: "other-card", ownerPeerId: second.seatId } } });
    type TableAction = Extract<RoomEventProposalV2, { type: "table.action" }>["payload"]["action"];
    const submit = (action: TableAction, ai?: string) => {
      const proposal = { type: "table.action" as const, audience: room, payload: { action } };
      return ai ? f.host.submitAsAiSeat(ai, proposal) : f.host.submitConfirmed(proposal);
    };
    for (const locationId of ["east", "west"]) await submit({ kind: "activity.location.publish", locationId, name: "书房", text: "", position: { x: 30, y: 30 } });
    const activityId = "separate-rooms";
    await submit({ kind: "activity.entry.open", activityId, tableSeatIds: [other, f.investigatorSeat] });
    for (const id of [other, f.investigatorSeat]) await submit({ kind: "activity.entry.ready", tableSeatId: id, ready: true, activityId }, id);
    await submit({ kind: "activity.entry.selection.open", activityId });
    await submit({ kind: "activity.entry.choose", activityId, locationId: "east", tableSeatId: other }, other);
    await submit({ kind: "activity.entry.choose", activityId, locationId: "west", tableSeatId: f.investigatorSeat }, f.investigatorSeat);
    expect(f.host.authorityWorld.tableStory.viewpoint.locationsBySeat.size).toBe(0);
    await submit({ kind: "activity.entry.start", activityId });
    const places = f.host.authorityWorld.tableStory.viewpoint.locationsBySeat;
    expect(places.get(second.seatId)).not.toBe(places.get(f.actor.seatId));
    const hostOnly = { kind: "host" } as const;
    await f.host.submitConfirmed({ type: "artifact.upserted", audience: hostOnly, payload: { artifact: { schemaVersion: 2,
      artifactId: "sealed", revision: 1, kind: "clue", title: "SEALED_CARD", body: "SEALED_BODY", description: "", attachments: [],
      audience: hostOnly, archived: false, locked: true, extensions: {} } } });
    await f.host.submitConfirmed({ type: "audience.expanded", audience: room, perceivedAt: places.get(second.seatId)!,
      payload: { target: { kind: "artifact", artifactId: "sealed" }, audience: room } });
    const pins = (seat: string) => {
      const actor = f.host.getAiSeat(seat)!;
      const projection = f.host.projectForSeat(actor.seatId);
      return buildTableInvestigatorContext(projection.world, projection.views.flatMap(v => v.view === "full" ? [v.event] : []), actor, f.character);
    };
    expect(pins(other).knownArtifacts.map(card => card.body)).toContain("SEALED_BODY");
    expect(JSON.stringify(pins(f.investigatorSeat))).not.toContain("SEALED_");
  });
  it("delivers event-time observations, pins and card revisions while humans retain cross-cuts", async () => {
    const f = await fixture();
    const room = { kind: "room" } as const;
    const kp = await f.host.createEmptyTableSeat("AI KP");
    await f.host.assignAiSeat(kp, "keeper", "AI KP");
    await f.host.selectGameRole("investigator");
    const human = [...f.host.authorityWorld.tableSeats.values()].find(s => s.occupantSeatId === f.host.localSeat.seatId)!;
    const humanCard = { ...f.character, id: "human-investigator-card", ownerPeerId: f.host.localSeat.seatId };
    await f.host.submitConfirmed({ type: "table.seat.character.assigned", audience: room,
      payload: { tableSeatId: human.tableSeatId, character: humanCard } });
    const other = await f.host.createEmptyTableSeat("AI 目击者");
    await f.host.assignAiSeat(other, "investigator", "AI 目击者");
    const witnessCard = { ...f.character, id: "witness-card", ownerPeerId: f.host.getAiSeat(other)!.seatId };
    await f.host.submitAsAiSeat(other, { type: "table.seat.character.assigned", audience: room, payload: { tableSeatId: other, character: witnessCard } });
    const context = (id: string) => {
      const actor = f.host.getAiSeat(id)!;
      const projection = f.host.projectForSeat(actor.seatId);
      return buildTableInvestigatorContext(projection.world, projection.views.flatMap(v => v.view === "full" ? [v.event] : []),
        actor, id === other ? witnessCard : f.character);
    };
    const move = (location: string, tableSeatIds: string[], basisEventIds?: string[]): RoomEventProposalV2 => ({
      type: "table.action", audience: room, payload: { action: { kind: "story.viewpoint", location, tableSeatIds, basisEventIds } },
    });
    const chat = (message: string, perceivedAt?: string): RoomEventProposalV2 => ({ type: "chat.message", audience: room, perceivedAt, payload: { message, format: "plain" } });
    const sendKP = (proposal: RoomEventProposalV2) => f.host.submitAsAiSeat(kp, proposal);
    const card = (body: string, revision: number, perceivedAt: string): RoomEventProposalV2 => ({
      type: "artifact.upserted", audience: room, perceivedAt, payload: { artifact: { schemaVersion: 2, artifactId: "evidence",
        revision, kind: "clue", title: "黄纸", description: "", body, audience: room, attachments: [], archived: false, locked: true,
        extensions: { sourceRef: { path: "NEVER_PIN_MODULE_PATH" } } } },
    });
    await sendKP(card("OLD_VERSION", 1, "同桌"));
    await f.host.submitConfirmed(chat("我去后楼后才说 DEPARTURE_ONLY"));
    const basis = (await f.repository.listAuthorityEventsV2(f.host.room.id)).at(-1)!.eventId;
    await f.host.submitConfirmed(move("后楼", [human.tableSeatId, other], [basis]));
    await expect(f.host.submitAsAiSeat(f.investigatorSeat, move("跨组", [other]))).rejects.toThrow();
    await expect(f.host.submitAsAiSeat(f.investigatorSeat, chat("冒充KP", "后楼"))).rejects.toThrow();
    await sendKP(chat("MIXED_GLOBAL"));
    await sendKP(chat("WITNESS_ONLY".padEnd(1000, " ") + "END_OF_OBSERVATION", "后楼"));
    await sendKP(chat("FRONT_ONLY", "同桌"));
    await sendKP(card("SECRET_REVISION", 2, "后楼"));
    await sendKP({ type: "table.action", audience: room, perceivedAt: "后楼", payload: { action: { kind: "story.incident", text: "SECRET_FACT" } } });
    await sendKP({ type: "entity.upserted", audience: room, perceivedAt: "后楼", payload: { entity: { schemaVersion: 2, entityId: "alley",
      revision: 1, kind: "scene", name: "SECRET_SCENE", description: "SECRET_ENTITY", artifactIds: [], audience: room, data: {}, extensions: {} } } });
    await sendKP({ type: "scene.focused", audience: room, perceivedAt: "后楼", payload: { sceneEntityId: "alley" } });
    const pin = (seat: string) => JSON.stringify(context(seat));
    expect(pin(f.investigatorSeat)).toContain("OLD_VERSION");
    expect(pin(f.investigatorSeat)).toContain("FRONT_ONLY");
    expect(pin(f.investigatorSeat)).not.toMatch(/SECRET_|MIXED_GLOBAL|WITNESS_ONLY|DEPARTURE_ONLY|NEVER_PIN/);
    expect(pin(other)).toContain("SECRET_REVISION");
    expect(pin(other)).toContain("END_OF_OBSERVATION");
    expect(pin(other)).toContain("SECRET_FACT");
    expect(context(other).scene?.name).toBe("SECRET_SCENE");
    expect(pin(other)).not.toMatch(/FRONT_ONLY|MIXED_GLOBAL|DEPARTURE_ONLY|NEVER_PIN/);
    expect(JSON.stringify(f.host.projectForSeat(f.host.localSeat.seatId).views)).toMatch(/MIXED_GLOBAL/);
    await f.host.submitConfirmed(move("后楼", [f.investigatorSeat]));
    expect(pin(f.investigatorSeat)).not.toMatch(/SECRET_|MIXED_GLOBAL|WITNESS_ONLY/);
    await f.host.submitConfirmed(chat("只告诉你 PARTIAL_REPORT"));
    expect(pin(f.investigatorSeat)).toContain("PARTIAL_REPORT");
    expect(pin(f.investigatorSeat)).not.toMatch(/SECRET_|MIXED_GLOBAL|WITNESS_ONLY/);
    await sendKP({ type: "table.action", audience: room, payload: { action: { kind: "story.clue.give", artifactId: "evidence", characterIds: [humanCard.id] } } });
    expect(pin(f.investigatorSeat)).not.toMatch(/SECRET_REVISION|SECRET_FACT|SECRET_SCENE|WITNESS_ONLY/);
    // A deliberate whole-card handoff by a human transfers its current public
    // wording; the earlier partial verbal report did not transfer the card.
    await f.host.submitConfirmed({ type: "table.action", audience: room, payload: { action: { kind: "story.clue.give",
      artifactId: "evidence", fromCharacterId: humanCard.id, characterIds: [f.character.id] } } });
    expect(pin(f.investigatorSeat)).toContain("SECRET_REVISION");
    expect(pin(f.investigatorSeat)).not.toMatch(/SECRET_FACT|SECRET_SCENE|WITNESS_ONLY/);
    await f.host.submitConfirmed({ type: "table.seat.released", audience: room, payload: { tableSeatId: f.investigatorSeat } });
    await f.host.assignAiSeat(f.investigatorSeat, "investigator", "新队友");
    expect(context(f.investigatorSeat).location).toBe("同桌");
    expect(pin(f.investigatorSeat)).not.toMatch(/SECRET_|FRONT_ONLY|PARTIAL_REPORT|OLD_VERSION/);
  });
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
