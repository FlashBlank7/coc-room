// Opt-in integration: real local provider, no browser automation or user-library writes.
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { modulePackageSchema } from "@coc-room/protocol";
import { prepareKeeperGuide } from "../../ai/keeper-workflow";

vi.mock("../../ai/web-development-ai-bridge", () => ({
  runWebDevelopmentAiTask: async (route: string, request: Record<string, unknown>, signal: AbortSignal) => {
    const stage = JSON.parse(String(request.digest)).workflowStage;
    const started = Date.now();
    const dir = process.env.COC_WORKFLOW_LIVE_DIR!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, `${started}-${stage}-input.json`), String(request.digest), "utf8");
    console.info(`workflow ${stage}: started`);
    let output: string;
    if (process.env.COC_WORKFLOW_SIDECAR_PYTHON) {
      // Exercise the very same fixed sidecar operation, independently of the dev server's single-user lock.
      if (route !== "keeper-guide") throw new Error("Unsupported quality harness route");
      output = await new Promise<string>((resolveOutput, reject) => {
        const child = spawn(process.env.COC_WORKFLOW_SIDECAR_PYTHON!, process.env.COC_WORKFLOW_SIDECAR_ENTRY ? [process.env.COC_WORKFLOW_SIDECAR_ENTRY] : ["-m", "coc_module_parser"], {
          cwd: resolve(process.cwd(), "../../services/module-parser"), windowsHide: true, signal,
          env: { ...process.env, PYTHONIOENCODING: "utf-8" },
        });
        let stdout = "";
        child.stdout.setEncoding("utf8").on("data", (part: string) => { stdout += part; });
        child.stderr.resume();
        child.on("error", reject);
        child.on("close", (code) => code === 0 ? resolveOutput(stdout) : reject(new Error(`Sidecar exited ${code}`)));
        child.stdin.end(JSON.stringify({ ...request, action: "generate_keeper_guide" }) + "\n");
      });
    } else {
      const base = process.env.COC_WORKFLOW_LIVE_URL!;
      const html = await (await fetch(base)).text();
      const token = /name="coc-room-local-ai-token" content="([A-Za-z0-9_-]+)"/.exec(html)?.[1];
      if (!token) throw new Error("Missing local bridge token");
      const response = await fetch(`${base}/__coc_room_local_ai/v1/${route}`, { method: "POST", signal,
        headers: { "content-type": "application/json", "x-coc-room-local-ai": token, origin: base }, body: JSON.stringify(request) });
      if (!response.ok) throw new Error(`Bridge HTTP ${response.status}`);
      output = await response.text();
    }
    const messages = output.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    console.info(`workflow ${stage}: ${Math.round((Date.now() - started) / 1000)}s`);
    writeFileSync(resolve(dir, `workflow-live-${stage}-${started}.json`), JSON.stringify(messages, null, 2), "utf8");
    appendFileSync(resolve(dir, "timings.jsonl"), JSON.stringify({ stage, started, seconds: (Date.now() - started) / 1000, messages: messages.map((message) => message.type) }) + "\n", "utf8");
    return messages;
  },
}));

