import { existsSync, readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { coc7CharacterSchema } from "@coc-room/protocol";
import { MemoryRepository } from "../src/data/repository";
import { parseCocmodPackage } from "../src/lib/cocmod-package";
import { libraryCardForTable } from "../src/lib/table-seating";
import { RoomSessionV2 } from "../src/network/RoomSessionV2";
import { miniRoomRecord } from "../src/test/scenarios/mini-investigation";
import { TableAiEngine } from "../src/ai/table-ai-engine";
import { draftSoloKeeperTurn } from "../src/ai/solo-keeper-provider";
import { buildTableInvestigatorContext, draftTableInvestigatorTurn } from "../src/ai/table-investigator-provider";
import { validateKeeperTurnRequest, validateNpcReplyRequest } from "./local-ai-bridge";

// The full playtest archive and personal library are local QA assets.
const fixtures = new URL("../../../qa/haunting-ai-playtest-20261201/", import.meta.url);
const archive = new URL("the-haunting-v2.cocmod", fixtures);
const library = new URL("characters.json", fixtures);

it.skipIf(!existsSync(archive) || !existsSync(library))(
  "admits The Haunting opening, regular turn, weapon check and teammate pin using the live smoke cards",
  async () => {
    const { module, sourceText } = await parseCocmodPackage(readFileSync(archive));
    expect(module.metadata.title).toBe("The Haunting");
    const { characters } = JSON.parse(readFileSync(library, "utf8"));
    const repository = new MemoryRepository();
    const host = new RoomSessionV2({ room: miniRoomRecord("host"), repository, displayName: "Lucy",
      transport: { start: async () => {}, stop() {}, sendToHost: () => false, sendToPeer: () => false } });
    const audience = { kind: "room" };
    const player = (id) => characters.find(entry => entry.character.id === id);
    async function seatCard(entry, tableSeat) {
      const original = coc7CharacterSchema.parse(entry.character);
      const record = { character: original, characterId: original.id, revision: 1, privateNotes: entry.privateNotes,
        createdAt: original.updatedAt, updatedAt: original.updatedAt };
      const character = libraryCardForTable(record, tableSeat, host.authorityWorld);
      await host.submitConfirmed({ type: "table.seat.character.assigned", audience,
        payload: { tableSeatId: tableSeat.tableSeatId, character } });
      return character;
    }
    const result = (id, data) => [{ protocol_version: "1.0", request_id: id, type: "result", result: data }];
    let engine;
    try {
      await host.start();
      await host.initializeSharedTable();
      const kp = await host.createEmptyTableSeat("AI KP");
      await host.assignAiSeat(kp, "keeper", "AI KP");
      await host.selectGameRole("investigator");
      const human = [...host.authorityWorld.tableSeats.values()].find(seat => seat.occupantKind === "human");
      const lucy = await seatCard(player("haunting-lucy"), human);
      await host.submitConfirmed({ type: "module.switched", audience,
        payload: { moduleId: module.moduleId, revision: module.revision, title: module.metadata.title } });

      const received = [];
      engine = new TableAiEngine({ host, repository, module, sourceText, provider: "codex", model: "gpt-6.2-sol",
        runKeeper: (request, signal) => draftSoloKeeperTurn(request, signal, { native: false,
          runWeb: async (route, payload) => {
            expect(route).toBe("keeper-turn");
            const admitted = validateKeeperTurnRequest(payload);
            expect(admitted.context).toBe(payload.context);
            const context = JSON.parse(admitted.context);
            received.push(context);
            const scene = context.world.openingSceneCandidates?.[0];
            const turn = scene ? { narration: "", operations: [
              { kind: "showScene", sceneId: scene.id, title: scene.name, text: "Lucy arrives." },
            ] } : { narration: "Lucy looks around.", operations: [] };
            return result(payload.id, { turn });
          } }),
      });
      const waitForTurn = async count => vi.waitFor(() => {
        expect(engine.snapshot.error).toBeUndefined();
        expect(received).toHaveLength(count);
        expect(engine.snapshot.pendingCount).toBe(0);
      }, { timeout: 5_000 });
      await engine.start();
      await waitForTurn(1);
      const [opening] = received;
      expect(opening.trigger.kind).toBe("start");
      expect(opening.tableRole.tableSeatId).toBe(kp);
      expect(opening.retrieval.hybridContext).toMatchObject({ version: 1, query: { queryText: "" } });
      const keys = opening.module.items.find(item => item.name === "House keys");
      expect(opening.module.scenes.find(scene => scene.name === "Introduction").itemIds).toContain(keys.id);
      const [investigator] = opening.world.investigators;
      expect(investigator.name).toBe(lucy.name);
      const knife = investigator.carriedWeapons.find(weapon => weapon.name === "小刀");
      expect(knife.skillId).toBeTruthy();
      await host.submitConfirmed({ type: "chat.message", audience,
        payload: { format: "plain", message: "我查看门口。" } });
      await engine.observe();
      await waitForTurn(2);
      expect(received[1].retrieval.hybridContext.query.queryText).toContain("我查看门口。");

      const binding = { weaponInstanceId: knife.instanceId, skillId: knife.skillId };
      await host.submitConfirmed({ type: "check.requested", audience, payload: { ...binding,
        requestId: crypto.randomUUID(), characterId: lucy.id, characterName: lucy.name,
        skillName: lucy.skills.find(skill => skill.id === knife.skillId).name, reason: "露西用小刀攻击。" } });
      await engine.observe();
      await waitForTurn(3);
      expect(received[2].world.checkRequests).toContainEqual(expect.objectContaining(binding));
      expect(received[2].retrieval.hybridContext.query.activeSceneId).toBeTruthy();

      const tonySeat = await host.createEmptyTableSeat("Tony");
      await host.assignAiSeat(tonySeat, "investigator", "Tony");
      const entry = player("haunting-tony");
      const actor = host.getAiSeat(tonySeat);
      const tony = await seatCard(entry, host.authorityWorld.tableSeats.get(tonySeat));
      const events = await repository.listAuthorityEventsV2(host.room.id);
      const context = buildTableInvestigatorContext(host.authorityWorld, events, actor, tony, undefined,
        false, undefined, false, { characterId: tony.id, ownerSeatId: actor.seatId, privateNotes: entry.privateNotes });
      const runWeb = vi.fn(async (_route, payload) => result(payload.id, { reply: { spokenText: "我在门口等。" } }));
      await draftTableInvestigatorTurn({ requestId: crypto.randomUUID(), provider: "codex", model: "", context },
        new AbortController().signal, { native: false, runWeb });
      const [[route, wire]] = runWeb.mock.calls;
      expect(route).toBe("npc-reply");
      const forwarded = validateNpcReplyRequest(wire);
      expect(forwarded.pins).toEqual(wire.pins);
      const pin = JSON.parse(forwarded.pins[0].content);
      expect(pin.actor.personality.personalMotive).toBe(entry.privateNotes.trim());
      expect(pin.actor.carriedWeapons).toEqual(context.actor.carriedWeapons);
      expect(pin.actor.carriedWeapons.length).toBeGreaterThan(0);
    } finally {
      engine?.dispose();
      host.stop();
    }
  },
);
