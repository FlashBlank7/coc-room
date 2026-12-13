import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  anyModulePackageSchema, buildOriginalSourceExtension, entityIdSchema, getModuleOriginalSource, originalSourceV1Schema,
  type AnyModulePackage, type OriginalSourceV1,
} from "@coc-room/protocol";

const revision = z.number().int().positive().safe();
const key = z.union([revision, z.string().regex(/^[0-9a-f]{64}$/)]);
const lookup = z.object({ moduleId: entityIdSchema, key }).strict();
const get = z.object({ moduleId: entityIdSchema, revision: revision.optional() }).strict();
const list = z.object({ moduleId: entityIdSchema.optional(), latestOnly: z.boolean().optional() }).strict();
const write = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), package: anyModulePackageSchema, sourceText: z.string(),
    expectedBaseRevision: z.number().int().nonnegative().safe().optional(), restore: z.boolean().default(false),
    requireOriginal: z.boolean().default(false) }).strict(),
  get.extend({ action: z.literal("delete") }),
  lookup.extend({ action: z.literal("bind"), original: originalSourceV1Schema }),
  lookup.extend({ action: z.literal("unbind") }),
]);
const maxBytes = 200 * 1024 * 1024;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const pdfMagic = Buffer.from("%PDF-");

export class BookshelfError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly actualRevision?: number) {
    super(message);
  }
}
function invalid(message: string): never { throw new BookshelfError(400, "INVALID_BOOKSHELF_REQUEST", message); }

function validate<T extends z.ZodTypeAny>(schema: T, body: unknown): z.output<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) invalid("书架请求格式或模组结构无效");
  return parsed.data;
}

// 只接受进程级目录配置。请求不能选择数据库、文件路径、SQL 或房间资料。
function shelfRoot() {
  const directory = process.env.COC_ROOM_BOOKSHELF_DIR;
  if (directory && isAbsolute(directory)) return directory;
  if (directory || process.env.VITEST || process.env.COC_ROOM_NETWORK_SMOKE === "1" || !process.env.APPDATA) {
    throw new BookshelfError(503, "BOOKSHELF_UNAVAILABLE", "未配置隔离书架目录");
  }
  return join(process.env.APPDATA, "org.coc-room.desktop");
}

