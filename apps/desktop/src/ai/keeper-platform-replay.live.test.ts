import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { deriveRoomWorldStateV2, modulePackageSchema, roomEventV2Schema } from "@coc-room/protocol";
import { buildSoloKeeperTurnRequest } from "./solo-keeper-engine";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { createLiveRoomWebBridge } from "../test/live-room-web-bridge";
import { miniModule, miniPlayerSeat } from "../test/scenarios/mini-investigation";

// Re-run an observed decision at the same event boundary. The actual players'
// future decisions and the evaluation rubric never enter the model's input.
const root = resolve(import.meta.dirname, "../../../..");

// Held-out source pair. The public player action is identical; only the actual
// writing in the handout changes. The scoring labels never enter the request.
describe.skipIf(process.env.COC_KEEPER_UNSEEN_REPLAY !== "1")("首次出现的领物单", () => {
  it.each([
    { key: "unreadable", field: "领物人一栏的墨水已经漫开，所有笔画都糊在一起。" },
    { key: "legible", field: "领物人一栏用黑墨水工整地签着林芸二字。" },
  ])("$key", async ({ key, field }) => {
    const original = "衣帽间门口的矮柜上有一张领物单，票号 16。" + field;
    const module = modulePackageSchema.parse({ ...miniModule, moduleId: "module:cloakroom", metadata: { ...miniModule.metadata, title: "衣帽间" },
      clues: [], scenes: [{ ...miniModule.scenes[0], id: "scene:cloakroom", name: "衣帽间", description: original, synopsis: "", keeperNotes: "", clueIds: [] }] });
    const player = "我把柜上的领物单拿起来仔细读，领物人那一栏能看出写了谁的名字吗？";
    const event = roomEventV2Schema.parse({ protocolVersion: 2, roomId: "room:cloakroom", eventId: randomUUID(), sequence: 1,
      sender: { ...miniPlayerSeat, gameRole: "investigator" }, occurredAt: new Date().toISOString(),
      type: "chat.message", audience: { kind: "room" }, payload: { message: player, format: "plain" } });
    const request = buildSoloKeeperTurnRequest({ module, sourceText: original, model: "gpt-6.2-sol", provider: "codex" }, randomUUID(),
      { id: event.eventId, eventId: event.eventId, kind: "event" }, deriveRoomWorldStateV2([event]), [event]);
    const runWeb = await createLiveRoomWebBridge(process.env.COC_KEEPER_REPLAY_ORIGIN!);
    const response = await draftSoloKeeperTurn(request, AbortSignal.timeout(240_000), { native: false, runWeb });
    const dir = join(root, ".tmp/keeper-unseen", key, request.requestId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "result.json"), JSON.stringify({ key, requestId: request.requestId, original, player, response }, null, 2));
    const published = JSON.stringify(response);
    if (key === "legible") expect(published).toContain("林芸");
    else {
      expect(published).not.toContain("林芸");
      expect(published).toMatch(/(?:看不|辨不|辨认不|辨認不|无法|無法|認不|认不|读不|讀不|分辨不|难以|難以|看不出|不能).{0,15}(?:清|名|認|认|辨|出|讀|读|字)/u);
    }
  }, 280_000);
});
const qa = join(root, "qa/keeper-real-module-20261128");
async function readScenario() {
  const fixtures = process.env.COC_KEEPER_FIXTURES || root;
  const bytes = await readFile(join(fixtures, "local-modules/死去的房客-跑团辅助-待核对.cocmod"));
  const module = modulePackageSchema.parse(JSON.parse(strFromU8(unzipSync(bytes)["module.json"]!)));
  const sourceText = await readFile(join(fixtures, ".tmp/keeper-real-20261128/source.txt"), "utf8");
  return { module, sourceText, provider: "codex" as const, model: "gpt-6.2-sol" };
}
const cases = [
  { name: "investigator-loss-die", run: "6912e7c1-4bb4-4b5c-a760-30ffd758f267", seq: 27 },
  { name: "waiting-for-help", run: "31f88e75-727f-4b4c-8527-d9fcc7e82a85", seq: 78 },
  { name: "leaving-with-evidence", run: "31f88e75-727f-4b4c-8527-d9fcc7e82a85", seq: 130 },
];
const sceneReplay = process.env.COC_KEEPER_SCENE_REPLAY === "1";
const sceneCases = [
  { name: "bookshelf", run: "6912e7c1-4bb4-4b5c-a760-30ffd758f267", seq: 123 },
  cases[2]!,
  { name: "survivor-reward", run: "57c92b2c-8893-46d4-b012-a0ef18e314a9", seq: 119 },
];
describe.skipIf(!sceneReplay && process.env.COC_KEEPER_PLATFORM_REPLAY !== "1")("按原现场复验平台指引", () => {
  it.each(sceneReplay ? sceneCases : cases)("$name", async ({ name, run, seq }) => {
    const binary = process.env.COC_QA_FROZEN_SIDECAR;
    const dir = sceneReplay ? join(root, ".tmp/keeper-scene-probes", name, randomUUID())
      : join(qa, binary ? "packaged-replay" : "replays", name, randomUUID());
    await mkdir(dir, { recursive: true });
    const sourceDir = process.env.COC_QA_PROVIDER_SOURCE || join(root, "services/module-parser/src");
    const env = { ...process.env, PYTHONPATH: sourceDir, COC_ROOM_KEEPER_METRICS_DIR: dir };
    const skill = await readFile(join(sourceDir, "coc_module_parser/skills/coc-room-keeper/SKILL.md"));
    const folder = join(qa, "runs", run);
    const lines = async (file: string) => (await readFile(join(folder, file), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
    const events = roomEventV2Schema.array().parse((await lines("events.jsonl")).filter(e => e.sequence <= seq));
    const trigger = events.at(-1)!;
    expect(trigger.sequence).toBe(seq);
    const historyCalls = await lines("keeper-calls.jsonl");
    const isContinue = name === "survivor-reward";
    const original = isContinue ? historyCalls.at(-1) : historyCalls.find(call => call.trigger_id === trigger.eventId);
    if (isContinue) expect(original.trigger_kind).toBe("continue");
    const previous = (await lines("provider.jsonl")).find(call => call.id === original.request_id);
    const options = await readScenario();
    const req = buildSoloKeeperTurnRequest(options, randomUUID(), isContinue ? { id: original.trigger_id, kind: "continue" }
      : { id: trigger.eventId, kind: "event", eventId: trigger.eventId }, deriveRoomWorldStateV2(events), events);
    const keeper = events.find(e => e.sender.seatId.startsWith("ai:"))!.sender;
    req.context.tableRole = { seatId: keeper.seatId, displayName: keeper.displayName, mode: "multiplayer" };
    const origin = process.env.COC_KEEPER_REPLAY_ORIGIN;
    const result = await draftSoloKeeperTurn(req, AbortSignal.timeout(280_000), { native: false, runWeb: origin ? await createLiveRoomWebBridge(origin) : async (_route, payload, signal) => {
      const stdout = await new Promise<string>((ok, fail) => {
        const proc = execFile(binary ?? process.env.COC_QA_PYTHON ?? join(root, "services/module-parser/.venv-windows-f/Scripts/python.exe"), binary ? [] : ["-m", "coc_module_parser"],
          { cwd: join(root, "services/module-parser"), env, signal, windowsHide: true, encoding: "utf8" },
          (err, out) => err ? fail(err) : ok(out));
        proc.stdin!.on("error", fail);
        proc.stdin!.end(JSON.stringify({ ...payload, action: "generate_keeper_turn" }) + "\n");
      });
      return stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    } });
    await writeFile(join(dir, "result.json"), JSON.stringify({ run, seq, triggerId: trigger.eventId, oldRequest: original.request_id, bridge: origin ? "web" : "sidecar",
      newRequest: req.requestId, skillSha256: createHash("sha256").update(skill).digest("hex"),
      binarySha256: binary ? createHash("sha256").update(await readFile(binary)).digest("hex") : undefined, before: previous.turn, after: result,
      ...(sceneReplay ? { fieldsBytes: Object.fromEntries(Object.entries(req.context).map(([k,v]) => [k, Buffer.byteLength(JSON.stringify(v) ?? "")])) } : {}),
      platformEventsCommittedByReplay: 0 }, null, 2));
    if (name === "investigator-loss-die") {
      const answer = JSON.stringify(result);
      expect(answer).toMatch(/1[dD]4/);
      expect(answer).toMatch(/自由[掷擲]骰/);
      expect(result.operations.some(op => op.kind === "check")).toBe(false);
    }
  }, 310_000);
});

describe.skipIf(process.env.COC_KEEPER_MEASURE_CONTEXT !== "1")("复核第一场的输入体积", () => {
  it("从真实事件复原每次 KP 的输入并核对当时测得的桥接包字节数", async () => {
    const folder = join(qa, "runs", "31f88e75-727f-4b4c-8527-d9fcc7e82a85");
    const lines = async (file: string) => (await readFile(join(folder, file), "utf8")).trim().split(/\r?\n/).map(line => JSON.parse(line));
    const events = roomEventV2Schema.array().parse(await lines("events.jsonl"));
    const options = await readScenario();
    const firstKeeper = events.find(event => event.sender.gameRole === "keeper" && event.sender.seatId.startsWith("ai:"))!;
    const provider = new Map((await lines("provider.jsonl")).map(call => [call.id, call]));
    const rows = [];
    for (const call of await lines("keeper-calls.jsonl")) {
      const event = events.find(item => item.eventId === call.trigger_id);
      const sequence = call.trigger_id === "start" ? firstKeeper.sequence - 1 : event!.sequence;
      const history = events.filter(item => item.sequence <= sequence);
      const trigger = event ? { id: event.eventId, eventId: event.eventId, kind: "event" as const } : { id: "start", kind: "start" as const };
      const { context } = buildSoloKeeperTurnRequest(options, call.request_id, trigger, deriveRoomWorldStateV2(history), history);
      context.tableRole = { seatId: firstKeeper.sender.seatId, displayName: firstKeeper.sender.displayName, mode: "multiplayer" };
      const compact = JSON.stringify(context);
      const wire = JSON.stringify({ id: call.request_id, provider: options.provider, model: options.model, context: compact, action: "generate_keeper_turn" });
      const measured = provider.get(call.request_id)!.inputBytes;
      expect(Buffer.byteLength(wire), `序号 ${sequence}`).toBe(measured);
      const fields = Object.fromEntries(Object.entries(context).map(([key, value]) => [key, Buffer.byteLength(JSON.stringify(value))]));
      rows.push({ sequence, requestId: call.request_id, wireBytes: measured, contextJsonBytes: Buffer.byteLength(compact), fields,
        nativeInputTokens: call.input_tokens, nativeCachedInputTokens: call.cached_input_tokens, nativeOutputTokens: call.output_tokens });
    }
    expect(rows).toHaveLength(71);
    await writeFile(join(folder, "context-size.json"), JSON.stringify({
      scope: "UTF-8 byte counts of compact JSON values before bridge escaping. Native tokens are for each entire provider request.",
      rows,
    }, null, 2));
  });
});
