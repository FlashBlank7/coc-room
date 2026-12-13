import { describe, expect, it } from "vitest";
import type { ModulePackageV1 } from "@coc-room/protocol";
import {
  IndexedDbRepository,
  WEB_REPOSITORY_MIGRATIONS,
  WEB_REPOSITORY_SCHEMA_VERSION,
  type StoredValue,
  type TransactionMode,
  type WebRepositoryStorage,
  type WebRepositoryTransaction,
  type WebStoreName,
} from "./indexeddb-repository";
import type { RoomRecord } from "./repository";

describe("IndexedDbRepository", () => {
  it("declares contiguous, append-only schema migrations", () => {
    expect(WEB_REPOSITORY_MIGRATIONS.map(({ version }) => version)).toEqual([1, 2, 3, 4]);
    expect(WEB_REPOSITORY_MIGRATIONS.at(-1)?.version).toBe(WEB_REPOSITORY_SCHEMA_VERSION);
    const stores = WEB_REPOSITORY_MIGRATIONS.flatMap(({ stores: migrationStores }) => migrationStores);
    expect(new Set(stores).size).toBe(stores.length);
  });

  it("survives repository recreation without sharing live object references", async () => {
    const storage = new TestWebStorage();
    const first = new IndexedDbRepository(storage);
    const room = roomRecord("room-web-refresh");
    const event = roomEvent(room.id);
    await first.saveRoom(room);
    await first.saveEvent(event);
    await first.setSetting("relayUrl", "ws://127.0.0.1:8787/v1/rooms/ws");

    const second = new IndexedDbRepository(storage);
    const rooms = await second.listRooms();
    rooms[0]!.name = "mutated read";
    expect((await second.listRooms())[0]).toMatchObject({ id: room.id, name: room.name, lastSeq: 1 });
    expect(await second.listEvents(room.id)).toEqual([event]);
    expect(await second.getSetting("relayUrl")).toBe("ws://127.0.0.1:8787/v1/rooms/ws");
  });

  it("persists module revisions and V2 redacted views across recreation", async () => {
    const storage = new TestWebStorage();
    const first = new IndexedDbRepository(storage);
    const revisionOne = modulePackage("module-web-refresh", 1, "2026-01-01T00:00:00.000Z");
    const revisionTwo = {
      ...revisionOne,
      revision: 2,
      metadata: { ...revisionOne.metadata, updatedAt: "2026-01-02T00:00:00.000Z" },
    };
    const room = { ...roomRecord("room-v2-web-refresh"), protocolVersion: 2 as const };
    await first.saveRoom(room);
    await first.saveModule({ package: revisionOne, sourceText: "one" });
    await first.saveModule({ package: revisionTwo, sourceText: "two" });
    await first.saveEventViewV2({
      view: "redacted",
      protocolVersion: 2,
      roomId: room.id,
      eventId: "50db420f-88c9-47d5-8d1a-622c0ca61a99",
      sequence: 1,
      occurredAt: "2026-01-01T00:00:00.000Z",
    });

    const second = new IndexedDbRepository(storage);
    expect((await second.getModule(revisionOne.moduleId))?.package.revision).toBe(2);
    expect((await second.listModules({ moduleId: revisionOne.moduleId, latestOnly: false }))
      .map(({ package: storedPackage }) => storedPackage.revision)).toEqual([2, 1]);
    const serialized = JSON.stringify(await second.listEventViewsV2(room.id));
    expect(serialized).not.toContain("chat.message");
    expect(serialized).not.toContain("secret payload");
  });

  it("restores revisions in either order and preserves an existing conflicting copy", async () => {
    const storage = new TestWebStorage();
    const repo = new IndexedDbRepository(storage);
    const original = { package: modulePackage("portable-module", 3, "2026-11-28T00:00:00.000Z"), sourceText: "旧原文" };
    const newer = { package: { ...original.package, revision: 5 }, sourceText: "新原文" };
    await repo.saveModule(newer, "restore");
    await repo.saveModule(original, "restore");
    await repo.saveModule(original, "restore");
    await expect(repo.saveModule({ ...original, sourceText: "冲突" }, "restore")).rejects.toThrow("内容不同");
    const reopened = new IndexedDbRepository(storage);
    expect(await reopened.getModule("portable-module", 3)).toEqual(original);
    expect(await reopened.getModule("portable-module")).toEqual(newer);
    expect(await reopened.listModules({ latestOnly: false })).toHaveLength(2);
  });

  it("restores an overwritten module draft without exposing it as a published module", async () => {
    const storage = new TestWebStorage();
    const first = new IndexedDbRepository(storage);
    const module = modulePackage("module-web-draft", 1, "2026-03-01T00:00:00.000Z");
    await first.saveModuleDraft({
      draftId: "active-editor",
      package: module,
      sourceText: "first source",
      sourceName: "scenario.md",
      warnings: ["first warning"],
      updatedAt: "2026-03-01T00:00:00.000Z",
    });
    module.metadata.title = "mutated input";
    await first.saveModuleDraft({
      draftId: "active-editor",
      package: {
        ...modulePackage("module-web-draft", 1, "2026-03-02T00:00:00.000Z"),
        overview: "recovered editor state",
      },
      sourceText: "updated source",
      sourceName: "scenario-v2.md",
      warnings: ["review NPC reference"],
      updatedAt: "2026-03-02T00:00:00.000Z",
    });

    const reopened = new IndexedDbRepository(storage);
    const restored = await reopened.getModuleDraft("active-editor");
    expect(restored).toMatchObject({
      draftId: "active-editor",
      sourceText: "updated source",
      sourceName: "scenario-v2.md",
      warnings: ["review NPC reference"],
      package: { overview: "recovered editor state" },
    });
    restored!.package.overview = "mutated read";
    expect((await reopened.getModuleDraft("active-editor"))?.package.overview).toBe("recovered editor state");
    expect(await reopened.listModules()).toEqual([]);

    await reopened.deleteModuleDraft("active-editor");
    expect(await new IndexedDbRepository(storage).getModuleDraft("active-editor")).toBeUndefined();
  });

  it("upgrades a version 2 database additively and preserves its existing records", async () => {
    const storage = new TestWebStorage(2);
    const beforeUpgrade = new IndexedDbRepository(storage);
    const room = roomRecord("room-before-web-v3");
    const module = modulePackage("module-before-web-v3", 1, "2026-02-01T00:00:00.000Z");
    await beforeUpgrade.saveRoom(room);
    // 用原 v2 的键和值直接种入旧库，此时尚未创建原件仓库。
    const oldKey = module.moduleId.length + ":" + module.moduleId + "|1:1";
    await storage.transaction(["modules"], "readwrite", tx =>
      tx.put("modules", oldKey, { package: module, sourceText: "preserved source" }));

    storage.upgradeTo(WEB_REPOSITORY_SCHEMA_VERSION);
    const upgraded = new IndexedDbRepository(storage);
    expect(await upgraded.listRooms()).toEqual([room]);
    expect(await upgraded.getModule(module.moduleId)).toEqual({
      package: module,
      sourceText: "preserved source",
    });
    await upgraded.saveModuleDraft({
      draftId: "post-upgrade-draft",
      package: module,
      sourceText: "draft source",
      sourceName: "upgraded.md",
      warnings: [],
      updatedAt: "2026-02-02T00:00:00.000Z",
    });
    expect((await upgraded.listModuleDrafts()).map(({ draftId }) => draftId)).toEqual(["post-upgrade-draft"]);
  });

  it("physically removes room-scoped current records instead of retaining a mutation history", async () => {
    const storage = new TestWebStorage();
    const repository = new IndexedDbRepository(storage);
    const deleted = roomRecord("room-web-delete");
    const retained = roomRecord("room-web-retain");
    await repository.saveRoom(deleted);
    await repository.saveRoom(retained);
    await repository.saveEvent(roomEvent(deleted.id));

    await repository.deleteRoom(deleted.id);

    const reopened = new IndexedDbRepository(storage);
    expect((await reopened.listRooms()).map(({ id }) => id)).toEqual([retained.id]);
    expect(await reopened.listEvents(deleted.id)).toEqual([]);
    expect(storage.serialized()).not.toContain("secret payload");
  });

  it("keeps a failed write transaction atomic", async () => {
    const storage = new TestWebStorage();
    const repository = new IndexedDbRepository(storage);
    const room = roomRecord("room-web-atomic");
    await repository.saveRoom(room);
    await repository.saveEvent(roomEvent(room.id));

    await expect(repository.saveEvent({
      ...roomEvent(room.id),
      eventId: "c4db8daa-a105-4db0-b3fd-c599bad54d48",
    })).rejects.toThrow(/Sequence/);

    expect(await repository.listEvents(room.id)).toHaveLength(1);
  });

  it("serializes two writers on one baseline and keeps just the winning immutable revision", async () => {
    const storage = new TestWebStorage();
    const repo = new IndexedDbRepository(storage);
    const pkg = modulePackage("shared:cas", 1, "2026-01-01T00:00:00.000Z");
    await repo.saveModule({ package: pkg, sourceText: "base", expectedBaseRevision: 0 });
    const results = await Promise.allSettled([repo, new IndexedDbRepository(storage)].map((r, i) =>
      r.saveModule({ package: pkg, sourceText: "draft" + i }, { expectedBaseRevision: 1 })));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({
      reason: { code: "MODULE_REVISION_CONFLICT", expectedBaseRevision: 1, actualRevision: 2 },
    });
    expect((await repo.listModuleRevisions(pkg.moduleId)).map(r => [r.package.revision, r.sourceText]))
      .toEqual([[2, "draft" + results.findIndex(r => r.status === "fulfilled")], [1, "base"]]);
  });

  it("stores one private PDF for multiple revisions and removes only the final reference", async () => {
    const storage = new TestWebStorage();
    const repo = new IndexedDbRepository(storage);
    const bytes = new TextEncoder().encode("%PDF-1.7\nKP ONLY\n%%EOF");
    const source = { fileName: "私人原件.pdf", mimeType: "application/pdf" as const, bytes };
    const pkg = modulePackage("private", 1, "2026-01-01T00:00:00.000Z");
    await repo.saveModule({ package: pkg, sourceText: "normalized", originalSource: source });
    const one = (await repo.getModule(pkg.moduleId))!;
    await repo.saveModule(one, { expectedBaseRevision: 1 });
    const reopened = new IndexedDbRepository(storage);
    const pdf = (await reopened.loadModuleOriginalSource(pkg.moduleId, 2))!;
    expect(pdf.bytes).toEqual(bytes);
    expect(one.package.extensions["org.coc-room.original-source.v1"]).toMatchObject({ sha256: pdf.sha256, byteLength: bytes.length });
    expect(JSON.stringify(one)).not.toContain("KP ONLY");
    expect(await reopened.loadModuleOriginalSource("unrelated", pdf.sha256)).toBeUndefined();
    await reopened.saveModuleOriginalSource("draft", pdf.sha256, source);
    await expect(reopened.saveModuleOriginalSource("draft", "b".repeat(64), source)).rejects.toThrow("SHA-256");
    const count = () => storage.transaction(["module-sources"], "readonly", async tx => (await tx.getAll("module-sources")).length);
    expect(await count()).toBe(1);
    pdf.bytes.fill(0);
    await repo.deleteModuleRevision(pkg.moduleId, 1);
    expect((await reopened.loadModuleOriginalSource(pkg.moduleId, pdf.sha256))?.bytes).toEqual(bytes);
    await repo.deleteModule(pkg.moduleId);
    expect(await count()).toBe(1);
    await reopened.deleteModuleOriginalSource("draft", pdf.sha256);
    expect(await count()).toBe(0);
  });
});

