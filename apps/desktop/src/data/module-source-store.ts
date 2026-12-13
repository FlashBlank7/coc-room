import {
  anyModulePackageSchema, buildOriginalSourceExtension, entityIdSchema, extractModuleV2Blueprint,
  getModuleOriginalSource, originalSourceV1Schema, type AnyModulePackage, type OriginalSourceV1,
} from "@coc-room/protocol";
import type { RawStoredModule } from "./repository";

// 原件属于 KP 本机书架，既不是房间媒体，也不能把二进制放进模组扩展。
export type OriginalSourceKey = number | string;
export interface ModuleOriginalSource {
  fileName: string;
  mimeType: "application/pdf";
  bytes: Uint8Array;
  sha256?: string;
  pageCount?: number;
}
export type LoadedOriginalSource = OriginalSourceV1 & { bytes: Uint8Array };
export interface ModuleSourceStore {
  saveModuleOriginalSource(moduleId: string, key: OriginalSourceKey, source: ModuleOriginalSource): Promise<OriginalSourceV1>;
  loadModuleOriginalSource(moduleId: string, key: OriginalSourceKey): Promise<LoadedOriginalSource | undefined>;
  deleteModuleOriginalSource(moduleId: string, key: OriginalSourceKey): Promise<void>;
}

export interface ModuleSaveOptions {
  /** 0 表示期望书架中尚无此模组。 */
  expectedBaseRevision?: number;
  originalSource?: ModuleOriginalSource;
}
export type ModuleSaveInput = RawStoredModule & ModuleSaveOptions;
export type ModuleSaveMode = "restore" | ModuleSaveOptions;

export class ModuleRevisionConflictError extends Error {
  readonly code = "MODULE_REVISION_CONFLICT";
  constructor(readonly expectedBaseRevision: number, readonly actualRevision: number) {
    super("MODULE_REVISION_CONFLICT：草稿基于 v" + expectedBaseRevision + "，书架已变为 v" + actualRevision + "。请保留草稿并核对版本。");
    this.name = "ModuleRevisionConflictError";
  }
}

export function checkSourceKey(moduleId: string, key: OriginalSourceKey): OriginalSourceKey {
  entityIdSchema.parse(moduleId);
  if (typeof key === "string" && /^[a-f0-9]{64}$/i.test(key)) return key.toLowerCase();
  if (typeof key === "number" && Number.isSafeInteger(key) && key > 0) return key;
  throw new Error("原件索引必须是正整数修订号或 SHA-256");
}

// 摘要始终基于 PDF 原始字节。计算前截取独立副本，避免异步期间被调用方改写。
export async function verifyOriginalSource(input: ModuleOriginalSource, key?: OriginalSourceKey): Promise<{
  original: OriginalSourceV1; bytes: Uint8Array<ArrayBuffer>;
}> {
  if (!ArrayBuffer.isView(input.bytes) || Object.prototype.toString.call(input.bytes) !== "[object Uint8Array]" ||
      input.bytes.byteLength > 200 * 1024 * 1024 || String.fromCharCode(...input.bytes.subarray(0, 5)) !== "%PDF-") {
    throw new Error("请提供不超过 200 MiB 的 PDF 原件");
  }
  const bytes = new Uint8Array(input.bytes);
  const { fileName, mimeType, sha256: expected, pageCount } = input;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const sha256 = Array.from(hash, b => b.toString(16).padStart(2, "0")).join("");
  if ((expected !== undefined && expected.toLowerCase() !== sha256) ||
      (typeof key === "string" && key.toLowerCase() !== sha256)) throw new Error("PDF 原件 SHA-256 校验失败");
  const original = originalSourceV1Schema.parse({ fileName, mimeType, byteLength: bytes.length, sha256,
    ...(pageCount !== undefined && { pageCount }) });
  return { original, bytes };
}

export async function checkedOriginalRead(metadata: unknown, bytes: Uint8Array): Promise<LoadedOriginalSource> {
  const original = originalSourceV1Schema.parse(metadata);
  if (bytes.byteLength !== original.byteLength) throw new Error("PDF 原件长度校验失败");
  const verified = await verifyOriginalSource({ ...original, bytes });
  return { ...original, bytes: verified.bytes };
}

