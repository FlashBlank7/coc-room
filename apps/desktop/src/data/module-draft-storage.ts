import { anyModulePackageSchema, extractModuleV2Blueprint } from "@coc-room/protocol";
import { z } from "zod";
import type { StoredModuleDraft } from "./repository";

export const MODULE_WORKSPACE_STORAGE_KEY = "coc-room.module-workspaces.v1";
export const MODULE_WORKSPACE_SCHEMA_VERSION = 1;

const identityPart = z.string().min(1).refine((value) => value.trim().length > 0, "Identity must not be blank");
const revision = z.number().int().nonnegative().safe();
const timestamp = z.string().datetime({ offset: true });

export const moduleStagedSourceSchema = z.object({
  mode: z.enum(["aid", "reference"]),
  rawText: z.string().optional(),
  nativeSourcePath: z.string().optional(),
  fileName: z.string().optional(),
  selectedFileName: z.string().optional(),
  pdfSelectedPages: z.array(z.number().int().positive().safe()).optional(),
}).passthrough();

export const moduleGuideNoteDraftSchema = z.object({
  text: z.string(),
  kind: z.string().optional(),
  updatedAt: timestamp,
}).passthrough();

export function moduleGuideNoteDraftKey(moduleId: string, moduleRevision: number, sceneId: string, noteId: string): string {
  const encode = (value: string) => encodeURIComponent(identityPart.parse(value));
  return `${encode(moduleId)}:${revision.parse(moduleRevision)}:${encode(sceneId)}:${encode(noteId)}`;
}

function isGuideNoteDraftKey(key: string, moduleId: string | null): boolean {
  if (moduleId === null) return false;
  const parts = key.split(":");
  if (parts.length !== 4) return false;
  const [modulePart, revisionPart, scenePart, notePart] = parts as [string, string, string, string];
  if (!/^(0|[1-9]\d*)$/.test(revisionPart)) return false;
  try {
    return decodeURIComponent(modulePart) === moduleId
      && moduleGuideNoteDraftKey(moduleId, Number(revisionPart), decodeURIComponent(scenePart), decodeURIComponent(notePart)) === key;
  } catch { return false; }
}

const checkpointFieldsSchema = z.object({
  schemaVersion: z.literal(MODULE_WORKSPACE_SCHEMA_VERSION),
  moduleId: identityPart.nullable(),
  draftId: identityPart,
  baseRevision: revision.nullable(),
  shelfBacked: z.boolean().optional(),
  updatedAt: timestamp,
  activeStep: z.enum(["source", "parse", "review", "saved", "room"]),
  reviewSection: z.enum(["structured", "json", "guide"]),
  stagedSource: moduleStagedSourceSchema.nullable(),
  // 旧检查点可省略；有值时只接受布尔值，避免把待解析来源当成已采用的草稿原文。
  sourcePending: z.boolean().optional(),
  // 分区草稿只保留正在修改的文本。整包对象始终由 lastValidPackage 独立校验。
  sectionDrafts: z.record(z.string().min(1).refine(key => key !== "__proto__"), z.string()).optional(),
  rawJsonBuffer: z.string().nullable(),
  rawJsonRevision: revision,
  isJsonValid: z.boolean(),
  lastValidPackage: anyModulePackageSchema.nullable(),
  reparseCandidate: anyModulePackageSchema.nullable(),
  // Validate raw record keys before Zod can omit the special __proto__ key.
  guideNoteDrafts: z.record(z.string().refine((key) => key !== "__proto__", "Expected moduleId:revision:sceneId:noteId"), moduleGuideNoteDraftSchema),
}).passthrough();
export const moduleWorkspaceCheckpointSchema = checkpointFieldsSchema.superRefine((value, context) => {
  if (value.shelfBacked && (!value.moduleId || !value.baseRevision || value.lastValidPackage !== null ||
      value.rawJsonBuffer !== null || value.draftDirty || value.sourcePending || value.reparseCandidate)) {
    context.addIssue({ code: "custom", path: ["shelfBacked"], message: "Expected an exact saved revision without a replacement package" });
  }
  if (value.lastValidPackage && value.lastValidPackage.moduleId !== value.moduleId) {
    context.addIssue({ code: "custom", path: ["lastValidPackage", "moduleId"], message: "Package belongs to another workspace module" });
  }
  if (value.isJsonValid && value.rawJsonBuffer !== null) {
    try {
      if (!anyModulePackageSchema.safeParse(JSON.parse(value.rawJsonBuffer)).success) throw new Error();
    } catch {
      context.addIssue({ code: "custom", path: ["isJsonValid"], message: "Raw JSON does not contain a valid module package" });
    }
  }
  for (const key of Object.keys(value.guideNoteDrafts)) {
    if (!isGuideNoteDraftKey(key, value.moduleId)) {
      context.addIssue({ code: "custom", path: ["guideNoteDrafts", key], message: "Expected moduleId:revision:sceneId:noteId" });
    }
  }
});

