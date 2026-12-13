import {
  anyModulePackageSchema,
  asModulePackageV1View,
  assetDescriptorV1Schema,
  boardV1Schema,
  extractModuleV2Blueprint,
  isModulePackageV2,
  modulePackageSchema,
  validateModulePackageV2TextSpans,
  type AnyModulePackage,
  type AssetDescriptorV1,
  type BoardV1,
  type ModulePackageV1,
  type ModulePackageV2,
} from "@coc-room/protocol";
import { unzipSync, zipSync } from "fflate";
import { z } from "zod";
import type { QuantizedPassageVectorsV2 } from "../ai/module-retrieval/hybrid-graph-rag";

const MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
const MAX_PACKAGE_ENTRIES = 4_096;
const MAX_COMPRESSION_RATIO = 200;
const MANIFEST_PATH = "manifest.json";
const MODULE_PATH = "module.json";
const SOURCE_PATH = "source.txt";
const ORIGINAL_PATH = "sources/original.pdf";
const MAX_PDF_BYTES = 200 * 1024 * 1024;
const VECTORS_PATH = "vectors.json";
export const COCMOD_CONTENTS_EXTENSION = "org.coc-room.package.v1";

const vectorsSchema = z.object({
  model: z.string().min(1),
  dimensions: z.number().int().positive().safe(),
  sourceTextSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  vectors: z.record(z.preprocess(
    value => ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Int8Array]"
      ? Array.from(value as Int8Array) : value,
    z.array(z.number().int().min(-128).max(127)),
  )),
}).strict().refine(index => Object.values(index.vectors).every(vector => vector.length === index.dimensions), {
  path: ["vectors"], message: "Passage vector length must match the declared dimensions",
});

export interface CocmodBoardInput {
  readonly id: string;
  readonly value: BoardV1;
}

export interface CocmodAssetInput extends AssetDescriptorV1 {
  readonly bytes: Uint8Array;
  readonly extension: string;
}

// 原件只随明确选择的私有备份走，不混入房间媒体、蓝图或工作区 JSON。
export interface CocmodOriginalSource {
  readonly fileName: string;
  readonly mimeType: "application/pdf";
  readonly bytes: Uint8Array;
  readonly sha256?: string;
}

