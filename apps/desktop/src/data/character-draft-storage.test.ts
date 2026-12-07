// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { coc7CharacterSchema } from "@coc-room/protocol";
import { deriveCoc7Stats } from "../lib/character-derivation";
import {
  characterDraftStorageKey, characterDraftStorageScope, clearSavedCharacterDraftCheckpoint,
  discardCharacterDraftCheckpoint, MAX_CHARACTER_DRAFT_STORAGE_CHARS,
  readCharacterDraftCheckpoint, readRecoverableCharacterDraft, writeCharacterDraftCheckpoint,
  writeRecoverableCharacterDraft, type CharacterWizardSession,
} from "./character-draft-storage";

const characteristics = { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 };
const character = coc7CharacterSchema.parse({
  schemaVersion: 1, id: "draft-character", ownerPeerId: "local-player", name: "Investigator", playerName: "Player",
  occupation: "Reporter", age: 25, residence: "", birthplace: "", characteristics,
  derived: deriveCoc7Stats({ characteristics, age: 25, skills: [] }), skills: [], inventory: [],
  status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false },
  background: { personalDescription: "", ideologyAndBeliefs: "", significantPeople: "", meaningfulLocations: "",
    treasuredPossessions: "", traits: "", injuriesAndScars: "", phobiasAndManias: "",
    arcaneTomesSpellsAndArtifacts: "", encountersWithStrangeEntities: "" },
  notes: "", updatedAt: "2026-12-07T00:00:00.000Z", extensions: {},
});
function session(): CharacterWizardSession {
  return {
    draftId: "draft-session", editRevision: 4, entry: "guided", method: "classic", step: 5, returnStep: 2,
    aiDraftState: { prompt: "A reporter", eraHint: "1920s", gender: "woman", randomMode: false,
      scopeMask: { identity: true, characteristics: false, occupationAndSkills: true, weaponsAndGear: false, backstory: true },
      candidatePreview: { ...character, name: "Candidate" } },
    appliedRollEventIds: ["roll-one", "roll-two"], scope: { kind: "personal" },
  };
}
const payload = () => ({ character, privateNotes: "Private clue", baseRoomUpdatedAt: null, wizardSession: session() });
const key = characterDraftStorageKey("personal");
beforeEach(() => { window.sessionStorage.clear(); vi.restoreAllMocks(); });