export type ModuleWorkspaceCheckpoint = z.infer<typeof moduleWorkspaceCheckpointSchema>;
export type ModuleWorkspaceIdentity = Pick<ModuleWorkspaceCheckpoint, "moduleId" | "draftId">;
export type ModuleGuideNoteDraft = z.infer<typeof moduleGuideNoteDraftSchema>;

export function moduleWorkspaceKey(identity: ModuleWorkspaceIdentity): string {
  return JSON.stringify([identityPart.nullable().parse(identity.moduleId), identityPart.parse(identity.draftId)]);
}

// Unknown workspace versions remain opaque entries. They are never rewritten by
// an older client, and do not prevent another module from leaving a checkpoint.
const envelopeSchema = z.object({
  schemaVersion: z.literal(MODULE_WORKSPACE_SCHEMA_VERSION),
  activeWorkspaceKey: z.string().nullable(),
  activeWorkspaceByModule: z.record(z.string()),
  workspaces: z.record(z.unknown()),
}).passthrough();
type Envelope = z.infer<typeof envelopeSchema>;
export type ModuleWorkspaceStorage = Pick<Storage, "getItem" | "setItem">;
export type ModuleWorkspaceSaveResult = { ok: true; checkpoint: ModuleWorkspaceCheckpoint }
  | { ok: false; preservedPrevious: true; error: ModuleDraftStorageError };

function defineOwn(out: object, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true });
}

function copyOwn<T extends object>(out: T, from: object | null | undefined, omit: readonly string[] = []): T {
  for (const [key, value] of Object.entries(from ?? {})) {
    if (!omit.includes(key)) defineOwn(out, key, value);
  }
  return out;
}

function withUnknownMetadata<T extends object>(parsed: T, raw: object | null | undefined, knownFields: readonly string[]): T {
  return copyOwn(copyOwn({} as T, raw, knownFields), parsed);
}

const checkpointFields = Object.keys(checkpointFieldsSchema.shape);
const stagedSourceFields = Object.keys(moduleStagedSourceSchema.shape);
const guideNoteFields = Object.keys(moduleGuideNoteDraftSchema.shape);

export class ModuleDraftStorageError extends Error {
  constructor(public readonly reason: "invalid" | "unsupported-version" | "storage", message: string) {
    super(message);
    this.name = "ModuleDraftStorageError";
  }
}

function parseCheckpoint(value: unknown): ModuleWorkspaceCheckpoint {
  if (value && typeof value === "object" && "schemaVersion" in value
    && value.schemaVersion !== MODULE_WORKSPACE_SCHEMA_VERSION) {
    throw new ModuleDraftStorageError("unsupported-version", "This module workspace was saved by another version; it has been preserved.");
  }
  const parsed = moduleWorkspaceCheckpointSchema.safeParse(value);
  if (!parsed.success) throw new ModuleDraftStorageError("invalid", parsed.error.message);
  // Zod validates known fields and hydrates defaults, but drops own __proto__
  // properties even in passthrough objects. Recover metadata from the input.
  const raw = value as ModuleWorkspaceCheckpoint;
  const checkpoint = withUnknownMetadata(parsed.data, raw, checkpointFields);
  if (checkpoint.stagedSource) checkpoint.stagedSource = withUnknownMetadata(checkpoint.stagedSource, raw.stagedSource, stagedSourceFields);
  for (const [key, note] of Object.entries(checkpoint.guideNoteDrafts)) {
    defineOwn(checkpoint.guideNoteDrafts, key, withUnknownMetadata(note, raw.guideNoteDrafts[key], guideNoteFields));
  }
  return checkpoint;
}

