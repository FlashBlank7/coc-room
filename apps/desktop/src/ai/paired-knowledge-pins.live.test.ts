import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { deriveRoomWorldStateFromViewsV2, projectRoomViewsForSeatV2, roomEventV2Schema, type RoomEventV2 } from "@coc-room/protocol";
import { createLiveRoomWebBridge } from "../test/live-room-web-bridge";
import { buildTableInvestigatorContext, draftTableInvestigatorAction, type TableAgentIdentity } from "./table-investigator-provider";

/** Replay event-time witnesses, including on card publication. This opt-in
 * audit uses ordinary archive projection, production pin construction, and the
 * local model route. Synthetic movement and player branches are kept separate
 * from the factual archive. It does not advance or mutate the original room. */
it.skipIf(process.env.COC_KNOWLEDGE_PINS_LIVE !== "1")("checks the paired cuts with the product's serialized pin and real investigator model", async () => {
  const root = resolve(import.meta.dirname, "../../../..");
  const archive = join(root, ".tmp/coop-field/live-20261128-three");
  const privateDir = join(root, ".tmp/ai-knowledge-study/product-pins");
  await mkdir(privateDir, { recursive: true });
  const output = join(root, "qa/ai-knowledge-20261128");
  const events = (await readFile(join(archive, "authority-events.jsonl"), "utf8")).trim().split(/\r?\n/).map(line => roomEventV2Schema.parse(JSON.parse(line)));
  function at(seq: number) { return events[seq - 1]!; }
  function textAt(seq: number) {
    const event = at(seq);
    if (event.type !== "chat.message") throw new Error("expected chat");
    return event.payload.message;
  }
  const publicRoom = { kind: "room" as const };
  const keeper = at(60).sender;
  const names = ["林默", "陈雨"] as const;
  const places = ["走廊", "原房"] as const;
  const stages = ["分头", "会合未转述", "只转述一部分"] as const;
  const bridge = await createLiveRoomWebBridge("http://127.0.0.1:19854");
  const rawFiles = await readdir(join(archive, "raw"));
  const sources = await Promise.all([28, 29].map(async (call) => {
    const path = rawFiles.find(f => f.endsWith("-" + call + "-request.json"))!;
    const { agentIdentity } = JSON.parse(await readFile(join(archive, "raw", path), "utf8"));
    return agentIdentity as TableAgentIdentity;
  }));
  const matchedPath = join(root, ".tmp/ai-knowledge-study/paired-replays");
  const summaries: { requestId: string }[] = [];
  for (const stage of stages) {
    for (const [index, name] of names.entries()) {
      const identity = sources[index]!;
      const seat = at(index === 0 ? 63 : 64).sender;
      const original = JSON.parse(await readFile(join(matchedPath, "1-" + stage + "-" + name + "-所见.json"), "utf8"));
      const earlierWire = JSON.parse(await readFile(join(matchedPath, original.requestId + ".wire.json"), "utf8"));
      const oldPin = JSON.parse(earlierWire.pins[0].content);
      const sequence: RoomEventV2[] = [];
      function push(event: unknown) {
        sequence.push(roomEventV2Schema.parse({ ...(event as object), sequence: sequence.length + 1 }));
      }
      function fresh(base: RoomEventV2, change: object) {
        push({ ...base, eventId: crypto.randomUUID(), causedByCommandId: undefined, ...change });
      }
      function move(location: string, tableSeatIds: string[]) {
        fresh(at(62), { sender: keeper, type: "table.action", audience: publicRoom,
          payload: { action: { kind: "story.viewpoint", location, tableSeatIds } } });
      }
      for (const event of events.slice(0, 58)) push(event);
      const human = "human:seat-host";
      move("邻居房", [human]);
      sources.forEach((source, i) => move(places[i]!, [source.tableSeatId]));
      for (const event of events.slice(58, 62)) {
        // #59/62 introduce the neighbour and her closing door, #60/61 the
        // actual speech and card. Only the room's witness sees them.
        push({ ...event, perceivedAt: "邻居房" });
      }
      if (stage !== "分头" || index === 1) push(at(63));
      if (stage !== "分头") {
        push(at(64));
        const twoReplies = textAt(65).split("\n\n");
        places.forEach((place, i) => fresh(at(65), { perceivedAt: place, payload: { message: twoReplies[i], format: "plain" } }));
        move("门边", [human, ...sources.map(s => s.tableSeatId)]);
        const lastTwo = oldPin.messages.slice(-2) as {text: string}[];
        fresh(at(65), { perceivedAt: "门边", payload: { message: lastTwo[0]!.text, format: "plain" } });
        fresh(at(66), { payload: { message: lastTwo[1]!.text, format: "plain" } });
      }
      const archiveViews = sequence.map(event => ({ view: "full" as const, event }));
      const projected = projectRoomViewsForSeatV2(archiveViews, { seatId: seat.seatId, role: "player", gameRole: "investigator" });
      const world = deriveRoomWorldStateFromViewsV2(projected);
      const character = world.latestCharacters.get(world.tableSeats.get(identity.tableSeatId)!.characterId!)!;
      const pin = buildTableInvestigatorContext(world, projected.flatMap(view => view.view === "full" ? [view.event] : []), seat, character, identity);
      expect(pin.actor.name).toBe(name);
      expect(pin.location).toBe(stage === "分头" ? places[index] : "门边");
      const content = JSON.stringify(pin);
      expect(content).not.toMatch(/十点的唱声|可唱的不是英语|过去两天，她没听到类似打斗|声音就突然停了/);
      expect(content.includes("其余留给她自己")).toBe(stage === "只转述一部分");
      if (stage !== "分头") {
        expect(pin.messages.some(m => m.text.includes("上回是哪一天，我记不准"))).toBe(index === 0);
        expect(pin.messages.some(m => m.text.includes("眼下还无法确认"))).toBe(index === 1);
      }
      const tag = stage + "-" + name;
      const path = join(privateDir, tag + ".json");
      // Do not resubmit successful native calls if another phase needs repair.
      let prior;
      try { prior = JSON.parse(await readFile(path, "utf8")); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const signature = createHash("sha256").update(content).digest("hex");
      if (prior?.success) {
        expect(prior.pinSha256).toBe(signature);
        summaries.push(prior);
        continue;
      }
      const requestId = crypto.randomUUID();
      const started = Date.now();
      let exactWire = false;
      const reply = await draftTableInvestigatorAction({ requestId, provider: "codex", model: "gpt-6.2-sol", context: pin }, new AbortController().signal,
        { native: false, runWeb: async (route, payload, signal) => {
          const wire = payload as {pins: {content: string}[]};
          exactWire = wire.pins[0]?.content === content;
          expect(exactWire).toBe(true);
          await writeFile(join(privateDir, requestId + ".wire.json"), JSON.stringify(payload, null, 2));
          return bridge(route, payload, signal);
        } });
      const row = { stage, name, requestId, pinSha256: signature, exactWire, success: true, reply, wallSeconds: (Date.now() - started) / 1000,
        serializedIdenticalToHandScoped: content === earlierWire.pins[0].content,
        oldMessageCount: oldPin.messages.length, productMessageCount: pin.messages.length,
        location: pin.location, oldKnownFactCount: oldPin.knownFacts.length, productKnownFactCount: pin.knownFacts.length,
        neighborSpeechVisible: pin.messages.some(m => m.text === textAt(60)), neighborCardVisible: pin.knownArtifacts.some(a => a.title === "前晚十点的唱声"),
        neighborFactVisible: pin.knownFacts.includes("前晚十点的唱声"), partialReportVisible: content.includes("其余留给她自己") };
      await writeFile(path, JSON.stringify(row, null, 2));
      summaries.push(row);
    }
  }
  const receipts = (await readFile(join(root, ".tmp/coop-field/metrics/npc-calls.jsonl"), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const joined = summaries.map(row => {
    const matches = receipts.filter(receipt => receipt.request_id === row.requestId);
    expect(matches).toHaveLength(1);
    expect(matches[0].status).toBe("ok");
    return { ...row, native: matches[0] };
  });
  expect(new Set(joined.map(row => row.native.native_thread_id)).size).toBe(6);
  await writeFile(join(output, "production-pin-checkpoints.json"), JSON.stringify(joined, null, 2) + "\n");
}, 420_000);