class TestWebStorage implements WebRepositoryStorage {
  private stores = new Map<WebStoreName, Map<string, unknown>>();
  private pending = Promise.resolve();

  constructor(version = WEB_REPOSITORY_SCHEMA_VERSION) {
    this.upgradeTo(version);
  }

  upgradeTo(version: number): void {
    for (const migration of WEB_REPOSITORY_MIGRATIONS) {
      if (migration.version > version) continue;
      for (const storeName of migration.stores) {
        if (!this.stores.has(storeName)) this.stores.set(storeName, new Map());
      }
    }
  }

  async transaction<T>(
    storeNames: WebStoreName[],
    mode: TransactionMode,
    operation: (transaction: WebRepositoryTransaction) => Promise<T>,
  ): Promise<T> {
    // 模拟浏览器对重叠写事务的排队，多个仓库实例共用同一个事务调度器。
    const work = this.pending.then(() => this.runTransaction(storeNames, mode, operation));
    this.pending = work.then(() => undefined, () => undefined);
    return work;
  }

  private async runTransaction<T>(storeNames: WebStoreName[], mode: TransactionMode,
    operation: (transaction: WebRepositoryTransaction) => Promise<T>): Promise<T> {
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

  serialized(): string {
    return JSON.stringify([...this.stores].map(([store, values]) => [store, [...values]]));
  }
}

function cloneStores(
  source: Map<WebStoreName, Map<string, unknown>>,
): Map<WebStoreName, Map<string, unknown>> {
  return new Map([...source].map(([storeName, values]) => [
    storeName,
    new Map([...values].map(([key, value]) => [key, structuredClone(value)])),
  ]));
}

function roomRecord(id: string): RoomRecord {
  return {
    id,
    name: "Web Test Room",
    localRole: "player",
    localPeerId: "peer-12345678",
    hostPeerId: "host-12345678",
    inviteToken: "token-12345678901234567890",
    relayUrl: "ws://127.0.0.1:8787/v1/rooms/ws",
    lastSeq: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function roomEvent(roomId: string) {
  return {
    protocolVersion: 1 as const,
    roomId,
    eventId: "dcd1bf4e-9c3f-447a-8e2d-dbb33b75e8a5",
    sequence: 1,
    sender: { peerId: "peer-12345678", displayName: "Investigator", role: "player" as const },
    occurredAt: "2026-01-01T00:00:00.000Z",
    type: "chat.message" as const,
    payload: { message: "secret payload", format: "plain" as const },
  };
}

function modulePackage(moduleId: string, revision: number, updatedAt: string): ModulePackageV1 {
  return {
    schemaVersion: 1,
    moduleId,
    revision,
    metadata: {
      title: moduleId,
      authors: [],
      language: "zh-CN",
      summary: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt,
    },
    overview: "",
    sourceDocuments: [],
    chapters: [],
    scenes: [],
    locations: [],
    npcs: [],
    clues: [],
    handouts: [],
    suggestedChecks: [],
    keeperNotes: [],
    relations: [],
    extensions: {},
  };
}
