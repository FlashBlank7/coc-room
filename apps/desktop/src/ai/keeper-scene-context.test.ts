import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { createClueDeliveryV2, createPregenSecretNoticeV2, deriveRoomWorldStateV2, projectRoomEventFromWorldV2, modulePackageSchema, roomEventV2Schema, type RoomEventV2 } from "@coc-room/protocol";
import { createMiniInvestigationWorld, miniHostSeat, miniInvestigator, miniModule, miniPlayerSeat } from "../test/scenarios/mini-investigation";
import { buildSoloKeeperTurnRequest } from "./solo-keeper-engine";
import { buildTableInvestigatorContext } from "./table-investigator-provider";
import { expandLocalKeeperEvidence, investigatorSceneEvents } from "./keeper-scene-context";

it("keeps short original sources available locally and preserves real offsets when a long document has to be searched", () => {
  const question = chat(1, "我想检查火车票上的日期。");
  const transcript = "车票上的日期是星期三。";
  const request = buildSoloKeeperTurnRequest(options(miniModule, transcript), "lookup", { id: "go", kind: "continue" },
    createMiniInvestigationWorld(), [question]);
  expect(expandLocalKeeperEvidence(request.context, transcript).originalSourceText).toBe(transcript);
  const longSource = "无关的风景描写。\n".repeat(20_000) + "[PDF physical page 97]\n火车票上的日期是星期三。";
  const selected = expandLocalKeeperEvidence(request.context, longSource);
  const found = selected.retrieval!.evidence.find(e => e.page === 97 && e.text.includes("星期三"));
  expect(found).toBeDefined();
  expect(found!.text).toBe(longSource.slice(found!.start, found!.end));
  expect(selected.sourceCoverage).toBe("original-excerpt");
  expect(request.context.originalSourceText).toBeUndefined();
});

const options = (module = miniModule, sourceText?: string) => ({ module, sourceText, provider: "codex" as const, model: "" });
function chat(sequence: number, message: string, player = true): RoomEventV2 {
  return { protocolVersion: 2, roomId: "retrieval-test", sequence, eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(),
    audience: { kind: "room" }, sender: player ? miniPlayerSeat : miniHostSeat, type: "chat.message", payload: { message, format: "plain" } };
}

it("C05 isolates pregen motives and whispered clues between AI seats, even for the same source clue", () => {
  const world = createMiniInvestigationWorld();
  const alice = { ...miniPlayerSeat, seatId: "ai:alice", gameRole: "investigator" as const };
  const bob = { ...alice, seatId: "ai:bob" };
  const actors = [alice, bob];
  const events: RoomEventV2[] = [];
  const artifacts = new Map(world.artifacts);
  for (const actor of actors) {
    const claim = roomEventV2Schema.parse({ ...chat(events.length + 1, "认领预设卡"), sender: actor,
      payload: { message: "认领预设卡", format: "plain", pregenClaim: { moduleId: miniModule.moduleId, moduleRevision: 1, pregenId: actor.seatId } } });
    const notice = roomEventV2Schema.parse({ ...chat(events.length + 2, "", false),
      ...createPregenSecretNoticeV2(claim, "动机-" + actor.seatId), causedByCommandId: claim.eventId });
    const clue = roomEventV2Schema.parse({ ...chat(events.length + 3, "", false),
      ...createClueDeliveryV2({ kind: "clue", artifactId: "clue-" + actor.seatId, sourceEntityId: "letter",
        title: "纸条", body: "私信-" + actor.seatId, targetSeatIds: [actor.seatId] }) });
    if (clue.type === "artifact.upserted") artifacts.set(clue.payload.artifact.artifactId, clue.payload.artifact);
    events.push(claim, notice, clue);
  }
  events.push(chat(events.length + 1, "全桌都知道的事"));
  for (const actor of actors) {
    const other = actor === alice ? bob : alice;
    const projected = events.flatMap(event => {
      const view = projectRoomEventFromWorldV2(world, event, actor);
      return view.view === "full" ? [view.event] : [];
    });
    expect(investigatorSceneEvents(world, events, actor.seatId)).toEqual(projected);
    expect(JSON.stringify(projected)).toContain("动机-" + actor.seatId);
    expect(JSON.stringify(projected)).not.toContain("动机-" + other.seatId);
    const card = { ...miniInvestigator, ownerPeerId: actor.seatId };
    const seatWorld = { ...world, latestCharacters: new Map([[card.id, card]]) };
    const context = buildTableInvestigatorContext(seatWorld, projected, actor, card, undefined, true, undefined, true);
    expect(JSON.stringify(context)).toContain("私信-" + actor.seatId);
    expect(JSON.stringify(context)).toContain("全桌都知道的事");
    expect(JSON.stringify(context)).not.toContain("私信-" + other.seatId);
    expect(JSON.stringify(context)).not.toContain("动机-" + other.seatId);
  }
  const request = buildSoloKeeperTurnRequest(options(), "privacy", { id: "go", kind: "continue" }, { ...world, artifacts }, events);
  expect(JSON.stringify(request.context)).not.toMatch(/私信-|动机-/u);
});