const originalManifestSchema = z.object({
  path: z.literal(ORIGINAL_PATH),
  fileName: z.string().max(255).regex(/^[^<>:"/\\|?*\x00-\x1f]+\.pdf$/i),
  mimeType: z.literal("application/pdf"),
  byteLength: z.number().int().positive().max(MAX_PDF_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

function assertPdfBytes(bytes: Uint8Array) {
  if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== "[object Uint8Array]" ||
      bytes.byteLength > MAX_PDF_BYTES || !asciiAt(bytes, 0, "%PDF-")) {
    throw new Error("请提供不超过 200 MiB 的 PDF 原件");
  }
}

async function verifyOriginal(pkg: AnyModulePackage, bytes: Uint8Array, expected?: string) {
  const digest = await sha256Hex(bytes);
  if (expected !== undefined && expected.toLowerCase() !== digest) throw new Error("PDF 原件 SHA-256 校验失败");
  // 原件摘要与 OCR 后的规范文本摘要不可互换。旧 V1 的 contentHash 语义不固定。
  const binding = pkg.extensions["org.coc-room.original-source.v1"];
  if (binding && typeof binding === "object" && "sha256" in binding &&
      (typeof binding.sha256 !== "string" || binding.sha256.toLowerCase() !== digest ||
        ("byteLength" in binding && binding.byteLength !== bytes.length))) {
    throw new Error("PDF 原件与模组绑定的 SHA-256 不一致");
  }
  if (isModulePackageV2(pkg)) {
    const pdfs = pkg.sourceDocuments.filter(doc => doc.mediaType === "application/pdf");
    if (pdfs.length && !pdfs.some(doc => doc.fileSha256.toLowerCase() === digest)) {
      throw new Error("PDF 原件与 V2 蓝图文件摘要不一致");
    }
  }
  return digest;
}

export interface StoredCocmodContentsV1 {
  readonly boards: readonly CocmodBoardInput[];
  readonly assets: readonly (AssetDescriptorV1 & { readonly extension: string })[];
  readonly vectors?: QuantizedPassageVectorsV2;
}

interface CocmodManifest {
  readonly format: "coc-room-module";
  readonly formatVersion: 1 | 2 | 3;
  readonly originalSource?: z.infer<typeof originalManifestSchema>;
  readonly source?: { path: typeof SOURCE_PATH; sha256: string };
  readonly modulePath: typeof MODULE_PATH;
  readonly moduleSchemaVersion: number;
  readonly vectorsPath?: typeof VECTORS_PATH;
  readonly boards: readonly { id: string; path: string }[];
  readonly assets: readonly {
    schemaVersion: 1;
    assetId: string;
    mediaType: string;
    byteLength: number;
    width?: number;
    height?: number;
    durationMs?: number;
    path: string;
  }[];
}

export interface ImportedCocmodPackage {
  readonly originalSource?: CocmodOriginalSource & { readonly sha256: string };
  readonly module: ModulePackageV1;
  readonly modulePackage: ModulePackageV1;
  readonly blueprintV2?: ModulePackageV2;
  readonly vectors?: QuantizedPassageVectorsV2;
  /** Present (possibly empty) only in a portable library backup. */
  readonly sourceText?: string;
  readonly boards: readonly CocmodBoardInput[];
  readonly assets: readonly CocmodAssetInput[];
}

/** Builds the only new module export format. Empty folders remain explicit. */
export async function createCocmodPackage(
  candidate: AnyModulePackage,
  options: {
    readonly originalSource?: CocmodOriginalSource;
    readonly boards?: readonly CocmodBoardInput[];
    readonly assets?: readonly CocmodAssetInput[];
    readonly sourceText?: string;
    readonly vectors?: QuantizedPassageVectorsV2;
  } = {},
): Promise<Uint8Array> {
  const parsed = anyModulePackageSchema.parse(extractModuleV2Blueprint(candidate) ?? candidate);
  const vectors = options.vectors === undefined ? storedVectors(parsed) : vectorsSchema.parse(options.vectors);
  if (vectors && !vectorsMatchBlueprint(parsed, vectors)) {
    throw new Error("Passage vectors require a V2 module with a matching primary source text SHA-256");
  }
  const vectorBytes = vectors === undefined ? undefined : encodeJson(vectors);
  // The standalone vectors.json is the portable copy; keep boards and assets in the extension.
  const modulePackage = withoutStoredVectors(parsed);
  const boards = options.boards ?? [];
  const assets = options.assets ?? [];
  const seenPaths = new Set<string>([MANIFEST_PATH, MODULE_PATH, "boards/", "assets/sha256/"]);

  const boardEntries = boards.map((board) => {
    const id = safePortableId(board.id, "board ID");
    const value = boardV1Schema.parse(board.value);
    if (value.boardId !== id) throw new Error(`Board value ID does not match manifest ID ${id}`);
    const path = `boards/${id}.json`;
    assertUniquePath(seenPaths, path);
    return { id, path, value };
  });
  const assetEntries = [] as Array<CocmodManifest["assets"][number] & { bytes: Uint8Array; extension: string }>;
  for (const asset of assets) {
    const { bytes: assetBytes, extension: assetExtension, ...candidateDescriptor } = asset;
    const descriptor = assetDescriptorV1Schema.parse(candidateDescriptor);
    const hash = parseAssetHash(descriptor.assetId);
    const extension = normalizeExtension(assetExtension);
    const path = `assets/sha256/${hash.slice(0, 2)}/${hash}.${extension}`;
    assertUniquePath(seenPaths, path);
    assertAssetSize(descriptor.mediaType, assetBytes.byteLength);
    if (assetBytes.byteLength !== descriptor.byteLength) throw new Error(`Asset ${descriptor.assetId} length does not match its descriptor`);
    const actualHash = await sha256Hex(assetBytes);
    if (actualHash !== hash) throw new Error(`Asset ${descriptor.assetId} failed SHA-256 verification`);
    assertAssetMimeMatchesBytes(descriptor.mediaType, extension, assetBytes);
    assetEntries.push({
      ...descriptor,
      path,
      bytes: assetBytes,
      extension,
    });
  }

  const source = options.sourceText === undefined ? undefined : copyBytes(new TextEncoder().encode(options.sourceText));
  const sourceDigest = source === undefined ? undefined : await sha256Hex(source);
  if (sourceDigest !== undefined && !backupSourceMatchesBlueprint(modulePackage, sourceDigest)) {
    throw new Error("备份原文与 V2 蓝图原文摘要不一致");
  }
  if (source !== undefined && sourceDigest !== undefined) {
    const normalizedText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
    assertBackupSourceTextSpans(modulePackage, sourceDigest, normalizedText);
  }
  // 先限长，再固定快照，避免等待 Web Crypto 时调用方改写或移交同一块内存。
  const original = options.originalSource;
  if (original) assertPdfBytes(original.bytes);
  const pdfBytes = original && copyBytes(original.bytes);
  const originalSource = original && pdfBytes && originalManifestSchema.parse({
    path: ORIGINAL_PATH, fileName: original.fileName, mimeType: original.mimeType,
    byteLength: pdfBytes.byteLength,
    sha256: await verifyOriginal(modulePackage, pdfBytes, original.sha256),
  });
  const manifest: CocmodManifest = {
    format: "coc-room-module",
    formatVersion: originalSource ? 3 : source === undefined ? 1 : 2,
    ...(originalSource ? { originalSource } : {}),
    ...(sourceDigest === undefined ? {} : { source: { path: SOURCE_PATH, sha256: sourceDigest } }),
    modulePath: MODULE_PATH,
    moduleSchemaVersion: modulePackage.schemaVersion,
    ...(vectorBytes === undefined ? {} : { vectorsPath: VECTORS_PATH }),
    boards: boardEntries.map(({ id, path }) => ({ id, path })),
    assets: assetEntries.map(({ schemaVersion, assetId, mediaType, byteLength, width, height, durationMs, path }) => ({
      schemaVersion,
      assetId,
      mediaType,
      byteLength,
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(durationMs === undefined ? {} : { durationMs }),
      path,
    })),
  };

  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    [MANIFEST_PATH]: encodeJson(manifest),
    [MODULE_PATH]: encodeJson(modulePackage),
    "boards/": new Uint8Array(),
    "assets/sha256/": new Uint8Array(),
  };
  for (const board of boardEntries) files[board.path] = encodeJson(board.value);
  for (const asset of assetEntries) files[asset.path] = copyBytes(asset.bytes);

  // Repetitive source text and vectors can exceed the reader's compression ratio limit.
  if (source !== undefined) files[SOURCE_PATH] = [source, { level: 0 }];
  // PDF 已压缩，直接存储，避免对大原件同步执行第二次压缩。
  if (pdfBytes) files[ORIGINAL_PATH] = [pdfBytes, { level: 0 }];
  if (vectorBytes !== undefined) files[VECTORS_PATH] = [vectorBytes, { level: 0 }];
  const entries = Object.values(files);
  if (entries.length > MAX_PACKAGE_ENTRIES) throw new Error("ZIP entry count is outside allowed limits");
  if (entries.reduce((size, entry) => size + (Array.isArray(entry) ? entry[0].byteLength : entry.byteLength), 0) > MAX_PACKAGE_BYTES) {
    throw new Error("Expanded .cocmod content exceeds 512 MiB");
  }
  let output = zipSync(files, { level: 6 });
  try {
    inspectZipCentralDirectory(output);
  } catch (error) {
    if (!(error instanceof CompressionRatioError)) throw error;
    // Valid repetitive module/board JSON can trigger either the per-entry or total ratio limit.
    output = zipSync(files, { level: 0 });
    inspectZipCentralDirectory(output);
  }
  if (output.byteLength > MAX_PACKAGE_BYTES) throw new Error("The .cocmod package exceeds 512 MiB");
  return output;
}

/** Parses a package only after inspecting its central directory and limits. */
export async function parseCocmodPackage(bytes: Uint8Array): Promise<ImportedCocmodPackage> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PACKAGE_BYTES) {
    throw new Error("The .cocmod package must be between 1 byte and 512 MiB");
  }
  const inspected = inspectZipCentralDirectory(bytes);
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes);
  } catch (error) {
    throw new Error("Invalid or unsupported .cocmod ZIP data", { cause: error });
  }
  if (Object.keys(files).length !== inspected.size) throw new Error("ZIP entry directory is inconsistent");
  for (const [path, metadata] of inspected) {
    const file = files[path];
    if (file === undefined || file.byteLength !== metadata.expandedBytes) {
      throw new Error(`ZIP entry size mismatch for ${path}`);
    }
  }

  const manifest = parseManifest(requireFile(files, MANIFEST_PATH));
  const parsed = anyModulePackageSchema.parse(parseJsonFile(requireFile(files, MODULE_PATH), MODULE_PATH));
  if (manifest.moduleSchemaVersion !== parsed.schemaVersion) {
    throw new Error("Manifest and module schema versions do not match");
  }

  const expectedPaths = new Set([MANIFEST_PATH, MODULE_PATH, "boards/", "assets/sha256/"]);
  let originalSource: ImportedCocmodPackage["originalSource"];
  if (manifest.originalSource) {
    const { path, byteLength, ...metadata } = manifest.originalSource;
    assertUniquePath(expectedPaths, path);
    const pdf = requireFile(files, path);
    if (pdf.byteLength !== byteLength) throw new Error("PDF 原件长度校验失败");
    assertPdfBytes(pdf);
    await verifyOriginal(parsed, pdf, metadata.sha256);
    originalSource = { ...metadata, bytes: pdf };
  }
  let vectors: QuantizedPassageVectorsV2 | undefined;
  if (manifest.vectorsPath) {
    expectedPaths.add(VECTORS_PATH);
    vectors = vectorsSchema.parse(parseJsonFile(requireFile(files, VECTORS_PATH), VECTORS_PATH));
    if (!vectorsMatchBlueprint(parsed, vectors)) {
      throw new Error("Passage vectors do not match the V2 primary source text SHA-256");
    }
  }
  let sourceText: string | undefined;
  if (manifest.source) {
    expectedPaths.add(SOURCE_PATH);
    const source = requireFile(files, SOURCE_PATH);
    if (await sha256Hex(source) !== manifest.source.sha256) throw new Error("模组备份原文校验失败");
    const normalizedText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
    sourceText = normalizedText;
    assertBackupSourceTextSpans(parsed, manifest.source.sha256, normalizedText);
  }
  const boards = manifest.boards.map((entry) => {
    const id = safePortableId(entry.id, "board ID");
    if (entry.path !== `boards/${id}.json`) throw new Error(`Board path does not match ID ${id}`);
    assertUniquePath(expectedPaths, entry.path);
    const value = boardV1Schema.parse(parseJsonFile(requireFile(files, entry.path), entry.path));
    if (value.boardId !== id) throw new Error(`Board value ID does not match manifest ID ${id}`);
    return { id, value };
  });

  const assets: CocmodAssetInput[] = [];
  for (const entry of manifest.assets) {
    const hash = parseAssetHash(entry.assetId);
    if (!entry.path.startsWith(`assets/sha256/${hash.slice(0, 2)}/${hash}.`)) {
      throw new Error(`Asset path does not match hash ${entry.assetId}`);
    }
    assertUniquePath(expectedPaths, entry.path);
    const assetBytes = requireFile(files, entry.path);
    if (assetBytes.byteLength !== entry.byteLength) throw new Error(`Asset length mismatch for ${entry.assetId}`);
    assertAssetSize(entry.mediaType, assetBytes.byteLength);
    if (await sha256Hex(assetBytes) !== hash) throw new Error(`Asset hash mismatch for ${entry.assetId}`);
    const extension = entry.path.slice(entry.path.lastIndexOf(".") + 1).toLowerCase();
    assertAssetMimeMatchesBytes(entry.mediaType, extension, assetBytes);
    const { path: _path, ...descriptor } = entry;
    assets.push({
      ...assetDescriptorV1Schema.parse({ ...descriptor, assetId: `sha256:${hash}` }),
      bytes: assetBytes,
      extension,
    });
  }

  for (const path of inspected.keys()) {
    if (!expectedPaths.has(path)) throw new Error(`Unexpected package entry: ${path}`);
  }
  const modulePackage = asModulePackageV1View(parsed);
  return { module: modulePackage, modulePackage, boards, assets,
    ...(originalSource ? { originalSource } : {}),
    ...(isModulePackageV2(parsed) ? { blueprintV2: parsed } : {}),
    ...(sourceText === undefined ? {} : { sourceText }),
    ...(vectors === undefined ? {} : { vectors }),
  };
}

