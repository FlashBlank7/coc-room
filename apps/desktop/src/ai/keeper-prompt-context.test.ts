import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createMiniInvestigationWorld, miniModule } from "../test/scenarios/mini-investigation";
import { buildSoloKeeperTurnRequest } from "./solo-keeper-engine";
import type { SoloKeeperTurnRequest } from "./solo-keeper-contract";
import { coalesceKeeperEvidence, compactKeeperPromptContext } from "./keeper-prompt-context";

type Value = Record<string, any>;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function untable(value: Value | Value[]): Value[] {
  const packed = Array.isArray(value) ? value.length === 1 && value[0]?.columns ? value[0] : undefined : value;
  return packed?.columns ? packed.rows.map((row: unknown[]) => Object.fromEntries(packed.columns.flatMap((key: string, i: number) => row[i] === null ? [] : [[key, row[i]]]))) : value as Value[];
}
function unpackChecks(world: Value): Value {
  const result = structuredClone(world);
  const names: Record<string, string> = { request: "checkRequests", authorization: "checkAuthorizations", closure: "checkClosures", outcome: "checkOutcomes" };
  for (const row of result.completedChecks ? untable(result.completedChecks) : []) {
    for (const [prefix, key] of Object.entries(names)) {
      const fields = Object.entries(row).filter(([name]) => name.startsWith(`${prefix}.`));
      if (fields.length) result[key].push({ requestId: row.requestId, ...Object.fromEntries(fields.map(([name, value]) => [name.slice(prefix.length + 1), value])) });
    }
  }
  delete result.completedChecks;
  return result;
}
const sorted = (values: Value[]) => [...values].sort((a, b) => a.requestId.localeCompare(b.requestId));
function assertEvidence(original: Value[], actual: Value[]) {
  for (const before of original) {
    const after = actual.find(value => value.sourceId === before.sourceId && value.page === before.page && value.reason === before.reason && value.start <= before.start && value.end >= before.end);
    expect(after, `source interval ${before.start}-${before.end}`).toBeDefined();
    expect(after!.text.slice(before.start - after!.start, before.end - after!.start)).toBe(before.text);
  }
}

describe("keeper provider prompt projection", () => {
  it("unions exact source overlap without crossing evidence labels, physical pages or conflicting text", () => {
    const base = { sourceId: "source", reason: "global-condition" as const, page: 9 };
    const source = "触发条件：离开门槛时复苏。生还奖励1D6。";
    const first = { ...base, start: 0, end: 15, text: source.slice(0, 15) };
    const second = { ...base, start: 10, end: source.length, text: source.slice(10) };
    const evidence = [first, second];
    const merged = coalesceKeeperEvidence(evidence);
    expect(merged).toEqual([{ ...base, start: 0, end: source.length, text: source }]);
    expect(first.end).toBe(15);
    for (const changed of [{ ...second, page: 10 }, { ...second, reason: "scene-and-query" as const }, { ...second, text: "X".repeat(second.text.length) }]) {
      expect(coalesceKeeperEvidence([first, changed])).toHaveLength(2);
    }
    assertEvidence(evidence, merged);
    expect(coalesceKeeperEvidence(evidence.map(value => ({ ...value, sourceId: null })))).toHaveLength(2);
  });

  it("keeps live and recent checks full while losslessly re-encoding closed state, exact movement speech and dice", () => {
    const request = buildSoloKeeperTurnRequest({ module: miniModule, provider: "codex", model: "" }, "test", { id: "go", kind: "continue" }, createMiniInvestigationWorld(), []);
    const context = request.context;
    context.world.checkRequests = Array.from({ length: 12 }, (_, i) => ({ requestId: `old-${i}`, characterId: "pc", skillName: "SAN", requesterSeatId: "seat", reason: "手动扣理智尚待角色卡确认。" }));
    context.world.checkAuthorizations = (context.world.checkRequests as Value[]).map(value => ({ requestId: value.requestId, target: 60, requiredDifficulty: "regular", resolvedByEventId: `real-dice-${value.requestId}`, resolvedSuccess: true }));
    context.world.checkOutcomes = (context.world.checkRequests as Value[]).slice(0, -1).map(value => ({ requestId: value.requestId, text: "检定已描述，手动扣理智尚待角色卡确认。", audience: { kind: "room" } }));
    context.recentPublicEvents = [{ eventId: "movement-evidence", sequence: 75, occurredAt: "2026-11-28T01:01:00Z", roomId: "room", protocolVersion: 2, causedByCommandId: "command", sender: { seatId: "seat", role: "player", gameRole: "investigator", displayName: "甲", extensions: {} }, audience: { kind: "room" }, type: "chat.message", payload: { format: "plain", message: "我现在去茶室；乙留在原地。" } }, { eventId: "roll", type: "dice.result", payload: { checkRequestId: "old-0", result: { total: 17 } } }] as unknown as typeof context.recentPublicEvents;
    const original = JSON.parse(JSON.stringify(context));
    const wire = compactKeeperPromptContext(context) as Value;
    expect(wire.world.completedChecks.rows.length).toBe(10);
    expect(wire.world.checkRequests.map((value: Value) => value.requestId)).toEqual(["old-0", "old-11"]);
    const restored = unpackChecks(wire.world);
    for (const key of ["checkRequests", "checkAuthorizations", "checkClosures", "checkOutcomes"]) expect(sorted(restored[key])).toEqual(sorted(original.world[key]));
    expect(wire.recentPublicEvents[0]).toMatchObject({ eventId: "movement-evidence", occurredAt: "2026-11-28T01:01:00Z", sender: { seatId: "seat", role: "player", gameRole: "investigator", displayName: "甲" }, payload: original.recentPublicEvents[0].payload });
    expect(wire.recentPublicEvents[1].payload).toEqual(original.recentPublicEvents[1].payload);
    expect(JSON.parse(JSON.stringify(context))).toEqual(original);
    expect(untable(wire.retrieval.catalog)).toEqual(original.retrieval.catalog);
    const withIdentity = structuredClone(context);
    (withIdentity.recentPublicEvents[0]!.sender.extensions as Record<string, unknown>).identity = "keeper-identity";
    expect((compactKeeperPromptContext(withIdentity) as Value).recentPublicEvents[0].sender.extensions).toEqual({ identity: "keeper-identity" });
  });
});

