import { coc7CharacterSchema, type Coc7Character } from "@coc-room/protocol";
import { z } from "zod";

export const CHARACTER_DRAFT_STORAGE_PREFIX = "coc-room:character-draft:v1:";
export const MAX_CHARACTER_DRAFT_STORAGE_CHARS = 512 * 1024;
export const MAX_PRIVATE_NOTES_CHARS = 100_000;

const revisionSchema = z.number().int().nonnegative().safe();
const identifierSchema = z.string().min(1).max(128);
const dateSchema = z.string().refine(value => Number.isFinite(Date.parse(value)), "Invalid checkpoint date");
export const characterDraftScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("personal") }),
  z.object({
    kind: z.literal("room"), roomId: identifierSchema, seatId: identifierSchema,
    tableSeatId: identifierSchema, seatEpoch: revisionSchema,
  }),
]);
export type CharacterDraftScope = z.infer<typeof characterDraftScopeSchema>;

export const characterWizardSessionSchema = z.object({
  draftId: identifierSchema,
  editRevision: revisionSchema,
  entry: z.enum(["selector", "guided", "full"]),
  method: z.enum(["guided", "classic", "ai", "template"]),
  step: revisionSchema,
  returnStep: revisionSchema.nullable(),
  aiDraftState: z.object({
    prompt: z.string().max(100_000), eraHint: z.string().max(240), gender: z.string().max(160),
    randomMode: z.boolean(),
    scopeMask: z.object({
      identity: z.boolean(), characteristics: z.boolean(), occupationAndSkills: z.boolean(),
      weaponsAndGear: z.boolean(), backstory: z.boolean(),
    }),
    candidatePreview: coc7CharacterSchema.nullable(),
  }),
  appliedRollEventIds: z.array(identifierSchema).max(10_000).refine(ids => new Set(ids).size === ids.length, "Duplicate roll event"),
  scope: characterDraftScopeSchema,
});
export type CharacterWizardSession = z.infer<typeof characterWizardSessionSchema>;

/** Known fields are extracted; extra envelope/session metadata never enters the strict card schema. */
const checkpointFieldsSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]), scope: z.string().min(1),
  character: coc7CharacterSchema, privateNotes: z.string().max(MAX_PRIVATE_NOTES_CHARS), savedAt: dateSchema,
  baseRoomUpdatedAt: z.union([dateSchema, z.literal("unknown"), z.null()]).optional(),
  baseRoomRevision: revisionSchema.optional(), baseSeatEpoch: revisionSchema.optional(),
  wizardSession: characterWizardSessionSchema.optional(),
});
const checkpointSchema = checkpointFieldsSchema.superRefine((draft, context) => {
  if (draft.version === 2 && draft.baseRoomUpdatedAt === undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["baseRoomUpdatedAt"], message: "Missing room baseline" });
  }
  if (draft.wizardSession && characterDraftStorageScope(draft.wizardSession.scope) !== draft.scope) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["wizardSession", "scope"], message: "Draft scope mismatch" });
  }
});
export type RecoverableCharacterDraftV1 = z.infer<typeof checkpointSchema>;
export type CharacterDraftCheckpoint = RecoverableCharacterDraftV1;
export type CharacterDraftCheckpointInput = Omit<CharacterDraftCheckpoint, "version" | "scope" | "savedAt"> & { savedAt?: string };
export type CharacterDraftReadResult =
  | { status: "ok"; draft: CharacterDraftCheckpoint }
  | { status: "legacy_candidate"; draft: CharacterDraftCheckpoint }
  | { status: "empty" | "invalid" | "unavailable" | "unsupported_version"; draft: null };
export type CharacterDraftWriteResult =
  | { ok: true; draft: CharacterDraftCheckpoint }
  | { ok: false; preservedPrevious: true; error: Error };
export type RoomEditConditions = { expectedCharacterRevision: number; expectedSeatEpoch?: number };

export function characterDraftStorageScope(scope: CharacterDraftScope): string;
export function characterDraftStorageScope(roomId: string | undefined, localOwnerId?: string): string;
export function characterDraftStorageScope(roomId: string | CharacterDraftScope | undefined, localOwnerId?: string): string {
  if (typeof roomId === "object") {
    const scope = characterDraftScopeSchema.parse(roomId);
    return scope.kind === "personal" ? "personal"
      : `room:${encodeURIComponent(scope.roomId)}:seat:${encodeURIComponent(scope.seatId)}:tableSeat:${encodeURIComponent(scope.tableSeatId)}:epoch:${scope.seatEpoch}`;
  }
  return roomId ? `room:${roomId}:seat:${localOwnerId ?? "unbound"}` : "personal";
}