export { createCocmodPackage as exportCocmodPackage, parseCocmodPackage as importCocmodPackage };

export function withStoredCocmodContents(
  candidate: ModulePackageV1,
  contents: StoredCocmodContentsV1,
): ModulePackageV1 {
  const modulePackage = modulePackageSchema.parse(candidate);
  const boards = contents.boards.map(({ id, value }) => {
    const board = boardV1Schema.parse(value);
    if (safePortableId(id, "board ID") !== board.boardId) throw new Error(`Board value ID does not match ${id}`);
    return { id, value: board };
  });
  const assets = contents.assets.map((asset) => {
    const { extension, ...candidateDescriptor } = asset;
    return {
      ...assetDescriptorV1Schema.parse(candidateDescriptor),
      extension: normalizeExtension(extension),
    };
  });
  const blueprint = extractModuleV2Blueprint(candidate);
  const vectors = contents.vectors === undefined ? storedVectors(blueprint) : vectorsSchema.parse(contents.vectors);
  const extensions = { ...modulePackage.extensions, [COCMOD_CONTENTS_EXTENSION]: {
    boards, assets, ...(vectors && vectorsMatchBlueprint(blueprint, vectors) ? { vectors } : {}),
  } };
  return blueprint ? asModulePackageV1View({ ...blueprint, extensions })
    : modulePackageSchema.parse({ ...modulePackage, extensions });
}

