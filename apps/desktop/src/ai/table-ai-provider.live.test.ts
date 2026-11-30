import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { unzipSync, strFromU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { modulePackageSchema } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { miniInvestigator, miniRoomRecord } from "../test/scenarios/mini-investigation";
import { TableAiEngine } from "./table-ai-engine";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { draftTableInvestigatorAction } from "./table-investigator-provider";
import type { WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";

// Explicit opt-in: this test invokes a real personal model connection. No
// source package, credentials or local bridge token is written to its report.
describe.skipIf(process.env.COC_TABLE_AI_LIVE !== "1")("real shared table AI", () => {
  it("uses an existing pinned pack with a human and several actual model seats", async () => {
    const origin = process.env.COC_TABLE_AI_ORIGIN ?? "http://127.0.0.1:19803";
    const source = await readFile(process.env.COC_QA_MODULE!);
    const packed = unzipSync(new Uint8Array(source));
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(packed["module.json"]!)));
    const html = await fetch(origin).then(response => response.text());
    const token = /<meta[^>]+name="coc-room-local-ai-token"[^>]+content="([A-Za-z0-9_-]+)"/u.exec(html)?.[1];
    expect(token).toBeTruthy();
    const calls: { route: string; requestId: string; durationMs: number }[] = [];
    const runWeb: WebDevelopmentAiBridgeRunner = async (route, payload, signal) => {
      const started = Date.now();
      const response = await fetch(`${origin}/__coc_room_local_ai/v1/${route}`, { method: "POST", headers: { "content-type": "application/json", origin, "x-coc-room-local-ai": token! }, body: JSON.stringify(payload), signal });
      if (!response.ok) throw new Error(`Bridge HTTP ${response.status}`);
      const text = await response.text();
      const result = text.trim().split("\n").map(line => JSON.parse(line));
      calls.push({ route, requestId: String(payload.id), durationMs: Date.now() - started });
      return result;
    };
    const repository = new MemoryRepository();
    const room = { ...miniRoomRecord("host"), id: crypto.randomUUID() };
    const host = new RoomSessionV2({ room, repository, displayName: "真人调查员", transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
    let engine: TableAiEngine | undefined;
    try {
      await host.start(); await host.initializeSharedTable(); await host.selectGameRole("keeper");
      await host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } });
      const keeperSeat = await host.createEmptyTableSeat("模型KP"); await host.assignAiSeat(keeperSeat, "keeper", "模型KP");
      for (let i = 0; i < 2; i++) {
        const seat = await host.createEmptyTableSeat(`模型调查员${i + 1}`); await host.assignAiSeat(seat, "investigator", `模型调查员${i + 1}`);
        const character = { ...miniInvestigator, id: `ai-character-${i}`, name: ["林默", "陈雨"][i]!, ownerPeerId: host.getAiSeat(seat)!.seatId };
        await host.submitAsAiSeat(seat, { type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: seat, character } });
      }
      await host.selectGameRole("investigator");
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "我和两位同伴一起开始调查。先看看眼前是什么地方，再商量该怎么做。", format: "plain" } });
      const boundary: { keeperModuleId: string; keeperRevision: number; investigatorHasModule: boolean } = { keeperModuleId: "", keeperRevision: 0, investigatorHasModule: false };
      engine = new TableAiEngine({ host, repository, module, provider: "codex", model: process.env.COC_QA_MODEL ?? "gpt-6.2-sol",
        runKeeper: (request, signal) => { boundary.keeperModuleId = request.context.module.moduleId; boundary.keeperRevision = request.context.module.revision; return draftSoloKeeperTurn(request, signal, { native: false, runWeb }); },
        runInvestigator: (request, signal) => { boundary.investigatorHasModule ||= 'module' in request.context; return draftTableInvestigatorAction(request, signal, { native: false, runWeb }); } });
      await engine.start();
      const deadline = Date.now() + 540_000;
      while (engine.snapshot.pendingCount && engine.snapshot.status !== "error" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250));
      const events = await repository.listAuthorityEventsV2(room.id);
      const snapshot = engine.snapshot;
      const report = { checkedAt: new Date().toISOString(), scope: "real providers + in-process authoritative shared table; no browser UI or remote human transport",
        module: { id: module.moduleId, revision: module.revision, title: module.metadata.title, packageSha256: createHash("sha256").update(source).digest("hex") },
        boundary, calls, snapshot, seats: [...host.authorityWorld.tableSeats.values()],
        events: events.filter(event => event.sender.seatId.startsWith("ai:")).map(event => ({ eventId: event.eventId, sequence: event.sequence, sender: event.sender, type: event.type,
          payload: event.type === "chat.message" || event.type === "dice.result" || event.type === "check.authorized" ? event.payload : undefined })) };
      const output = process.env.COC_QA_OUTPUT ?? "F:/CodeField/coc-room/qa/shared-table-ai-20261128";
      await mkdir(output, { recursive: true }); await writeFile(`${output}/real-provider.json`, JSON.stringify(report, null, 2));
      expect(snapshot.status, snapshot.error).toBe("idle"); expect(snapshot.pendingCount).toBe(0);
      expect(boundary.keeperModuleId).toBe(module.moduleId); expect(boundary.investigatorHasModule).toBe(false);
      expect(new Set(events.filter(event => event.sender.seatId.startsWith("ai:") && (event.type === "chat.message" || event.type === "dice.result")).map(event => event.sender.seatId)).size).toBe(3);
      const before = calls.length; await engine.observe(); await new Promise(resolve => setTimeout(resolve, 100)); expect(calls).toHaveLength(before);
    } finally { engine?.dispose(); host.stop(); }
  }, 600_000);
});
