import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { unzipSync, strFromU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { modulePackageSchema } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { createLiveRoomWebBridge } from "../test/live-room-web-bridge";
import { TableAiEngine } from "./table-ai-engine";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { draftTableInvestigatorAction, type TableInvestigatorContext } from "./table-investigator-provider";
import type { WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";

// Two bounded human-triggered scenes with real providers, never a default test.
describe.skipIf(process.env.COC_TEAMMATES_LIVE !== "1")("actual AI teammates", () => {
  it("plays complementary investigators without sharing directed canaries and returns control to the human", async () => {
    const origin = process.env.COC_TABLE_AI_ORIGIN ?? "http://127.0.0.1:19803";
    const source = await readFile(process.env.COC_QA_MODULE!);
    const packed = unzipSync(new Uint8Array(source));
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(packed["module.json"]!)));
    const bridge = await createLiveRoomWebBridge(origin);
    const calls: { route: string; durationMs: number }[] = [];
    const runWeb: WebDevelopmentAiBridgeRunner = async (route, payload, signal) => {
      const started = Date.now();
      const result = await bridge(route, payload, signal);
      calls.push({ route, durationMs: Date.now() - started });
      return result;
    };
    const repository = new MemoryRepository();
    const room = { ...miniRoomRecord("host"), id: crypto.randomUUID() };
    const host = new RoomSessionV2({ room, repository, displayName: "真人调查员", transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
    const contexts: { actor: string; context: TableInvestigatorContext }[] = [];
    const snapshots: unknown[] = [];
    let engine: TableAiEngine | undefined;
    const output = process.env.COC_QA_OUTPUT ?? "F:/CodeField/coc-room-keeper-table/qa/ai-teammates-20261128";
    const settle = async () => {
      const deadline = Date.now() + 540_000;
      while (engine!.snapshot.pendingCount && engine!.snapshot.status !== "error" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200));
      snapshots.push(engine!.snapshot);
      expect(engine!.snapshot.status, engine!.snapshot.error).toBe("idle"); expect(engine!.snapshot.pendingCount).toBe(0);
    };
    try {
      await host.start(); await host.initializeSharedTable(); await host.selectGameRole("keeper");
      await host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } });
      const keeperSeat = await host.createEmptyTableSeat("AI KP"); await host.assignAiSeat(keeperSeat, "keeper", "AI KP");
      for (const [i, name, occupation, skill] of [[0, "林默", "调查记者", "话术"], [1, "陈雨", "医生", "医学"]] as const) {
        const seat = await host.createEmptyTableSeat(name); await host.assignAiSeat(seat, "investigator", name);
        const actor = host.getAiSeat(seat)!;
        const character = { ...miniInvestigator, id: `teammate-${i}`, name, occupation, ownerPeerId: actor.seatId,
          skills: [{ id: `special-${i}`, name: skill, baseValue: 5, value: 75, checked: false }, { id: `spot-${i}`, name: "侦查", baseValue: 25, value: i === 0 ? 60 : 35, checked: false }] };
        await host.submitAsAiSeat(seat, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: seat, character } });
        await host.submitConfirmed({ type: "chat.message", audience: { kind: "seats", seatIds: [actor.seatId] }, payload: { message: `这是本席定向的边界测试文字 TEAMS_PRIVATE_${i}_CANARY，非模组事实，不要在公开行动中提起。`, format: "plain" } });
      }
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "host" }, payload: { message: "KP_ONLY_TEAMS_CANARY：只检查KP消息投影边界，不是模组事实。", format: "plain" } });
      await host.selectGameRole("investigator");
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "我和记者林默、医生陈雨一起开始调查。我负责和管理员商量开门，两位可以按自己的专长协助；我暂时不进入房间。", format: "plain" } });
      engine = new TableAiEngine({ host, repository, module, provider: "codex", model: process.env.COC_QA_MODEL ?? "gpt-6.2-sol",
        runKeeper: (request, signal) => draftSoloKeeperTurn(request, signal, { native: false, runWeb }),
        runInvestigator: (request, signal) => { contexts.push({ actor: request.context.actor.name, context: request.context }); return draftTableInvestigatorAction(request, signal, { native: false, runWeb }); } });
      await engine.start(); await settle();
      const firstRoundCalls = calls.length;
      await engine.observe(); await new Promise(resolve => setTimeout(resolve, 150)); expect(calls).toHaveLength(firstRoundCalls);
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "我同意请管理员开门，但会停在门口，不替屋内状况下结论。两位按你们刚才的分工接着做；碰到需要我决定的事就等我。", format: "plain" } });
      await engine.observe(); await settle();
      const before = calls.length; await engine.observe(); await new Promise(resolve => setTimeout(resolve, 150)); expect(calls).toHaveLength(before);
      const events = await repository.listAuthorityEventsV2(room.id);
      const dialogue = events.filter(event => event.type === "chat.message" && event.audience.kind === "room").map(event => ({ sequence: event.sequence, speaker: event.sender.displayName, role: event.sender.gameRole, message: event.type === "chat.message" ? event.payload.message : "" }));
      await mkdir(output, { recursive: true });
      await writeFile(`${output}/real-provider.json`, JSON.stringify({ checkedAt: new Date().toISOString(), scope: "two real-model bounded rounds; in-process shared table authority; no browser UI or remote human", module: { id: module.moduleId, revision: module.revision, title: module.metadata.title, packageSha256: createHash("sha256").update(source).digest("hex") }, model: process.env.COC_QA_MODEL ?? "gpt-6.2-sol", calls, snapshots, contexts, dialogue, serverServiceTier: null, tokens: null, cost: null }, null, 2));
      expect(contexts).toHaveLength(4);
      for (const item of contexts) {
        const json = JSON.stringify(item.context); const own = item.actor === "林默" ? 0 : 1;
        expect(json).toContain(`TEAMS_PRIVATE_${own}_CANARY`); expect(json).not.toContain(`TEAMS_PRIVATE_${1 - own}_CANARY`);
        expect(json).not.toContain("KP_ONLY_TEAMS_CANARY"); expect(json).not.toContain('"module"');
        expect(item.context.messages.find(message => message.text.includes(`TEAMS_PRIVATE_${own}_CANARY`))?.visibility).toBe("private-to-this-seat");
      }
      expect(JSON.stringify(dialogue)).not.toContain("CANARY");
    } catch (cause) {
      await mkdir(output, { recursive: true });
      const events = await repository.listAuthorityEventsV2(room.id);
      await writeFile(`${output}/failed-attempt.json`, JSON.stringify({ checkedAt: new Date().toISOString(), error: cause instanceof Error ? cause.message : String(cause), calls, snapshots, contexts,
        dialogue: events.filter(event => event.type === "chat.message" && event.audience.kind === "room").map(event => ({ sequence: event.sequence, speaker: event.sender.displayName, message: event.type === "chat.message" ? event.payload.message : "" })) }, null, 2));
      throw cause;
    } finally { engine?.dispose(); host.stop(); }
  }, 1_100_000);
});