export function storedCocmodContents(candidate: ModulePackageV1): StoredCocmodContentsV1 {
  const modulePackage = modulePackageSchema.parse(candidate);
  const value = modulePackage.extensions[COCMOD_CONTENTS_EXTENSION];
  if (value === undefined) return { boards: [], assets: [] };
  if (typeof value !== "object" || value === null) throw new Error("Stored .cocmod contents are malformed");
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.boards) || !Array.isArray(record.assets)) throw new Error("Stored .cocmod contents are malformed");
  const boards = record.boards.map((entry) => {
    if (typeof entry !== "object" || entry === null) throw new Error("Stored .cocmod board is malformed");
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string") throw new Error("Stored .cocmod board ID is malformed");
    const board = boardV1Schema.parse(item.value);
    if (safePortableId(item.id, "board ID") !== board.boardId) throw new Error(`Board value ID does not match ${item.id}`);
    return { id: item.id, value: board };
  });
  const assets = record.assets.map((entry) => {
    if (typeof entry !== "object" || entry === null) throw new Error("Stored .cocmod asset is malformed");
    const item = entry as Record<string, unknown>;
    if (typeof item.extension !== "string") throw new Error("Stored .cocmod asset extension is malformed");
    const { extension, ...candidateDescriptor } = item;
    return {
      ...assetDescriptorV1Schema.parse(candidateDescriptor),
      extension: normalizeExtension(String(extension)),
    };
  });
  const vectors = storedVectors(extractModuleV2Blueprint(candidate));
  return { boards, assets, ...(vectors ? { vectors } : {}) };
}

