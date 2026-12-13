import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getModuleOriginalSource } from "@coc-room/protocol";
import { miniModule } from "../test/scenarios/mini-investigation";
import { createModuleLibraryBridge, withLocalModuleLibrary } from "./module-library-bridge";
import { MemoryRepository } from "./repository";

type Handler = (request: IncomingMessage, response: ServerResponse, next: () => void) => void;
interface DevBridge {
  localAiBridgePlugin(options: { expectedOrigin: string; workspaceRoot: string }): {
    transformIndexHtml: { handler(): { attrs: { content: string } }[] };
    configureServer(server: { middlewares: { use(handler: Handler): void } }): void;
  };
}
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("serves one private SQLite shelf through authenticated HTTP, including CAS, CLI inserts and PDF cleanup", async () => {
  // 真实 HTTP 和 node:sqlite 仅使用本次新建的临时目录，禁止触碰用户书架。
  const root = await mkdtemp(join(tmpdir(), "coc-room-bookshelf-"));
  vi.stubEnv("COC_ROOM_BOOKSHELF_DIR", root);
  const { localAiBridgePlugin } = await vi.importActual<DevBridge>("../../dev/local-ai-bridge");
  let handler: Handler;
  const server = createServer((req, res) => handler(req, res, () => { res.statusCode = 404; res.end(); }));
  try {
    await new Promise<void>((ok, reject) => server.once("error", reject).listen(0, "127.0.0.1", ok));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("测试桥未监听");
    const origin = "http://127.0.0.1:" + address.port;
    const workspaceRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../..");
    const plugin = localAiBridgePlugin({ expectedOrigin: origin, workspaceRoot });
    const token = plugin.transformIndexHtml.handler()[0]!.attrs.content;
    plugin.configureServer({ middlewares: { use: fn => { handler = fn; } } });
    const http: typeof fetch = (path, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", origin);
      return fetch(origin + path, { ...init, headers });
    };
    await expect(createModuleLibraryBridge("X".repeat(43), http).status()).rejects.toThrow();
    const bridge = createModuleLibraryBridge(token, http);
    expect(await bridge.status()).toBe(true);
    // 只在本次临时数据库启用 WAL，后续与独立连接交错访问；不得修改用户数据库的日志模式。
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const seed = new DatabaseSync(join(root, "coc-room.db"));
    try { expect(seed.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode).toBe("wal"); }
    finally { seed.close(); }
    const a = bridge.library;
    const b = createModuleLibraryBridge(token, http).library;
    const id = miniModule.moduleId;
    // 可选真实规模原件只读入内存，所有落盘和删除均发生在独立临时库。
    const bytes = process.env.COC_ROOM_TEST_PDF
      ? new Uint8Array(await readFile(process.env.COC_ROOM_TEST_PDF))
      : new TextEncoder().encode("%PDF-1.7\nKP private\n%%EOF");
    const originalSource = { fileName: "原件.pdf", mimeType: "application/pdf" as const, bytes };
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const first = { package: miniModule, sourceText: "规范文本" };
    await a.saveModule(first, { originalSource, expectedBaseRevision: 0 });
    const base = (await b.getModule(id, 1))!;
    expect(getModuleOriginalSource(base.package)).toMatchObject({ sha256, fileName: "原件.pdf", byteLength: bytes.length });
    const attempts = await Promise.allSettled([a, b].map((client, i) =>
      client.saveModule({ ...base, sourceText: "draft-" + i, expectedBaseRevision: 1 })));
    expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find(r => r.status === "rejected")).toMatchObject({
      reason: { code: "MODULE_REVISION_CONFLICT", expectedBaseRevision: 1, actualRevision: 2 },
    });
    expect((await a.listModules()).map(row => row.sourceText)).toEqual(["draft-" + attempts.findIndex(r => r.status === "fulfilled")]);
    expect((await b.listModuleRevisions(id)).map(row => row.package.revision)).toEqual([2, 1]);
    await b.saveModule(base, "restore");
    await expect(a.saveModule({ ...base, sourceText: "changed" }, "restore")).rejects.toThrow("内容不同");
    await b.saveModuleOriginalSource(id, 2, originalSource);
    const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
    expect(digest((await a.loadModuleOriginalSource(id, 1))!.bytes)).toBe(sha256);
    expect(digest((await b.loadModuleOriginalSource(id, sha256))!.bytes)).toBe(sha256);
    expect(await a.loadModuleOriginalSource("another", sha256)).toBeUndefined();
    const dir = join(root, "module-sources");
    expect(await readdir(dir)).toEqual([sha256 + ".pdf"]);
    expect(digest(await readFile(join(dir, sha256 + ".pdf")))).toBe(sha256);
    const db = new DatabaseSync(join(root, "coc-room.db"));
    try {
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name))
        .toEqual(["module_source_refs", "modules"]);
      expect(db.prepare("SELECT count(*) AS n FROM module_source_refs").get()?.n).toBe(2);
      // 在 INSERT 之后触发原件校验失败；候选修订和触发器生成的引用必须同时回滚。
      const missing = await http("/__coc_room_local_ai/v1/bookshelf/write", { method: "POST",
        headers: { "content-type": "application/json", "x-coc-room-local-ai": token },
        body: JSON.stringify({ action: "save", sourceText: "missing", requireOriginal: true, expectedBaseRevision: 2,
          package: { ...base.package, revision: 3, extensions: {
            ...base.package.extensions, "org.coc-room.original-source.v1": { ...getModuleOriginalSource(base.package), sha256: "0".repeat(64) },
          } } }) });
      expect(missing.status).toBe(400);
      expect(db.prepare("SELECT count(*) AS n FROM module_source_refs").get()?.n).toBe(2);
      expect(await a.getModule(id, 3)).toBeUndefined();
      // 模拟已经打开的桌面或 CLI 连接，直接插入后下一次 Web 读取必须立即可见。
      const cli = { ...base.package, revision: 3 };
      db.prepare("INSERT INTO modules SELECT id,3,title,schema_version,'CLI',?,created_at,updated_at FROM modules WHERE id=? AND revision=1")
        .run(JSON.stringify(cli), id);
      expect((await a.getModule(id))?.sourceText).toBe("CLI");
      expect(digest((await a.loadModuleOriginalSource(id, 3))!.bytes)).toBe(sha256);
      const bad = await http("/__coc_room_local_ai/v1/bookshelf/write", { method: "POST",
        headers: { "content-type": "application/json", "x-coc-room-local-ai": token },
        body: JSON.stringify({ action: "delete", moduleId: id, path: "../rooms" }) });
      expect(bad.status).toBe(400);
      expect(await b.getModule(id, 3)).toBeDefined();
      await a.deleteModuleRevision(id, 1);
      await b.deleteModuleOriginalSource(id, 2);
      expect(await a.loadModuleOriginalSource(id, 2)).toBeUndefined();
      expect(digest((await b.loadModuleOriginalSource(id, 3))!.bytes)).toBe(sha256);
      await a.deleteModule(id);
      expect(db.prepare("SELECT count(*) AS n FROM modules").get()?.n).toBe(0);
      expect(await readdir(dir)).toEqual([]);
    } finally { db.close(); }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("never retries a failed shared write into browser storage", async () => {
  const token = "a".repeat(43);
  vi.stubGlobal("document", { querySelector: () => ({ content: token }) });
  const http = vi.fn().mockResolvedValueOnce(Response.json({ bookshelf: 1 }))
    .mockRejectedValue(new TypeError("disconnected"));
  vi.stubGlobal("fetch", http);
  const input = { package: miniModule, sourceText: "" };
  const base = new MemoryRepository();
  const readLocal = base.listModules.bind(base);
  const shared = await withLocalModuleLibrary(base);
  await expect(shared.saveModule(input)).rejects.toThrow("disconnected");
  expect(http).toHaveBeenCalledTimes(2);
  expect(await readLocal()).toEqual([]);
  await shared.setSetting("isolated", "local");
  expect(await base.getSetting("isolated")).toBe("local");
});