it.skipIf(!process.env.COC_WORKFLOW_LIVE_URL && !process.env.COC_WORKFLOW_SIDECAR_PYTHON)("runs the default reference workflow and optionally proves checkpoint recovery", async () => {
  const dir = process.env.COC_WORKFLOW_LIVE_DIR!;
  mkdirSync(dir, { recursive: true });
  const input = process.env.COC_WORKFLOW_LIVE_INPUT;
  if (!input) throw new Error("COC_WORKFLOW_LIVE_INPUT must identify the full scenario digest");
  const { title: _title, sourceCoverage: _coverage, sources, preparationScope: _scope, preparationCastIds: _cast, ...raw } = JSON.parse(readFileSync(input, "utf8"));
  const modulePackage = modulePackageSchema.parse({ ...raw, keeperGuide: undefined, extensions: raw.extensions ?? {} });
  const parseCheckpoint = ({ sources: _sources, ...value }: Record<string, unknown>) => modulePackageSchema.parse(value);
  const saved = process.env.COC_WORKFLOW_RESUME ? parseCheckpoint(JSON.parse(readFileSync(resolve(dir, "workflow-live-checkpoint.cocmod.json"), "utf8"))) : modulePackage;
  const semanticReview = process.env.COC_WORKFLOW_SEMANTIC_REVIEW === "1";
  const recovery = process.env.COC_WORKFLOW_VERIFY_RECOVERY === "1";
  if (recovery && semanticReview) throw new Error("Recovery acceptance exercises the default reference path only");
  const model = process.env.COC_WORKFLOW_MODEL ?? "";
  const checkpointPath = resolve(dir, "workflow-live-checkpoint.cocmod.json");
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const base = ({ keeperGuide: _guide, ...value }: typeof modulePackage) => value;
  const sourceHash = hash(sources);
  const checkpoints: unknown[] = process.env.COC_WORKFLOW_RESUME ? JSON.parse(readFileSync(resolve(dir, "checkpoints.json"), "utf8")) : [];
  const checkpoint = (guide: NonNullable<typeof modulePackage.keeperGuide>) => {
    // Keep the source alongside the package: recovery must not depend on a shortened prompt.
    writeFileSync(checkpointPath, JSON.stringify({ ...modulePackage, keeperGuide: guide, sources }, null, 2), "utf8");
    checkpoints.push({ stage: guide.workflow?.stage, scenes: guide.preparation?.scenes.map((scene) => scene.sceneId) ?? [], pending: Boolean(guide.workflow?.pending) });
    writeFileSync(resolve(dir, "checkpoints.json"), JSON.stringify(checkpoints, null, 2), "utf8");
  };
  const options = { sourceText: sources[0].text, provider: "codex" as const, model,
    ...(semanticReview ? { semanticReview: true } : {}), onPartial: checkpoint };
  let result;
  let resumedCallOffset = 0;
  let firstScene: unknown;
  if (recovery) {
    expect(modulePackage.scenes).toHaveLength(2);
    const abort = new AbortController();
    const stopped = new Error("controlled stop after first merged scene");
    await expect(prepareKeeperGuide({ ...options, modulePackage: saved, signal: abort.signal, onPartial: (guide) => {
      checkpoint(guide);
      if (guide.preparation?.scenes.length === 1 && !guide.workflow?.pending) abort.abort(stopped);
    } })).rejects.toThrow(stopped.message);
    const disk = JSON.parse(readFileSync(checkpointPath, "utf8"));
    expect(hash(disk.sources)).toBe(sourceHash);
    const restored = parseCheckpoint(disk);
    expect(base(restored)).toEqual(base(modulePackage));
    expect(restored.keeperGuide?.workflow?.pending).toBeUndefined();
    expect(restored.keeperGuide?.preparation?.scenes).toHaveLength(1);
    firstScene = structuredClone(restored.keeperGuide!.preparation!.scenes[0]);
    writeFileSync(resolve(dir, "cancelled-checkpoint.cocmod.json"), JSON.stringify(disk, null, 2), "utf8");
    resumedCallOffset = readFileSync(resolve(dir, "timings.jsonl"), "utf8").trim().split("\n").length;
    result = await prepareKeeperGuide({ ...options, modulePackage: restored, signal: new AbortController().signal });
    expect(result.preparation?.scenes[0]).toEqual(firstScene);
  } else {
    result = await prepareKeeperGuide({ ...options, modulePackage: saved, signal: new AbortController().signal });
  }
  expect(result.workflow?.evidence?.facts.length).toBeGreaterThan(0);
  expect(result.workflow?.plan?.scenes).toHaveLength(modulePackage.scenes.length);
  if (semanticReview) expect(result.workflow?.audit).toBeDefined();
  else {
    expect(result.workflow?.audit).toBeUndefined();
    expect(result.workflow?.reviews).toEqual([]);
    expect(result.workflow?.finalRepair).toBeUndefined();
  }
  expect(["complete", "needs-review"]).toContain(result.workflow?.stage);
  expect(result.workflow?.pending).toBeUndefined();
  expect(result.preparation?.scenes).toHaveLength(modulePackage.scenes.length);
  const final = { ...modulePackage, keeperGuide: result, sources };
  expect(base(parseCheckpoint(final))).toEqual(base(modulePackage));
  expect(hash(final.sources)).toBe(sourceHash);
  const calls = readFileSync(resolve(dir, "timings.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  if (!semanticReview) expect(calls.every((call) => ["extract", "plan", "draft"].includes(call.stage))).toBe(true);
  if (recovery) {
    expect(calls.filter((call) => call.stage === "extract")).toHaveLength(1);
    expect(calls.filter((call) => call.stage === "plan")).toHaveLength(1);
    expect(calls.slice(resumedCallOffset).every((call) => call.stage === "draft")).toBe(true);
    for (const call of calls.slice(resumedCallOffset)) {
      const request = JSON.parse(readFileSync(resolve(dir, `${call.started}-${call.stage}-input.json`), "utf8"));
      expect(request.preparationScope).toBe("scene-batch");
      expect(request.scenes.map((scene: { id: string }) => scene.id)).toEqual([modulePackage.scenes[1]!.id]);
    }
  }
  writeFileSync(resolve(dir, "result.cocmod.json"), JSON.stringify(parseCheckpoint(final), null, 2), "utf8");
  writeFileSync(resolve(dir, "result.sources.json"), JSON.stringify(sources, null, 2), "utf8");
  writeFileSync(resolve(dir, "acceptance.json"), JSON.stringify({ provider: "codex", model, semanticReview, recovery,
    sceneIds: modulePackage.scenes.map((scene) => scene.id), sourceHash, baseHash: hash(base(modulePackage)),
    basePreserved: true, firstScenePreserved: recovery, resumedCallOffset, calls, usage: null, serverServiceTier: null,
    boundary: "Two-scene workflow/recovery evidence only; not full-scenario content, browser, or human acceptance." }, null, 2), "utf8");
  // Completing requests is deliberately separate from the content acceptance report.
}, 14_400_000);
