import Database from "@tauri-apps/plugin-sql";
import { createRequire } from "node:module";
import { createRoomWorldStateV2, readChargenExtension, reduceRoomWorldStateV2, roomEventV2Schema, sessionSkillSuccessKey, writeChargenExtension, type Coc7Character, type SettlementRecordV1 } from "@coc-room/protocol";
import { unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { MemoryRepository, SqliteRepository, listTeammateCommemorativeSnapshots, readTeammateCommemorativeSnapshot, saveTeammateCommemorativeSnapshot, type LocalRepository, type PersonalCharacterV2 } from "../data/repository";
import { IndexedDbRepository, type WebRepositoryStorage, type WebRepositoryTransaction, type WebStoreName } from "../data/indexeddb-repository";
import { createCoccharPackage, parseCoccharPackage } from "./cocchar-package";
import { archiveLocalRecord, buildPublicRoomRecordPlaque, readLocalRecordArchive } from "./local-record-archives";
import { cardForTable } from "./table-seating";

const timestamp = "2026-12-01T00:00:00.000Z";
const settlement: SettlementRecordV1 = { id: "settlement-1", sessionId: "session-1", settledAt: timestamp,
  baseline: { sanity: 70, skills: { "skill-library-use": 70 } },
  operations: [{ opId: "growth-1", kind: "skill_growth", skillId: "skill-library-use", beforeValue: 70, delta: 4, roll: 95 }],
};

function settled(before: Coc7Character): Coc7Character {
  return writeChargenExtension({ ...before, derived: { ...before.derived, hitPoints: 3, magicPoints: 2 },
    skills: before.skills.map(skill => ({ ...skill, value: 74, checked: false })),
  }, extension => ({ ...extension, settlementHistory: [settlement] }));
}

/** Exercise the repository transaction contract without claiming a native browser IndexedDB run. */
class TransactionStorage implements WebRepositoryStorage {
  values = new Map<string, unknown>();
  pending: Promise<unknown> = Promise.resolve();
  failWrite = false;
  async transaction<T>(_stores: WebStoreName[], _mode: "readonly" | "readwrite", operation: (tx: WebRepositoryTransaction) => Promise<T>): Promise<T> {
    const run = this.pending.then(async () => {
      const working = structuredClone(this.values);
      const key = (store: string, id: string) => `${store}:${id}`;
      const result = await operation({
        get: async <V>(store: WebStoreName, id: string) => structuredClone(working.get(key(store, id))) as V | undefined,
        getAll: async <V>(store: WebStoreName) => [...working].filter(([id]) => id.startsWith(`${store}:`))
          .map(([id, value]) => ({ key: id.slice(store.length + 1), value: structuredClone(value) as V })),
        put: async (store, id, value) => { if (this.failWrite) throw new Error("disk full"); working.set(key(store, id), structuredClone(value)); },
        delete: async (store, id) => { working.delete(key(store, id)); },
      });
      this.values = working;
      return result;
    });
    this.pending = run.catch(() => undefined);
    return run;
  }
  close() {}
}

async function sqliteRepository(includeArchiveColumn = true) {
  // Node 24's built-in SQLite runs the production SQL against the real engine.
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const sql = new DatabaseSync(":memory:");
  sql.exec(`CREATE TABLE personal_characters_v2 (character_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL,
    character_json TEXT NOT NULL, private_notes TEXT NOT NULL, avatar_asset_id TEXT, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL${includeArchiveColumn ? ", local_archive_json TEXT NOT NULL DEFAULT '[]'" : ""})`);
  let beforeExecute: (() => void) | undefined;
  const db = {
    execute: async (query: string, values: unknown[] = []) => { beforeExecute?.(); beforeExecute = undefined;
      const result = sql.prepare(query).run(...values); return { rowsAffected: Number(result.changes), lastInsertId: Number(result.lastInsertRowid) }; },
    select: async (query: string, values: unknown[] = []) => sql.prepare(query).all(...values),
  } as unknown as Database;
  return { repository: new SqliteRepository(db), db, sql, intercept: (callback: () => void) => { beforeExecute = callback; } };
}

describe("chargen compatibility and local settlement", () => {
  it.each(["legacy", "known-v1", "future-v1-fields", "future-version"])("round-trips %s extensions verbatim through .cocchar", async kind => {
    const character = fixtureCharacter();
    if (kind !== "legacy") character.extensions["coc-room.chargen"] = kind === "future-version"
      ? { version: 99, futureState: { sensitive: [1, 2, 3] } }
      : { version: 1, settlementHistory: [settlement], ...(kind === "future-v1-fields" ? { futureState: { x: ["keep"] } } : {}) };
    character.extensions["other-plugin"] = { arbitrary: "preserve" };
    const imported = await parseCoccharPackage(await createCoccharPackage({ character, privateNotes: "private" }));
    expect(imported.character).toEqual(character);
    expect(imported.privateNotes).toBe("private");
    if (kind === "legacy") expect(imported.character.extensions).not.toHaveProperty("coc-room.chargen");
    if (kind === "future-version") expect(writeChargenExtension(imported.character, () => ({ version: 1 }))).toEqual(character);
    if (kind === "future-v1-fields") {
      const edited = writeChargenExtension(imported.character, extension => ({ ...extension, identity: { concept: "new concept" } }));
      const savedAgain = await parseCoccharPackage(await createCoccharPackage({ character: edited }));
      expect(savedAgain.character.extensions["coc-room.chargen"]).toMatchObject({ futureState: { x: ["keep"] }, identity: { concept: "new concept" } });
      expect(savedAgain.character.extensions["other-plugin"]).toEqual(character.extensions["other-plugin"]);
    }
  });

  for (const backend of ["memory", "indexeddb-contract", "sqlite"] as const) {
    it(`${backend}: preserves exact authority resources, notes, avatar, source snapshot and portable archive`, async () => {
      const sqlite = backend === "sqlite" ? await sqliteRepository() : undefined;
      const storage = new TransactionStorage();
      const repository: LocalRepository & Required<Pick<LocalRepository, "settlePersonalCharacterV2">> = sqlite?.repository ?? (backend === "memory" ? new MemoryRepository() : new IndexedDbRepository(storage));
      const before = writeChargenExtension(fixtureCharacter(), extension => ({
        ...extension,
        identity: { gender: "女", concept: "调查记者" },
        occupationRef: { packId: "core", profileId: "reporter", era: "1920s" },
        weapons: [{ instanceId: "weapon-revolver", snapshot: { name: "左轮", category: "firearm",
          skillKey: "firearms-handgun", skillId: "skill-revolver", damage: "1D10", range: "15m",
          attacksPerRound: "1(3)", capacity: 6, ammo: 2, malfunction: 100, era: "1920s" } }],
        titles: [{ id: "title-survivor", label: "老宅生还者", sourceTitle: "鬼屋", sourceTier: "official", grantKind: "settlement", equipped: true }],
        baseCharacteristics: { edu: 75 },
        characteristicMethod: "classic_dice",
        characteristicRolls: [{ attemptId: "roll-edu", characteristic: "edu", formula: "2D6+6",
          dice: [4, 5], total: 75, source: "local", rolledAt: timestamp }],
        ageAdjustment: { baseAge: 29, appliedAge: 29, eduChecks: [{ d100: 80, improved: true, gain: 5 }], deductions: {} },
        applicableRuleSuggestions: [{ ruleId: "derived", basisHash: "fixture", decision: "applied", decidedAt: timestamp }],
        sessionSkillSuccesses: { [sessionSkillSuccessKey(settlement.sessionId, "skill-library-use")]: {
          skillId: "skill-library-use", skillName: "图书馆使用", highestDegree: "extreme", sessionId: settlement.sessionId,
          eventId: "library-roll", recordedAt: timestamp,
        } },
        retirement: { kind: "retired", retiredAt: timestamp, finalHp: 3, finalSanity: 70 },
        sourceCardRef: { libraryCardId: "investigator-cocchar-test", preSessionSnapshotId: "first-session" },
      }));
      const original: PersonalCharacterV2 = { characterId: before.id, revision: 1, character: before,
        privateNotes: '{"format":"coc-room-personal-notes","version":1,"privateNotes":"literal JSON note"}',
        avatarAssetId: `sha256:${"a".repeat(64)}`, createdAt: timestamp, updatedAt: timestamp };
      await repository.savePersonalCharacterV2(original);
      const after = settled(before);
      const input = { characterId: before.id, expectedRevision: 1, before: { ...before, notes: "room before" }, after,
        settlementId: settlement.id, updatedAt: timestamp };
      const saved = await repository.settlePersonalCharacterV2(input);
      expect(saved.character).toEqual(after);
      expect(saved).toMatchObject({ privateNotes: original.privateNotes, avatarAssetId: original.avatarAssetId, revision: 2 });
      expect(saved.preSessionSnapshots?.[0]?.character).toEqual(before);
      await expect(repository.settlePersonalCharacterV2(input)).rejects.toThrow(/修订冲突/);
      await expect(repository.savePersonalCharacterV2({ ...original, character: { ...before, notes: "stale edit" } })).rejects.toThrow(/修订|revision/);
      const reopened = backend === "indexeddb-contract" ? new IndexedDbRepository(storage) : repository;
      expect((await reopened.listPersonalCharactersV2())[0]).toEqual(saved);
      const bytes = await createCoccharPackage(saved);
      const portable = await parseCoccharPackage(bytes);
      expect(portable.character).toEqual(after);
      const document = JSON.parse(new TextDecoder().decode(unzipSync(bytes)["character.json"]));
      // The legacy reader requires the exact document/localOnly envelope.
      expect(Object.keys(document).sort()).toEqual(["character", "format", "formatVersion", "localOnly"]);
      expect(Object.keys(document.localOnly)).toEqual(["privateNotes"]);
      expect(JSON.stringify(document)).not.toContain("preSessionSnapshots");
      expect(portable.character.derived).toMatchObject({ hitPoints: 3, magicPoints: 2 });
      expect(JSON.stringify(portable.character)).not.toContain(original.privateNotes);
      // An ordinary later edit must not discard the private snapshot archive.
      const { preSessionSnapshots: _snapshots, ...edited } = saved;
      await repository.savePersonalCharacterV2({ ...edited, revision: 3 });
      expect((await repository.listPersonalCharactersV2())[0]?.preSessionSnapshots).toEqual(saved.preSessionSnapshots);
      sqlite?.sql.close();
    });
  }

  it("adds SQLite private snapshot storage without changing existing plain private notes", async () => {
    const { db, sql } = await sqliteRepository(false);
    const before = fixtureCharacter();
    sql.prepare("INSERT INTO personal_characters_v2 VALUES (?,1,?,?,NULL,?,?)").run(before.id, JSON.stringify(before), "legacy plain notes", timestamp, timestamp);
    const load = vi.spyOn(Database, "load").mockResolvedValue(db);
    try {
      const repository = await SqliteRepository.open();
      expect((await repository.listPersonalCharactersV2())[0]).toMatchObject({ character: before, privateNotes: "legacy plain notes" });
      await repository.settlePersonalCharacterV2({ characterId: before.id, expectedRevision: 1, before, after: settled(before), settlementId: settlement.id });
      expect(sql.prepare("SELECT private_notes FROM personal_characters_v2").get().private_notes).toBe("legacy plain notes");
      await SqliteRepository.open(); // Additive initialization is idempotent.
      expect((await repository.listPersonalCharactersV2())[0]?.preSessionSnapshots).toHaveLength(1);
    } finally { load.mockRestore(); sql.close(); }
  });

  it("SQLite rejects a writer that races between the settlement read and conditional UPDATE", async () => {
    const { repository, sql, intercept } = await sqliteRepository();
    const before = fixtureCharacter();
    await repository.savePersonalCharacterV2({ characterId: before.id, revision: 1, character: before, privateNotes: "private", createdAt: timestamp, updatedAt: timestamp });
    intercept(() => sql.prepare("UPDATE personal_characters_v2 SET revision=2, private_notes='new note' WHERE character_id=?").run(before.id));
    await expect(repository.settlePersonalCharacterV2({ characterId: before.id, expectedRevision: 1, before, after: settled(before), settlementId: settlement.id })).rejects.toThrow(/修订冲突/);
    expect((await repository.listPersonalCharactersV2())[0]).toMatchObject({ revision: 2, character: before, privateNotes: "new note" });
    expect((await repository.listPersonalCharactersV2())[0]?.preSessionSnapshots).toBeUndefined();
    sql.close();
  });

  it("IndexedDB transaction write failure leaves both original card and snapshot archive unchanged", async () => {
    const storage = new TransactionStorage();
    const repository = new IndexedDbRepository(storage);
    const before = fixtureCharacter();
    await repository.savePersonalCharacterV2({ characterId: before.id, revision: 1, character: before, privateNotes: "private", createdAt: timestamp, updatedAt: timestamp });
    storage.failWrite = true;
    await expect(repository.settlePersonalCharacterV2({ characterId: before.id, expectedRevision: 1, before, after: settled(before), settlementId: settlement.id })).rejects.toThrow("disk full");
    expect((await repository.listPersonalCharactersV2())[0]).toMatchObject({ revision: 1, character: before });
    expect((await repository.listPersonalCharactersV2())[0]?.preSessionSnapshots).toBeUndefined();
  });

  it("creates a missing local card and keeps its first pre-session snapshot across later saves", async () => {
    const repository = new MemoryRepository();
    const before = fixtureCharacter();
    const input = { characterId: before.id, expectedRevision: 0, before, after: settled(before), settlementId: settlement.id };
    const saved = await repository.settlePersonalCharacterV2(input);
    expect(saved.revision).toBe(1);
    const revised = await repository.settlePersonalCharacterV2({ ...input, expectedRevision: 1, before: saved.character });
    expect(revised.preSessionSnapshots).toEqual(saved.preSessionSnapshots);
    const bad = settled(before);
    bad.derived.sanity = 69;
    await expect(repository.settlePersonalCharacterV2({ ...input, expectedRevision: 2, after: bad })).rejects.toThrow(/因果操作/);
    expect((await repository.listPersonalCharactersV2())[0]).toEqual(revised);
  });

  it("keeps the original assignment when a local card was synced during play", async () => {
    const repository = new MemoryRepository();
    const original = fixtureCharacter();
    const duringPlay = settled(original);
    await repository.savePersonalCharacterV2({ characterId: original.id, revision: 1, character: duringPlay,
      privateNotes: "local-only", createdAt: timestamp, updatedAt: timestamp });
    const after = { ...duringPlay, skills: [] };
    const saved = await repository.settlePersonalCharacterV2({ characterId: original.id, expectedRevision: 1,
      before: duringPlay, after, settlementId: settlement.id, preSessionCharacter: original });
    expect(saved.character).toEqual(after);
    expect(saved.preSessionSnapshots?.[0]).toMatchObject({ character: original, privateNotes: "local-only" });
  });

  it("IndexedDB permits only one competing settlement of the same revision", async () => {
    const storage = new TransactionStorage();
    const first = new IndexedDbRepository(storage);
    const before = fixtureCharacter();
    await first.savePersonalCharacterV2({ characterId: before.id, revision: 1, character: before, privateNotes: "private", createdAt: timestamp, updatedAt: timestamp });
    const input = { characterId: before.id, expectedRevision: 1, before, after: settled(before), settlementId: settlement.id };
    const results = await Promise.allSettled([first.settlePersonalCharacterV2(input), new IndexedDbRepository(storage).settlePersonalCharacterV2(input)]);
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await first.listPersonalCharactersV2())[0]?.revision).toBe(2);
  });

  it("creates only an explicit sanitized teammate memorial and public plaque projection", async () => {
    const repository = new MemoryRepository();
    const character = writeChargenExtension(settled(fixtureCharacter()), ext => ({ ...ext,
      retirement: { kind: "deceased", retiredAt: timestamp, epitaph: "private epitaph" },
      titles: [{ id: "title-1", label: "幸存者", sourceTitle: "模组", sourceTier: "module", grantKind: "settlement", equipped: true }],
    }));
    character.extensions.privateNamespace = { secret: "private extension" };
    const memorial = await saveTeammateCommemorativeSnapshot(character, repository, { roomId: "room-1", sessionId: "session-1" });
    expect(memorial.character.id).toBe(character.id);
    const serialized = JSON.stringify(memorial);
    for (const secret of ["private epitaph", "private extension", "settlementHistory", "public notes"]) expect(serialized).not.toContain(secret);
    expect(readChargenExtension(memorial.character)?.retirement?.kind).toBe("deceased");
    expect(memorial).not.toHaveProperty("privateNotes");
    expect(await repository.listPersonalCharactersV2()).toEqual([]);
    expect(await readTeammateCommemorativeSnapshot(memorial.id, repository)).toEqual(memorial);
    expect(await listTeammateCommemorativeSnapshots(repository, { roomId: "other-room" })).toEqual([]);
    const plaque = buildPublicRoomRecordPlaque("room", "module", [{ tableSeatId: "seat-1", name: "调查员", gameRole: "investigator", occupantKind: "human", character }]);
    expect(plaque.seats[0]).toMatchObject({ retirementKind: "deceased", title: { label: "幸存者" } });
    expect(JSON.stringify(plaque)).not.toContain("private");
    expect(JSON.stringify(plaque)).not.toContain("settlementHistory");
    const archive = await archiveLocalRecord({ room: { id: "room-1", name: "<room>", localRole: "player", localPeerId: "peer-1",
      hostPeerId: "host-1", inviteToken: "private invite", relayUrl: "ws://localhost", lastSeq: 0, createdAt: timestamp, updatedAt: timestamp },
      views: [], seat: { seatId: "seat-1", role: "player", displayName: "调查员" },
      settlementPlaque: ["<room>", "module", [{ tableSeatId: "seat-1", name: "调查员", gameRole: "investigator", occupantKind: "human", character }]],
    }, repository);
    const stored = await readLocalRecordArchive(archive.id, repository);
    expect(stored.html).toContain("本团纪念牌");
    expect(stored.markdown).toContain("幸存者");
    expect(stored.html).toContain("&lt;room&gt;");
    expect(JSON.stringify(stored)).not.toContain("private invite");
    expect(JSON.stringify(stored)).not.toContain("private epitaph");
  });

  it("archives living teammates with stable per-session identity outside editable libraries", async () => {
    const repository = new MemoryRepository();
    const character = fixtureCharacter();
    const first = await saveTeammateCommemorativeSnapshot(character, repository, { roomId: "room-1", sessionId: "session-1" });
    const again = await saveTeammateCommemorativeSnapshot(character, repository, { roomId: "room-1", sessionId: "session-1" });
    expect(again.id).toBe(first.id);
    expect(await listTeammateCommemorativeSnapshots(repository)).toHaveLength(1);
    const secondSession = await saveTeammateCommemorativeSnapshot(character, repository, { roomId: "room-1", sessionId: "session-2" });
    expect(secondSession.id).not.toBe(first.id);
    expect(await listTeammateCommemorativeSnapshots(repository)).toHaveLength(2);
    expect(await repository.listPersonalCharactersV2()).toEqual([]);
  });

  it("refresh/reconnect replay and seat release/reclaim retain spent HP, SAN, MP, ammunition and ledgers over a stale library card", async () => {
    const storage = new TransactionStorage();
    const repository = new IndexedDbRepository(storage);
    const roomId = "room-resource-refresh";
    const host = { seatId: "keeper-resources", role: "host" as const, gameRole: "keeper" as const, displayName: "KP", extensions: {} };
    const player = { seatId: "player-resources", role: "player" as const, gameRole: "investigator" as const, displayName: "调查员", extensions: {} };
    const tableSeatId = "table-resources";
    const staleLibrary = writeChargenExtension({ ...fixtureCharacter(), ownerPeerId: player.seatId }, () => ({ version: 1,
      weapons: [{ instanceId: "weapon-one", snapshot: { name: "Revolver", category: "firearm", skillKey: "skill-library-use",
        skillId: "skill-library-use", damage: "1d8", range: "15m", attacksPerRound: "1", capacity: 3, ammo: 3, malfunction: 100, era: "universal" } }],
    }));
    const spent = writeChargenExtension({ ...settled(staleLibrary), derived: { ...staleLibrary.derived, hitPoints: 3, sanity: 49, magicPoints: 2 } }, extension => ({ ...extension,
      weapons: extension.weapons!.map(weapon => ({ ...weapon, snapshot: { ...weapon.snapshot, ammo: 1 } })),
      settlementHistory: [{ ...settlement, operations: [...settlement.operations, { opId: "san-loss", kind: "san_delta", delta: -21 }] }],
      sessionSkillSuccesses: { [sessionSkillSuccessKey(roomId, "skill-library-use")]: { skillId: "skill-library-use", skillName: "图书馆使用",
        highestDegree: "hard", sessionId: roomId, eventId: "success-receipt", recordedAt: timestamp } },
    }));
    await repository.saveRoom({ id: roomId, name: "资源回归", localRole: "player", localPeerId: "peer-resource-1", hostPeerId: "peer-resource-host",
      inviteToken: "local-test-invite", relayUrl: "ws://localhost", lastSeq: 0, createdAt: timestamp, updatedAt: timestamp, protocolVersion: 2 });
    let sequence = 0;
    const event = (type: string, payload: unknown, sender = host as typeof host | typeof player) => roomEventV2Schema.parse({ protocolVersion: 2,
      roomId, sequence: ++sequence, eventId: crypto.randomUUID(), sender, audience: { kind: "room" }, occurredAt: timestamp, type, payload });
    const initial = [event("table.seat.updated", { tableSeatId, name: "调查员" }), event("table.seat.claimed", { tableSeatId }, player),
      event("table.seat.character.assigned", { tableSeatId, character: staleLibrary }, player), event("character.updated", { character: spent }, player)];
    for (const item of initial) await repository.saveEventViewV2({ view: "full", event: item });
    const rehydrate = async () => {
      let world = createRoomWorldStateV2(roomId);
      for (const view of await new IndexedDbRepository(storage).listEventViewsV2(roomId)) if (view.view === "full") world = reduceRoomWorldStateV2(world, view.event, { replay: true });
      return world;
    };
    const assertResources = (card: Coc7Character) => {
      expect(card.derived).toMatchObject({ hitPoints: 3, sanity: 49, magicPoints: 2 });
      expect(readChargenExtension(card)?.weapons?.[0]?.snapshot.ammo).toBe(1);
      expect(readChargenExtension(card)?.settlementHistory).toEqual(readChargenExtension(spent)?.settlementHistory);
      expect(readChargenExtension(card)?.sessionSkillSuccesses).toEqual(readChargenExtension(spent)?.sessionSkillSuccesses);
    };
    let world = await rehydrate();
    assertResources(cardForTable(staleLibrary, world.tableSeats.get(tableSeatId)!, world));
    for (const item of [event("table.seat.released", { tableSeatId }, player), event("table.seat.claimed", { tableSeatId }, player)]) {
      world = reduceRoomWorldStateV2(world, item);
      await repository.saveEventViewV2({ view: "full", event: item });
    }
    // A new peer refreshes its projection from persisted events, then reselects
    // the unchanged local library card. The current room card must win.
    const reclaimed = await rehydrate();
    assertResources(cardForTable(staleLibrary, reclaimed.tableSeats.get(tableSeatId)!, reclaimed));
    expect(reclaimed.latestCharacters.get(spent.id)?.ownerPeerId).toBe(player.seatId);
    expect(reclaimed.lastSequence).toBe(6);
  });
});