function storedVectors(pkg: AnyModulePackage | undefined) {
  if (!pkg || !isModulePackageV2(pkg)) return undefined;
  const contents = pkg.extensions[COCMOD_CONTENTS_EXTENSION];
  if (!contents || typeof contents !== "object" || !("vectors" in contents) || contents.vectors === undefined) return undefined;
  const vectors = vectorsSchema.parse(contents.vectors);
  return vectorsMatchBlueprint(pkg, vectors) ? vectors : undefined;
}

function backupSourceMatchesBlueprint(pkg: AnyModulePackage, digest: string): boolean {
  if (!isModulePackageV2(pkg) || pkg.sourceDocuments.length === 0) return true;
  return backupSourceDocuments(pkg, digest).length > 0;
}

function backupSourceDocuments(pkg: ModulePackageV2, digest: string) {
  return pkg.sourceDocuments.filter(source => source.normalizedTextSha256.toLowerCase() === digest.toLowerCase());
}

function assertBackupSourceTextSpans(pkg: AnyModulePackage, digest: string, normalizedText: string): void {
  if (!isModulePackageV2(pkg) || pkg.sourceDocuments.length === 0) return;
  const matchingSources = backupSourceDocuments(pkg, digest);
  if (!matchingSources.length) throw new Error("模组备份原文与 V2 蓝图摘要不一致");
  const sourceTextsById = Object.fromEntries(matchingSources.map(({ id }) => [id, normalizedText]));
  const spans = validateModulePackageV2TextSpans(pkg, sourceTextsById);
  // A backup contains one source.txt even when the blueprint references other documents.
  const unbundledSourceErrors = new Set(pkg.sourceDocuments
    .filter(({ id }) => !Object.hasOwn(sourceTextsById, id))
    .map(({ id }) => `missing normalized source text: ${id}`));
  const errors = spans.errors.filter(error => !unbundledSourceErrors.has(error.split(".sourceId: ", 2)[1] ?? ""));
  if (errors.length) throw new Error(`模组备份原文引用无效：${errors.join("; ")}`);
}

