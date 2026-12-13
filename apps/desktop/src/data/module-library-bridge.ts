import { invoke } from "@tauri-apps/api/core";
import { anyModulePackageSchema, asModulePackageV1View, entityIdSchema, originalSourceV1Schema,
  type OriginalSourceV1 } from "@coc-room/protocol";
import { z } from "zod";
import { getLocalAiRuntime } from "../lib/runtime-capabilities";
import type { LocalRepository, ModuleListOptions, RawStoredModule, StoredModule } from "./repository";
import {
  checkSourceKey, checkedOriginalRead, ModuleRevisionConflictError, prepareModuleSave, verifyOriginalSource,
  type ModuleSaveInput, type ModuleSaveMode, type ModuleSourceStore, type OriginalSourceKey,
} from "./module-source-store";

type Write =
  | ({ action: "save"; expectedBaseRevision?: number; restore: boolean; requireOriginal: boolean } & RawStoredModule)
  | { action: "delete"; moduleId: string; revision?: number }
  | { action: "bind"; moduleId: string; key: OriginalSourceKey; original: OriginalSourceV1 }
  | { action: "unbind"; moduleId: string; key: OriginalSourceKey };

interface DiskTransport {
  stage(bytes: Uint8Array<ArrayBuffer>): Promise<unknown>;
  write(request: Write): Promise<void>;
  metadata(moduleId: string, key: OriginalSourceKey): Promise<unknown>;
  bytes(moduleId: string, key: OriginalSourceKey): Promise<ArrayBuffer>;
}

// 原生和开发桥共用提交协议。只暂存已校验的字节，修订与引用必须在同一 SQLite 事务生效。
export function diskModuleWriter(transport: DiskTransport): ModuleSourceStore &
    Pick<LocalRepository, "saveModule" | "deleteModule" | "deleteModuleRevision"> {
  async function stage(upload: Awaited<ReturnType<typeof verifyOriginalSource>>) {
    if (await transport.stage(upload.bytes) !== upload.original.sha256) throw new Error("暂存 PDF 的 SHA-256 不一致");
  }
  return {
    async saveModule(input: ModuleSaveInput, mode?: ModuleSaveMode) {
      const { stored, expectedBaseRevision, restore, upload } = await prepareModuleSave(input, mode);
      if (upload) await stage(upload);
      try {
        await transport.write({ action: "save", ...stored, expectedBaseRevision, restore, requireOriginal: !!upload });
      } catch (error) {
        const match = /^MODULE_REVISION_CONFLICT:(\d+)$/.exec(String(error));
        if (match && expectedBaseRevision !== undefined) throw new ModuleRevisionConflictError(expectedBaseRevision, Number(match[1]));
        if (match && restore) throw new Error("本机已有内容不同的修订，备份未写入");
        if (match) throw new Error("模组修订号必须高于已保存的 v" + match[1]);
        throw error instanceof Error ? error : new Error(String(error));
      }
    },
    async deleteModule(moduleId) {
      await transport.write({ action: "delete", moduleId: entityIdSchema.parse(moduleId) });
    },
    async deleteModuleRevision(moduleId, revision) {
      checkSourceKey(moduleId, revision);
      await transport.write({ action: "delete", moduleId, revision });
    },
    async saveModuleOriginalSource(moduleId, key, source) {
      key = checkSourceKey(moduleId, key);
      const upload = await verifyOriginalSource(source, key);
      await stage(upload);
      await transport.write({ action: "bind", moduleId, key, original: upload.original });
      return upload.original;
    },
    async loadModuleOriginalSource(moduleId, key) {
      key = checkSourceKey(moduleId, key);
      const meta = originalSourceV1Schema.nullable().parse(await transport.metadata(moduleId, key));
      if (!meta) return undefined;
      if (typeof key === "string" && meta.sha256.toLowerCase() !== key) throw new Error("原件引用错误");
      return checkedOriginalRead(meta, new Uint8Array(await transport.bytes(moduleId, key)));
    },
    async deleteModuleOriginalSource(moduleId, key) {
      await transport.write({ action: "unbind", moduleId, key: checkSourceKey(moduleId, key) });
    },
  };
}

export function nativeModuleWriter(databaseUrl: string) {
  // 插件的 execute 不保证连接亲和性，交由 Rust 在已加载的库上完成整个写事务。
  return diskModuleWriter({
    stage: bytes => invoke("stage_module_pdf", bytes),
    write: request => invoke("module_library_write", { databaseUrl, request }),
    metadata: (moduleId, key) => invoke("module_pdf_metadata", { databaseUrl, moduleId, key }),
    bytes: (moduleId, key) => invoke("load_module_pdf", { databaseUrl, moduleId, key }),
  });
}

const storedSchema = z.object({ package: anyModulePackageSchema, sourceText: z.string() }).strict()
  .transform(({ package: pkg, sourceText }): StoredModule => ({ package: asModulePackageV1View(pkg), sourceText }));
