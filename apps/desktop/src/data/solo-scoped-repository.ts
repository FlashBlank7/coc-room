import type { AssetGrantV2, LocalRepository, RoomRecord, RoomSeatRecordV2 } from "./repository";
import { MemoryRepository } from "./repository";
import type { RoomEventV2, RoomEventViewV2 } from "@coc-room/protocol";

interface SoloRepositoryManifest {
  version: 2;
  room?: RoomRecord;
  lastAuthoritySequence: number;
  lastViewSequence: number;
  seats: RoomSeatRecordV2[];
  grants: AssetGrantV2[];
}
interface LegacySnapshot {
  version: 1; room?: RoomRecord; authority: RoomEventV2[];
  views: RoomEventViewV2[]; seats: RoomSeatRecordV2[]; grants: AssetGrantV2[];
}
export function soloRepositoryKey(roomId: string, side: "host" | "player"): string {
  return `solo:v1:${roomId}:${side}:repository`;
}
const sequenceOf = (view: RoomEventViewV2) => view.view === "full" ? view.event.sequence : view.sequence;
const repositoryDrains = new WeakMap<LocalRepository, () => Promise<void>>();
export async function drainSoloScopedRepository(repository: LocalRepository): Promise<void> {
  await repositoryDrains.get(repository)?.();
}

/** Separate durable namespaces on the existing IndexedDB/SQLite settings API.
 * Events are written individually; the manifest never contains room history.
 * A failed write reloads durable state before RoomSession rebuilds its sequencer.
 */