describe("bookshelf discovery", () => {
  it("keeps a public static page in browser storage without probing its absent routes", async () => {
    vi.stubGlobal("document", { querySelector: () => null });
    const http = vi.fn().mockResolvedValue(new Response("Not found", { status: 404 }));
    vi.stubGlobal("fetch", http);
    const local = new MemoryRepository();
    expect(await withLocalModuleLibrary(local)).toBe(local);
    await local.saveModule({ package: miniModule, sourceText: "browser" });
    expect(await local.listModules()).toHaveLength(1);
    expect(http).not.toHaveBeenCalled();
  });

  it("retries transient network and server failures before connecting to the shared shelf", async () => {
    vi.useFakeTimers();
    const http = vi.fn().mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(Response.json({ error: { code: "BUSY", message: "忙碌" } }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ bookshelf: 1 }));
    const status = createModuleLibraryBridge("a".repeat(43), http).status();
    await vi.runAllTimersAsync();
    expect(await status).toBe(true);
    expect(http).toHaveBeenCalledTimes(3);
    expect(http.mock.calls.every(([path, init]) => path.endsWith("/status")
      && init.redirect === "error" && init.cache === "no-store" && init.signal instanceof AbortSignal)).toBe(true);
  });

  it.each(["network", "server"])("rejects exhausted %s discovery without saving into browser storage", async failure => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { querySelector: () => ({ content: "a".repeat(43) }) });
    const http = failure === "network" ? vi.fn().mockRejectedValue(new TypeError("offline"))
      : vi.fn().mockImplementation(() => Promise.resolve(Response.json({ error: { code: "BUSY", message: "忙碌" } }, { status: 503 })));
    vi.stubGlobal("fetch", http);
    const local = new MemoryRepository();
    const outcome = withLocalModuleLibrary(local)
      .then(repo => repo.saveModule({ package: miniModule, sourceText: "must not write" }))
      .then(() => undefined, (error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await outcome).toBeInstanceOf(Error);
    expect(String(await outcome)).toMatch(/本机书架/);
    expect(http).toHaveBeenCalledTimes(3);
    expect(await local.listModules()).toEqual([]);
  });

  it("bounds hanging probes and aborts each timed out request", async () => {
    vi.useFakeTimers();
    const http = vi.fn().mockImplementation(() => new Promise<Response>(() => {}));
    const outcome = createModuleLibraryBridge("a".repeat(43), http).status()
      .then(() => undefined, (error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(String(await outcome)).toMatch(/本机书架.*超时/);
    expect(http).toHaveBeenCalledTimes(3);
    expect(http.mock.calls.every(([, init]) => init.signal.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([404, 405, 401, 200])("rejects an explicitly configured bridge returning static HTML or HTTP %i", async status => {
    vi.stubGlobal("document", { querySelector: () => ({ content: "a".repeat(43) }) });
    const http = vi.fn().mockImplementation(() => Promise.resolve(new Response("<html>static page</html>", {
      status, headers: { "content-type": "text/html" },
    })));
    vi.stubGlobal("fetch", http);
    const local = new MemoryRepository();
    await expect(withLocalModuleLibrary(local)).rejects.toThrow(/本机书架/);
    expect(http).toHaveBeenCalledTimes(1);
    expect(await local.listModules()).toEqual([]);
  });

  it.each(["not JSON", '{"bookshelf":2}'])("rejects malformed or incompatible status %s without retrying", async body => {
    const http = vi.fn().mockResolvedValue(new Response(body, { headers: { "content-type": "application/json" } }));
    await expect(createModuleLibraryBridge("a".repeat(43), http).status()).rejects.toThrow(/本机书架.*无效/);
    expect(http).toHaveBeenCalledTimes(1);
  });
});