describe("keeper scene evidence selection at the actual product boundary", () => {
  it("selects the current scene and related entities without serializing other scenes or attachments", () => {
    const scene = miniModule.scenes[0]!;
    const module = { ...miniModule, scenes: [scene, { ...scene, id: "unused-scene", name: "遥远冰原", description: "UNRELATED_ORIGINAL", synopsis: "UNRELATED_ORIGINAL", keeperNotes: "遥远的气候资料", clueIds: [], locationIds: [], npcIds: [], handoutIds: [], suggestedCheckIds: [] }], extensions: { attachment: "BASE64_PRIVATE_ATTACHMENT" } };
    const request = buildSoloKeeperTurnRequest(options(module), "test", { id: "go", kind: "continue" }, { ...createMiniInvestigationWorld(), activeSceneEntityId: scene.id }, []);
    expect(request.context.module.scenes.map(value => value.id)).toContain(scene.id);
    expect(JSON.stringify(request.context.module)).not.toContain("UNRELATED_ORIGINAL");
    expect(JSON.stringify(request.context)).not.toContain("BASE64_PRIVATE_ATTACHMENT");
    expect(request.context.retrieval?.catalog).toContainEqual({ kind: "scene", id: "unused-scene", name: "遥远冰原" });
  });

  it("keeps exact global exit, revival and survival reward originals beyond the old source prefix", () => {
    const sourceId = "source:retrieval";
    const exit = "當他們準備帶著線索離開房間時，怪物復甦。";
    const reward = "每位存活的調查員獲得1D6心智獎勵。";
    const source = `[PDF physical page 1]\n当前场景的门开着。\n${"无关风景\n".repeat(28_000)}[PDF physical page 99]\n${exit}\n${reward}`;
    const module = { ...miniModule, sourceDocuments: [{ id: sourceId, name: "原文", mediaType: "text/markdown" as const }] };
    const request = buildSoloKeeperTurnRequest(options(module, source), "test", { id: "go", kind: "continue" }, createMiniInvestigationWorld(), [chat(1, "我把手稿收好，准备走了。")]);
    expect(request.context.originalSourceText).toBeUndefined();
    expect(request.context.sourceCoverage).toBe("original-excerpt");
    const evidence = request.context.retrieval!.evidence;
    const pinned = evidence.find(value => value.text.includes(reward))!;
    expect(pinned).toMatchObject({ sourceId, page: 99, reason: "global-condition" });
    expect(pinned.text).toContain(exit);
    for (const item of evidence) expect(item.text).toBe(source.slice(item.start, item.end));
    expect(JSON.stringify(evidence).length).toBeLessThan(source.length / 2);
  });

  it("retains old facts, real dice and consequences while bounding repeated recent narration", () => {
    const events = Array.from({ length: 80 }, (_, i) => chat(i + 1, `雨声。${"普通室内陈设。".repeat(100)}`, false));
    const intent = chat(1, "我要带上小汤米离开这里。");
    events[0] = intent;
    events[1] = chat(2, "小汤米已经被带到街角，屋里没有其他人。", false);
    events[2] = { ...chat(3, ""), type: "dice.result", payload: { reason: "真实补骰", result: { expression: "1d6", rolls: [{ sides: 6, values: [4] }], total: 4 } } } as unknown as RoomEventV2;
    events.push({ ...chat(81, "PRIVATE_SECRET"), audience: { kind: "host" } });
    const world = createMiniInvestigationWorld();
    const facts = new Map([[intent.eventId, "小汤米已经在街角，调查员拿着抄稿。"]]);
    const request = buildSoloKeeperTurnRequest(options(), "test", { id: "old-trigger", kind: "event", eventId: intent.eventId }, { ...world, tableStory: { ...world.tableStory, facts } }, events);
    expect(request.context.world.facts).toContainEqual({ eventId: intent.eventId, text: "小汤米已经在街角，调查员拿着抄稿。" });
    expect(request.context.recentPublicEvents.some(value => value.eventId === intent.eventId)).toBe(true);
    expect(request.context.recentPublicEvents.length).toBeLessThanOrEqual(25);
    expect(request.context.retrieval!.record).toContainEqual(expect.objectContaining({ eventId: events[2]!.eventId, type: "dice.result", payload: events[2]!.payload }));
    expect(request.context.retrieval!.record).toContainEqual(expect.objectContaining({ eventId: events[1]!.eventId, payload: { format: "plain", excerpts: [expect.objectContaining({ text: "小汤米已经被带到街角，屋里没有其他人。" })] } }));
    expect(JSON.stringify(request.context)).not.toContain("PRIVATE_SECRET");
    expect(request.context.retrieval!.omittedRecentEvents).toBeGreaterThan(50);
  });

  it("labels missing or ambiguous source ownership without inventing citations", () => {
    const missing = buildSoloKeeperTurnRequest(options(), "test", { id: "start", kind: "start" }, createMiniInvestigationWorld(), []);
    expect(missing.context.retrieval!.warnings.join()).toContain("未提供本修订原文");
    const module = { ...miniModule, sourceDocuments: ["source-one", "source-two"].map(id => ({ id, name: id, mediaType: "text/markdown" as const })) };
    const ambiguous = buildSoloKeeperTurnRequest(options(module, "当调查员离开时，复苏；生还奖励1D6。"), "test", { id: "start", kind: "start" }, createMiniInvestigationWorld(), []);
    expect(ambiguous.context.retrieval!.evidence.every(item => item.sourceId === null)).toBe(true);
    expect(ambiguous.context.retrieval!.warnings.join()).toContain("多个 sourceId");
    expect(ambiguous.context.sourceCoverage).toBe("original-excerpt");
  });
});