function transaction<T>(db: DatabaseSync, apply: () => T): T {
  // 同一连接先取得写锁再读基线，提交失败时连同原件引用一起回滚。
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = apply();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function openLibrary(root: string, workspace: string) {
  // 按需加载内置 SQLite；不使用本机桥的 Web 构建无需本机 SQLite。
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(join(root, "coc-room.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='module_original_source_after_insert'").get()) {
      const migration = readFileSync(join(workspace, "apps/desktop/src-tauri/migrations/0007_module_library.sql"), "utf8");
      transaction(db, () => {
        // Web 先启动时只建立书架。旧的单版本表必须由桌面迁移，禁止擅自改写其数据。
        db.exec(`CREATE TABLE IF NOT EXISTS modules (
          id TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL, schema_version INTEGER NOT NULL,
          source_text TEXT NOT NULL, module_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY(id,revision))`);
        if (!db.prepare("SELECT 1 FROM pragma_table_info('modules') WHERE name='revision'").get()) {
          throw new BookshelfError(409, "BOOKSHELF_UPGRADE", "请先打开桌面端升级旧书架");
        }
        db.exec(migration);
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function pdfPath(root: string, sha256: string) {
  // 即使引用来自本地旧库也要再次校验，绝不以文件名或原路径寻址。
  if (!/^[a-f0-9]{64}$/.test(sha256)) invalid("原件摘要无效");
  const dir = join(root, "module-sources");
  mkdirSync(dir, { recursive: true });
  if (lstatSync(dir).isSymbolicLink()) invalid("原件目录不能是链接");
  return join(dir, sha256 + ".pdf");
}

function verifyFile(path: string, sha256: string, length: number) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size !== length || length > maxBytes) invalid("PDF 原件长度或类型不符");
  const bytes = readFileSync(path);
  if (!bytes.subarray(0, 5).equals(pdfMagic) || digest(bytes) !== sha256) invalid("PDF 原件 SHA-256 校验失败");
  return bytes;
}

function stage(root: string, bytes: unknown) {
  if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes || !bytes.subarray(0, 5).equals(pdfMagic)) invalid("PDF 原件无效");
  const sha256 = digest(bytes);
  const path = pdfPath(root, sha256);
  // 同目录暂存并原子发布；另一进程抢先落盘时验证已有内容，禁止覆盖。
  if (!existsSync(path)) {
    const tmp = path + "." + randomUUID() + ".tmp";
    const fd = openSync(tmp, "wx", 0o600);
    try {
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      try { linkSync(tmp, path); } catch (error) { if (!existsSync(path)) throw error; }
    } finally { unlinkSync(tmp); }
  }
  verifyFile(path, sha256, bytes.length);
  return sha256;
}

function metadata(db: DatabaseSync, moduleId: string, key: string | number, exact = false) {
  // 同一份 PDF 可供多个修订共用，但必须先验证该模组自己的引用。
  const row = db.prepare(`SELECT original_json, sha256 FROM module_source_refs WHERE module_id=?
    AND (source_key=? OR sha256=?) ORDER BY source_key=? DESC, source_key LIMIT 1`)
    .get(moduleId, String(key), !exact && typeof key === "string" ? key : "", String(key));
  if (!row) return null;
  const meta = originalSourceV1Schema.parse(JSON.parse(String(row.original_json)));
  if (meta.sha256.toLowerCase() !== row.sha256 || (typeof key === "string" && row.sha256 !== key)) invalid("原件索引损坏");
  return meta;
}

function moduleRow(row: Record<string, unknown>) {
  const pkg = anyModulePackageSchema.parse(JSON.parse(String(row.module_json)));
  if (pkg.moduleId !== row.id || pkg.revision !== row.revision || typeof row.source_text !== "string") invalid("书架记录与模组身份不一致");
  return { package: pkg, sourceText: row.source_text };
}
function readModule(db: DatabaseSync, id: string, rev?: number) {
  const row = db.prepare(`SELECT id,revision,module_json,source_text FROM modules WHERE id=?
    ${rev === undefined ? "" : "AND revision=?"} ORDER BY revision DESC LIMIT 1`)
    .get(id, ...(rev === undefined ? [] : [rev]));
  return row ? moduleRow(row) : null;
}

function sameSource(a: OriginalSourceV1, b: OriginalSourceV1) {
  return isDeepStrictEqual({ ...a, sha256: a.sha256.toLowerCase() }, { ...b, sha256: b.sha256.toLowerCase() });
}

function checkOriginal(pkg: AnyModulePackage, meta: OriginalSourceV1) {
  const declared = getModuleOriginalSource(pkg);
  if (declared && !sameSource(declared, meta)) invalid("原件与模组声明不一致");
  if (pkg.schemaVersion === 2) {
    const pdfs = pkg.sourceDocuments.filter(doc => doc.mediaType === "application/pdf");
    if (pdfs.length && !pdfs.some(doc => doc.fileSha256.toLowerCase() === meta.sha256.toLowerCase())) invalid("原件与蓝图摘要不一致");
  }
}

function bind(db: DatabaseSync, root: string, id: string, key: number | string, meta: OriginalSourceV1) {
  const hash = meta.sha256.toLowerCase();
  if (typeof key === "string" && key !== hash) invalid("原件摘要与索引不符");
  const current = metadata(db, id, key, true);
  if (current && !sameSource(current, meta)) invalid("该修订已绑定其他 PDF");
  verifyFile(pdfPath(root, hash), hash, meta.byteLength);
  if (!current) db.prepare("INSERT INTO module_source_refs(module_id,source_key,sha256,original_json) VALUES(?,?,?,?)")
    .run(id, String(key), hash, JSON.stringify(meta));
}

function commit(db: DatabaseSync, root: string, request: z.output<typeof write>): string[] {
  if (request.action === "save") {
    const { package: pkg, sourceText, restore, expectedBaseRevision: expected, requireOriginal } = request;
    const { moduleId, revision: rev, metadata: info } = pkg;
    if (!Number.isSafeInteger(rev) || (restore && expected !== undefined)) invalid("修订号或恢复基线无效");
    const head = Number(db.prepare("SELECT COALESCE(MAX(revision),0) AS head FROM modules WHERE id=?").get(moduleId)!.head);
    // CAS 不能用刚查到的最新值替换草稿基线，也不允许跳过下一修订。
    if ((expected !== undefined && (head !== expected || rev !== head + 1)) || (!restore && rev <= head)) {
      throw new BookshelfError(409, "MODULE_REVISION_CONFLICT", "模组已更新，请保留草稿并核对版本", head);
    }
    const existing = restore && readModule(db, moduleId, rev);
    const original = getModuleOriginalSource(pkg);
    const bound = metadata(db, moduleId, rev, true);
    if (bound) checkOriginal(pkg, bound);
    if (bound && !original && !restore) {
      // 先暂存、后提交的原件也必须验明身份，并且仅给新修订补戳。
      bind(db, root, moduleId, rev, bound);
      pkg.extensions = { ...pkg.extensions, ...buildOriginalSourceExtension(bound) };
    }
    if (original) checkOriginal(pkg, original);
    if (existing) {
      if (sourceText !== existing.sourceText || !isDeepStrictEqual(pkg, existing.package)) {
        throw new BookshelfError(409, "MODULE_BACKUP_CONFLICT", "本机已有内容不同的修订，备份未写入");
      }
    } else {
      db.prepare(`INSERT INTO modules(id,revision,title,schema_version,source_text,module_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(moduleId, rev, info.title, pkg.schemaVersion, sourceText, JSON.stringify(pkg), info.createdAt, info.updatedAt);
    }
    if (original && existsSync(pdfPath(root, original.sha256.toLowerCase()))) bind(db, root, moduleId, rev, original);
    else if (requireOriginal) invalid("模组缺少已验证的 PDF 原件");
    else if (original && !bound) db.prepare("DELETE FROM module_source_refs WHERE module_id=? AND source_key=?").run(moduleId, String(rev));
    return [];
  }

  const { moduleId } = request;
  if (request.action === "bind") {
    const pkg = typeof request.key === "number" && readModule(db, moduleId, request.key)?.package;
    if (pkg) checkOriginal(pkg, request.original);
    bind(db, root, moduleId, request.key, request.original);
    return [];
  }
  if (request.action === "delete") {
    if (request.revision === undefined) db.prepare("DELETE FROM modules WHERE id=?").run(moduleId);
    else db.prepare("DELETE FROM modules WHERE id=? AND revision=?").run(moduleId, request.revision);
  }
  const key = request.action === "delete" ? request.revision : request.key;
  return db.prepare("DELETE FROM module_source_refs WHERE module_id=?" + (key === undefined ? "" : " AND source_key=?") + " RETURNING sha256")
    .all(moduleId, ...(key === undefined ? [] : [String(key)])).map(row => String(row.sha256));
}

export function bookshelfRequest(workspace: string, route: string, body: unknown) {
  const root = shelfRoot();
  if (route === "stage") return stage(root, body);
  const db = openLibrary(root, workspace);
  try {
    switch (route) {
      case "status":
        validate(z.object({}).strict(), body);
        return { bookshelf: 1 };
      case "get": {
        const { moduleId, revision } = validate(get, body);
        return readModule(db, moduleId, revision);
      }
      case "list": {
        const { moduleId, latestOnly = true } = validate(list, body);
        const rows = db.prepare(`SELECT id,revision,module_json,source_text FROM modules m WHERE 1
          ${moduleId ? "AND id=?" : ""}
          ${latestOnly ? "AND revision=(SELECT MAX(revision) FROM modules WHERE id=m.id)" : ""}
          ORDER BY ${moduleId ? "revision DESC" : "updated_at DESC,id ASC,revision DESC"}`).all(...(moduleId ? [moduleId] : []));
        return rows.map(moduleRow);
      }
      case "metadata":
      case "pdf": {
        const { moduleId, key } = validate(lookup, body);
        const meta = metadata(db, moduleId, key);
        if (route === "metadata") return meta;
        if (!meta) throw new BookshelfError(404, "ORIGINAL_NOT_FOUND", "没有绑定的 PDF 原件");
        const hash = meta.sha256.toLowerCase();
        return verifyFile(pdfPath(root, hash), hash, meta.byteLength);
      }
      case "write": {
        const request = validate(write, body);
        const garbage = transaction(db, () => commit(db, root, request));
        // 先持久化删除，再持锁复查跨修订引用。清理失败只留下孤立文件，不反转已提交的结果。
        if (garbage.length) {
          try {
            transaction(db, () => {
              for (const hash of new Set(garbage)) {
                if (!db.prepare("SELECT 1 FROM module_source_refs WHERE sha256=? LIMIT 1").get(hash)) {
                  const path = pdfPath(root, hash);
                  if (existsSync(path)) unlinkSync(path);
                }
              }
            });
          } catch { /* 保留无法安全回收的文件。 */ }
        }
        return { ok: true };
      }
      default: throw new BookshelfError(404, "ROUTE_NOT_FOUND", "未知书架操作");
    }
  } finally { db.close(); }
}