export function createSoloScopedRepository(base: LocalRepository, roomId: string, side: "host" | "player"): LocalRepository {
  const key = soloRepositoryKey(roomId, side);
  let memory = new MemoryRepository();
  let manifest: SoloRepositoryManifest = { version: 2, lastAuthoritySequence: 0, lastViewSequence: 0, seats: [], grants: [] };
  let queue: Promise<unknown> = Promise.resolve();
  const eventKey = (kind: "authority" | "view", sequence: number) => `${key}:${kind}:${sequence}`;
  const saveManifest = async () => {
    manifest.room = (await memory.listRooms())[0];
    manifest.seats = await memory.listSeatsV2(roomId);
    await base.setSetting(key, JSON.stringify(manifest));
    if (side === "player" && manifest.room) await base.saveRoom(manifest.room);
  };
  const load = async () => {
    const restored = new MemoryRepository();
    const stored = await base.getSetting(key);
    if (!stored) { memory = restored; manifest = { version: 2, lastAuthoritySequence: 0, lastViewSequence: 0, seats: [], grants: [] }; return; }
    const value = JSON.parse(stored) as SoloRepositoryManifest | LegacySnapshot;
    if (value.version !== 1 && value.version !== 2) throw new Error("单人调查的本机记录格式无效");
    if (value.room && (value.room.id !== roomId || value.room.localRole !== side)) throw new Error("单人调查记录的席位不匹配");
    if (value.room) await restored.saveRoom(value.room);
    if (value.version === 1) {
      if (side === "player" && value.authority.length) throw new Error("玩家记录中不应包含主持权限日志");
      for (const event of value.authority) {
        await restored.saveAuthorityEventV2(event);
        await base.setSetting(eventKey("authority", event.sequence), JSON.stringify(event));
      }
      for (const view of value.views) {
        await restored.saveEventViewV2(view);
        await base.setSetting(eventKey("view", sequenceOf(view)), JSON.stringify(view));
      }
      manifest = { version: 2, room: value.room, seats: value.seats, grants: value.grants,
        lastAuthoritySequence: value.authority.at(-1)?.sequence ?? 0,
        lastViewSequence: Math.max(0, ...value.views.map(sequenceOf)) };
    } else {
      if (side === "player" && value.lastAuthoritySequence) throw new Error("玩家记录中不应包含主持权限日志");
      manifest = value;
      for (let sequence = 1; sequence <= value.lastAuthoritySequence; sequence++) {
        const data = await base.getSetting(eventKey("authority", sequence));
        if (!data) throw new Error("单人调查的主持日志不完整，请从备份恢复");
        await restored.saveAuthorityEventV2(JSON.parse(data) as RoomEventV2);
      }
      for (let sequence = 1; sequence <= value.lastViewSequence; sequence++) {
        const data = await base.getSetting(eventKey("view", sequence));
        if (data) await restored.saveEventViewV2(JSON.parse(data) as RoomEventViewV2);
      }
    }
    for (const seat of manifest.seats) await restored.saveSeatV2(seat);
    for (const grant of manifest.grants) await restored.saveAssetGrantV2(grant);
    memory = restored;
    if (value.version === 1) await saveManifest();
  };
  let initialized: Promise<void> | undefined;
  const ensureInitialized = () => initialized ??= load();
  const assertRoom = (id: string) => { if (id !== roomId) throw new Error("不能从这个单人席位访问其他调查"); };
  const read = async <T>(operation: () => Promise<T>): Promise<T> => { await ensureInitialized(); await queue; return operation(); };
  const write = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(async () => {
      await ensureInitialized();
      try {
        const value = await operation();
        await saveManifest();
        return value;
      } catch (cause) {
        await load();
        throw cause;
      }
    });
    queue = result.catch(() => undefined);
    return result;
  };
  const forbidden = async (): Promise<never> => { throw new Error("玩家席位不能访问主持私密资料"); };

  const scoped: LocalRepository = {
    saveRoom: (room) => { assertRoom(room.id); return write(() => memory.saveRoom(room)); },
    listRooms: () => read(() => memory.listRooms()),
    deleteRoom: forbidden,
    saveEvent: forbidden,
    listEvents: async () => [],
    saveAuthorityEventV2: (event) => {
      assertRoom(event.roomId);
      return side === "player" ? forbidden() : write(async () => {
        const inserted = await memory.saveAuthorityEventV2(event);
        if (inserted) {
          await base.setSetting(eventKey("authority", event.sequence), JSON.stringify(event));
          manifest.lastAuthoritySequence = Math.max(manifest.lastAuthoritySequence, event.sequence);
        }
        return inserted;
      });
    },
    listAuthorityEventsV2: (id, after) => {
      assertRoom(id);
      return side === "player" ? Promise.resolve([]) : read(() => memory.listAuthorityEventsV2(id, after));
    },
    saveEventViewV2: (view) => {
      assertRoom(view.view === "full" ? view.event.roomId : view.roomId);
      return write(async () => {
        const result = await memory.saveEventViewV2(view);
        if (result !== "duplicate") {
          await base.setSetting(eventKey("view", sequenceOf(view)), JSON.stringify(view));
          manifest.lastViewSequence = Math.max(manifest.lastViewSequence, sequenceOf(view));
        }
        return result;
      });
    },
    listEventViewsV2: (id, after) => { assertRoom(id); return read(() => memory.listEventViewsV2(id, after)); },
    saveSeatV2: (seat) => { assertRoom(seat.roomId); return write(() => memory.saveSeatV2(seat)); },
    listSeatsV2: (id) => { assertRoom(id); return read(() => memory.listSeatsV2(id)); },
    saveAssetGrantV2: (grant) => {
      assertRoom(grant.roomId);
      return write(async () => {
        await memory.saveAssetGrantV2(grant);
        if (!manifest.grants.some((item) => item.asset.assetId === grant.asset.assetId && item.seatId === grant.seatId && item.grantedSequence === grant.grantedSequence)) manifest.grants.push(structuredClone(grant));
      });
    },
    hasAssetGrantV2: (id, seat, asset) => { assertRoom(id); return read(() => memory.hasAssetGrantV2(id, seat, asset)); },
    savePersonalCharacterV2: (record) => base.savePersonalCharacterV2(record),
    listPersonalCharactersV2: () => base.listPersonalCharactersV2(),
    deletePersonalCharacterV2: (id) => base.deletePersonalCharacterV2(id),
    saveModule: side === "host" ? (value, mode) => base.saveModule(value, mode) : forbidden,
    // 调查员侧不能列举修订、按摘要探测或读取 KP 原件。
    listModuleRevisions: side === "host" ? id => base.listModuleRevisions(id) : async () => [],
    saveModuleOriginalSource: side === "host" ? (id, key, source) => base.saveModuleOriginalSource(id, key, source) : forbidden,
    loadModuleOriginalSource: side === "host" ? (id, key) => base.loadModuleOriginalSource(id, key) : async () => undefined,
    deleteModuleOriginalSource: side === "host" ? (id, key) => base.deleteModuleOriginalSource(id, key) : forbidden,
    getModule: side === "host" ? (id, revision) => base.getModule(id, revision) : async () => undefined,
    listModules: side === "host" ? (options) => base.listModules(options) : async () => [],
    deleteModule: side === "host" ? (id) => base.deleteModule(id) : forbidden,
    deleteModuleRevision: side === "host" ? (id, revision) => base.deleteModuleRevision(id, revision) : forbidden,
    saveModuleDraft: side === "host" ? (value) => base.saveModuleDraft(value) : forbidden,
    getModuleDraft: side === "host" ? (id) => base.getModuleDraft(id) : async () => undefined,
    listModuleDrafts: side === "host" ? () => base.listModuleDrafts() : async () => [],
    deleteModuleDraft: side === "host" ? (id) => base.deleteModuleDraft(id) : forbidden,
    getSetting: (setting) => base.getSetting(`${key}:setting:${setting}`),
    setSetting: (setting, value) => base.setSetting(`${key}:setting:${setting}`, value),
  };
  repositoryDrains.set(scoped, async () => { if (initialized) await initialized; await queue; });
  return scoped;
}
