import { asModulePackageV1View, modulePackageV2Schema, type AnyModulePackage } from "@coc-room/protocol";
import { describe, expect, it } from "vitest";
import { miniModule } from "../test/scenarios/mini-investigation";
import {
  MODULE_WORKSPACE_STORAGE_KEY, ModuleDraftStorage, ModuleDraftStorageError,
  moduleGuideNoteDraftKey, moduleWorkspaceCheckpointSchema, moduleWorkspaceFromLegacyDraft,
  moduleWorkspaceKey, type ModuleWorkspaceCheckpoint, type ModuleWorkspaceStorage,
} from "./module-draft-storage";

const now = "2026-12-07T01:00:00.000Z";
class StorageStub implements ModuleWorkspaceStorage {
  values = new Map<string, string>();
  fail = false;
  writes = 0;
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) {
    this.writes++;
    if (this.fail) throw new DOMException("Quota exceeded", "QuotaExceededError");
    this.values.set(key, value);
  }
  seed(value: unknown) { this.values.set(MODULE_WORKSPACE_STORAGE_KEY, JSON.stringify(value)); }
  raw() { return this.getItem(MODULE_WORKSPACE_STORAGE_KEY); }
}

function v2(): AnyModulePackage {
  return modulePackageV2Schema.parse({
    schemaVersion: 2, moduleId: "module-v2", revision: 7, metadata: miniModule.metadata,
    overview: "V2 draft", sourceDocuments: [], passages: [], chapters: [], scenes: [], locations: [],
    locationEdges: [], items: [], npcs: [], pregenCharacters: [], checks: [], clues: [], handouts: [],
    sentinelRules: [], endings: [], keeperNotes: [],
    diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: ["Keep diagnostic"] },
    extensions: { binaryAttachment: { path: "assets/image.png", payload: "x".repeat(200_000) } },
  });
}

function checkpoint(overrides: Partial<ModuleWorkspaceCheckpoint> = {}): ModuleWorkspaceCheckpoint {
  return { schemaVersion: 1, moduleId: miniModule.moduleId, draftId: "draft-one", baseRevision: miniModule.revision,
    updatedAt: now, activeStep: "review", reviewSection: "json", stagedSource: { mode: "reference", rawText: "source" },
    rawJsonBuffer: "{ unfinished", rawJsonRevision: 3, isJsonValid: false,
    lastValidPackage: structuredClone(miniModule), reparseCandidate: null, guideNoteDrafts: {}, ...overrides };
}

