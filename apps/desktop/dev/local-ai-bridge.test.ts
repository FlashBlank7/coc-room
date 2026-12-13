import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  bindHttpDisconnectAbort,
  createBridgeSidecarEnvironment,
  createSidecarProgressTracker,
  FIXED_AI_TIMEOUT_MS,
  hasExactlyOneTerminalMessage,
  keepFixedAiResponseAlive,
  sanitizeSidecarMessage,
  SIDECAR_IDLE_TIMEOUT_MS,
  SIDECAR_TOTAL_TIMEOUT_MS,
  SidecarLifecycle,
  validateBridgeHttpRequest,
  validateCharacterDraftRequest,
  validateKeeperTurnRequest,
  validateNpcReplyRequest,
  validateImageJobRequest,
  validateNpcStatsDraftRequest,
  validateParseRequest,
  validateRenderRequest,
  validateSidecarActivityMessage,
} from "./local-ai-bridge";

const origin = "http://127.0.0.1:1420";
const sessionToken = "a".repeat(43);

it("preserves only scrubbed keeper diagnostics through the host and browser hops", async () => {
  // Load the browser entry through Vitest without putting it in the Node TS project.
  const { runWebDevelopmentAiTask } = await vi.importActual<{
    runWebDevelopmentAiTask(route: "keeper-turn", request: { id: string }, signal: AbortSignal): Promise<unknown[]>;
  }>("../src/ai/web-development-ai-bridge");
  const fallback = "AI 主持回合失败，当前游戏进度已保留";
  const cases: [unknown, string][] = [
    ["keeper turn task validation failed", "keeper turn task validation failed"],
    ["keeper turn generation failed", "keeper turn generation failed"],
    [" AI service unavailable ", "AI service unavailable"],
    ["DeepSeek HTTP 429 rate limit exceeded after 1200ms", "DeepSeek HTTP 429 rate limit exceeded after 1200ms"],
    ["DeepSeek HTTP 429 rate limit exceeded.", "DeepSeek HTTP 429 rate limit exceeded."],
    ["Codex request failed: bearer bridge-test-credential", "Codex request failed"],
    ["keeper turn generation failed: token=bridge-test-credential", "keeper turn generation failed"],
    ["Codex request failed: C:\\private source\\module.txt", "Codex request failed"],
    ["Codex request failed: https://private.invalid/module", "Codex request failed"],
    ["private module narrative", fallback],
    ["keeper turn generation failed\nprivate module narrative", fallback],
    ["keeper turn generation failed\u2028private module narrative", fallback],
    ["x".repeat(501), fallback],
    ["", fallback],
    [undefined, fallback],
    [null, fallback],
  ];
  const fetchMock = vi.fn();
  vi.stubGlobal("document", { querySelector: () => ({ content: sessionToken }) });
  vi.stubGlobal("fetch", fetchMock);
  try {
    for (const [message, expected] of cases) {
      const raw = {
        protocol_version: "1.0", request_id: "keeper", type: "error", message,
        error: { code: "INVALID_KEEPER_TURN_TASK", message, retryable: true,
          details: { private: "bridge-test-credential" } },
      };
      const host = sanitizeSidecarMessage(raw, "generate_keeper_turn");
      const terminal = {
        protocol_version: "1.0", request_id: "keeper", type: "error", message: expected,
        error: { code: "INVALID_KEEPER_TURN_TASK", message: expected, retryable: true },
      };
      expect(host).toEqual(terminal);
      // Exercise browser sanitization independently as well as after the host.
      for (const envelope of [raw, host]) {
        fetchMock.mockResolvedValueOnce(new Response(`${JSON.stringify(envelope)}\n`));
        await expect(runWebDevelopmentAiTask("keeper-turn", { id: "keeper" }, new AbortController().signal))
          .resolves.toEqual([terminal]);
      }
    }
    const topLevel = {
      protocol_version: "1.0", request_id: "keeper", type: "error", message: "keeper turn generation failed",
      error: { code: "INTERNAL_ERROR", message: "private module narrative" },
    };
    const host = sanitizeSidecarMessage(topLevel, "generate_keeper_turn");
    expect(host.message).toBe("keeper turn generation failed");
    fetchMock.mockResolvedValueOnce(new Response(`${JSON.stringify(topLevel)}\n`));
    await expect(runWebDevelopmentAiTask("keeper-turn", { id: "keeper" }, new AbortController().signal))
      .resolves.toEqual([host]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("validates composed previous outputs, required fields, and nested bounds from the shared contract", () => {
  const base = { module: {}, world: {}, recentPublicEvents: [], trigger: {} };
  const operation = { kind: "observe", location: "hall", text: "The door opens", heardBy: ["seat-1"],
    hearingBasis: { eventId: "00000000-0000-4000-8000-000000000008", quote: "Come in" }, perceivedAt: "hall" };
  const submit = (context: unknown) => validateKeeperTurnRequest({ id: "00000000-0000-4000-8000-000000000008", provider: "codex", model: "", context: JSON.stringify(context) });
  const correction = (previousOutput: unknown) => ({ ...base, correction: { reason: "Try again", previousOutput } });
  expect(() => submit(correction({ narration: "", operations: [operation], next: null }))).not.toThrow();
  expect(() => submit(correction({ narration: "The door opens.", operations: [] }))).not.toThrow();
  expect(() => submit(correction({ narration: "You hear footsteps.", operations: [operation] }))).not.toThrow();
  for (const narration of ["", "   "]) {
    expect(() => submit(correction({ narration, operations: [] }))).toThrow();
  }
  expect(() => submit(correction({ narration: "", operations: [operation], next: { kind: "seat", tableSeatId: "seat-1", quote: "Come in" } }))).not.toThrow();
  for (const key of Object.keys(base)) {
    const context: Record<string, unknown> = { ...base };
    delete context[key];
    expect(() => submit(context)).toThrow();
  }
  for (const output of [null, {}, { narration: "" }, { operations: [] }, { narration: "x".repeat(20_001), operations: [] },
    { narration: "", operations: Array(21).fill(operation) }, { narration: "", operations: [{ ...operation, command: "blocked" }] },
    { narration: "", operations: [{ ...operation, location: undefined }] }, { narration: "", operations: [{ ...operation, text: " " }] },
    { narration: "", operations: [{ ...operation, heardBy: [] }] }, { narration: "", operations: [{ ...operation, heardBy: Array(9).fill("seat") }] },
    { narration: "", operations: [{ ...operation, hearingBasis: { eventId: "invalid", quote: "x" } }] },
    { narration: "", operations: [{ ...operation, hearingBasis: { ...operation.hearingBasis, secret: true } }] },
    { narration: "", operations: [], extra: true }, { narration: "", operations: [], next: { kind: "seat", tableSeatId: "x" } },
    { narration: "", operations: [], next: { kind: "action", eventId: "invalid" } }]) {
    expect(() => submit(correction(output))).toThrow();
  }
  const retrieval = { version: 1, mode: "scene-retrieval", visibility: "keeper-only", omittedRecentEvents: 0,
    selectedSceneIds: [], catalog: [], evidence: [], warnings: [], record: [] };
  for (const field of Object.keys(retrieval)) {
    const incomplete: Record<string, unknown> = { ...retrieval };
    delete incomplete[field];
    expect(() => submit({ ...base, retrieval: incomplete })).toThrow();
  }
  for (const fields of [{ selectedSceneIds: [null] }, { warnings: [false] }, { omittedRecentEvents: Number.MAX_SAFE_INTEGER + 1 }]) {
    expect(() => submit({ ...base, retrieval: { ...retrieval, ...fields } })).toThrow();
  }
});

it("allows only bounded JSON keeper context and fixed providers, never commands or secrets", () => {
  const valid = { id: "00000000-0000-4000-8000-000000000008", provider: "codex", model: "", context: JSON.stringify({ module: {}, world: {}, recentPublicEvents: [], trigger: { kind: "start" } }) };
  expect(validateKeeperTurnRequest(valid)).toEqual(valid);
  const multiplayer = { ...JSON.parse(valid.context), tableRole: { seatId: "ai:keeper", displayName: "AI KP", mode: "multiplayer" } };
  expect(validateKeeperTurnRequest({ ...valid, context: JSON.stringify(multiplayer) }).context).toContain("multiplayer");
  const assigned = { ...multiplayer.tableRole, roomId: "room", tableSeatId: "table-seat", assignmentId: "assignment", agentId: "agent" };
  expect(validateKeeperTurnRequest({ ...valid, context: JSON.stringify({ ...multiplayer, tableRole: assigned }) }).context).toContain("agentId");
  for (const invalid of [null, "", 33, "a".repeat(501)]) {
    expect(() => validateKeeperTurnRequest({ ...valid, context: JSON.stringify({ ...multiplayer, tableRole: { ...assigned, agentId: invalid } }) })).toThrow();
  }
  expect(() => validateKeeperTurnRequest({ ...valid, context: JSON.stringify({ ...multiplayer, tableRole: { ...multiplayer.tableRole, command: "forbidden" } }) })).toThrow();
  for (const field of ["api_key", "base_url", "command", "tools", "source_path"]) expect(() => validateKeeperTurnRequest({ ...valid, [field]: "forbidden" })).toThrow();
  expect(() => validateKeeperTurnRequest({ ...valid, context: "x".repeat(4_000_001) })).toThrow();
  expect(() => validateKeeperTurnRequest({ ...valid, context: JSON.stringify({ command: "cmd" }) })).toThrow();
  for (const sourceCoverage of ["structured-only", "full-original", "original-excerpt"]) {
    expect(() => validateKeeperTurnRequest({ ...valid, context: JSON.stringify({ ...multiplayer, sourceCoverage }) })).not.toThrow();
  }
  for (const sourceCoverage of [null, 1, true, {}, ["full-original"], "unknown"]) {
    expect(() => validateKeeperTurnRequest({ ...valid, context: JSON.stringify({ ...multiplayer, sourceCoverage }) })).toThrow();
  }
  expect(sanitizeSidecarMessage({ type: "error", error: { code: "INVALID_STRUCTURE", message: "secret" } }, "generate_keeper_turn")).toMatchObject({ message: "AI 主持回合失败，当前游戏进度已保留" });
});

it("accepts the private scene retrieval envelope on the real Keeper route", () => {
  const retrieval = { version: 1, mode: "scene-retrieval", visibility: "keeper-only", selectedSceneIds: ["hall"],
    catalog: [], evidence: [], warnings: [], record: [], omittedRecentEvents: 0 };
  const submit = (selection: object) => validateKeeperTurnRequest({
    id: "00000000-0000-4000-8000-000000000008", provider: "codex", model: "",
    context: JSON.stringify({ module: {}, world: {}, trigger: { kind: "start" }, recentPublicEvents: [], retrieval: selection }),
  });
  expect(submit(retrieval).context).toContain("scene-retrieval");
  for (const change of [{ visibility: "room" }, { evidence: null }, { version: 2 }, { omittedRecentEvents: -1 }, { tools: [] }]) {
    expect(() => submit({ ...retrieval, ...change })).toThrow();
  }
});

it("validates compact catalog columns and their positional row types", () => {
  const submit = (columns: string[], rows: unknown[][]) => validateKeeperTurnRequest({
    id: "00000000-0000-4000-8000-000000000008", provider: "codex", model: "",
    context: JSON.stringify({ module: {}, world: {}, recentPublicEvents: [], trigger: {},
      retrieval: { version: 1, mode: "scene-retrieval", visibility: "keeper-only", selectedSceneIds: [],
        omittedRecentEvents: 0, evidence: [], warnings: [], record: [], catalog: [{ columns, rows }] } }),
  });
  const columns = ["kind", "id", "name"];
  const row = ["npc", "archivist", "Archivist"];
  const withSummary = [...columns, "summary"];
  expect(() => submit(columns, [row])).not.toThrow();
  expect(() => submit(withSummary, [[...row, null], [...row, "Keeps the records"]])).not.toThrow();
  expect(() => submit(["id", "kind", "name"], [row])).toThrow();
  expect(() => submit(columns, [])).toThrow();
  expect(() => submit(columns, [[...row, null]])).toThrow();
  for (const invalid of [row, [null, "id", "name", null], ["npc", null, "name", null],
    ["npc", "id", null, null], [...row, 1]]) {
    expect(() => submit(withSummary, [invalid])).toThrow();
  }
});

it("preserves V2 hybrid retrieval metadata while rejecting malformed and extraneous fields", () => {
  const hybrid = { version: 1, blueprintKey: "a".repeat(32), query: { queryText: "",
    activeSceneId: "opening", activeLocationRefs: ["hall"], coLocatedNpcIds: [], heldItemRefs: ["key"] } };
  const submit = (hybridContext: unknown) => validateKeeperTurnRequest({
    id: "00000000-0000-4000-8000-000000000008", provider: "codex", model: "",
    context: JSON.stringify({ module: {}, world: {}, trigger: { kind: "start" }, recentPublicEvents: [],
      retrieval: { version: 1, mode: "scene-retrieval", visibility: "keeper-only", selectedSceneIds: [],
        catalog: [], evidence: [], warnings: [], record: [], omittedRecentEvents: 0, hybridContext } }),
  });
  expect(JSON.parse(submit(hybrid).context).retrieval.hybridContext).toEqual(hybrid);
  expect(() => submit({ version: 1, blueprintKey: hybrid.blueprintKey, query: { queryText: "下一回合" } })).not.toThrow();
  expect(() => submit({ ...hybrid, query: { ...hybrid.query, queryText: "蝶".repeat(120_000) } })).not.toThrow();
  for (const change of [null, [], { ...hybrid, version: true }, { ...hybrid, version: 2 },
    { ...hybrid, blueprintKey: "A".repeat(32) }, { ...hybrid, blueprintKey: "a".repeat(31) },
    { ...hybrid, blueprint: {} }, { ...hybrid, tools: [] }, { ...hybrid, query: null },
    { ...hybrid, query: {} }, { ...hybrid, query: { queryText: 1 } }, { ...hybrid, query: { queryText: "\0" } },
    { ...hybrid, query: { queryText: "蝶".repeat(120_001) } },
    { ...hybrid, query: { queryText: "", command: "blocked" } }]) {
    expect(() => submit(change)).toThrow();
  }
  for (const key of ["activeSceneId", "activeLocationRefs", "coLocatedNpcIds", "heldItemRefs"]) {
    const isList = key !== "activeSceneId";
    const good = isList ? ["x".repeat(500)] : "x".repeat(500);
    expect(() => submit({ ...hybrid, query: { queryText: "", [key]: good } })).not.toThrow();
    if (isList) expect(() => submit({ ...hybrid, query: { queryText: "", [key]: Array(1_000).fill("hall") } })).not.toThrow();
    for (const invalid of [null, 1, {}, ...(isList ? ["hall", [null], [1], [""], ["\0"], ["x".repeat(501)], Array(1_001).fill("hall")] : [[], "", "\0", "x".repeat(501)])]) {
      expect(() => submit({ ...hybrid, query: { queryText: "", [key]: invalid } })).toThrow();
    }
  }
});

it("rejects empty field names in the Keeper request body and hybrid retrieval query", () => {
  const request = (query: object) => ({
    id: "00000000-0000-4000-8000-000000000008", provider: "codex", model: "",
    context: JSON.stringify({ module: {}, world: {}, trigger: { kind: "start" }, recentPublicEvents: [],
      retrieval: { version: 1, mode: "scene-retrieval", visibility: "keeper-only", selectedSceneIds: [],
        catalog: [], evidence: [], warnings: [], record: [], omittedRecentEvents: 0,
        hybridContext: { version: 1, blueprintKey: "a".repeat(32), query } } }),
  });
  const unexpectedField = expect.objectContaining({ status: 400, code: "UNEXPECTED_FIELD" });

  expect(() => validateKeeperTurnRequest(request({ queryText: "", "": true }))).toThrow(unexpectedField);
  expect(() => validateKeeperTurnRequest({ ...request({ queryText: "" }), "": true })).toThrow(unexpectedField);
});

it("accepts supported input modes inside keeper context while preserving legacy requests", () => {
  const context = { module: {}, world: {}, recentPublicEvents: [], trigger: { kind: "start" } };
  const legacy = { id: "00000000-0000-4000-8000-000000000008", provider: "codex", model: "", context: JSON.stringify(context) };
  expect(validateKeeperTurnRequest(legacy)).toEqual(legacy);
  const compact = { ...legacy, context: JSON.stringify({ ...context, keeperInputMode: "compact" }) };
  expect(validateKeeperTurnRequest(compact)).toEqual(compact);
  const economy = { ...legacy, context: JSON.stringify({ ...context, keeperInputMode: "economy" }) };
  expect(validateKeeperTurnRequest(economy)).toEqual(economy);
  for (const keeperInputMode of [null, "", "standard", "Compact", "compact ", 1, true, ["compact"], {}]) {
    expect(() => validateKeeperTurnRequest({ ...legacy, context: JSON.stringify({ ...context, keeperInputMode }) })).toThrow();
  }
  expect(() => validateKeeperTurnRequest({ ...legacy, keeperInputMode: "compact" })).toThrow();
  expect(() => validateKeeperTurnRequest({ ...legacy, context: JSON.stringify({ ...context, keeperInputMode: "compact", tools: [] }) })).toThrow();
});

it("treats keeper preparation as a fixed AI operation and redacts its provider error", () => {
  expect(sanitizeSidecarMessage({ protocol_version: "1.0", request_id: "keeper", type: "error", message: "private source text", error: { code: "INVALID_STRUCTURE", message: "private source text" } }, "generate_keeper_guide"))
    .toMatchObject({ message: "主持引导生成失败，已整理资料仍保留", error: { code: "INVALID_STRUCTURE" } });
});

it("keeps long fixed AI responses alive without emitting a terminal or extending task deadlines", () => {
  vi.useFakeTimers();
  try {
    const write = vi.fn();
    const stop = keepFixedAiResponseAlive("request-one", write);
    expect(write).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(310_000);
    expect(write).toHaveBeenCalledTimes(11);
    expect(write.mock.calls.every(([message]) => message.type === "progress" && message.request_id === "request-one")).toBe(true);
    expect(write.mock.calls[0]![0]).toMatchObject({ stage: "waiting", phase: "waiting", isHeartbeat: true, elapsedMs: 0 });
    expect(write.mock.calls[10]![0]).toMatchObject({ isHeartbeat: true, elapsedMs: 300_000 });
    stop();
    vi.advanceTimersByTime(60_000);
    expect(write).toHaveBeenCalledTimes(11);
  } finally { vi.useRealTimers(); }
});

describe("local AI bridge boundary", () => {
  it("accepts any loopback spelling of the Vite origin and requires the session header", () => {
    expect(() => validateBridgeHttpRequest({
      method: "POST",
      headers: {
        host: "127.0.0.1:1420",
        origin,
        "content-type": "application/json",
        "x-coc-room-local-ai": sessionToken,
        "sec-fetch-site": "same-origin",
      },
    }, origin, sessionToken)).not.toThrow();

    expect(() => validateBridgeHttpRequest({
      method: "POST",
      headers: { host: "127.0.0.1:1420", origin: "https://attacker.invalid", "content-type": "application/json", "x-coc-room-local-ai": sessionToken },
    }, origin, sessionToken)).toThrow("只接受当前 Vite 页面");
    // A page opened as localhost is the same loopback dev server; both the
    // Origin and Host headers must be accepted in either spelling.
    expect(() => validateBridgeHttpRequest({
      method: "POST",
      headers: { host: "localhost:1420", origin: "http://localhost:1420", "content-type": "application/json", "x-coc-room-local-ai": sessionToken, "sec-fetch-site": "same-origin" },
    }, origin, sessionToken)).not.toThrow();
    expect(() => validateBridgeHttpRequest({
      method: "POST",
      headers: { host: "localhost:1421", origin: "http://localhost:1421", "content-type": "application/json", "x-coc-room-local-ai": sessionToken, "sec-fetch-site": "same-origin" },
    }, origin, sessionToken)).toThrow("只接受当前 Vite 页面");
    expect(() => validateBridgeHttpRequest({
      method: "POST",
      headers: { host: "127.0.0.1:1420", origin, "content-type": "application/json" },
    }, origin, sessionToken)).toThrow("开发会话无效");
    expect(() => validateBridgeHttpRequest({
      method: "POST",
      headers: { host: "127.0.0.1:1420", origin, "content-type": "application/json", "x-coc-room-local-ai": sessionToken, "sec-fetch-site": "cross-site" },
    }, origin, sessionToken)).toThrow("拒绝跨站请求");
    // Browsers that never send Sec-Fetch-Site are still same-origin here; the
    // session token is the real gate.
    expect(() => validateBridgeHttpRequest({
      method: "POST",
      headers: { host: "127.0.0.1:1420", origin, "content-type": "application/json", "x-coc-room-local-ai": sessionToken },
    }, origin, sessionToken)).not.toThrow();

    expect(() => validateBridgeHttpRequest({
      method: "POST",
      headers: { host: "127.0.0.1:1420", origin, "content-type": "application/json", "x-coc-room-local-ai": "1" },
    }, origin, sessionToken)).toThrow("开发会话无效");
    expect(() => validateBridgeHttpRequest({
      method: "POST",
      headers: { host: "127.0.0.1:1420", origin, "content-type": "text/plain", "x-coc-room-local-ai": sessionToken, "sec-fetch-site": "same-origin" },
    }, origin, sessionToken)).toThrow("只接受 JSON 请求");
  });

  it("passes the full environment minus provider API keys to the Python wrapper", () => {
    const environment = createBridgeSidecarEnvironment(
      "C:\\workspace\\services\\module-parser",
      "C:\\temp\\bridge",
      "C:\\cache\\parser",
      {
        PATH: "C:\\Windows\\System32",
        USERPROFILE: "C:\\Users\\keeper",
        HTTPS_PROXY: "http://127.0.0.1:8080",
        // SYSTEMROOT must flow through: without it codex hangs in schannel TLS.
        SYSTEMROOT: "C:\\Windows",
        OPENAI_API_KEY: "must-not-be-inherited",
        CODEX_API_KEY: "must-not-be-inherited",
        DEEPSEEK_API_KEY: "must-not-be-inherited",
      },
    );

    expect(environment).toMatchObject({
      PATH: "C:\\Windows\\System32",
      USERPROFILE: "C:\\Users\\keeper",
      HTTPS_PROXY: "http://127.0.0.1:8080",
      SYSTEMROOT: "C:\\Windows",
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      COC_ROOM_DEV_BRIDGE_TEMP_ROOT: "C:\\temp\\bridge",
      COC_ROOM_DEV_BRIDGE_CACHE_DIR: "C:\\cache\\parser",
    });
    expect(environment).not.toHaveProperty("OPENAI_API_KEY");
    expect(environment).not.toHaveProperty("CODEX_API_KEY");
    expect(environment).not.toHaveProperty("DEEPSEEK_API_KEY");
  });

  it("accepts a bounded text parse but rejects path, credential, and tool fields", () => {
    expect(validateParseRequest({
      id: "parse_01",
      sourceText: "# 雾中车站",
      sourceName: "station.md",
      provider: "codex",
      model: "",
      mock: false,
    })).toMatchObject({ provider: "codex", sourceName: "station.md" });

    for (const forbidden of [
      { sourcePath: "C:\\secret.txt" },
      { apiKey: "must-never-cross-the-browser-boundary" },
      { command: "whoami" },
      { tools: ["shell"] },
      { timeoutMs: 90_000 },
      { idleTimeoutMs: 90_000 },
    ]) {
      expect(() => validateParseRequest({
        id: "parse_01",
        sourceText: "# 雾中车站",
        sourceName: "station.md",
        provider: "codex",
        model: "",
        mock: false,
        ...forbidden,
      })).toThrow("不接受字段");
    }
  });

  it("checks uploaded PDF length and SHA-256 before allowing a bounded page render", () => {
    const bytes = Buffer.from("%PDF-1.7\n% test only", "utf8");
    const sourceFile = {
      name: "scenario.pdf",
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      dataBase64: bytes.toString("base64"),
    };
    expect(validateRenderRequest({ id: "render_01", sourceFile, pageNumbers: [1, 3] })).toMatchObject({
      id: "render_01",
      pageNumbers: [1, 3],
    });
    expect(() => validateRenderRequest({
      id: "render_01",
      sourceFile: { ...sourceFile, sha256: "0".repeat(64) },
      pageNumbers: [1],
    })).toThrow("哈希不匹配");
    expect(() => validateRenderRequest({ id: "render_01", sourceFile, pageNumbers: [1, 1] })).toThrow("不重复整数");
    expect(() => validateParseRequest({
      id: "parse_pdf_01",
      sourceFile,
      sourceName: sourceFile.name,
      provider: "deepseek",
      model: "deepseek-test",
      mock: false,
    })).toThrow("PDF 模组解析只支持 Codex");
  });

  it("counts only protocol-valid JSONL envelopes bound to the active request", () => {
    expect(validateSidecarActivityMessage({
      protocol_version: "1.0",
      request_id: "parse_01",
      type: "progress",
      stage: "codex_waiting",
      message: "Codex 仍在运行",
    }, "parse_01")).toMatchObject({ type: "progress", stage: "codex_waiting" });

    expect(() => validateSidecarActivityMessage({
      protocol_version: "1.0",
      request_id: "other_request",
      type: "progress",
      stage: "codex_waiting",
      message: "wrong task",
    }, "parse_01")).toThrow("响应 ID 不匹配");
    expect(() => validateSidecarActivityMessage({
      protocol_version: "1.0",
      request_id: "parse_01",
      type: "heartbeat",
    }, "parse_01")).toThrow("JSONL 类型无效");
    expect(() => validateSidecarActivityMessage({
      protocol_version: "1.0",
      request_id: "parse_01",
      type: "progress",
    }, "parse_01")).toThrow("进度心跳结构无效");
  });

  it("passes strict structured parser progress and rejects invalid counters before refreshing idle time", () => {
    const message = { protocol_version: "1.0", request_id: "parse_01", type: "progress", stage: "stage3", message: "整理检定",
      fraction: 0.5, phase: "extract", stageLabel: "检定", stageIndex: 3, stageTotal: 7,
      batchCompleted: 1, batchTotal: 2, elapsedMs: 1200, isHeartbeat: false };
    expect(validateSidecarActivityMessage(message, "parse_01")).toEqual(message);
    for (const patch of [{ fraction: -1 }, { fraction: Infinity }, { progress: 2 }, { fraction: "0.5" },
      { phase: "" }, { stageLabel: "x".repeat(257) }, { stageIndex: 8 }, { stageTotal: 1.5 },
      { batchCompleted: 3 }, { batchTotal: Number.MAX_SAFE_INTEGER + 1 }, { elapsedMs: null }, { isHeartbeat: 1 }]) {
      expect(() => validateSidecarActivityMessage({ ...message, ...patch }, "parse_01")).toThrow("结构化进度无效");
    }
    expect(validateSidecarActivityMessage({ ...message, stage: "waiting", isHeartbeat: false }, "parse_01").isHeartbeat).toBe(true);
    expect(validateSidecarActivityMessage({ ...message, phase: "heartbeat", message: "" }, "parse_01").isHeartbeat).toBe(true);
  });

  it("keeps fraction and elapsed monotonic per request while preserving batch metadata", () => {
    const track = createSidecarProgressTracker();
    const value = { type: "progress", stage: "extract", message: "整理", fraction: 0.6, elapsedMs: 5000, batchCompleted: 2, batchTotal: 3 };
    expect(track(value)).toEqual(value);
    expect(track({ ...value, fraction: 0.2, elapsedMs: 1000, isHeartbeat: true })).toEqual({ ...value, isHeartbeat: true });
    expect(track({ type: "progress", stage: "waiting", message: "等待" })).toMatchObject({ fraction: 0.6, elapsedMs: 5000 });
    expect(createSidecarProgressTracker()({ ...value, fraction: 0.1, elapsedMs: 1 })).toMatchObject({ fraction: 0.1, elapsedMs: 1 });
  });

  it("accepts only exact, bounded character and NPC draft fields", () => {
    const character = {
      id: "00000000-0000-4000-8000-000000000101",
      provider: "codex",
      model: "",
      prompt: "蝶".repeat(100_000),
      playerName: "玩家甲",
      ownerSeatId: "seat-player",
    };
    expect(validateCharacterDraftRequest(character).prompt).toHaveLength(100_000);
    expect(() => validateCharacterDraftRequest({ ...character, prompt: "蝶".repeat(100_001) }))
      .toThrow("长度无效");

    const stats = {
      id: "00000000-0000-4000-8000-000000000102",
      provider: "deepseek",
      model: "deepseek-test",
      npcId: "npc:keeper",
      name: "守门人",
      description: "雾".repeat(100_000),
      guidance: "",
    };
    expect(validateNpcStatsDraftRequest(stats).description).toHaveLength(100_000);
    expect(() => validateNpcStatsDraftRequest({ ...stats, description: `${stats.description}雾` }))
      .toThrow("长度无效");

    for (const forbidden of [
      "apiKey", "sourcePath", "command", "tools", "timeoutMs", "baseUrl",
      "codexExecutable", "room", "module",
    ]) {
      expect(() => validateCharacterDraftRequest({ ...character, [forbidden]: "blocked" }))
        .toThrow("不接受字段");
      expect(() => validateNpcStatsDraftRequest({ ...stats, [forbidden]: "blocked" }))
        .toThrow("不接受字段");
    }
  });

  it("accepts only exact, bounded image job fields", () => {
    const job = {
      id: "00000000-0000-4000-8000-000000000103",
      kind: "character",
      description: "雨夜里的侦探",
      aspectRatio: "portrait",
    };
    expect(validateImageJobRequest(job)).toMatchObject({ kind: "character", aspectRatio: "portrait" });
    expect(validateImageJobRequest({ ...job, style: "旧纸蚀刻", model: "gpt-image" }).style).toBe("旧纸蚀刻");
    expect(() => validateImageJobRequest({ ...job, kind: "banner" })).toThrow("图片任务类型无效");
    expect(() => validateImageJobRequest({ ...job, aspectRatio: "wide" })).toThrow("图片比例无效");
    expect(() => validateImageJobRequest({ ...job, description: "蝶".repeat(20_001) })).toThrow("长度无效");
    expect(() => validateImageJobRequest({ ...job, id: "not-a-uuid" })).toThrow("任务 ID 无效");
    for (const forbidden of ["apiKey", "sourcePath", "command", "tools", "timeoutMs", "authorization"]) {
      expect(() => validateImageJobRequest({ ...job, [forbidden]: "blocked" })).toThrow("不接受字段");
    }
  });

  it("recursively bounds the NPC panel context and rejects proxy fields", () => {
    const reply = safeNpcReplyRequest();
    expect(validateNpcReplyRequest(reply).messages).toHaveLength(1);
    expect(validateNpcReplyRequest({ ...reply, npcCard: { ...reply.npcCard, role: "角".repeat(1_000) } }).npcCard.role).toHaveLength(1_000);
    for (const role of [null, 1, {}, ["调查员"], "角".repeat(1_001)]) {
      expect(() => validateNpcReplyRequest({ ...reply, npcCard: { ...reply.npcCard, role } })).toThrow();
    }
    expect(validateNpcReplyRequest({
      ...reply,
      messages: [{ ...reply.messages[0], content: "蝶".repeat(100_000) }],
    }).messages).toHaveLength(1);
    expect(() => validateNpcReplyRequest({
      ...reply,
      messages: [{ ...reply.messages[0], content: "蝶".repeat(100_001) }],
    })).toThrow("长度无效");
    expect(() => validateNpcReplyRequest({
      ...reply,
      npcCard: { ...reply.npcCard, source_refs: [{ start: 1 }] },
    })).toThrow("不能携带原文引用");
    expect(() => validateNpcReplyRequest({
      ...reply,
      messages: [{ ...reply.messages[0], roomContext: "hidden" }],
    })).toThrow("不接受字段");
    for (const forbidden of [
      "apiKey", "sourcePath", "command", "tool", "timeoutSeconds", "baseUrl",
      "codexExecutable", "room", "module",
    ]) {
      expect(() => validateNpcReplyRequest({ ...reply, [forbidden]: "blocked" }))
        .toThrow("不接受字段");
    }
  });

  it("requires one final terminal and strips sidecar error details", () => {
    const progress = { type: "progress" };
    const result = { type: "result" };
    const error = { type: "error" };
    expect(hasExactlyOneTerminalMessage([progress, result])).toBe(true);
    expect(hasExactlyOneTerminalMessage([result, error])).toBe(false);
    expect(hasExactlyOneTerminalMessage([result, progress])).toBe(false);

    const sanitized = sanitizeSidecarMessage({
      protocol_version: "1.0",
      request_id: "00000000-0000-4000-8000-000000000101",
      type: "error",
      message: "secret prompt",
      error: {
        code: "UPSTREAM_FAILURE",
        message: "secret provider detail",
        retryable: true,
        details: { path: "C:/private" },
      },
    }, "generate_character_draft");
    expect(JSON.stringify(sanitized)).not.toMatch(/secret|private|path/i);
    expect(sanitized).toMatchObject({
      type: "error",
      message: "角色草稿生成失败，未创建替代内容",
      error: { code: "UPSTREAM_FAILURE", retryable: true },
    });
  });
});

describe("local AI bridge task lifecycle", () => {
  it("expires after 60 seconds without a valid JSONL message and resets only when noted", () => {
    vi.useFakeTimers();
    try {
      const expired = vi.fn();
      const lifecycle = new SidecarLifecycle(expired);

      vi.advanceTimersByTime(SIDECAR_IDLE_TIMEOUT_MS - 1);
      expect(expired).not.toHaveBeenCalled();
      lifecycle.noteValidMessage();
      vi.advanceTimersByTime(SIDECAR_IDLE_TIMEOUT_MS - 1);
      expect(expired).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(expired).toHaveBeenCalledOnce();
      expect(expired).toHaveBeenCalledWith("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps 15-second JSONL heartbeats alive but never extends the fixed 45-minute cap", () => {
    vi.useFakeTimers();
    try {
      const expired = vi.fn();
      const lifecycle = new SidecarLifecycle(expired);
      const heartbeatInterval = 15_000;
      const heartbeatsBeforeDeadline = SIDECAR_TOTAL_TIMEOUT_MS / heartbeatInterval - 1;

      for (let index = 0; index < heartbeatsBeforeDeadline; index += 1) {
        vi.advanceTimersByTime(heartbeatInterval);
        lifecycle.noteValidMessage();
      }
      expect(expired).not.toHaveBeenCalled();
      vi.advanceTimersByTime(heartbeatInterval);
      expect(expired).toHaveBeenCalledOnce();
      expect(expired).toHaveBeenCalledWith("total");
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns request aborts and premature response closes into cancellation signals", () => {
    class FakeResponse extends EventEmitter {
      writableEnded = false;
    }

    const abortedRequest = new EventEmitter();
    const response = new FakeResponse();
    const first = bindHttpDisconnectAbort(abortedRequest, response);
    abortedRequest.emit("aborted");
    expect(first.signal.aborted).toBe(true);
    first.dispose();

    const request = new EventEmitter();
    const disconnectedResponse = new FakeResponse();
    const second = bindHttpDisconnectAbort(request, disconnectedResponse);
    disconnectedResponse.emit("close");
    expect(second.signal.aborted).toBe(true);
    second.dispose();

    const completedRequest = new EventEmitter();
    const completedResponse = new FakeResponse();
    completedResponse.writableEnded = true;
    const third = bindHttpDisconnectAbort(completedRequest, completedResponse);
    completedResponse.emit("close");
    expect(third.signal.aborted).toBe(false);
    third.dispose();
  });

  it("gives fixed AI tasks one 120-second total deadline without an idle deadline", () => {
    vi.useFakeTimers();
    try {
      const expired = vi.fn();
      const lifecycle = new SidecarLifecycle(expired, FIXED_AI_TIMEOUT_MS, null);
      vi.advanceTimersByTime(SIDECAR_IDLE_TIMEOUT_MS);
      expect(expired).not.toHaveBeenCalled();
      vi.advanceTimersByTime(FIXED_AI_TIMEOUT_MS - SIDECAR_IDLE_TIMEOUT_MS);
      expect(expired).toHaveBeenCalledOnce();
      expect(expired).toHaveBeenCalledWith("total");
    } finally {
      vi.useRealTimers();
    }
  });
});

function safeNpcReplyRequest() {
  return {
    id: "00000000-0000-4000-8000-000000000103",
    provider: "codex" as const,
    model: "",
    npcCard: {
      id: "npc:keeper",
      name: "守门人",
      description: "谨慎",
      role: "看守",
      motivations: ["守住大门"],
      traits: ["寡言"],
      source_refs: [],
    },
    pins: [{ id: "pin:door", title: "大门", content: "门已上锁" }],
    messages: [{ id: "message:1", role: "human" as const, content: "你好" }],
  };
}