function scopeString(scope: string | CharacterDraftScope): string {
  return typeof scope === "string" ? scope : characterDraftStorageScope(scope);
}

export function characterDraftStorageKey(scope: string | CharacterDraftScope): string {
  return `${CHARACTER_DRAFT_STORAGE_PREFIX}${encodeURIComponent(scopeString(scope))}`;
}

export function safeSessionStorage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try { return window.sessionStorage; } catch { return undefined; }
}

function readCharacterDraftSnapshot(
  scope: string | CharacterDraftScope, storage: Storage | undefined,
): { result: CharacterDraftReadResult; raw?: Record<string, unknown> } {
  if (!storage) return { result: { status: "unavailable", draft: null } };
  let raw: string | null;
  try { raw = storage.getItem(characterDraftStorageKey(scope)); }
  catch { return { result: { status: "unavailable", draft: null } }; }
  try {
    if (raw === null) {
      if (typeof scope !== "string" && scope.kind === "room") {
        const binding = characterDraftScopeSchema.parse(scope);
        if (binding.kind !== "room") return { result: { status: "empty", draft: null } };
        const legacy = readCharacterDraftCheckpoint(characterDraftStorageScope(binding.roomId, binding.seatId), storage);
        if (legacy.status !== "ok") return { result: legacy };
        // A matching epoch cannot identify the old table seat. Offer the draft for
        // explicit recovery without treating it as the current wizard session.
        if (legacy.draft.baseSeatEpoch !== binding.seatEpoch) return { result: { status: "invalid", draft: null } };
        return { result: { status: "legacy_candidate", draft: legacy.draft } };
      }
      return { result: { status: "empty", draft: null } };
    }
    const candidate: unknown = JSON.parse(raw);
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return { result: { status: "invalid", draft: null } };
    const version = (candidate as Record<string, unknown>).version;
    if (version !== undefined && version !== 1 && version !== 2) return { result: { status: "unsupported_version", draft: null } };
    if (raw.length > MAX_CHARACTER_DRAFT_STORAGE_CHARS) return { result: { status: "invalid", draft: null } };
    const draft = checkpointSchema.parse(candidate);
    if (draft.scope !== scopeString(scope)) return { result: { status: "invalid", draft: null } };
    return { result: { status: "ok", draft }, raw: candidate as Record<string, unknown> };
  } catch { return { result: { status: "invalid", draft: null } }; }
}

/** Reads never delete or rewrite raw bytes, including corrupt and future-version checkpoints. */
export function readCharacterDraftCheckpoint(scope: string | CharacterDraftScope, storage = safeSessionStorage()): CharacterDraftReadResult {
  return readCharacterDraftSnapshot(scope, storage).result;
}

export function readRecoverableCharacterDraft(scope: string | CharacterDraftScope, storage = safeSessionStorage()): RecoverableCharacterDraftV1 | undefined {
  const result = readCharacterDraftCheckpoint(scope, storage);
  return result.status === "ok" ? result.draft : undefined;
}

type MetadataFields = { readonly [key: string]: MetadataFields | undefined };

function metadataFields(shape: z.ZodRawShape, nested: MetadataFields = {}): MetadataFields {
  return Object.fromEntries(Object.keys(shape).map(key => [key, Object.hasOwn(nested, key) ? nested[key] : undefined]));
}