/** Single setItem commits checkpoints and pointers together; quota failure leaves both untouched. */
export class ModuleDraftStorage {
  constructor(private readonly storage: ModuleWorkspaceStorage = globalThis.localStorage,
    private readonly storageKey = MODULE_WORKSPACE_STORAGE_KEY) {}

  private read(): Envelope {
    let raw: string | null;
    try { raw = this.storage.getItem(this.storageKey); }
    catch { throw new ModuleDraftStorageError("storage", "Module workspace storage could not be read."); }
    if (raw === null) return { schemaVersion: 1, activeWorkspaceKey: null, activeWorkspaceByModule: {}, workspaces: {} };
    let value: unknown;
    try { value = JSON.parse(raw); }
    catch { throw new ModuleDraftStorageError("invalid", "Module workspace storage is invalid; it has been preserved."); }
    if (value && typeof value === "object" && "schemaVersion" in value && value.schemaVersion !== 1) {
      throw new ModuleDraftStorageError("unsupported-version", "Module workspace storage uses another version; it has been preserved.");
    }
    const parsed = envelopeSchema.safeParse(value);
    if (!parsed.success) throw new ModuleDraftStorageError("invalid", parsed.error.message);
    // Validation is not a migration. Retain the original JSON object, including
    // unknown fields and own record keys such as __proto__ that Zod omits.
    const envelope = value as Envelope;
    for (const key of [envelope.activeWorkspaceKey, ...Object.values(envelope.activeWorkspaceByModule)]) {
      if (key !== null && !Object.hasOwn(envelope.workspaces, key)) {
        throw new ModuleDraftStorageError("invalid", "Module workspace pointer has no checkpoint; storage has been preserved.");
      }
    }
    for (const [moduleId, key] of Object.entries(envelope.activeWorkspaceByModule)) {
      const checkpoint = envelope.workspaces[key];
      if (!checkpoint || typeof checkpoint !== "object" || !("moduleId" in checkpoint) || checkpoint.moduleId !== moduleId) {
        throw new ModuleDraftStorageError("invalid", "Module workspace pointer belongs to another module; storage has been preserved.");
      }
    }
    return envelope;
  }

  private write(envelope: Envelope): void {
    try { this.storage.setItem(this.storageKey, JSON.stringify(envelope)); }
    catch { throw new ModuleDraftStorageError("storage", "Module checkpoint could not be saved; the previous checkpoint and pointers are unchanged."); }
  }

  get(identity: ModuleWorkspaceIdentity): ModuleWorkspaceCheckpoint | undefined {
    const envelope = this.read();
    const key = moduleWorkspaceKey(identity);
    return Object.hasOwn(envelope.workspaces, key) ? this.checkKey(key, envelope.workspaces[key]) : undefined;
  }

  private checkKey(key: string, value: unknown): ModuleWorkspaceCheckpoint {
    const checkpoint = parseCheckpoint(value);
    if (moduleWorkspaceKey(checkpoint) !== key) throw new ModuleDraftStorageError("invalid", "Module workspace identity does not match its key.");
    return checkpoint;
  }

  getActive(moduleId?: string): ModuleWorkspaceCheckpoint | undefined {
    const envelope = this.read();
    const key = moduleId === undefined ? envelope.activeWorkspaceKey
      : Object.hasOwn(envelope.activeWorkspaceByModule, moduleId) ? envelope.activeWorkspaceByModule[moduleId] : undefined;
    return key == null ? undefined : this.checkKey(key, envelope.workspaces[key]);
  }

  list(): ModuleWorkspaceCheckpoint[] {
    return Object.entries(this.read().workspaces).flatMap(([key, value]) => {
      try { return [this.checkKey(key, value)]; }
      catch { return []; } // Opaque entries remain in storage and are not mistaken for editable drafts.
    });
  }