function vectorsMatchBlueprint(blueprint: AnyModulePackage | undefined, vectors: QuantizedPassageVectorsV2): boolean {
  return blueprint !== undefined && isModulePackageV2(blueprint) &&
    blueprint.sourceDocuments[0]?.normalizedTextSha256.toLowerCase() === vectors.sourceTextSha256.toLowerCase();
}

function withoutStoredVectors(modulePackage: AnyModulePackage): AnyModulePackage {
  const contents = modulePackage.extensions[COCMOD_CONTENTS_EXTENSION];
  if (typeof contents !== "object" || contents === null || Array.isArray(contents) || !("vectors" in contents)) return modulePackage;
  const { vectors: _vectors, ...rest } = contents as Record<string, unknown>;
  return anyModulePackageSchema.parse({ ...modulePackage, extensions: {
    ...modulePackage.extensions, [COCMOD_CONTENTS_EXTENSION]: rest,
  } });
}

/** Legacy JSON remains import-only. */
export function parseLegacyCocmodJson(content: string): ModulePackageV1 {
  if (new TextEncoder().encode(content).byteLength > 16 * 1024 * 1024) {
    throw new Error("Legacy .cocmod.json exceeds 16 MiB");
  }
  return modulePackageSchema.parse(JSON.parse(content));
}

class CompressionRatioError extends Error {}