// Only these envelope/session objects accept metadata. Cards, including AI
// candidate previews, remain validated leaves and never merge raw properties.
const checkpointMetadataFields = metadataFields(checkpointFieldsSchema.shape, {
  wizardSession: metadataFields(characterWizardSessionSchema.shape, {
    aiDraftState: metadataFields(characterWizardSessionSchema.shape.aiDraftState.shape, {
      scopeMask: metadataFields(characterWizardSessionSchema.shape.aiDraftState.shape.scopeMask.shape),
    }),
    // All variant fields are known, even when absent from the current variant.
    scope: metadataFields(Object.assign({}, ...characterDraftScopeSchema.options.map(option => option.shape))),
  }),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object"
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function preserveUnknownMetadata(
  previous: unknown, current: Record<string, unknown>, fields: MetadataFields,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const stored = isPlainObject(previous) ? previous : undefined;
  const define = (key: string, value: unknown) => Object.defineProperty(result, key, {
    value, enumerable: true, configurable: true, writable: true,
  });
  for (const [key, value] of Object.entries(stored ?? {})) {
    if (!Object.hasOwn(fields, key)) define(key, value);
  }
  for (const [key, value] of Object.entries(current)) {
    const nested = Object.hasOwn(fields, key) ? fields[key] : undefined;
    define(key, nested && isPlainObject(value)
      ? preserveUnknownMetadata(stored && Object.hasOwn(stored, key) ? stored[key] : undefined, value, nested)
      : value);
  }
  return result;
}

export function writeCharacterDraftCheckpoint(
  scope: string | CharacterDraftScope, input: CharacterDraftCheckpointInput, storage = safeSessionStorage(),
): CharacterDraftWriteResult {
  try {
    if (!storage) throw new Error("Character draft storage is unavailable");
    const key = characterDraftStorageKey(scope);
    // A newer app may own this key. An older app must not silently destroy its checkpoint.
    const { result: previous, raw: stored } = readCharacterDraftSnapshot(scopeString(scope), storage);
    if (previous.status === "unsupported_version") throw new Error("Unsupported character draft version");
    if (previous.status === "unavailable") throw new Error("Character draft storage cannot be read safely");
    const draft = checkpointSchema.parse({ ...input, version: 2, scope: scopeString(scope), savedAt: input.savedAt ?? new Date().toISOString() });
    // Validation extracts known fields. Preserve only unknown metadata from the
    // original JSON so omitted known optional fields stay omitted on replacement.
    const raw = JSON.stringify(preserveUnknownMetadata(stored, draft, checkpointMetadataFields));
    if (raw.length > MAX_CHARACTER_DRAFT_STORAGE_CHARS) throw new Error("Character draft exceeds storage limit");
    storage.setItem(key, raw);
    return { ok: true, draft };
  } catch (error) {
    return { ok: false, preservedPrevious: true, error: error instanceof Error ? error : new Error("Character draft write failed") };
  }
}

/** The original positional API remains usable by the full-sheet editor. */
export function writeRecoverableCharacterDraft(
  scope: string | CharacterDraftScope, character: Coc7Character, privateNotes: string,
  baseRoomUpdatedAt: string | null | "unknown", roomConditions?: RoomEditConditions,
  wizardSession?: CharacterWizardSession, storage = safeSessionStorage(),
): CharacterDraftWriteResult {
  return writeCharacterDraftCheckpoint(scope, {
    character, privateNotes, baseRoomUpdatedAt,
    ...(roomConditions ? { baseRoomRevision: roomConditions.expectedCharacterRevision, baseSeatEpoch: roomConditions.expectedSeatEpoch } : {}),
    ...(wizardSession ? { wizardSession } : {}),
  }, storage);
}

/** Call only for an explicit user discard; this is the sole unconditional deletion API. */
export function discardCharacterDraftCheckpoint(scope: string | CharacterDraftScope, storage = safeSessionStorage()): boolean {
  if (!storage) return false;
  try { storage.removeItem(characterDraftStorageKey(scope)); return true; } catch { return false; }
}

/** Pass the draft ID captured at save start to distinguish replacement sessions
 * whose edit revisions may coincide. The original storage-only call still works. */
export function clearSavedCharacterDraftCheckpoint(
  scope: string | CharacterDraftScope, savedRevision: number, storage?: Storage,
): boolean;
export function clearSavedCharacterDraftCheckpoint(
  scope: string | CharacterDraftScope, savedRevision: number, savedDraftId: string | undefined, storage?: Storage,
): boolean;
export function clearSavedCharacterDraftCheckpoint(
  scope: string | CharacterDraftScope, savedRevision: number, savedDraftIdOrStorage?: string | Storage,
  storage = safeSessionStorage(),
): boolean {
  if (!revisionSchema.safeParse(savedRevision).success) return false;
  const savedDraftId = typeof savedDraftIdOrStorage === "string" ? savedDraftIdOrStorage : undefined;
  if (typeof savedDraftIdOrStorage === "object") storage = savedDraftIdOrStorage;
  const result = readCharacterDraftCheckpoint(scope, storage);
  const session = result.status === "ok" ? result.draft.wizardSession : undefined;
  if (!session || session.editRevision !== savedRevision || (savedDraftId !== undefined && session.draftId !== savedDraftId)) return false;
  return discardCharacterDraftCheckpoint(scope, storage);
}