describe.skipIf(!process.env.COC_KEEPER_PROMPT_REPLAY_DIR)("captured actual keeper request pairs", () => {
  it("measures provider bytes at every captured checkpoint and proves all compacted records recover", async () => {
    const directory = process.env.COC_KEEPER_PROMPT_REPLAY_DIR!;
    const measurements = [];
    for (const filename of (await readdir(directory)).filter(name => name.endsWith("-request.json"))) {
      const capture = JSON.parse(await readFile(resolve(directory, filename), "utf8"));
      if (capture.route !== "keeper-turn") continue;
      const context = JSON.parse(capture.payload.context) as SoloKeeperTurnRequest["context"];
      const wire = compactKeeperPromptContext(context) as Value;
      const restored = unpackChecks(wire.world);
      for (const key of ["checkRequests", "checkAuthorizations", "checkClosures", "checkOutcomes"]) expect(sorted(restored[key])).toEqual(sorted((context.world as unknown as Value)[key]));
      expect(untable(wire.retrieval.catalog)).toEqual(context.retrieval!.catalog);
      expect(untable(wire.retrieval.record)).toEqual(context.retrieval!.record);
      assertEvidence(context.retrieval!.evidence, wire.retrieval.evidence);
      expect(restored.facts).toEqual(context.world.facts);
      expect(restored.settlement).toEqual(context.world.settlement);
      const beforeBytes = bytes(context), afterBytes = bytes(wire);
      expect(afterBytes).toBeLessThan(beforeBytes);
      measurements.push({ callIndex: capture.callIndex, round: capture.round, beforeBytes, afterBytes, reductionPercent: Number(((1 - afterBytes / beforeBytes) * 100).toFixed(2)), evidenceBeforeBytes: bytes(context.retrieval!.evidence), evidenceAfterBytes: bytes(wire.retrieval.evidence), recordBeforeBytes: bytes(context.retrieval!.record), recordAfterBytes: bytes(wire.retrieval.record), worldBeforeBytes: bytes(context.world), worldAfterBytes: bytes(wire.world) });
    }
    expect(measurements.length).toBeGreaterThan(0);
    measurements.sort((a, b) => a.callIndex - b.callIndex);
    const beforeBytes = measurements.reduce((sum, row) => sum + row.beforeBytes, 0), afterBytes = measurements.reduce((sum, row) => sum + row.afterBytes, 0);
    const output = resolve(import.meta.dirname, "../../../..", ".tmp/keeper-prompt-compaction-metrics.json");
    const result = { captures: measurements.length, beforeBytes, afterBytes, reductionPercent: Number(((1 - afterBytes / beforeBytes) * 100).toFixed(2)), measurements };
    await mkdir(resolve(output, ".."), { recursive: true });
    await writeFile(output, JSON.stringify(result, null, 2));
    console.info(JSON.stringify({ output, captures: result.captures, beforeBytes, afterBytes, reductionPercent: result.reductionPercent }));
  });
});