describe("character draft checkpoints", () => {
  it.each([1, 2] as const)("recovers legacy V%s without changing its raw bytes", version => {
    const legacy = { version, scope: "personal", character, privateNotes: "old notes", savedAt: "2026-12-01T00:00:00.000Z",
      ...(version === 2 ? { baseRoomUpdatedAt: "unknown", baseRoomRevision: 3, baseSeatEpoch: 7 } : {}) };
    const raw = JSON.stringify(legacy);
    window.sessionStorage.setItem(key, raw);
    expect(readCharacterDraftCheckpoint("personal")).toEqual({ status: "ok", draft: legacy });
    expect(readRecoverableCharacterDraft("personal")).toEqual(legacy);
    expect(window.sessionStorage.getItem(key)).toBe(raw);
  });

  it("keeps the legacy scope and positional writer API", () => {
    const scope = characterDraftStorageScope("room-one", "seat-one");
    expect(scope).toBe("room:room-one:seat:seat-one");
    expect(characterDraftStorageScope(undefined, undefined)).toBe("personal");
    expect(writeRecoverableCharacterDraft(scope, character, "notes", "unknown", { expectedCharacterRevision: 8, expectedSeatEpoch: 2 }).ok).toBe(true);
    expect(readRecoverableCharacterDraft(scope)).toMatchObject({ version: 2, scope, baseRoomRevision: 8, baseSeatEpoch: 2 });
  });

  it("roundtrips all wizard, AI preview and applied roll fields", () => {
    expect(writeCharacterDraftCheckpoint("personal", payload()).ok).toBe(true);
    expect(readRecoverableCharacterDraft("personal")).toMatchObject(payload());
    const restored = readRecoverableCharacterDraft("personal")!;
    expect(restored.wizardSession).toEqual(session());
    expect(restored.character.name).toBe("Investigator");
    expect(restored.wizardSession!.aiDraftState.candidatePreview!.name).toBe("Candidate");
    expect(window.sessionStorage.getItem(key)).toContain('"privateNotes":"Private clue"');
  });

  it.each(["selector", "guided", "full"] as const)("persists entry %s and nullable return step", entry => {
    const input = payload(); input.wizardSession.entry = entry; input.wizardSession.returnStep = null;
    expect(writeCharacterDraftCheckpoint("personal", input).ok).toBe(true);
    expect(readRecoverableCharacterDraft("personal")?.wizardSession).toMatchObject({ entry, returnStep: null });
  });

  it.each(["guided", "classic", "ai", "template"] as const)("persists method %s", method => {
    const input = payload(); input.wizardSession.method = method;
    expect(writeCharacterDraftCheckpoint("personal", input).ok).toBe(true);
    expect(readRecoverableCharacterDraft("personal")?.wizardSession?.method).toBe(method);
  });

  it("extracts known envelope and nested wizard fields without loosening the character schema", () => {
    writeCharacterDraftCheckpoint("personal", payload());
    const stored = JSON.parse(window.sessionStorage.getItem(key)!);
    stored.futureEnvelope = { keep: true }; stored.wizardSession.futureSession = true;
    stored.wizardSession.scope.futureScope = true; stored.wizardSession.aiDraftState.futureAi = true;
    stored.wizardSession.aiDraftState.scopeMask.futureMask = true;
    const raw = JSON.stringify(stored); window.sessionStorage.setItem(key, raw);
    const result = readCharacterDraftCheckpoint("personal");
    expect(result.status).toBe("ok"); expect(result.draft?.wizardSession).toEqual(session());
    expect(result.draft).not.toHaveProperty("futureEnvelope");
    expect(window.sessionStorage.getItem(key)).toBe(raw);
    stored.character.extraCardField = true;
    window.sessionStorage.setItem(key, JSON.stringify(stored));
    expect(readCharacterDraftCheckpoint("personal")).toEqual({ status: "invalid", draft: null });
  });

  it("preserves unknown envelope and direct wizard metadata when editing a recovered checkpoint", () => {
    writeCharacterDraftCheckpoint("personal", payload());
    const stored = JSON.parse(window.sessionStorage.getItem(key)!);
    stored.futureEnvelope = { keep: true };
    stored.wizardSession.futureSession = { stepHint: "future" };
    window.sessionStorage.setItem(key, JSON.stringify(stored));

    const restored = readRecoverableCharacterDraft("personal")!;
    expect(writeCharacterDraftCheckpoint("personal", { ...restored, privateNotes: "Edited private clue" }).ok).toBe(true);
    expect(JSON.parse(window.sessionStorage.getItem(key)!)).toMatchObject({
      privateNotes: "Edited private clue", futureEnvelope: stored.futureEnvelope,
      wizardSession: { ...session(), futureSession: stored.wizardSession.futureSession },
    });
  });

  it.each([
    { kind: "personal" } as const,
    { kind: "room", roomId: "room-one", seatId: "owner", tableSeatId: "chair", seatEpoch: 3 } as const,
  ])("preserves nested wizard metadata for $kind scopes while replacing known fields", scope => {
    const input = payload(); input.wizardSession.scope = scope;
    expect(writeCharacterDraftCheckpoint(scope, input).ok).toBe(true);
    const scopeKey = characterDraftStorageKey(scope);
    const stored = JSON.parse(window.sessionStorage.getItem(scopeKey)!);
    stored.wizardSession.aiDraftState.futureAi = { nested: { keep: "AI metadata" } };
    stored.wizardSession.aiDraftState.scopeMask.futureMask = { keep: true };
    stored.wizardSession.scope.futureScope = { keep: ["scope metadata"] };
    const metadataObjects = [stored, stored.wizardSession, stored.wizardSession.aiDraftState,
      stored.wizardSession.aiDraftState.scopeMask, stored.wizardSession.scope];
    for (const object of metadataObjects) Object.defineProperty(object, "__proto__", {
      value: { futureOwnMetadata: true }, enumerable: true,
    });
    window.sessionStorage.setItem(scopeKey, JSON.stringify(stored));

    const restored = readRecoverableCharacterDraft(scope)!;
    restored.wizardSession!.aiDraftState.prompt = "Edited prompt";
    restored.wizardSession!.aiDraftState.scopeMask.identity = false;
    restored.wizardSession!.aiDraftState.candidatePreview = null;
    expect(writeCharacterDraftCheckpoint(scope, restored).ok).toBe(true);
    const edited = JSON.parse(window.sessionStorage.getItem(scopeKey)!);
    expect(edited.wizardSession.aiDraftState).toMatchObject({
      prompt: "Edited prompt", candidatePreview: null,
      futureAi: stored.wizardSession.aiDraftState.futureAi,
      scopeMask: { identity: false, futureMask: stored.wizardSession.aiDraftState.scopeMask.futureMask },
    });
    expect(edited.wizardSession.scope).toEqual({ ...scope, futureScope: stored.wizardSession.scope.futureScope,
      ...JSON.parse('{"__proto__":{"futureOwnMetadata":true}}') });
    for (const object of [edited, edited.wizardSession, edited.wizardSession.aiDraftState,
      edited.wizardSession.aiDraftState.scopeMask, edited.wizardSession.scope]) {
      expect(Object.hasOwn(object, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(object)).toBe(Object.prototype);
    }
    expect(Object.prototype).not.toHaveProperty("futureOwnMetadata");
    expect(readRecoverableCharacterDraft(scope)?.wizardSession).toEqual(restored.wizardSession);
  });

  it("does not preserve known fields belonging to a different scope variant", () => {
    expect(writeCharacterDraftCheckpoint("personal", payload()).ok).toBe(true);
    const stored = JSON.parse(window.sessionStorage.getItem(key)!);
    Object.assign(stored.wizardSession.scope, { roomId: "old-room", seatId: "old-owner", tableSeatId: "old-chair",
      seatEpoch: 7, futureScope: { keep: true } });
    window.sessionStorage.setItem(key, JSON.stringify(stored));
    expect(writeCharacterDraftCheckpoint("personal", readRecoverableCharacterDraft("personal")!).ok).toBe(true);
    expect(JSON.parse(window.sessionStorage.getItem(key)!).wizardSession.scope).toEqual({
      kind: "personal", futureScope: { keep: true },
    });
  });

  it("keeps AI candidate cards strict when reading and replacing checkpoints", () => {
    expect(writeCharacterDraftCheckpoint("personal", payload()).ok).toBe(true);
    const original = window.sessionStorage.getItem(key)!;
    const stored = JSON.parse(original);
    stored.wizardSession.aiDraftState.candidatePreview.extraCardField = true;
    const invalid = JSON.stringify(stored);
    window.sessionStorage.setItem(key, invalid);
    expect(readCharacterDraftCheckpoint("personal")).toEqual({ status: "invalid", draft: null });
    expect(window.sessionStorage.getItem(key)).toBe(invalid);

    window.sessionStorage.setItem(key, original);
    expect(writeCharacterDraftCheckpoint("personal", stored)).toMatchObject({ ok: false, preservedPrevious: true });
    expect(window.sessionStorage.getItem(key)).toBe(original);
  });

  it("does not restore known optional fields omitted from a replacement checkpoint", () => {
    writeCharacterDraftCheckpoint("personal", { ...payload(), baseRoomRevision: 3, baseSeatEpoch: 7 });
    const stored = JSON.parse(window.sessionStorage.getItem(key)!);
    stored.futureEnvelope = true;
    window.sessionStorage.setItem(key, JSON.stringify(stored));

    expect(writeCharacterDraftCheckpoint("personal", { character, privateNotes: "Replacement", baseRoomUpdatedAt: null }).ok).toBe(true);
    const replaced = JSON.parse(window.sessionStorage.getItem(key)!);
    expect(replaced.futureEnvelope).toBe(true);
    for (const field of ["baseRoomRevision", "baseSeatEpoch", "wizardSession"]) expect(replaced).not.toHaveProperty(field);
  });

  it.each([3, 100, "future"])("preserves unknown version %s against reads, writes and save completion", version => {
    const raw = JSON.stringify({ version, futurePayload: "valuable future draft" });
    window.sessionStorage.setItem(key, raw);
    expect(readCharacterDraftCheckpoint("personal")).toEqual({ status: "unsupported_version", draft: null });
    expect(writeCharacterDraftCheckpoint("personal", payload())).toMatchObject({ ok: false, preservedPrevious: true, error: expect.any(Error) });
    expect(clearSavedCharacterDraftCheckpoint("personal", 4)).toBe(false);
    expect(window.sessionStorage.getItem(key)).toBe(raw);
  });

  it("does not erase malformed or oversized raw data during reads", () => {
    for (const raw of ["broken json", "[]", JSON.stringify({ version: 2, padding: "x".repeat(MAX_CHARACTER_DRAFT_STORAGE_CHARS) })]) {
      window.sessionStorage.setItem(key, raw);
      expect(readCharacterDraftCheckpoint("personal")).toEqual({ status: "invalid", draft: null });
      expect(window.sessionStorage.getItem(key)).toBe(raw);
    }
  });

  it("preserves the previous checkpoint when quota or serialization limits reject a write", () => {
    writeCharacterDraftCheckpoint("personal", payload());
    const previous = window.sessionStorage.getItem(key);
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("Quota exceeded", "QuotaExceededError"); });
    expect(writeCharacterDraftCheckpoint("personal", payload())).toMatchObject({ ok: false, preservedPrevious: true, error: expect.any(Error) });
    expect(window.sessionStorage.getItem(key)).toBe(previous);
    setItem.mockRestore();
    const tooLarge = payload(); tooLarge.character = { ...character, notes: "x".repeat(MAX_CHARACTER_DRAFT_STORAGE_CHARS) };
    expect(writeCharacterDraftCheckpoint("personal", tooLarge)).toMatchObject({ ok: false, preservedPrevious: true });
    expect(window.sessionStorage.getItem(key)).toBe(previous);
    expect(writeCharacterDraftCheckpoint("personal", { ...payload(), privateNotes: "x".repeat(100_001) })).toMatchObject({ ok: false, preservedPrevious: true });
    expect(window.sessionStorage.getItem(key)).toBe(previous);
  });

  it("isolates room and seat bindings including table seat epochs", () => {
    const scope = { kind: "room", roomId: "room-one", seatId: "seat-one", tableSeatId: "table-seat-one", seatEpoch: 3 } as const;
    const input = payload(); input.wizardSession.scope = scope;
    expect(writeCharacterDraftCheckpoint(scope, input).ok).toBe(true);
    expect(readRecoverableCharacterDraft(scope)?.wizardSession?.scope).toEqual(scope);
    expect(readCharacterDraftCheckpoint({ ...scope, seatEpoch: 4 }).status).toBe("empty");
    expect(readCharacterDraftCheckpoint({ ...scope, tableSeatId: "another-seat" }).status).toBe("empty");
    expect(readCharacterDraftCheckpoint("personal").status).toBe("empty");
    expect(writeCharacterDraftCheckpoint("personal", input)).toMatchObject({ ok: false, preservedPrevious: true });
  });

  it("only clears the exact saved revision and leaves newer edits recoverable", () => {
    writeCharacterDraftCheckpoint("personal", payload());
    expect(clearSavedCharacterDraftCheckpoint("personal", 3)).toBe(false);
    expect(clearSavedCharacterDraftCheckpoint("personal", 5)).toBe(false);
    expect(clearSavedCharacterDraftCheckpoint("personal", NaN)).toBe(false);
    expect(readRecoverableCharacterDraft("personal")?.wizardSession?.editRevision).toBe(4);
    expect(clearSavedCharacterDraftCheckpoint("personal", 4)).toBe(true);
    expect(window.sessionStorage.getItem(key)).toBeNull();
  });

  it("does not let a late save clear a replacement draft with the same edit revision", () => {
    const original = payload();
    expect(writeCharacterDraftCheckpoint("personal", original).ok).toBe(true);
    const { draftId, editRevision } = original.wizardSession;
    const replacement = { ...payload(), wizardSession: { ...session(), draftId: "replacement-session", editRevision } };
    expect(writeCharacterDraftCheckpoint("personal", replacement).ok).toBe(true);
    const before = window.sessionStorage.getItem(key);
    expect(clearSavedCharacterDraftCheckpoint("personal", editRevision, draftId)).toBe(false);
    expect(window.sessionStorage.getItem(key)).toBe(before);
    expect(readRecoverableCharacterDraft("personal")?.wizardSession).toEqual(replacement.wizardSession);
    expect(clearSavedCharacterDraftCheckpoint("personal", editRevision, replacement.wizardSession.draftId, window.sessionStorage)).toBe(true);
    expect(window.sessionStorage.getItem(key)).toBeNull();
  });

  it("reads matching legacy room epochs without moving or deleting the legacy entry", () => {
    const scope = { kind: "room", roomId: "room-one", seatId: "seat-one", tableSeatId: "table-seat-one", seatEpoch: 3 } as const;
    const legacyScope = characterDraftStorageScope(scope.roomId, scope.seatId);
    writeRecoverableCharacterDraft(legacyScope, character, "legacy notes", "unknown", { expectedCharacterRevision: 2, expectedSeatEpoch: 3 });
    const legacyKey = characterDraftStorageKey(legacyScope);
    const raw = window.sessionStorage.getItem(legacyKey);
    expect(readCharacterDraftCheckpoint(scope)).toMatchObject({ status: "legacy_candidate", draft: { scope: legacyScope, baseSeatEpoch: 3 } });
    expect(readRecoverableCharacterDraft(scope)).toBeUndefined();
    expect(readCharacterDraftCheckpoint({ ...scope, seatEpoch: 4 })).toEqual({ status: "invalid", draft: null });
    expect(readCharacterDraftCheckpoint({ ...scope, seatId: "another-owner" })).toEqual({ status: "empty", draft: null });
    expect(clearSavedCharacterDraftCheckpoint(scope, 2)).toBe(false);
    expect(discardCharacterDraftCheckpoint(scope)).toBe(true);
    expect(window.sessionStorage.getItem(legacyKey)).toBe(raw);
    expect(window.sessionStorage.getItem(characterDraftStorageKey(scope))).toBeNull();
  });

  it("writes a distinct bound checkpoint while preserving a future legacy entry", () => {
    const scope = { kind: "room", roomId: "room-one", seatId: "owner", tableSeatId: "chair", seatEpoch: 3 } as const;
    const legacyKey = characterDraftStorageKey(characterDraftStorageScope(scope.roomId, scope.seatId));
    const future = JSON.stringify({ version: 99, payload: "future draft" });
    window.sessionStorage.setItem(legacyKey, future);
    const input = payload();
    input.wizardSession.scope = scope;
    expect(writeCharacterDraftCheckpoint(scope, input).ok).toBe(true);
    expect(readCharacterDraftCheckpoint(scope).status).toBe("ok");
    expect(window.sessionStorage.getItem(legacyKey)).toBe(future);
  });

  it("keeps V1 room recovery on the explicit legacy scope when no epoch is known", () => {
    const scope = { kind: "room", roomId: "room-one", seatId: "seat-one", tableSeatId: "table-seat-one", seatEpoch: 3 } as const;
    const legacyScope = characterDraftStorageScope(scope.roomId, scope.seatId);
    window.sessionStorage.setItem(characterDraftStorageKey(legacyScope), JSON.stringify({
      version: 1, scope: legacyScope, character, privateNotes: "legacy", savedAt: "2026-12-07T00:00:00.000Z",
    }));
    expect(readCharacterDraftCheckpoint(scope)).toEqual({ status: "invalid", draft: null });
    expect(readCharacterDraftCheckpoint(legacyScope).status).toBe("ok");
  });

  it("allows explicit discard of even unknown versions", () => {
    window.sessionStorage.setItem(key, '{"version":99}');
    expect(discardCharacterDraftCheckpoint("personal")).toBe(true);
    expect(readCharacterDraftCheckpoint("personal")).toEqual({ status: "empty", draft: null });
  });

  it("reports unavailable storage and refuses writes if the previous checkpoint cannot be read", () => {
    writeCharacterDraftCheckpoint("personal", payload());
    const previous = window.sessionStorage.getItem(key);
    const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("Denied", "SecurityError"); });
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    expect(readCharacterDraftCheckpoint("personal")).toEqual({ status: "unavailable", draft: null });
    expect(writeCharacterDraftCheckpoint("personal", payload())).toMatchObject({ ok: false, preservedPrevious: true });
    expect(setItem).not.toHaveBeenCalled();
    getItem.mockRestore();
    expect(window.sessionStorage.getItem(key)).toBe(previous);
  });

  it("rejects invalid revision, enum, scope and duplicate roll fields without touching the prior checkpoint", () => {
    writeCharacterDraftCheckpoint("personal", payload()); const raw = window.sessionStorage.getItem(key);
    for (const patch of [{ editRevision: -1 }, { editRevision: 1.5 }, { step: -1 }, { returnStep: "2" },
      { method: "other" }, { entry: "other" }, { appliedRollEventIds: ["same", "same"] },
      { scope: { kind: "room", roomId: "room", seatId: "seat", tableSeatId: "table", seatEpoch: -1 } }]) {
      const input = { ...payload(), wizardSession: { ...session(), ...patch } };
      expect(writeCharacterDraftCheckpoint("personal", input as ReturnType<typeof payload>)).toMatchObject({ ok: false, preservedPrevious: true });
      expect(window.sessionStorage.getItem(key)).toBe(raw);
    }
  });
});
