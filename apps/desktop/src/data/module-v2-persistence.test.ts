import { createHash } from "node:crypto";
import type Database from "@tauri-apps/plugin-sql";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import {
  asModulePackageV1View,
  createRoomCommandV2,
  EventViewReplicaV2,
  extractModuleV2Blueprint,
  HostEventSequencerV2,
  modulePackageSchema,
  modulePackageV2Schema,
  type ModulePackageV2,
  type RoomEventProposalV2,
  type SeatV2,
  type TableAction,
} from "@coc-room/protocol";
import { buildKeeperSceneContext } from "../ai/keeper-scene-context";
import type { QuantizedPassageVectorsV2 } from "../ai/module-retrieval/hybrid-graph-rag";
import { indexModuleLocationReferences, moduleLocationReferenceId, suggestConnectedCanvasLocationIds } from "../components/room/v2/TableActivities.helpers";
import { COCMOD_CONTENTS_EXTENSION, createCocmodPackage, parseCocmodPackage, storedCocmodContents, withStoredCocmodContents } from "../lib/cocmod-package";
import { SOURCE_ATTACHMENTS_NAMESPACE, moduleSourceImages, withImportedModuleSourceImage } from "../lib/module-source-assets";
import { miniHostSeat, miniInvestigator, miniPlayerSeat } from "../test/scenarios/mini-investigation";
import { prepareModuleInventory } from "../views/RoomViewV2";
import {
  IndexedDbRepository,
  WEB_REPOSITORY_MIGRATIONS,
  type StoredValue,
  type TransactionMode,
  type WebRepositoryStorage,
  type WebRepositoryTransaction,
  type WebStoreName,
} from "./indexeddb-repository";
import { clearWebDevelopmentData, getRepository, MemoryRepository, type LocalRepository } from "./repository";