describe("module workspace checkpoints", () => {
  it("round-trips unfinished source, invalid JSON, last valid package, candidate and scoped notes", () => {
    const storage = new StorageStub();
    const noteKey = moduleGuideNoteDraftKey(miniModule.moduleId, miniModule.revision, "scene-one", "note-one");
    const value = checkpoint({ stagedSource: { mode: "reference", rawText: "a\n😀", fileName: "scenario.pdf",
      nativeSourcePath: "F:/modules/scenario.pdf", pdfSelectedPages: [1, 4, 7] },
      reparseCandidate: { ...structuredClone(miniModule), revision: miniModule.revision + 1 },
      guideNoteDrafts: { [noteKey]: { text: "unfinished guide", kind: "truth", updatedAt: now } } });
    const store = new ModuleDraftStorage(storage);
    store.save(value);
    value.guideNoteDrafts[noteKey]!.text = "changed after save";
    const reopened = new ModuleDraftStorage(storage).getActive()!;
    expect(reopened.rawJsonBuffer).toBe("{ unfinished");
    expect(reopened.guideNoteDrafts[noteKey]!.text).toBe("unfinished guide");
    expect(reopened.lastValidPackage).toEqual(miniModule);
    expect(reopened.reparseCandidate?.revision).toBe(miniModule.revision + 1);
    expect(reopened.stagedSource?.pdfSelectedPages).toEqual([1, 4, 7]);
    expect(reopened.baseRevision).toBe(miniModule.revision);
  });

  it("supports source-only drafts without inventing a module package", () => {
    const store = new ModuleDraftStorage(new StorageStub());
    const value = checkpoint({ moduleId: null, baseRevision: null, activeStep: "source", rawJsonBuffer: null,
      lastValidPackage: null, stagedSource: { mode: "aid", rawText: "not parsed" } });
    store.save(value);
    expect(store.getActive()).toEqual(value);
  });

  it("uses own module pointer keys even for prototype property names", () => {
    const store = new ModuleDraftStorage(new StorageStub());
    for (const moduleId of ["toString", "constructor", "__proto__"]) {
      const value = checkpoint({ moduleId, lastValidPackage: null });
      store.save(value);
      expect(store.getActive(moduleId)).toEqual(value);
    }
    expect(store.list()).toHaveLength(3);
  });

  it("rejects unserializable metadata before committing checkpoints or pointers", () => {
    const storage = new StorageStub();
    const store = new ModuleDraftStorage(storage);
    store.save(checkpoint());
    const before = storage.raw();
    expect(store.trySave(checkpoint({ draftId: "bad-clone", unknownCallback: () => undefined }))).toMatchObject({
      ok: false, preservedPrevious: true,
    });
    expect(store.trySave(checkpoint({ draftId: "bad-json", unknownInteger: BigInt(1) }))).toMatchObject({
      ok: false, preservedPrevious: true,
    });
    expect(storage.raw()).toBe(before);
  });

  it("keeps module/draft identities and both active pointers independent", () => {
    const storage = new StorageStub();
    const store = new ModuleDraftStorage(storage);
    const one = checkpoint();
    const two = checkpoint({ draftId: "draft-two", rawJsonBuffer: "second draft" });
    const other = checkpoint({ moduleId: "another-module", draftId: "draft-one", lastValidPackage: null });
    store.save(one);
    store.save(two);
    store.save(other);
    expect(store.list()).toHaveLength(3);
    expect(store.getActive()).toEqual(other);
    expect(store.getActive(one.moduleId!)).toEqual(two);
    store.activate(one);
    expect(store.getActive()).toEqual(one);
    expect(store.get(other)).toEqual(other);
    store.remove(one);
    expect(store.getActive()).toBeUndefined();
    expect(store.getActive(one.moduleId!)).toBeUndefined();
    expect(store.get(two)).toEqual(two);
    expect(store.getActive(other.moduleId!)).toEqual(other);
    expect(store.getActive("toString")).toBeUndefined();
    expect(store.getActive("constructor")).toBeUndefined();
  });

  it("quota failures preserve the entire previous checkpoint and pointers, then permit retry", () => {
    const storage = new StorageStub();
    const store = new ModuleDraftStorage(storage);
    const one = checkpoint();
    const two = checkpoint({ draftId: "two" });
    store.save(one);
    store.save(two, { activate: false });
    const previous = storage.raw();
    storage.fail = true;
    expect(() => store.save({ ...two, rawJsonBuffer: "new text" })).toThrow(ModuleDraftStorageError);
    expect(storage.raw()).toBe(previous);
    const failure = store.trySave({ ...two, rawJsonBuffer: "new text" });
    expect(failure).toMatchObject({ ok: false, preservedPrevious: true, error: { reason: "storage" } });
    expect(storage.raw()).toBe(previous);
    expect(store.getActive()).toEqual(one);
    expect(store.get(two)).toEqual(two);
    expect(() => store.activate(two)).toThrow(/previous checkpoint/);
    expect(() => store.remove(one)).toThrow(/previous checkpoint/);
    expect(storage.raw()).toBe(previous);
    storage.fail = false;
    store.save({ ...two, rawJsonBuffer: "new text" });
    expect(store.getActive()?.rawJsonBuffer).toBe("new text");
  });

  it("preserves V2 blueprint, diagnostics, extensions and base revision independently of raw JSON", () => {
    const storage = new StorageStub();
    const store = new ModuleDraftStorage(storage);
    const pkg = v2();
    const value = checkpoint({ moduleId: pkg.moduleId, baseRevision: 4,
      lastValidPackage: pkg, reparseCandidate: { ...pkg, revision: 8 } });
    store.save(value);
    expect(new ModuleDraftStorage(storage).get(value)).toEqual(value);
    expect(store.getActive()?.lastValidPackage?.schemaVersion).toBe(2);
  });

  it("keeps only unfinished section text beside the valid blueprint and rejects non-text edits", () => {
    const storage = new StorageStub();
    const pkg = v2();
    const sectionDrafts = { '["overview"]': '"还没写完', '["locations",0]': '{' };
    const value = checkpoint({ moduleId: pkg.moduleId, lastValidPackage: pkg, sectionDrafts,
      rawJsonBuffer: null, isJsonValid: true, reviewSection: "json" });
    new ModuleDraftStorage(storage).save(value);
    expect(new ModuleDraftStorage(storage).getActive()).toMatchObject({ sectionDrafts, lastValidPackage: pkg, rawJsonBuffer: null });
    expect(moduleWorkspaceCheckpointSchema.safeParse({ ...value, sectionDrafts: { bad: 1 } }).success).toBe(false);
  });

  it("hydrates real package defaults in both package fields before returning typed checkpoints", () => {
    const storage = new StorageStub();
    const rawPackage = { ...v2(), sourceDocuments: [{ id: "source-one", name: "source.txt", mediaType: "text/plain",
      fileSha256: "a".repeat(64), normalizedTextSha256: "a".repeat(64), utf16Length: 1 }],
      passages: [{ passageId: "passage-one", sourceId: "source-one", utf16Start: 0, utf16End: 1,
        headingPath: [], kind: "prose", layoutWarnings: [], sentinelTags: [] }],
    };
    const raw = { ...checkpoint(), moduleId: rawPackage.moduleId, lastValidPackage: rawPackage, reparseCandidate: rawPackage };
    const key = moduleWorkspaceKey(raw);
    storage.seed({ schemaVersion: 1, activeWorkspaceKey: key, activeWorkspaceByModule: { [raw.moduleId]: key },
      workspaces: { [key]: raw } });
    const store = new ModuleDraftStorage(storage);
    const restored = store.getActive()!;
    for (const pkg of [restored.lastValidPackage, restored.reparseCandidate]) {
      expect(pkg?.schemaVersion).toBe(2);
      if (pkg?.schemaVersion !== 2) throw new Error("Expected V2 package");
      expect(pkg.passages[0]?.extractionOrigin).toBe("digital_text");
    }
    expect(rawPackage.passages[0]).not.toHaveProperty("extractionOrigin");
    store.save(restored);
    expect(JSON.parse(storage.raw()!).workspaces[key].lastValidPackage.passages[0].extractionOrigin).toBe("digital_text");
  });

  it("rejects raw forbidden guide keys instead of silently dropping them during parsing", () => {
    const storage = new StorageStub();
    const raw = { ...checkpoint(), guideNoteDrafts: JSON.parse('{"__proto__":{"text":"only copy","updatedAt":"2026-12-07T01:00:00.000Z"}}') };
    expect(moduleWorkspaceCheckpointSchema.safeParse(raw).success).toBe(false);
    const store = new ModuleDraftStorage(storage);
    store.save(checkpoint());
    const before = storage.raw();
    expect(store.trySave(raw)).toMatchObject({ ok: false, preservedPrevious: true });
    expect(storage.raw()).toBe(before);
  });

  it("keeps a fresh reparse identity separate from the last valid package", () => {
    const store = new ModuleDraftStorage(new StorageStub());
    const value = checkpoint({ reparseCandidate: v2() });
    store.save(value);
    expect(store.getActive()?.reparseCandidate?.moduleId).toBe("module-v2");
    expect(store.getActive()?.lastValidPackage?.moduleId).toBe(miniModule.moduleId);
  });

  it("replacing staged source clears omitted known fields and retains only unknown metadata", () => {
    const store = new ModuleDraftStorage(new StorageStub());
    const value = checkpoint({ stagedSource: { mode: "aid", nativeSourcePath: "F:/old.pdf", fileName: "old.pdf",
      pdfSelectedPages: [2], rawText: "old text", futureSource: "retain" } });
    store.save(value);
    store.save({ ...value, stagedSource: { mode: "reference", rawText: "replacement text" } });
    expect(store.getActive()?.stagedSource).toEqual({ mode: "reference", rawText: "replacement text", futureSource: "retain" });
    store.save({ ...value, stagedSource: { mode: "aid", nativeSourcePath: "F:/new.pdf" } });
    expect(store.getActive()?.stagedSource).toEqual({ mode: "aid", nativeSourcePath: "F:/new.pdf", futureSource: "retain" });
  });

  it("preserves unknown envelope/checkpoint/nested fields on older-client updates", () => {
    const storage = new StorageStub();
    const value = checkpoint();
    const key = moduleWorkspaceKey(value);
    const noteKey = moduleGuideNoteDraftKey(value.moduleId!, 1, "scene", "note");
    storage.seed({ schemaVersion: 1, futureEnvelope: { enabled: true }, activeWorkspaceKey: key,
      activeWorkspaceByModule: { [value.moduleId!]: key }, workspaces: { [key]: {
        ...value, futureCheckpoint: [1, 2], stagedSource: { mode: "reference", rawText: "old", futureSource: 42 },
        guideNoteDrafts: { [noteKey]: { text: "old", updatedAt: now, futureNote: "kept" } },
      } } });
    const store = new ModuleDraftStorage(storage);
    store.save({ ...value, guideNoteDrafts: { [noteKey]: { text: "edited", updatedAt: now } } });
    const envelope = JSON.parse(storage.raw()!);
    expect(envelope.futureEnvelope).toEqual({ enabled: true });
    expect(store.getActive()?.futureCheckpoint).toEqual([1, 2]);
    expect(store.getActive()?.stagedSource?.futureSource).toBe(42);
    expect(store.getActive()?.guideNoteDrafts[noteKey]?.futureNote).toBe("kept");
  });

  it("round-trips own __proto__ metadata on envelope, checkpoint, staged source and notes", () => {
    const storage = new StorageStub();
    const value = checkpoint();
    const key = moduleWorkspaceKey(value);
    const noteKey = moduleGuideNoteDraftKey(value.moduleId!, 1, "scene", "note");
    function withOwnProto<T extends object>(object: T, label: string): T {
      return Object.defineProperty(object, "__proto__", { value: { label }, enumerable: true });
    }
    function expectOwnProto(object: object, label: string): void {
      expect(Object.getPrototypeOf(object)).toBe(Object.prototype);
      expect(Object.getOwnPropertyDescriptor(object, "__proto__")).toMatchObject({ value: { label }, enumerable: true });
    }
    storage.seed(withOwnProto({ schemaVersion: 1, activeWorkspaceKey: key,
      activeWorkspaceByModule: { [value.moduleId!]: key }, workspaces: { [key]: withOwnProto({
        ...value,
        stagedSource: withOwnProto({ mode: "reference", rawText: "before" }, "source"),
        guideNoteDrafts: { [noteKey]: withOwnProto({ text: "before", updatedAt: now }, "note") },
      }, "checkpoint") } }, "envelope"));
    const store = new ModuleDraftStorage(storage);
    const restored = store.getActive()!;
    expectOwnProto(restored, "checkpoint");
    expectOwnProto(restored.stagedSource!, "source");
    expectOwnProto(restored.guideNoteDrafts[noteKey]!, "note");
    const saved = store.save({ ...value, stagedSource: { mode: "aid", rawText: "after" },
      guideNoteDrafts: { [noteKey]: { text: "after", updatedAt: now } } });
    expectOwnProto(saved, "checkpoint");
    const envelope = JSON.parse(storage.raw()!);
    expectOwnProto(envelope, "envelope");
    expectOwnProto(envelope.workspaces[key], "checkpoint");
    expectOwnProto(envelope.workspaces[key].stagedSource, "source");
    expectOwnProto(envelope.workspaces[key].guideNoteDrafts[noteKey], "note");
    expect(store.getActive()?.stagedSource?.rawText).toBe("after");
    expect(store.getActive()?.guideNoteDrafts[noteKey]?.text).toBe("after");
  });

  it.each(["not json", JSON.stringify({ schemaVersion: 9, futureData: [1, 2] }), JSON.stringify({ schemaVersion: 1 })])(
    "never replaces invalid or unsupported envelope %s", (raw) => {
      const storage = new StorageStub();
      storage.values.set(MODULE_WORKSPACE_STORAGE_KEY, raw);
      expect(() => new ModuleDraftStorage(storage).save(checkpoint())).toThrow(ModuleDraftStorageError);
      expect(storage.raw()).toBe(raw);
      expect(storage.writes).toBe(0);
    });

  it("retains opaque future checkpoints while permitting independent workspaces", () => {
    const storage = new StorageStub();
    const future = { ...checkpoint(), schemaVersion: 9, futureData: "only copy" };
    const key = moduleWorkspaceKey(future);
    storage.seed({ schemaVersion: 1, activeWorkspaceKey: key,
      activeWorkspaceByModule: { [future.moduleId!]: key }, workspaces: { [key]: future } });
    const store = new ModuleDraftStorage(storage);
    expect(() => store.getActive()).toThrow(/another version/);
    expect(() => store.save(checkpoint())).toThrow(/another version/);
    store.save(checkpoint({ draftId: "independent" }));
    expect(JSON.parse(storage.raw()!).workspaces[key]).toEqual(future);
    expect(store.list()).toHaveLength(1);
  });

  it.each([
    { activeStep: "unknown" }, { reviewSection: "browse" }, { rawJsonRevision: -1 }, { rawJsonRevision: 1.1 },
    { rawJsonRevision: Number.MAX_SAFE_INTEGER + 1 }, { isJsonValid: "false" }, { isJsonValid: true },
    { stagedSource: { mode: "aid", pdfSelectedPages: [0] } }, { stagedSource: { mode: "aid", rawText: 1 } },
    { guideNoteDrafts: { "unscoped-note": { text: "draft", updatedAt: now } } },
    { lastValidPackage: { schemaVersion: 3 } }, { lastValidPackage: { ...miniModule, moduleId: "wrong" } },
    { updatedAt: "yesterday" }, { draftId: " " }, { baseRevision: -1 },
  ])("rejects invalid known fields before writes: %j", (overrides) => {
    const storage = new StorageStub();
    expect(moduleWorkspaceCheckpointSchema.safeParse({ ...checkpoint(), ...overrides }).success).toBe(false);
    expect(() => new ModuleDraftStorage(storage).save({ ...checkpoint(), ...overrides } as ModuleWorkspaceCheckpoint)).toThrow();
    expect(storage.writes).toBe(0);
  });

  it("accepts valid raw JSON and URL-safe colon identities in guide keys", () => {
    const pkg = { ...miniModule, moduleId: "module:colon" };
    const key = moduleGuideNoteDraftKey(pkg.moduleId, 1, "scene:one", "note:two");
    expect(moduleWorkspaceCheckpointSchema.safeParse(checkpoint({ moduleId: pkg.moduleId, lastValidPackage: pkg,
      rawJsonBuffer: JSON.stringify(pkg), isJsonValid: true, guideNoteDrafts: { [key]: { text: "", updatedAt: now } },
    })).success).toBe(true);
  });

  it("encodes note key segments separately so colon-bearing identities cannot collide", () => {
    const first = moduleGuideNoteDraftKey("a:b", 1, "c", "n");
    const second = moduleGuideNoteDraftKey("a", 1, "b:c", "n");
    expect([first, second]).toEqual(["a%3Ab:1:c:n", "a:1:b%3Ac:n"]);
    const sceneColon = moduleGuideNoteDraftKey("a", 1, "b:c", "n:%");
    const noteColon = moduleGuideNoteDraftKey("a", 1, "b", "c:n:%");
    expect(sceneColon).not.toBe(noteColon);
    const note = { text: "kept", updatedAt: now };
    const store = new ModuleDraftStorage(new StorageStub());
    const value = checkpoint({ moduleId: "a", lastValidPackage: null,
      guideNoteDrafts: { [sceneColon]: note, [noteColon]: { ...note, text: "separate" } } });
    store.save(value);
    expect(store.getActive()?.guideNoteDrafts).toEqual(value.guideNoteDrafts);
    expect(moduleWorkspaceCheckpointSchema.safeParse(checkpoint({
      moduleId: "a:b", lastValidPackage: null, guideNoteDrafts: { [first]: note },
    })).success).toBe(true);
    for (const invalidKey of [first, "a:1:b:c:n:%", "a:1:%ZZ:n", "a:01:b:n"]) {
      expect(moduleWorkspaceCheckpointSchema.safeParse({ ...value, guideNoteDrafts: { [invalidKey]: note } }).success).toBe(false);
    }
  });

  it("copies legacy recovery without deleting the original or overwriting newer workspace edits", () => {
    const storage = new StorageStub();
    const store = new ModuleDraftStorage(storage);
    const pkg = v2();
    const legacy = { draftId: "active-module-editor", package: asModulePackageV1View(pkg),
      sourceText: "legacy source", sourceName: "legacy.pdf", warnings: ["legacy warning"], updatedAt: now };
    const converted = moduleWorkspaceFromLegacyDraft(legacy);
    expect(converted.lastValidPackage).toEqual(pkg);
    expect(converted.baseRevision).toBe(7);
    expect(converted.legacyWarnings).toEqual(legacy.warnings);
    store.importLegacyDraft(legacy);
    store.save({ ...converted, rawJsonBuffer: "newer invalid JSON", isJsonValid: false });
    expect(store.importLegacyDraft(legacy).rawJsonBuffer).toBe("newer invalid JSON");
    expect(legacy.sourceText).toBe("legacy source");
    expect(legacy.package.schemaVersion).toBe(1);
    storage.fail = true;
    expect(() => store.importLegacyDraft({ ...legacy, draftId: "another-legacy" })).toThrow();
    expect(legacy.warnings).toEqual(["legacy warning"]);
  });
});