const prefix = "/__coc_room_local_ai/v1/bookshelf/";
const errorSchema = z.object({ error: z.object({ code: z.string(), message: z.string(), actualRevision: z.number().int().nonnegative().safe().optional() }) });
class BridgeStatusUnavailable extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); }
}
const statusAttempts = 3;
const statusTimeoutMs = 1_500;

export function createModuleLibraryBridge(token: string, fetcher: typeof fetch = fetch) {
  // 只访问同源固定路由。禁止跟随重定向，避免将令牌、原文或原件交给其他站点。
  async function post(route: string, body: unknown, signal?: AbortSignal) {
    const binary = body instanceof Uint8Array;
    const response = await fetcher(prefix + route, {
      method: "POST", headers: { "Content-Type": binary ? "application/pdf" : "application/json", "x-coc-room-local-ai": token },
      body: binary ? body as Uint8Array<ArrayBuffer> : JSON.stringify(body),
      cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal,
    }).catch((error: unknown) => {
      if (route === "status") throw new BridgeStatusUnavailable("本机书架网络连接失败", true);
      throw error;
    });
    if (!response.ok) {
      const result = errorSchema.safeParse(await response.json().catch(() => null));
      if (route === "status") throw new BridgeStatusUnavailable(
        "本机书架暂时不可用：" + (result.success ? result.data.error.message : `HTTP ${response.status}`),
        response.status >= 500,
      );
      if (!result.success) throw new Error("本机书架暂时不可用");
      const { code, message, actualRevision } = result.data.error;
      if (code === "MODULE_REVISION_CONFLICT" && actualRevision !== undefined && route === "write") {
        const expected = z.object({ expectedBaseRevision: z.number().int().nonnegative() }).safeParse(body);
        if (expected.success) throw new ModuleRevisionConflictError(expected.data.expectedBaseRevision, actualRevision);
      }
      throw new Error(message);
    }
    return response;
  }
  const json = async (route: string, body: unknown): Promise<unknown> => (await post(route, body)).json();
  const writer = diskModuleWriter({
    stage: bytes => json("stage", bytes),
    async write(request) { z.object({ ok: z.literal(true) }).strict().parse(await json("write", request)); },
    metadata: (moduleId, key) => json("metadata", { moduleId, key }),
    bytes: async (moduleId, key) => (await post("pdf", { moduleId, key })).arrayBuffer(),
  });
  const listModules = async (options: ModuleListOptions = {}) => z.array(storedSchema).parse(await json("list", options));
  async function probeStatus() {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 超时覆盖响应正文读取；即使请求未响应 abort，也不能永久卡住仓储初始化。
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new BridgeStatusUnavailable("本机书架连接超时", true));
        controller.abort();
      }, statusTimeoutMs);
    });
    const request = (async () => {
      const response = await post("status", {}, controller.signal);
      if (response.headers.get("content-type")?.includes("text/html")) {
        throw new BridgeStatusUnavailable("本机书架返回了静态网页，请检查本机桥服务", false);
      }
      const result = z.object({ bookshelf: z.literal(1) }).safeParse(await response.json().catch(() => null));
      if (!result.success) throw new BridgeStatusUnavailable("本机书架返回了无效的状态，请检查本机桥服务版本", false);
      return true;
    })();
    try { return await Promise.race([request, timeout]); }
    finally { clearTimeout(timer); }
  }
  return {
    async status() {
      // 配置了桥就固定磁盘书架的权威性；仅状态探测可重试，写入绝不重放。
      for (let attempt = 0; ; attempt++) {
        try { return await probeStatus(); }
        catch (error) {
          if (!(error instanceof BridgeStatusUnavailable) || !error.retryable || attempt + 1 >= statusAttempts) throw error;
          await new Promise<void>(resolve => setTimeout(resolve, 150 * (attempt + 1)));
        }
      }
    },
    library: {
      ...writer, listModules,
      listModuleRevisions: (moduleId: string) => listModules({ moduleId, latestOnly: false }),
      async getModule(moduleId: string, revision?: number) {
        const stored = storedSchema.nullable().parse(await json("get", { moduleId, revision }));
        if (stored && (stored.package.moduleId !== moduleId || (revision !== undefined && stored.package.revision !== revision))) {
          throw new Error("本机书架返回的修订与请求不一致");
        }
        return stored ?? undefined;
      },
    },
  };
}

// 初始化时有界探测。连接后固定权威库，后续失败直接交给调用方保留草稿，绝不重放到 IndexedDB。
export async function withLocalModuleLibrary(base: LocalRepository): Promise<LocalRepository> {
  // 纯公网页无桥令牌，静态服务器的 404 无需探测；显式桥配置失败不得改写浏览器库。
  if (getLocalAiRuntime() !== "web-bridge") return base;
  const token = document.querySelector<HTMLMetaElement>('meta[name="coc-room-local-ai-token"]')!.content;
  const bridge = createModuleLibraryBridge(token);
  await bridge.status();
  // 仅接管正式模组与私有原件。草稿、房间、凭据和角色仍属于浏览器。
  return Object.assign(base, bridge.library);
}