function fixtureCharacter(): Coc7Character {
  return {
    schemaVersion: 1,
    id: "investigator-cocchar-test",
    ownerPeerId: "player-cocchar-test",
    name: "沈雾",
    playerName: "测试玩家",
    occupation: "记者",
    age: 29,
    residence: "上海",
    birthplace: "苏州",
    characteristics: {
      str: 45,
      con: 55,
      siz: 50,
      dex: 65,
      app: 60,
      int: 75,
      pow: 70,
      edu: 80,
      luck: 55,
    },
    derived: {
      hitPoints: 10,
      maxHitPoints: 10,
      magicPoints: 14,
      maxMagicPoints: 14,
      sanity: 70,
      maxSanity: 99,
      movementRate: 8,
      build: 0,
      damageBonus: "0",
    },
    skills: [{
      id: "skill-library-use",
      name: "图书馆使用",
      baseValue: 20,
      value: 70,
      checked: false,
    }],
    status: {
      temporaryInsanity: false,
      indefiniteInsanity: false,
      majorWound: false,
      dying: false,
      unconscious: false,
    },
    inventory: [],
    background: {
      personalDescription: "总带着一本黑色笔记簿。",
      ideologyAndBeliefs: "真相应被记录。",
      significantPeople: "报社编辑",
      meaningfulLocations: "旧报社",
      treasuredPossessions: "钢笔",
      traits: "冷静",
      injuriesAndScars: "",
      phobiasAndManias: "",
      arcaneTomesSpellsAndArtifacts: "",
      encountersWithStrangeEntities: "",
    },
    notes: "这部分是可同步的公开备注。",
    updatedAt: "2026-08-29T00:00:00.000Z",
    extensions: {},
  };
}
