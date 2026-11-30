import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { expect, it } from "vitest";
import { modulePackageSchema, roomEventV2Schema } from "@coc-room/protocol";
import { MemoryRepository, type RoomRecord } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { createLiveRoomWebBridge } from "../test/live-room-web-bridge";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { TableAiEngine } from "./table-ai-engine";
import { draftTableInvestigatorAction } from "./table-investigator-provider";

// Re-enter a saved game immediately after the witness opens her door. No later
// testimony, investigator replies, or outcome from the original run is restored.
it.skipIf(process.env.COC_PARTIES_LIVE !== "1")("plays a split interview and a partial reunion through the ordinary four-seat table", async () => {
  const root = resolve(import.meta.dirname, "../../../..");
  const historyDir = join(root, ".tmp/coop-field/live-20261128-three");
  const out = join(root, ".tmp/ai-knowledge-study/room", new Date().toISOString().replace(/[:.]/g, "-"));
  await mkdir(out, { recursive: true });
  const room: RoomRecord = JSON.parse(await readFile(join(historyDir, "state.json"), "utf8")).room;
  const historical = (await readFile(join(historyDir, "authority-events.jsonl"), "utf8")).trim().split(/\r?\n/).slice(0, 58)
    .map(line => roomEventV2Schema.parse(JSON.parse(line)));
  const archive = unzipSync(await readFile(join(root, "local-modules/死去的房客-跑团辅助-待核对.cocmod")));
  const module = modulePackageSchema.parse(JSON.parse(strFromU8(archive["module.json"]!)));
  const sourceText = await readFile(join(root, ".tmp/keeper-real-20261128/source.txt"), "utf8");
  const repository = new MemoryRepository();
  await repository.saveRoom(room);
  for (const event of historical) await repository.saveAuthorityEventV2(event);
  const host = new RoomSessionV2({ room, repository, displayName: "周文（真人脚本席）",
    transport: { start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false } });
  const bridge = await createLiveRoomWebBridge(process.env.COC_FIELD_ORIGIN ?? "http://127.0.0.1:19854");
  const rows: object[] = [];
  const timings: object[] = [];
  const splitPins: string[] = [];
  let round = 0;
  let engine: TableAiEngine | undefined;
  const dump = (name: string, value: unknown) => writeFile(join(out, name), JSON.stringify(value, null, 2));
  async function persist() {
    await dump("calls.json", rows); await dump("rounds.json", timings);
    await dump("events.json", (await repository.listAuthorityEventsV2(room.id)).filter(e => e.sequence > 58));
  }
  try {
    await host.start();
    const seats = [...host.world.tableSeats.values()];
    // The old archive only recorded positions in narrative. Restore where each
    // character actually is at #58, through the same framing command as the UI.
    for (const [characterId, location] of [["field-ai-0", "三楼走廊"], ["field-ai-1", "加德纳房间"], ["field-human", "马德拉太太的房间"]] as const) {
      const seat = seats.find(item => item.characterId === characterId)!;
      await host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: {
        action: { kind: "story.viewpoint", location, tableSeatIds: [seat.tableSeatId] } } });
    }
    await repository.setSetting(`tableAi.v1.${room.id}.${module.moduleId}.${module.revision}`, JSON.stringify({
      version: 1, turns: [], watermark: host.authorityWorld.lastSequence, completed: false, paused: false }));
    engine = new TableAiEngine({ host, repository, module, sourceText, provider: "codex", model: "gpt-6.2-sol",
      runKeeper: async (request, signal) => {
        const began = Date.now();
        const item = { round, requestId: request.requestId, role: "KP", start: new Date(began).toISOString(), retry: Boolean(request.context.correction) };
        try {
          const reply = await draftSoloKeeperTurn(request, signal, { native: false, runWeb: bridge });
          rows.push({ ...item, elapsedMs: Date.now() - began, reply }); await persist(); return reply;
        } catch (error) { rows.push({ ...item, elapsedMs: Date.now() - began, error: String(error) }); await persist(); throw error; }
      },
      runInvestigator: async (request, signal) => {
        const began = Date.now();
        if (round === 1) splitPins.push(JSON.stringify(request.context));
        const item = { round, requestId: request.requestId, role: request.context.actor.name, start: new Date(began).toISOString(), pin: request.context };
        try {
          const reply = await draftTableInvestigatorAction(request, signal, { native: false, runWeb: bridge });
          rows.push({ ...item, elapsedMs: Date.now() - began, reply }); await persist(); return reply;
        } catch (error) { rows.push({ ...item, elapsedMs: Date.now() - began, error: String(error) }); await persist(); throw error; }
      } });
    await engine.start();
    for (const line of [
      "我留在马德拉太太的房间，等她愿意说话，低声问：前夜您在这儿听见过什么吗？我想听她把话说完。",
      "我起身道谢，自己回到三楼走廊，走到林默面前。我只告诉他：太太开门见过我了，细节我想让她亲自向警方说。然后我等林默回应。",
    ]) {
      round++;
      const began = Date.now();
      await host.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: line, format: "plain" } });
      await engine.observe();
      let resumes = 0;
      for (;;) {
        while (engine.snapshot.pendingCount && engine.snapshot.status !== "error") {
          if (Date.now() - began > 480_000) throw new Error("现场回合八分钟仍未结束");
          await new Promise(resolve => setTimeout(resolve, 125));
        }
        if (!engine.snapshot.error || resumes === 1) break;
        resumes++;
        await engine.continue();
      }
      timings.push({ round, line, elapsedMs: Date.now() - began, resumes, state: engine.snapshot });
      await persist();
      expect(engine.snapshot.error).toBeUndefined();
    }
    const transcript = (await repository.listAuthorityEventsV2(room.id)).filter(e => e.sequence > 61);
    const spoken = (place: string) => transcript.flatMap(e => e.type === "chat.message" && e.perceivedAt === place ? [e.payload.message] : []).join("\n");
    expect(spoken("马德拉太太的房间")).toMatch(/唱|歌声/);
    expect(splitPins).toHaveLength(2);
    for (const pin of splitPins) expect(pin).not.toMatch(/不是英语|非英语|不是英文|唱歌|歌声|唱东西/);
    expect(host.authorityWorld.tableStory.viewpoint.locationsBySeat.get(host.localSeat.seatId)).toBe("三楼走廊");
  } finally { await persist(); engine?.dispose(); host.stop(); }
}, 1_050_000);