  save(candidate: ModuleWorkspaceCheckpoint, options: { activate?: boolean } = {}): ModuleWorkspaceCheckpoint {
    const checkpoint = parseCheckpoint(candidate);
    const key = moduleWorkspaceKey(checkpoint);
    const envelope = this.read();
    const existing = Object.hasOwn(envelope.workspaces, key) ? this.checkKey(key, envelope.workspaces[key]) : undefined;
    // Preserve fields this client does not know, including nested source/note metadata.
    const merged = withUnknownMetadata(checkpoint, existing, checkpointFields);
    if (checkpoint.stagedSource) merged.stagedSource = withUnknownMetadata(checkpoint.stagedSource, existing?.stagedSource, stagedSourceFields);
    merged.guideNoteDrafts = {};
    for (const [noteKey, note] of Object.entries(checkpoint.guideNoteDrafts)) {
      defineOwn(merged.guideNoteDrafts, noteKey, withUnknownMetadata(note, existing?.guideNoteDrafts[noteKey], guideNoteFields));
    }
    const result = structuredClone(merged);
    defineOwn(envelope.workspaces, key, merged);
    if (options.activate !== false) this.pointTo(envelope, key, merged.moduleId);
    this.write(envelope);
    return result;
  }

  trySave(candidate: ModuleWorkspaceCheckpoint, options: { activate?: boolean } = {}): ModuleWorkspaceSaveResult {
    try { return { ok: true, checkpoint: this.save(candidate, options) }; }
    catch (cause) {
      return { ok: false, preservedPrevious: true, error: cause instanceof ModuleDraftStorageError ? cause
        : new ModuleDraftStorageError("invalid", cause instanceof Error ? cause.message : String(cause)) };
    }
  }

  private pointTo(envelope: Envelope, key: string, moduleId: string | null): void {
    envelope.activeWorkspaceKey = key;
    if (moduleId !== null) defineOwn(envelope.activeWorkspaceByModule, moduleId, key);
  }

  activate(identity: ModuleWorkspaceIdentity): void {
    const envelope = this.read();
    const key = moduleWorkspaceKey(identity);
    const checkpoint = this.checkKey(key, envelope.workspaces[key]);
    this.pointTo(envelope, key, checkpoint.moduleId);
    this.write(envelope);
  }

  /** Explicit deletion only; browsing, saving a package and reparsing never call it implicitly. */
  remove(identity: ModuleWorkspaceIdentity): void {
    const envelope = this.read();
    const key = moduleWorkspaceKey(identity);
    if (!Object.hasOwn(envelope.workspaces, key)) return;
    this.checkKey(key, envelope.workspaces[key]);
    delete envelope.workspaces[key];
    if (envelope.activeWorkspaceKey === key) envelope.activeWorkspaceKey = null;
    for (const [moduleId, value] of Object.entries(envelope.activeWorkspaceByModule)) {
      if (value === key) delete envelope.activeWorkspaceByModule[moduleId];
    }
    this.write(envelope);
  }

  /** Copy only: caller retains the repository's legacy active-module-editor recovery slot. */
  importLegacyDraft(legacy: StoredModuleDraft): ModuleWorkspaceCheckpoint {
    const checkpoint = moduleWorkspaceFromLegacyDraft(legacy);
    const existing = this.get(checkpoint);
    return existing ?? this.save(checkpoint);
  }
}

export function moduleWorkspaceFromLegacyDraft(legacy: StoredModuleDraft): ModuleWorkspaceCheckpoint {
  const pkg = structuredClone(extractModuleV2Blueprint(legacy.package) ?? legacy.package);
  return parseCheckpoint({
    schemaVersion: 1, moduleId: pkg.moduleId, draftId: legacy.draftId, baseRevision: pkg.revision,
    updatedAt: legacy.updatedAt, activeStep: "review", reviewSection: "structured",
    stagedSource: { mode: "aid", rawText: legacy.sourceText, fileName: legacy.sourceName },
    rawJsonBuffer: null, rawJsonRevision: 0, isJsonValid: true,
    lastValidPackage: pkg, reparseCandidate: null, guideNoteDrafts: {},
    legacyWarnings: structuredClone(legacy.warnings),
  });
}