describe.skipIf(!process.env.COC_RETRIEVAL_REAL_MODULE || !process.env.COC_RETRIEVAL_REAL_SOURCE)("local copyrighted module, no source copied to QA", () => {
  it("measures exact input bytes and checks pinned originals against real source and optional real room checkpoints", async () => {
    const bytes = await readFile(process.env.COC_RETRIEVAL_REAL_MODULE!);
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(unzipSync(bytes)["module.json"]!)));
    const source = await readFile(process.env.COC_RETRIEVAL_REAL_SOURCE!, "utf8");
    const events = process.env.COC_RETRIEVAL_REAL_EVENTS ? roomEventV2Schema.array().parse((await readFile(process.env.COC_RETRIEVAL_REAL_EVENTS, "utf8")).trim().split(/\r?\n/u).map(line => JSON.parse(line))) : [];
    const checkpoints = events.length ? [8, 130, 212, events.at(-1)!.sequence] : [0];
    const measurements = [];
    for (const sequence of [...new Set(checkpoints)]) {
      const prefix = events.filter(event => event.sequence <= sequence);
      const world = prefix.length ? deriveRoomWorldStateV2(prefix) : createMiniInvestigationWorld();
      const last = prefix.filter(event => event.audience.kind === "room").at(-1);
      const trigger = last ? { id: last.eventId, kind: "event" as const, eventId: last.eventId } : { id: "start", kind: "start" as const };
      const request = buildSoloKeeperTurnRequest(options(module, source), "measurement", trigger, { ...world, activeModule: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } }, prefix);
      const evidence = request.context.retrieval!.evidence;
      expect(() => modulePackageSchema.parse(request.context.module)).not.toThrow();
      expect(evidence.some(item => item.reason === "global-condition" && /離開房間/u.test(item.text.replace(/\s+/gu, "")))).toBe(true);
      expect(evidence.some(item => /1D6/u.test(item.text) && /存活|生還|倖存/u.test(item.text))).toBe(true);
      for (const item of evidence) expect(item.text).toBe(source.slice(item.start, item.end));
      expect(request.context.world.facts).toHaveLength(world.tableStory.facts.size);
      const inputBytes = Buffer.byteLength(JSON.stringify(request.context));
      const moduleBytes = Buffer.byteLength(JSON.stringify(request.context.module));
      const originalBytes = Buffer.byteLength(JSON.stringify(source));
      // Reconstruct the previous application's exact field policy at the same
      // historical state; this is byte accounting, not a second model run.
      const baselineEvents = prefix.filter(event => event.audience.kind === "room" && (["chat.message", "dice.result", "check.requested", "check.authorized", "check.closed", "check.outcome.described", "scene.focused"].includes(event.type)
        || event.type === "table.action" && !event.payload.action.kind.startsWith("activity.canvas.")))
        .map(event => ({ ...event, sender: { ...event.sender, extensions: {} } }));
      const baselineRecent = [];
      let budget = 100_000;
      for (const event of baselineEvents.slice(-120).reverse()) {
        const size = JSON.stringify(event).length;
        if (size > budget) { if (baselineRecent.length) break; continue; }
        baselineRecent.push(event); budget -= size;
      }
      if (last && baselineEvents.some(event => event.eventId === last.eventId) && !baselineRecent.some(event => event.eventId === last.eventId)) baselineRecent.push(last);
      const { retrieval: _retrieval, ...commonContext } = request.context;
      const baselineBytes = Buffer.byteLength(JSON.stringify({ ...commonContext, module: { ...module, extensions: {} },
        sourceCoverage: source.trim().length > 120_000 ? "original-excerpt" : "full-original", originalSourceText: source.trim().slice(0, 120_000),
        recentPublicEvents: baselineRecent.sort((a, b) => a.sequence - b.sequence) }));
      measurements.push({ sequence, inputBytes, baselineBytes, reductionPercent: Number(((1 - inputBytes / baselineBytes) * 100).toFixed(2)),
        moduleBytes, fullModuleBytes: Buffer.byteLength(JSON.stringify({ ...module, extensions: {} })), originalBytes,
        evidenceBytes: Buffer.byteLength(JSON.stringify(evidence)), recentBytes: Buffer.byteLength(JSON.stringify(request.context.recentPublicEvents)), ledgerBytes: Buffer.byteLength(JSON.stringify(request.context.retrieval!.record)),
        selectedSceneCount: request.context.module.scenes.length, totalSceneCount: module.scenes.length,
        exactSourceSlices: evidence.length, pinnedSourceSlices: evidence.filter(item => item.reason === "global-condition").length,
        factCount: request.context.world.facts.length, diceRetained: request.context.retrieval!.record.filter(event => event.type === "dice.result").length });
      expect(inputBytes).toBeLessThan(baselineBytes);
    }
    const output = resolve(import.meta.dirname, "../../../..", ".tmp/keeper-scene-retrieval-metrics.json");
    await mkdir(resolve(output, ".."), { recursive: true });
    await writeFile(output, JSON.stringify({ moduleSha256: createHash("sha256").update(bytes).digest("hex"), sourceSha256: createHash("sha256").update(source).digest("hex"), measurements }, null, 2));
    console.info(JSON.stringify({ output, measurements }));
  });
});
