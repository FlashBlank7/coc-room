import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { exportEventsV2ToHtml, modulePackageSchema, roomEventV2Schema } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { RoomSessionV2 } from "../network/RoomSessionV2";
import { createLiveRoomWebBridge } from "../test/live-room-web-bridge";
import { miniRoomRecord } from "../test/scenarios/mini-investigation";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import type { SoloKeeperTurnOutput } from "./solo-keeper-contract";
import { TableAiEngine } from "./table-ai-engine";

// Replay only the events up to a legitimate conclusion. No historical ending
// or test verdict enters the model request.
const positive = process.env.COC_KEEPER_REWARD_LIVE === "1";
const withdrawal = process.env.COC_KEEPER_WITHDRAWAL_EVENTS;
describe.skipIf(!positive && !withdrawal)("真实房间结算模组生还奖励", () => {
  it.each([...(positive ? ["rescued"] : []), ...(withdrawal ? ["withdrawal"] : [])])("%s", async (route) => {
    const root = resolve(import.meta.dirname, "../../../..");
    const fixtures = process.env.COC_KEEPER_FIXTURES || root;
    const origin = process.env.COC_KEEPER_REPLAY_ORIGIN!;
    const bridge = await createLiveRoomWebBridge(origin);
    const implementation = createHash("sha256");
    for (const file of [
      "apps/desktop/src/ai/keeper-settlement.ts", "apps/desktop/src/ai/solo-keeper-contract.ts",
      "apps/desktop/src/ai/solo-keeper-engine.ts", "apps/desktop/src/ai/table-ai-engine.ts",
      "services/module-parser/src/coc_module_parser/keeper_turn_provider.py",
      "services/module-parser/src/coc_module_parser/skills/coc-room-keeper/SKILL.md",
    ]) implementation.update(await readFile(join(root, file)));
    const implementationSha256 = implementation.digest("hex");
    const raw = await readFile(join(fixtures, "local-modules/死去的房客-跑团辅助-待核对.cocmod"));
    const module = modulePackageSchema.parse(JSON.parse(strFromU8(unzipSync(raw)["module.json"]!)));
    const sourceText = await readFile(join(fixtures, ".tmp/keeper-real-20261128/source.txt"), "utf8");
    const count = route === "rescued" ? 119 : 191;
    const log = await readFile(route === "rescued" ? join(fixtures, "qa/keeper-real-module-20261128/runs/57c92b2c-8893-46d4-b012-a0ef18e314a9/events.jsonl") : withdrawal!, "utf8");
    const prefix = roomEventV2Schema.array().parse(log.trim().split(/\r?\n/).slice(0, count).map(line => JSON.parse(line)));
    const inherited = prefix.at(-1)!.sequence;
    expect(inherited).toBe(count);
    const repo = new MemoryRepository();
    const room = { ...miniRoomRecord("host"), id: prefix[0]!.roomId };
    await repo.saveRoom(room);
    for (const event of prefix) await repo.saveAuthorityEventV2(event);
    const host = new RoomSessionV2({ room, repository: repo, displayName: "调查员", transport: {
      start: async () => undefined, stop: () => undefined, sendToHost: () => false, sendToPeer: () => false,
    } });
    const out = join(root, ".tmp/keeper-earned-reward", randomUUID());
    await mkdir(out, { recursive: true });
    const calls: { id: string; through: number; result: SoloKeeperTurnOutput }[] = [];
    await repo.setSetting(`tableAi.v1.${room.id}.${module.moduleId}.${module.revision}`,
      JSON.stringify({ version: 1, paused: false, watermark: inherited, turns: [], completed: false }));
    const model = "gpt-6.2-sol";
    const engine = new TableAiEngine({ host, repository: repo, module, sourceText, provider: "codex", model,
      runKeeper: async (request, signal) => {
        const result = await draftSoloKeeperTurn(request, signal, { native: false, runWeb: bridge });
        calls.push({ id: request.requestId, through: request.context.world.lastSequence, result });
        return result;
      } });
    try {
      await host.start();
      expect(await repo.listAuthorityEventsV2(room.id)).toEqual(prefix);
      const before = host.authorityWorld.latestCharacters.get("character-reporter")!.derived.sanity;
      await engine.start();
      for (let i = 0; i < 3 && engine.snapshot.status !== "completed"; i++) {
        await engine.continue();
        const until = Date.now() + 240_000;
        while (engine.snapshot.pendingCount && engine.snapshot.status !== "error" && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        expect(engine.snapshot.error).toBeUndefined();
        expect(engine.snapshot.pendingCount).toBe(0);
      }
      const fresh = (await repo.listAuthorityEventsV2(room.id)).slice(inherited);
      const rolls = fresh.filter(e => e.type === "dice.result" && e.payload.result.expression.toLowerCase() === "1d6");
      const endings = fresh.filter(e => e.type === "table.action" && e.payload.action.kind === "story.ending");
      expect(endings).toHaveLength(1);
      expect(engine.snapshot.status).toBe("completed");
      if (route === "withdrawal") {
        expect(rolls).toHaveLength(0);
        expect(fresh.filter(e => e.type === "character.updated" || e.type === "check.requested")).toHaveLength(0);
        expect(host.authorityWorld.latestCharacters.get("character-reporter")!.derived.sanity).toBe(before);
        return;
      }
      expect(rolls).toHaveLength(1);
      const roll = rolls[0]!;
      if (roll.type !== "dice.result") throw Error("未产生真实骰子");
      const updated = fresh.filter(e => e.type === "character.updated" && e.payload.character.id === "character-reporter"
        && e.payload.character.derived.sanity === before + roll.payload.result.total);
      expect(updated).toHaveLength(1);
      expect(roll.sequence).toBeLessThan(updated[0]!.sequence);
      expect(updated[0]!.sequence).toBeLessThan(endings[0]!.sequence);
    } finally {
      const events = await repo.listAuthorityEventsV2(room.id);
      await writeFile(join(out, "result.json"), JSON.stringify({ model, route, inherited, implementationSha256, calls, snapshot: engine.snapshot,
        events: events.slice(inherited) }, null, 2));
      const seat = host.localSeat;
      await writeFile(join(out, "调查员回放.html"), exportEventsV2ToHtml(host.projectForSeat(seat.seatId).views, {
        roomId: room.id, roomName: room.name, seatId: seat.seatId, seatName: seat.displayName,
        title: route === "rescued" ? "《死去的房客》警方抵达后的结局" : "《死去的房客》提前交接离场",
      }));
      engine.dispose(); host.stop();
    }
  }, 780_000);
});