// 相同文件可以跨修订改名，但不能通过重复绑定改写同一修订的元数据。
export function assertSameOriginal(declared: OriginalSourceV1, original: OriginalSourceV1) {
  if (declared.sha256.toLowerCase() !== original.sha256.toLowerCase() || declared.byteLength !== original.byteLength ||
      declared.fileName !== original.fileName || declared.pageCount !== original.pageCount) {
    throw new Error("PDF 与原件摘要或元数据不一致");
  }
}

export function assertOriginalMatches(pkg: AnyModulePackage, original: OriginalSourceV1): void {
  const declared = getModuleOriginalSource(pkg);
  if (declared) assertSameOriginal(declared, original);
  if (pkg.schemaVersion === 2) {
    const pdfs = pkg.sourceDocuments.filter(doc => doc.mediaType === "application/pdf");
    if (pdfs.length && !pdfs.some(doc => doc.fileSha256.toLowerCase() === original.sha256.toLowerCase())) {
      throw new Error("PDF 与 V2 文件摘要不一致");
    }
  }
}

// 可先绑定原件再提交修订。补戳只作用于新包副本，历史包和原样恢复的备份保持不可变。
export function stampBoundOriginal(pkg: AnyModulePackage, bound: OriginalSourceV1, restore: boolean) {
  assertOriginalMatches(pkg, bound);
  if (!restore && !getModuleOriginalSource(pkg)) {
    pkg.extensions = { ...pkg.extensions, ...buildOriginalSourceExtension(bound) };
  }
}

// 只序列化权威蓝图和原文。CAS 以打开草稿时冻结的基线分配版本，写事务内再验证基线。
export async function prepareModuleSave(input: ModuleSaveInput, mode?: ModuleSaveMode) {
  const opts = typeof mode === "object" ? mode : undefined;
  if (opts?.expectedBaseRevision !== undefined && input.expectedBaseRevision !== undefined &&
      input.expectedBaseRevision !== opts.expectedBaseRevision) throw new Error("模组保存基线冲突");
  const expectedBaseRevision = opts?.expectedBaseRevision === undefined ? input.expectedBaseRevision : opts.expectedBaseRevision;
  const restore = mode === "restore";
  if (expectedBaseRevision !== undefined && (restore || !Number.isSafeInteger(expectedBaseRevision) ||
      expectedBaseRevision < 0 || expectedBaseRevision >= Number.MAX_SAFE_INTEGER)) throw new Error("模组保存基线无效");
  const pkg = structuredClone(anyModulePackageSchema.parse(extractModuleV2Blueprint(input.package) ?? input.package));
  if (expectedBaseRevision !== undefined) pkg.revision = expectedBaseRevision + 1;
  checkSourceKey(pkg.moduleId, pkg.revision);
  const sourceText = input.sourceText;
  if (typeof sourceText !== "string") throw new Error("模组原文必须是字符串");
  if (opts?.originalSource !== undefined && input.originalSource !== undefined) throw new Error("请只提供一份 PDF 原件");
  const source = opts?.originalSource === undefined ? input.originalSource : opts.originalSource;
  const declared = getModuleOriginalSource(pkg);
  const upload = source === undefined ? undefined : await verifyOriginalSource({
    ...source, pageCount: source.pageCount ?? declared?.pageCount,
  });
  if (upload) {
    assertOriginalMatches(pkg, upload.original);
    pkg.extensions = { ...pkg.extensions, ...buildOriginalSourceExtension(upload.original) };
  }
  const original = getModuleOriginalSource(pkg);
  if (original) assertOriginalMatches(pkg, original);
  return { stored: { package: pkg, sourceText }, expectedBaseRevision, restore, original, upload };
}

export function assertModuleHead(current: number, revision: number, expected?: number): void {
  if (expected !== undefined && current !== expected) throw new ModuleRevisionConflictError(expected, current);
  if (revision <= current) throw new Error("模组修订号必须高于已保存的 v" + current);
}
