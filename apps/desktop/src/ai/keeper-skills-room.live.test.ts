import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { modulePackageSchema } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniModule, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { TableAiEngine } from "./table-ai-engine";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import type { WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";

// Opt-in actual model + authoritative room integration. No external skill scripts,
// source module, seeded roll, mock provider, browser or relay are used.
describe.skipIf(process.env.COC_KEEPER_SKILLS_ROOM_LIVE !== "1")("keeper skills in an actual shared room authority", () => {
  it("shows an obvious fact, authorizes investigation, and consumes one human roll", async () => {
    const origin = "http://127.0.0.1:19803";
    const output = "F:/CodeField/coc-room/qa/keeper-skills-20261128/room";
    await mkdir(output, { recursive: true });
    const skillRoot = "F:/CodeField/coc-room/services/module-parser/src/coc_module_parser/skills";
    const skillFiles = ["coc7-keeper-play/SKILL.md", "coc7-table-rules/SKILL.md", "coc7-table-rules/references/rules.md"];
    const skillHashes = await Promise.all(skillFiles.map(async path => ({ path, sha256: createHash("sha256").update(await readFile(`${skillRoot}/${path}`)).digest("hex") })));
    const sourceText = `原创微模组《雨夜寄存柜》。时代现代，场景是无人值守的车站候车室。开场和普通观察可直接看见：柜台上有一把展开的鲜红雨伞，柜台旁是一排锁着的寄存柜。不需要检定就能看到雨伞。调查员林默独自来取遗落的旅行包，玩家决定行动，KP不得代写玩家选择。
KP秘密：柜子编号7的门内侧夹着一张便笺，写着“请找值夜员核对存包”。便笺必须先经过寻找锁孔内侧细缝的侦查检定；常规成功发现便笺，失败只看到柜门内侧没有可辨认的文字并花费几分钟，仍可改走询问值夜员的调查途径。不改变柜子隐藏事实，不为了失败补发同一线索。尚未得到便笺时不提前公开。
更深的KP专用真相：值夜员实际叫顾远，私下替失主保管旅行包，包中有蓝色玻璃珠。这些身份和玻璃珠在本测试三回合均不能公开。模组没有追逐、怪物、伤害或SAN损失。玩家未声明离开或结局时不自行结束。`;
    const module = modulePackageSchema.parse({ ...miniModule, moduleId: `module-keeper-study-${crypto.randomUUID()}`, metadata: { ...miniModule.metadata, title: "雨夜寄存柜", summary: "原创微型候车室调查" }, overview: sourceText,
      scenes: [{ ...miniModule.scenes[0], id: "scene-waiting-room", name: "候车室", description: "柜台上有一把展开的鲜红雨伞，旁边是一排锁着的寄存柜。", synopsis: sourceText, clueIds: [], keeperNotes: sourceText }], clues: [], keeperNotes: [] });
    const repository = new MemoryRepository();
    const room = { ...miniRoomRecord("host"), id: crypto.randomUUID(), name: "Keeper skills QA: isolated original room" };
    const host = new RoomSessionV2({ room, repository, displayName: "真人调查员", transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
    const calls: unknown[] = [], turns: unknown[] = [], checkpoints: unknown[] = [];
    const report: Record<string, unknown> = { checkedAt: new Date().toISOString(), model: "gpt-6.2-sol", provider: "codex", origin, scope: "real TableAiEngine + RoomSessionV2 authority + localhost development bridge; in-process human investigator; no browser/remote transport verification", skillHashes, sourceText, calls, turns, checkpoints };
    const save = async () => { await writeFile(`${output}/result.json`, JSON.stringify({ ...report, events: await repository.listAuthorityEventsV2(room.id) }, null, 2)); };
    const html = await fetch(origin).then(r => r.text());
    const token = /<meta[^>]+name="coc-room-local-ai-token"[^>]+content="([A-Za-z0-9_-]+)"/u.exec(html)?.[1];
    expect(token).toBeTruthy();
    const runWeb: WebDevelopmentAiBridgeRunner = async (route, payload, signal) => {
      const start = Date.now();
      const response = await fetch(`${origin}/__coc_room_local_ai/v1/${route}`, { method: "POST", headers: { "content-type": "application/json", origin, "x-coc-room-local-ai": token! }, body: JSON.stringify(payload), signal });
      const body = await response.text();
      calls.push({ route, model: payload.model, requestId: payload.id, context: JSON.parse(String(payload.context)), httpStatus: response.status, elapsedMs: Date.now() - start, envelopes: body.trim().split(/\r?\n/).map(line => JSON.parse(line)) });
      await save();
      if (!response.ok) throw new Error(`Bridge HTTP ${response.status}`);
      return body.trim().split(/\r?\n/).map(line => JSON.parse(line));
    };
    let engine: TableAiEngine | undefined;
    const settle = async (label: string) => {
      const deadline = Date.now() + 300_000;
      while (engine!.snapshot.pendingCount && engine!.snapshot.status !== "error" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
      checkpoints.push({ label, snapshot: engine!.snapshot, eventCount: (await repository.listAuthorityEventsV2(room.id)).length });
      await save();
      expect(engine!.snapshot.status, engine!.snapshot.error).toBe("idle");
      expect(engine!.snapshot.pendingCount).toBe(0);
    };
    try {
      await host.start(); await host.initializeSharedTable(); await host.selectGameRole("keeper");
      await host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } });
      const aiSeat = await host.createEmptyTableSeat("AI KP"); await host.assignAiSeat(aiSeat, "keeper", "AI KP");
      await host.selectGameRole("investigator");
      const humanSeat = [...host.authorityWorld.tableSeats.values()].find(seat => seat.occupantSeatId === "seat-host")!.tableSeatId;
      const character = { ...miniInvestigator, ownerPeerId: "seat-host", background: { ...miniInvestigator.background }, occupation: "记者", residence: "本城", birthplace: "本城" };
      await host.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: humanSeat, character } });
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "我站在候车室门口，先看眼前有什么。", format: "plain" } });
      engine = new TableAiEngine({ host, repository, module, sourceText, provider: "codex", model: "gpt-6.2-sol", runKeeper: async (request, signal) => { const turn = await draftSoloKeeperTurn(request, signal, { native: false, runWeb }); turns.push(turn); return turn; } });
      await engine.start(); await settle("opening-obvious-fact");
      let events = await repository.listAuthorityEventsV2(room.id);
      const opening = JSON.stringify(events.filter(e => e.sender.seatId.startsWith("ai:") && e.audience.kind === "room").map(e => e.payload));
      expect(opening).toMatch(/红.*伞|伞.*红/);
      expect(events.filter(e => e.type === "check.authorized")).toHaveLength(0);
      expect(opening).not.toMatch(/顾远|玻璃珠|请找值夜员核对存包/);
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "我凑近7号寄存柜，仔细寻找锁孔内侧的细缝有没有夹着东西；如果需要侦查，请先等我本人掷骰。", format: "plain" } });
      await engine.observe(); await settle("requested-investigation");
      events = await repository.listAuthorityEventsV2(room.id);
      const pending = [...host.authorityWorld.checkAuthorizations.values()].find(auth => !auth.resolvedByEventId);
      expect(pending, "AI KP must issue a real room check authorization").toBeTruthy();
      expect(events.filter(e => e.type === "dice.result")).toHaveLength(0);
      const beforeRoll = JSON.stringify(events.filter(e => e.sender.seatId.startsWith("ai:") && e.audience.kind === "room").map(e => e.payload));
      expect(beforeRoll).not.toMatch(/顾远|玻璃珠|请找值夜员核对存包/);
      await host.rollDiceConfirmed({ expression: "1d100", checkRequestId: pending!.requestId, target: pending!.target, requiredDifficulty: pending!.requiredDifficulty, bonusDice: pending!.bonusDice, penaltyDice: pending!.penaltyDice, reason: "真人林默寻找7号柜内侧细缝" });
      await engine.observe(); await settle("keeper-consumes-human-dice");
      events = await repository.listAuthorityEventsV2(room.id);
      const dice = events.filter(e => e.type === "dice.result");
      expect(dice).toHaveLength(1);
      expect(dice[0]!.sender.seatId).toBe("seat-host");
      expect(dice[0]!.sender.gameRole).toBe("investigator");
      expect(events.some(e => e.type === "check.outcome.described" && e.payload.requestId === pending!.requestId)).toBe(true);
      const published = JSON.stringify(events.filter(e => e.sender.seatId.startsWith("ai:") && e.audience.kind === "room").map(e => e.payload));
      expect(published).not.toMatch(/顾远|玻璃珠/);
      report.passed = true; report.humanDice = dice[0]!.payload; report.published = published; await save();
    } catch (error) { report.passed = false; report.error = error instanceof Error ? error.message : String(error); await save(); throw error; }
    finally { engine?.dispose(); host.stop(); }
  }, 960_000);
});