function inspectZipCentralDirectory(bytes: Uint8Array): Map<string, { expandedBytes: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minimumEocd = Math.max(0, bytes.byteLength - 65_557);
  let eocd = -1;
  for (let offset = bytes.byteLength - 22; offset >= minimumEocd; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw new Error("Invalid ZIP: end-of-directory record not found");
  const diskNumber = view.getUint16(eocd + 4, true);
  const directoryDisk = view.getUint16(eocd + 6, true);
  const diskEntryCount = view.getUint16(eocd + 8, true);
  const entryCount = view.getUint16(eocd + 10, true);
  const directoryBytes = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  const commentLength = view.getUint16(eocd + 20, true);
  if (eocd + 22 + commentLength !== bytes.byteLength) throw new Error("Invalid trailing ZIP data");
  if (diskNumber !== 0 || directoryDisk !== 0 || diskEntryCount !== entryCount) {
    throw new Error("Multi-disk ZIP packages are not supported");
  }
  if (entryCount === 0xffff || directoryBytes === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new Error("ZIP64 packages are not supported");
  }
  if (entryCount === 0 || entryCount > MAX_PACKAGE_ENTRIES) throw new Error("ZIP entry count is outside allowed limits");
  if (directoryOffset + directoryBytes !== eocd) throw new Error("ZIP central directory is outside the package");

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const paths = new Map<string, { expandedBytes: number }>();
  const caseFoldedPaths = new Set<string>();
  let offset = directoryOffset;
  let expandedBytes = 0;
  let compressedBytes = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > eocd || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("Invalid ZIP central directory entry");
    }
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const compressed = view.getUint32(offset + 20, true);
    const expanded = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const diskStart = view.getUint16(offset + 34, true);
    const externalAttributes = view.getUint32(offset + 38, true);
    if ((flags & 0x0001) !== 0) throw new Error("Encrypted ZIP entries are not supported");
    if (method !== 0 && method !== 8) throw new Error("Unsupported ZIP compression method");
    if (diskStart !== 0) throw new Error("Multi-disk ZIP entries are not supported");
    const unixMode = externalAttributes >>> 16;
    if ((unixMode & 0xf000) === 0xa000) throw new Error("Symbolic links are not allowed in .cocmod packages");
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    const nextOffset = nameEnd + extraLength + commentLength;
    if (nameEnd > eocd || nextOffset > eocd) throw new Error("ZIP entry exceeds the central directory");
    const path = decoder.decode(bytes.subarray(nameStart, nameEnd));
    assertSafeArchivePath(path);
    if (path === ORIGINAL_PATH && expanded > MAX_PDF_BYTES) throw new Error("PDF 原件超过 200 MiB");
    const caseFoldedPath = path.toLocaleLowerCase("en-US");
    if (paths.has(path) || caseFoldedPaths.has(caseFoldedPath)) {
      throw new Error(`Duplicate package path: ${path}`);
    }
    paths.set(path, { expandedBytes: expanded });
    caseFoldedPaths.add(caseFoldedPath);
    expandedBytes += expanded;
    compressedBytes += compressed;
    if (expandedBytes > MAX_PACKAGE_BYTES) throw new Error("Expanded .cocmod content exceeds 512 MiB");
    if (expanded > 10 * 1024 * 1024 && expanded / Math.max(1, compressed) > MAX_COMPRESSION_RATIO) {
      throw new CompressionRatioError(`Suspicious compression ratio for ${path}`);
    }
    offset = nextOffset;
  }
  if (offset !== directoryOffset + directoryBytes) throw new Error("ZIP central directory size mismatch");
  if (expandedBytes > 10 * 1024 * 1024 && expandedBytes / Math.max(1, compressedBytes) > MAX_COMPRESSION_RATIO) {
    throw new CompressionRatioError("The .cocmod package has a suspicious total compression ratio");
  }
  return paths;
}

function assertAssetMimeMatchesBytes(mediaType: string, extension: string, bytes: Uint8Array): void {
  const normalizedMediaType = mediaType.trim().toLowerCase();
  const matches = (() => {
    switch (normalizedMediaType) {
      case "image/webp":
        return extension === "webp" && bytes.byteLength >= 12 &&
          asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP") &&
          !containsAscii(bytes, "ANIM") && !containsAscii(bytes, "ANMF");
      case "audio/mpeg":
        return extension === "mp3" && (
          asciiAt(bytes, 0, "ID3") ||
          (bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
        );
      case "audio/ogg":
        return (extension === "ogg" || extension === "opus") && asciiAt(bytes, 0, "OggS");
      case "audio/wav":
        return extension === "wav" && bytes.byteLength >= 12 &&
          asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WAVE");
      default:
        return false;
    }
  })();
  if (!matches) throw new Error(`Asset MIME/extension does not match bytes: ${mediaType}`);
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset + text.length > bytes.byteLength) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function containsAscii(bytes: Uint8Array, text: string): boolean {
  for (let offset = 0; offset <= bytes.byteLength - text.length; offset += 1) {
    if (asciiAt(bytes, offset, text)) return true;
  }
  return false;
}

function parseManifest(bytes: Uint8Array): CocmodManifest {
  const value = parseJsonFile(bytes, MANIFEST_PATH);
  if (typeof value !== "object" || value === null) throw new Error("Invalid .cocmod manifest");
  const record = value as Record<string, unknown>;
  if (
    record.format !== "coc-room-module" || (record.formatVersion !== 1 && record.formatVersion !== 2 && record.formatVersion !== 3) ||
    record.modulePath !== MODULE_PATH || !Number.isInteger(record.moduleSchemaVersion) ||
    !Array.isArray(record.boards) || !Array.isArray(record.assets)
  ) throw new Error("Unsupported or malformed .cocmod manifest");
  if (record.formatVersion === 3) originalManifestSchema.parse(record.originalSource);
  else if (record.originalSource !== undefined) throw new Error("旧版模组包包含未声明的 PDF 原件");
  if (record.formatVersion === 2 || (record.formatVersion === 3 && record.source !== undefined)) {
    const source = record.source as Partial<NonNullable<CocmodManifest["source"]>> | undefined;
    if (source?.path !== SOURCE_PATH || typeof source.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(source.sha256)) throw new Error("模组备份缺少有效的原文清单");
  } else if (record.source !== undefined) throw new Error("旧版模组包包含未声明的原文格式");
  if (record.vectorsPath !== undefined && (record.vectorsPath !== VECTORS_PATH || record.moduleSchemaVersion !== 2)) {
    throw new Error("Unsupported .cocmod passage vector manifest entry");
  }
  for (const board of record.boards) {
    if (!isStringRecord(board, ["id", "path"])) throw new Error("Malformed board manifest entry");
  }
  for (const asset of record.assets) {
    if (
      typeof asset !== "object" || asset === null ||
      typeof (asset as Record<string, unknown>).path !== "string"
    ) throw new Error("Malformed asset manifest entry");
    const candidate = { ...(asset as Record<string, unknown>) };
    delete candidate.path;
    if (!assetDescriptorV1Schema.safeParse(candidate).success) throw new Error("Malformed asset manifest entry");
  }
  return value as unknown as CocmodManifest;
}

function requireFile(files: Record<string, Uint8Array>, path: string): Uint8Array {
  const value = files[path];
  if (value === undefined) throw new Error(`Required package entry is missing: ${path}`);
  return value;
}

function parseJsonFile(bytes: Uint8Array, path: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error(`${path} is not valid UTF-8 JSON`, { cause: error });
  }
}