const sqliteBridge = vi.hoisted(() => ({ load: vi.fn(), invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-sql", () => ({ default: { load: sqliteBridge.load } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: sqliteBridge.invoke }));

const sourceText = "A😀BC\n公寓三楼铺着旧地毯。\n铁盒的搭扣锈得发黑。";
const sourceId = "source-apartment";
const sourceSha256 = createHash("sha256").update(sourceText).digest("hex");
// Both ends distinguish UTF-16 offsets from code-point offsets.
const boxAnchor = { passageId: "passage-box", sourceId, utf16Start: 1, utf16End: 4, exactQuote: "😀B" };
const hallAnchor = { passageId: "passage-hall", sourceId, utf16Start: 6, utf16End: 17 };
const keeperTruth = "铁盒封着301住户的名字，打开后会有回声。";
const privateItemName = "回声匣";
const publicAppearance = "一只掉漆的铁盒，搭扣已经生锈。";
const timestamp = "2026-11-30T00:00:00.000Z";

function fixture(): ModulePackageV2 {
  return modulePackageV2Schema.parse({
    schemaVersion: 2, moduleId: "module-apartment", revision: 1,
    metadata: { title: "公寓里的回声", authors: [], language: "zh-CN", summary: "公寓调查", createdAt: timestamp, updatedAt: timestamp },
    overview: "", extensions: {},
    sourceDocuments: [{ id: sourceId, name: "公寓.md", mediaType: "text/markdown", fileSha256: sourceSha256,
      normalizedTextSha256: sourceSha256, utf16Length: sourceText.length }],
    passages: [boxAnchor, hallAnchor].map(({ passageId, utf16Start, utf16End }) => ({
      passageId, sourceId, utf16Start, utf16End, pageNumber: 3, headingPath: ["三楼"], kind: "prose",
      extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [],
    })),
    chapters: [],
    scenes: [{ id: "scene-301", name: "调查公寓", description: "从公寓开始调查。", synopsis: "", sourceRefs: [],
      locationIds: ["location-301"], npcIds: [], itemIds: ["item_iron_box"], clueIds: [], handoutIds: [],
      suggestedCheckIds: [], keeperNotes: "" }],
    locations: [["location-301", "公寓 301"], ["location-hall", "走廊"], ["location-secret", "301暗室"]]
      .map(([id, name]) => ({ id, trueName: name, safePublicName: name, aliases: [], keeperOverview: "",
        conditionalVariants: [], anchors: [hallAnchor] })),
    locationEdges: [
      { id: "edge-hall", fromLocationId: "location-301", toLocationId: "location-hall", kind: "adjacent", hiddenUntilDiscovered: false },
      { id: "edge-secret", fromLocationId: "location-301", toLocationId: "location-secret", kind: "hidden_passage", hiddenUntilDiscovered: true },
      { id: "edge-secret-stairs", fromLocationId: "location-301", toLocationId: "location-secret", kind: "stairs", hiddenUntilDiscovered: true },
    ].map(edge => ({ ...edge, bidirectional: true, locked: false, anchors: [] })),
    items: [{ id: "item_iron_box", trueName: privateItemName, publicName: "铁盒", publicAppearance, keeperTruth,
      portable: true, initialHolder: { kind: "scene", sceneId: "scene-301" }, anchors: [boxAnchor] },
    { id: "item_bolted_cabinet", trueName: "固定柜", publicName: "壁柜", publicAppearance: "固定在墙上。",
      keeperTruth: "", portable: false, initialHolder: { kind: "location", locationId: "location-301" }, anchors: [hallAnchor] }],
    checks: [{ id: "check-open-box", carrier: { kind: "item", entityId: "item_iron_box" }, involvedEntities: [],
      primarySkill: "机械维修", alternativeSkills: ["锁匠"], difficulty: "hard", triggerAction: "破坏搭扣或打开锁扣",
      triggerKeywords: ["砸开", "撬锁"], precondition: { kind: "quarantined_ref", rawRef: "missing-key", reason: "原稿没有定义该物品" },
      onSuccess: { narrative: "搭扣断开。", unlockedClueIds: [], unlockedEdgeIds: [] },
      onFailure: { narrative: "搭扣没有松动。" }, pushable: true, anchors: [boxAnchor] }],
    npcs: [], pregenCharacters: [], clues: [], handouts: [], sentinelRules: [], endings: [], keeperNotes: [],
    diagnostics: { quarantinedItems: [{ rawKind: "condition", rawId: "missing-key", stage: "resolve", reason: "原稿没有定义该物品", passageIds: [boxAnchor.passageId] }],
      ambiguousAliases: [{ alias: "301", candidateEntityIds: ["location-301", "location-secret"], passageIds: [hallAnchor.passageId] }],
      warnings: ["请核对原稿中的钥匙引用。"] },
  });
}
// Repository recreation uses the same transactional storage boundary as indexeddb-repository.test.ts.
class TestWebStorage implements WebRepositoryStorage {
  private stores = new Map<WebStoreName, Map<string, unknown>>(
    WEB_REPOSITORY_MIGRATIONS.flatMap(({ stores }) => stores.map(store => [store, new Map()])),
  );

  async transaction<T>(
    storeNames: WebStoreName[],
    mode: TransactionMode,
    operation: (transaction: WebRepositoryTransaction) => Promise<T>,
  ): Promise<T> {
    const working = mode === "readwrite" ? cloneStores(this.stores) : this.stores;
    const assertStore = (storeName: WebStoreName): Map<string, unknown> => {
      if (!storeNames.includes(storeName)) throw new Error(`Store ${storeName} was not opened by the transaction`);
      const store = working.get(storeName);
      if (!store) throw new Error(`Unknown store ${storeName}`);
      return store;
    };
    const transaction: WebRepositoryTransaction = {
      get: async <Value>(storeName: WebStoreName, key: string) => {
        const value = assertStore(storeName).get(key) as Value | undefined;
        return value === undefined ? undefined : structuredClone(value);
      },
      getAll: async <Value>(storeName: WebStoreName): Promise<Array<StoredValue<Value>>> =>
        [...assertStore(storeName)].map(([key, value]) => ({ key, value: structuredClone(value as Value) })),
      put: async <Value>(storeName: WebStoreName, key: string, value: Value) => {
        if (mode !== "readwrite") throw new Error("Readonly transaction");
        assertStore(storeName).set(key, structuredClone(value));
      },
      delete: async (storeName: WebStoreName, key: string) => {
        if (mode !== "readwrite") throw new Error("Readonly transaction");
        assertStore(storeName).delete(key);
      },
    };
    const result = await operation(transaction);
    if (mode === "readwrite") this.stores = working;
    return result;
  }

  close(): void {}
}

function cloneStores(
  source: Map<WebStoreName, Map<string, unknown>>,
): Map<WebStoreName, Map<string, unknown>> {
  return new Map([...source].map(([storeName, values]) => [
    storeName,
    new Map([...values].map(([key, value]) => [key, structuredClone(value)])),
  ]));
}
// The native bridge persists JSON strings, unlike IndexedDB's structured-clone boundary.
// Fail on unexpected SQL so the adapter cannot silently bypass repository behavior.
class TestModuleSqlDatabase implements Database {
  readonly path = "sqlite:coc-room.db";
  private rows: Array<{ id: string; revision: number; module_json: string; source_text: string }> = [];

  async execute(query: string, values: unknown[] = []) {
    if (!query.trimStart().startsWith("INSERT INTO modules ")) throw new Error(`Unexpected SQL: ${query}`);
    const [id, revision, , , source_text, module_json] = values;
    if (typeof id !== "string" || typeof revision !== "number" ||
        typeof module_json !== "string" || typeof source_text !== "string") throw new Error("Invalid module SQL bindings");
    this.rows.push({ id, revision, module_json, source_text });
    return { rowsAffected: 1 };
  }

  async select<T>(query: string, values: unknown[] = []): Promise<T> {
    if (!query.startsWith("SELECT module_json, source_text FROM modules WHERE id=?")) throw new Error(`Unexpected SQL: ${query}`);
    const matching = this.rows.filter(row => row.id === values[0] &&
      (!query.includes("AND revision=?") || row.revision === values[1]));
    const rows = matching.sort((a, b) => b.revision - a.revision).slice(0, 1)
      .map(({ module_json, source_text }) => ({ module_json, source_text }));
    return rows as T;
  }

  async close(): Promise<boolean> { return true; }
}

async function openTestSqliteRepository(db: TestModuleSqlDatabase): Promise<LocalRepository> {
  // In the Node test environment this clears the repository singleton only.
  // Keep the protocol module loaded so its V2 blueprint WeakMap spans the whole round trip.
  expect(typeof indexedDB).toBe("undefined");
  await clearWebDevelopmentData();
  sqliteBridge.load.mockResolvedValue(db);
  // 原生 CAS 由 Rust 集成测试覆盖；这里仍以真实 JSON 边界检验蓝图、向量及原文的往返。
  sqliteBridge.invoke.mockImplementation(async (command: string, args?: {
    databaseUrl: string; request: { action: string; package: ModulePackageV2; sourceText: string };
  }) => {
    if (command === "network_smoke_database") return null;
    if (command !== "module_library_write" || args?.databaseUrl !== db.path || args.request.action !== "save") {
      throw new Error("Unexpected native module command: " + command);
    }
    const { package: pkg, sourceText } = args.request;
    await db.execute("INSERT INTO modules (id, revision, title, schema_version, source_text, module_json) VALUES (?,?,?,?,?,?)",
      [pkg.moduleId, pkg.revision, pkg.metadata.title, pkg.schemaVersion, sourceText, JSON.stringify(pkg)]);
  });
  vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
  try {
    const repository = await getRepository();
    expect(sqliteBridge.load).toHaveBeenLastCalledWith(db.path);
    return repository;
  } finally {
    vi.unstubAllGlobals();
  }
}

describe("V2 module library persistence", () => {
  const repositories = [
    { name: "MemoryRepository", create: () => {
      const repository = new MemoryRepository();
      return { repository, reopen: () => repository };
    } },
    { name: "IndexedDbRepository", create: () => {
      const storage = new TestWebStorage();
      return { repository: new IndexedDbRepository(storage), reopen: () => new IndexedDbRepository(storage) };
    } },
  ];

  const vectorRepositories = [...repositories, {
    name: "Tauri SQLite repository (mocked native database)",
    create: async () => {
      const db = new TestModuleSqlDatabase();
      return { repository: await openTestSqliteRepository(db), reopen: () => openTestSqliteRepository(db) };
    },
  }];

  for (const { name, create } of vectorRepositories) {
    describe(`${name} passage vector persistence`, () => {
      it("re-exports imported signed vectors from the rehydrated V1 view without a vector override", async () => {
        const blueprint = fixture();
        const vectors: QuantizedPassageVectorsV2 = {
          model: "test-embedding", dimensions: 4, sourceTextSha256: sourceSha256,
          vectors: { [boxAnchor.passageId]: new Int8Array([-128, -1, 0, 127]),
            [hallAnchor.passageId]: new Int8Array([127, 0, -64, -128]) },
        };
        const expectedVectors = { ...vectors, vectors: {
          [boxAnchor.passageId]: [-128, -1, 0, 127], [hallAnchor.passageId]: [127, 0, -64, -128],
        } };
        const imported = await parseCocmodPackage(await createCocmodPackage(blueprint, { sourceText, vectors }));
        expect(imported.vectors).toEqual(expectedVectors);
        const enriched = withStoredCocmodContents(imported.module, {
          boards: imported.boards, assets: imported.assets, vectors: imported.vectors,
        });
        const { repository, reopen } = await create();
        await repository.saveModule({ package: enriched, sourceText: imported.sourceText! });
        const reopened = await reopen();
        const restored = (await reopened.getModule(blueprint.moduleId, blueprint.revision))!;
        expect(restored.package.schemaVersion).toBe(1);
        expect(storedCocmodContents(restored.package).vectors).toEqual(expectedVectors);
        expect(restored.sourceText).toBe(sourceText);

        const archive = await createCocmodPackage(restored.package, { sourceText: restored.sourceText });
        const entries = unzipSync(archive);
        expect(JSON.parse(strFromU8(entries["manifest.json"]!)))
          .toMatchObject({ moduleSchemaVersion: 2, vectorsPath: "vectors.json" });
        expect(JSON.parse(strFromU8(entries["vectors.json"]!))).toEqual(expectedVectors);
        const reparsed = await parseCocmodPackage(archive);
        expect(reparsed.vectors).toEqual(expectedVectors);
        expect(reparsed.blueprintV2).toEqual({ ...blueprint, extensions: {
          ...blueprint.extensions, [COCMOD_CONTENTS_EXTENSION]: { boards: [], assets: [] },
        } });
        expect(reparsed.sourceText).toBe(sourceText);
      });

      it("omits stale stored vectors after the source document digest changes", async () => {
        const blueprint = fixture();
        const vectors: QuantizedPassageVectorsV2 = {
          model: "test-embedding", dimensions: 2, sourceTextSha256: sourceSha256,
          vectors: { [boxAnchor.passageId]: [-128, 127] },
        };
        const imported = await parseCocmodPackage(await createCocmodPackage(blueprint, { sourceText, vectors }));
        const enriched = withStoredCocmodContents(imported.module, {
          boards: imported.boards, assets: imported.assets, vectors: imported.vectors,
        });
        const changedSource = sourceText.replace("旧地毯", "新地毯");
        const changedDigest = createHash("sha256").update(changedSource).digest("hex");
        const edited = modulePackageV2Schema.parse({ ...extractModuleV2Blueprint(enriched),
          sourceDocuments: blueprint.sourceDocuments.map(source => ({ ...source,
            fileSha256: changedDigest, normalizedTextSha256: changedDigest })),
        });
        const { repository, reopen } = await create();
        await repository.saveModule({ package: asModulePackageV1View(edited), sourceText: changedSource });
        const restored = (await (await reopen()).getModule(blueprint.moduleId, blueprint.revision))!;
        expect(extractModuleV2Blueprint(restored.package)?.sourceDocuments).toEqual(edited.sourceDocuments);
        expect(storedCocmodContents(restored.package).vectors).toBeUndefined();
        const archive = await createCocmodPackage(restored.package, { sourceText: restored.sourceText });
        const entries = unzipSync(archive);
        expect(entries["vectors.json"]).toBeUndefined();
        expect(JSON.parse(strFromU8(entries["manifest.json"]!))).not.toHaveProperty("vectorsPath");
        const reparsed = await parseCocmodPackage(archive);
        expect(reparsed.vectors).toBeUndefined();
        expect(reparsed.sourceText).toBe(changedSource);
      });
    });
  }

  for (const { name, create } of repositories) {
    describe(name, () => {
      it("binds only the original PDF digest while retaining the full V2 world and normalized-text identity", async () => {
        const { repository, reopen } = create();
        const bytes = new TextEncoder().encode("%PDF-1.7\nprivate original\n%%EOF");
        const fileSha256 = createHash("sha256").update(bytes).digest("hex");
        const originalSource = { fileName: "公寓.pdf", mimeType: "application/pdf" as const, bytes };
        const pkg = fixture();
        pkg.extensions["other.vendor"] = { preserve: true };
        pkg.sourceDocuments[0] = { ...pkg.sourceDocuments[0]!, name: "公寓.pdf", mediaType: "application/pdf", fileSha256 };
        const candidate = { package: asModulePackageV1View(pkg), sourceText, originalSource };
        await expect(repository.saveModule({ ...candidate, originalSource: {
          ...originalSource, bytes: new TextEncoder().encode("%PDF-wrong") } })).rejects.toThrow("V2");
        expect(await repository.listModules()).toEqual([]);
        await repository.saveModule(candidate, { expectedBaseRevision: 0 });
        const saved = (await reopen().getModule(pkg.moduleId))!;
        const canonical = extractModuleV2Blueprint(saved.package)!;
        expect(canonical).toMatchObject({ ...pkg, extensions: {
          ...pkg.extensions, "org.coc-room.original-source.v1": { sha256: fileSha256, byteLength: bytes.length },
        } });
        expect(canonical.sourceDocuments[0]?.normalizedTextSha256).toBe(sourceSha256);
        expect((await reopen().loadModuleOriginalSource(pkg.moduleId, 1))?.bytes).toEqual(bytes);
      });

      it("preserves complete V2 blueprints through save, get, list and out-of-order restore", async () => {
        const { repository, reopen } = create();
        const original = fixture();
        const newer = modulePackageV2Schema.parse({ ...original, revision: 3,
          diagnostics: { ...original.diagnostics, warnings: ["第三版审查提示。"] } });
        await repository.saveModule({ package: asModulePackageV1View(newer), sourceText });
        await repository.saveModule({ package: asModulePackageV1View(original), sourceText }, "restore");

        const reopened = reopen();
        const latest = await reopened.getModule(original.moduleId);
        const restored = await reopened.getModule(original.moduleId, 1);
        expect(latest?.package.schemaVersion).toBe(1);
        expect(extractModuleV2Blueprint(latest!.package)).toEqual(newer);
        expect(restored?.package.schemaVersion).toBe(1);
        expect(extractModuleV2Blueprint(restored!.package)).toEqual(original);
        expect(restored?.sourceText).toBe(sourceText);
        expect((await reopened.listModules()).map(value => extractModuleV2Blueprint(value.package))).toEqual([newer]);
        expect((await reopened.listModules({ moduleId: original.moduleId, latestOnly: false }))
          .map(value => extractModuleV2Blueprint(value.package))).toEqual([newer, original]);

        const equalCopy = asModulePackageV1View(modulePackageV2Schema.parse(structuredClone(original)));
        await expect(reopened.saveModule({ package: equalCopy, sourceText }, "restore")).resolves.toBeUndefined();
        const conflict = modulePackageV2Schema.parse({ ...original,
          diagnostics: { ...original.diagnostics, warnings: ["另一条审查提示。"] } });
        // Diagnostic warnings are V2-only: the bounded V1 JSON is identical.
        expect(JSON.stringify(asModulePackageV1View(conflict))).toBe(JSON.stringify(asModulePackageV1View(original)));
        await expect(reopened.saveModule({ package: asModulePackageV1View(conflict), sourceText }, "restore"))
          .rejects.toThrow("内容不同");
        await expect(reopened.saveModule({ package: asModulePackageV1View(original), sourceText: "changed source" }, "restore"))
          .rejects.toThrow("内容不同");
        expect(extractModuleV2Blueprint((await reopened.getModule(original.moduleId, 1))!.package)).toEqual(original);
        // Mutating a returned blueprint must not alter the persisted revision.
        extractModuleV2Blueprint(restored!.package)!.diagnostics.warnings.push("mutated read");
        expect(extractModuleV2Blueprint((await reopened.getModule(original.moduleId, 1))!.package)).toEqual(original);
      });

      it("saves and overwrites V2 drafts without publishing or losing private fields", async () => {
        const { repository, reopen } = create();
        const original = fixture();
        const draft = { draftId: "active-editor", package: asModulePackageV1View(original), sourceText,
          sourceName: "公寓.md", warnings: ["人工复核条件"], updatedAt: timestamp };
        await repository.saveModuleDraft(draft);
        const first = await reopen().getModuleDraft(draft.draftId);
        expect(first).toMatchObject({ sourceText, sourceName: draft.sourceName, warnings: draft.warnings });
        expect(first?.package.schemaVersion).toBe(1);
        expect(extractModuleV2Blueprint(first!.package)).toEqual(original);

        const edited = modulePackageV2Schema.parse({ ...original,
          items: original.items.map(item => ({ ...item, keeperTruth: "修订后的私密真相" })) });
        await repository.saveModuleDraft({ ...draft, package: asModulePackageV1View(edited),
          warnings: ["复核完成"], updatedAt: "2026-11-30T01:00:00.000Z" });
        const reopened = reopen();
        const listed = await reopened.listModuleDrafts();
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ draftId: draft.draftId, warnings: ["复核完成"] });
        expect(extractModuleV2Blueprint(listed[0]!.package)).toEqual(edited);
        expect(extractModuleV2Blueprint((await reopened.getModuleDraft(draft.draftId))!.package)).toEqual(edited);
        expect(await reopened.listModules()).toEqual([]);
        extractModuleV2Blueprint(listed[0]!.package)!.items[0]!.keeperTruth = "mutated read";
        expect(extractModuleV2Blueprint((await reopened.getModuleDraft(draft.draftId))!.package)).toEqual(edited);
      });
    });
  }

  it("preserves the blueprint and stored vectors when adding a source image", () => {
    const blueprint = fixture();
    const source = {
      kind: "image" as const, sha256: "a".repeat(64), mediaType: "image/png",
      byteLength: 120, width: 12, height: 10,
    };
    const asset = {
      schemaVersion: 1 as const, assetId: `sha256:${"b".repeat(64)}`, mediaType: "image/webp",
      byteLength: 60, width: 12, height: 10,
    };
    const vectors = { model: "source-images", dimensions: 1, sourceTextSha256: sourceSha256,
      vectors: { [boxAnchor.passageId]: [-128] } };
    const view = withStoredCocmodContents(asModulePackageV1View({ ...blueprint, extensions: {
      [SOURCE_ATTACHMENTS_NAMESPACE]: { status: "detected_not_imported", items: [source] },
    } }), { boards: [], assets: [], vectors });
    const updated = withImportedModuleSourceImage(view, source, asset);
    expect(moduleSourceImages(updated)).toEqual({
      items: [{ ...source, importedAsset: asset }], importedCount: 1, pendingCount: 0,
    });
    expect(storedCocmodContents(updated).assets).toEqual([{ ...asset, extension: "webp" }]);
    expect(storedCocmodContents(updated).vectors).toEqual(vectors);
    expect(extractModuleV2Blueprint(updated)).toEqual({ ...blueprint, extensions: updated.extensions });
    expect(moduleSourceImages(view).pendingCount).toBe(1);
  });

  it("keeps public connections, Hybrid Graph-RAG carried-item recall and V2 re-export after the library chain", async () => {
    const blueprint = fixture();
    const imported = await parseCocmodPackage(await createCocmodPackage(blueprint, { sourceText }));
    const enriched = withStoredCocmodContents(imported.module, { boards: imported.boards,
      assets: imported.assets.map(({ bytes: _bytes, ...asset }) => asset) });
    const expected = { ...blueprint, extensions: enriched.extensions };
    const storage = new TestWebStorage();
    const repository: LocalRepository = new IndexedDbRepository(storage);
    await repository.saveModule({ package: enriched, sourceText: imported.sourceText! });
    const restored = await new IndexedDbRepository(storage).getModule(blueprint.moduleId, blueprint.revision);
    expect(restored).toBeDefined();
    const { package: module, sourceText: original } = restored!;
    expect(module.schemaVersion).toBe(1);
    expect(extractModuleV2Blueprint(module)).toEqual(expected);
    const drafts = await prepareModuleInventory(module);
    expect(drafts).toEqual([expect.objectContaining({ name: "铁盒", description: publicAppearance })]);
    const [draft] = drafts;
    const roomId = "room-apartment";
    const sequencer = new HostEventSequencerV2(roomId);
    const audience = { kind: "room" } as const;
    const commit = (sender: SeatV2, proposal: RoomEventProposalV2) =>
      sequencer.commitCommand(createRoomCommandV2(roomId, sender, proposal, crypto.randomUUID()), sender).event;
    const act = (sender: SeatV2, action: TableAction) => commit(sender, { type: "table.action", audience, payload: { action } });
    const investigator = { ...miniPlayerSeat, displayName: "调查员 A" };
    const tableSeatId = `human:${investigator.seatId}`;
    commit(miniHostSeat, { type: "table.opened", audience, payload: {} });
    for (const [seat, gameRole] of [[miniHostSeat, "keeper"], [investigator, "investigator"]] as const) {
      commit(miniHostSeat, { type: "table.member.joined", audience, payload: { seatId: seat.seatId, displayName: seat.displayName, gameRole: "unassigned" } });
      commit(seat, { type: "table.member.updated", audience, payload: { seatId: seat.seatId, gameRole } });
    }
    commit(investigator, { type: "table.seat.character.assigned", audience, payload: { tableSeatId, character: miniInvestigator } });
    const publishLocation = async (locationId: string, sourceId: string, name: string, x: number, connectedLocationIds?: string[]) =>
      act(miniHostSeat, { kind: "activity.location.publish", locationId, name, text: "", position: { x, y: 100 },
        sourceLocationId: await moduleLocationReferenceId(module, sourceId), sourceModuleId: module.moduleId,
        sourceRevision: module.revision, connectedLocationIds });
    await publishLocation("hall-far", "location-hall", "走廊（远端）", 800);
    await publishLocation("hall", "location-hall", "走廊", 140);
    await publishLocation("secret", "location-secret", "301暗室", 108);
    const connections = suggestConnectedCanvasLocationIds(module, "location-301", Object.values(sequencer.world.tableActivities.locations),
      await indexModuleLocationReferences(module), { x: 100, y: 100 });
    expect(connections).toEqual(["hall"]);
    await publishLocation("apartment", "location-301", "公寓 301", 100, connections);

    const enter = (activityId: string, locationId: string) => {
      act(miniHostSeat, { kind: "activity.entry.open", activityId, tableSeatIds: [tableSeatId] });
      act(investigator, { kind: "activity.entry.ready", activityId, tableSeatId, ready: true });
      act(miniHostSeat, { kind: "activity.entry.selection.open", activityId });
      act(investigator, { kind: "activity.entry.choose", activityId, tableSeatId, locationId });
      act(miniHostSeat, { kind: "activity.entry.start", activityId });
    };
    enter("enter-apartment", "apartment");
    const itemId = crypto.randomUUID();
    const { name, description, sourceItemId, sourceModuleId, sourceRevision } = draft!;
    act(miniHostSeat, { kind: "inventory.item.publish", itemId, holder: { kind: "seat", tableSeatId },
      name, description, sourceItemId, sourceModuleId, sourceRevision });
    enter("enter-hall", "hall");
    const speech = commit(investigator, { type: "chat.message", audience, payload: { message: "我想试试砸开它", format: "plain" } });
    const world = sequencer.world;
    expect(world.tableActivities.characterLocations[miniInvestigator.id]).toBe("hall");
    const playerView = new EventViewReplicaV2(roomId);
    for (const view of sequencer.viewsAfter(investigator, 0)) playerView.apply(view);
    const playerInventory = playerView.deriveWorld().tableInventory;
    expect(playerInventory.items[itemId]).toMatchObject({ name: "铁盒", description: publicAppearance,
      holder: { kind: "seat", tableSeatId } });
    expect(JSON.stringify(playerInventory)).not.toContain(keeperTruth);
    expect(JSON.stringify(playerInventory)).not.toContain(privateItemName);
    expect(JSON.stringify(playerInventory)).not.toContain("item_iron_box");

    const context = buildKeeperSceneContext(module, original, world, sequencer.eventsAfter(0), { id: speech.eventId, eventId: speech.eventId, kind: "event" });
    expect(modulePackageSchema.safeParse(context.module).success).toBe(true);
    expect(context.module.locations.map(location => location.id)).toContain("location-hall");
    expect(context.module.items?.map(item => item.id)).toContain("item_iron_box");
    expect(context.module.suggestedChecks.map(check => check.id)).toEqual(["check-open-box"]);
    expect(context.retrieval.evidence).toContainEqual({ passageId: boxAnchor.passageId, sourceId, start: 1, end: 4,
      page: 3, headingPath: ["三楼"], text: sourceText.slice(1, 4), reason: "source-reference" });
    expect(context.retrieval.evidence.find(evidence => evidence.passageId === boxAnchor.passageId)?.text).toBe("😀B");
    expect(buildKeeperSceneContext(module, original, world, [], { id: "continue", kind: "continue" })
      .module.suggestedChecks.map(check => check.id)).toEqual(["check-open-box"]);
    expect(buildKeeperSceneContext(module, original, { ...world, tableInventory: { ...world.tableInventory, items: {} } }, [],
      { id: "continue", kind: "continue" }).module.suggestedChecks).toEqual([]);
    expect(buildKeeperSceneContext(module, undefined, world, [], { id: "continue", kind: "continue" }).retrieval.warnings)
      .toContain(`Missing source text or SHA-256/UTF-16 mismatch: ${sourceId}`);
    const reexported = await createCocmodPackage(module, { sourceText: original });
    const entries = unzipSync(reexported);
    expect(JSON.parse(strFromU8(entries["manifest.json"]!))).toMatchObject({ moduleSchemaVersion: 2 });
    expect(JSON.parse(strFromU8(entries["module.json"]!))).toEqual(expected);
    const reimported = await parseCocmodPackage(reexported);
    expect(reimported.blueprintV2).toEqual(expected);
    expect(reimported.sourceText).toBe(sourceText);
  });
});