function encodeJson(value: unknown): Uint8Array {
  // jsdom and embedded webviews can expose TextEncoder from a different realm
  // than the one fflate captured at module load. fflate treats a foreign-realm
  // Uint8Array as a nested directory object, producing a corrupt archive.
  return copyBytes(new TextEncoder().encode(`${JSON.stringify(value, null, 2)}\n`));
}

function copyBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function assertSafeArchivePath(path: string): void {
  if (
    path.length === 0 || path.length > 512 || path.includes("\\") || path.includes("\0") ||
    path.startsWith("/") || /^[A-Za-z]:/.test(path) ||
    path.split("/").some((part) => part === ".." || part === ".")
  ) throw new Error(`Unsafe package path: ${path}`);
}

function assertUniquePath(paths: Set<string>, path: string): void {
  assertSafeArchivePath(path);
  if (paths.has(path)) {
    throw new Error(`Duplicate package path: ${path}`);
  }
  paths.add(path);
}

function parseAssetHash(assetId: string): string {
  const match = /^sha256:([0-9a-f]{64})$/.exec(assetId);
  if (!match?.[1]) throw new Error(`Invalid asset ID: ${assetId}`);
  return match[1];
}

function normalizeExtension(extension: string): string {
  const value = extension.trim().toLowerCase().replace(/^\./, "");
  if (!/^[a-z0-9]{1,8}$/.test(value)) throw new Error("Asset extension is invalid");
  return value;
}

function assertAssetSize(mediaType: string, byteLength: number): void {
  const normalized = mediaType.trim().toLowerCase();
  if (normalized === "image/webp" && byteLength > 8 * 1024 * 1024) {
    throw new Error("Image asset exceeds 8 MiB");
  }
  if (normalized.startsWith("audio/") && byteLength > 64 * 1024 * 1024) {
    throw new Error("Audio asset exceeds 64 MiB");
  }
  if (byteLength <= 0 || byteLength > MAX_PACKAGE_BYTES) throw new Error("Asset size is outside package limits");
}

function safePortableId(value: string, label: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error(`${label} is not portable`);
  return value;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const input = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isStringRecord(value: unknown, keys: readonly string[]): boolean {
  return typeof value === "object" && value !== null && keys.every(
    (key) => typeof (value as Record<string, unknown>)[key] === "string",
  );
}
