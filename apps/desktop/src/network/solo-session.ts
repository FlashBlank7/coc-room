import { coc7CharacterSchema, type Coc7Character, type ModulePackageV1, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { LocalRepository, PersonalCharacterV2, RoomRecord } from "../data/repository";
import { createSoloScopedRepository, drainSoloScopedRepository } from "../data/solo-scoped-repository";
import { computeSeatProof, randomSeatCredential, saveLocalSeatSecret } from "../lib/seat-credentials";
import { RoomSessionV2 } from "./RoomSessionV2";
import { SoloLocalTransportHub } from "./solo-local-transport";

export interface SoloRoomMetadata {
  version: 1;
  roomId: string;
  moduleId: string;
  moduleRevision: number;
  provider: "codex" | "deepseek";
  model: string;
  hostRoom: RoomRecord;
  character: Coc7Character;
  tableSeatId: string;
}
export const soloRoomMetadataKey = (roomId: string) => `solo:v1:${roomId}:metadata`;
const activeSoloAuthorities = new Set<string>();
const closingSoloAuthorities = new Map<string, Promise<void>>();

export async function getSoloRoomMetadata(repository: LocalRepository, roomId: string): Promise<SoloRoomMetadata | undefined> {
  const stored = await repository.getSetting(soloRoomMetadataKey(roomId));
  if (!stored) return undefined;
  const metadata = JSON.parse(stored) as SoloRoomMetadata;
  if (metadata.version !== 1 || metadata.roomId !== roomId || metadata.hostRoom.id !== roomId || metadata.hostRoom.localRole !== "host" || !metadata.moduleId || typeof metadata.model !== "string" || (metadata.provider === "deepseek" && !metadata.model.trim())) {
    throw new Error("单人调查的本机配置无效");
  }
  return { ...metadata, character: coc7CharacterSchema.parse(metadata.character) };
}

export async function createSoloRoom(options: {
  repository: LocalRepository;
  module: ModulePackageV1;
  nickname: string;
  character: PersonalCharacterV2 | Coc7Character;
  provider: "codex" | "deepseek";
  model: string;
}): Promise<RoomRecord> {
  const { repository, module } = options;
  if (!options.nickname.trim() || (options.provider === "deepseek" && !options.model.trim())) throw new Error("请先填写调查员称呼和主持模型");
  const now = new Date().toISOString();
  const roomId = crypto.randomUUID();
  const playerSeatId = crypto.randomUUID();
  const hostSeatId = crypto.randomUUID();
  const hostPeerId = crypto.randomUUID();
  const character = coc7CharacterSchema.parse({
    ...("character" in options.character ? options.character.character : options.character),
    ownerPeerId: playerSeatId,
  });
  const player: RoomRecord = {
    id: roomId, name: `${module.metadata.title} · 单人调查`, localRole: "player",
    localPeerId: crypto.randomUUID(), hostPeerId, inviteToken: randomSeatCredential(),
    relayUrl: "local://solo", lastSeq: 0, createdAt: now, updatedAt: now,
    protocolVersion: 2, localSeatId: playerSeatId, hostSeatId, seatCredentialVersion: 1,
  };
  const hostRoom: RoomRecord = {
    ...player, localRole: "host", localPeerId: hostPeerId, localSeatId: hostSeatId,
    inviteToken: randomSeatCredential(), joinToken: player.inviteToken,
  };
  const metadata: SoloRoomMetadata = {
    version: 1, roomId, moduleId: module.moduleId, moduleRevision: module.revision,
    provider: options.provider, model: options.model.trim(), hostRoom, character,
    tableSeatId: crypto.randomUUID(),
  };
  // A visible room is written only after its complete restart configuration.
  await repository.setSetting(soloRoomMetadataKey(roomId), JSON.stringify(metadata));
  await repository.saveRoom(player);
  return player;
}

export class SoloRoomRuntime {
  readonly host: RoomSessionV2;
  readonly player: RoomSessionV2;
  readonly hostRepository: LocalRepository;
  readonly playerRepository: LocalRepository;
  onHostWorld?: (world: RoomWorldStateV2) => void;
  private started?: Promise<void>;
  private stopped = false;
  private releaseAuthority?: () => Promise<void>;

  static async create(options: { room: RoomRecord; repository: LocalRepository; displayName: string }): Promise<SoloRoomRuntime> {
    const metadata = await getSoloRoomMetadata(options.repository, options.room.id);
    if (!metadata) throw new Error("找不到这局单人调查的本机配置");
    if (options.room.localRole !== "player" || options.room.localSeatId !== metadata.character.ownerPeerId) throw new Error("单人调查的玩家席位不匹配");
    return new SoloRoomRuntime(options, metadata);
  }

  private constructor(private readonly options: { room: RoomRecord; repository: LocalRepository; displayName: string }, readonly metadata: SoloRoomMetadata) {
    const hub = new SoloLocalTransportHub();
    this.hostRepository = createSoloScopedRepository(options.repository, options.room.id, "host");
    this.playerRepository = createSoloScopedRepository(options.repository, options.room.id, "player");
    this.host = new RoomSessionV2({
      room: metadata.hostRoom, displayName: "AI KP", repository: this.hostRepository,
      transport: hub.create({ peerId: metadata.hostRoom.localPeerId, displayName: "AI KP", role: "host" }, metadata.hostRoom.hostPeerId),
    });
    this.player = new RoomSessionV2({
      room: options.room, displayName: options.displayName, repository: this.playerRepository,
      transport: hub.create({ peerId: options.room.localPeerId, displayName: options.displayName, role: "player" }, options.room.hostPeerId),
    });
    this.host.onWorld = (world) => this.onHostWorld?.(world);
  }

  start(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error("这次单人调查连接已关闭，请重新打开"));
    this.started ??= this.startOnce().catch((error) => { this.stop(); throw error; });
    return this.started;
  }

  private assertActive(): void {
    if (this.stopped) throw new Error("单人调查连接已关闭");
  }

  private async startOnce(): Promise<void> {
    await this.acquireAuthority();
    this.assertActive();
    await this.host.start();
    this.assertActive();
    const seats = await this.hostRepository.listSeatsV2(this.options.room.id);
    this.assertActive();
    if (!seats.some(({ seat }) => seat.seatId === this.player.localSeat.seatId)) {
      const invitation = await this.host.issueSeatInvitation(this.options.displayName, this.player.localSeat.seatId);
      await saveLocalSeatSecret(this.options.room.id, invitation.seatId, invitation.seatSecret);
      this.assertActive();
    } else {
      // Recover the narrow crash window between persisting an invitation and
      // storing its local secret, while retaining the same investigator seat.
      try {
        await computeSeatProof(this.options.room.id, this.player.localSeat.seatId, crypto.randomUUID());
      } catch {
        this.assertActive();
        const invitation = await this.host.rotateSeatInvitation(this.player.localSeat.seatId);
        await saveLocalSeatSecret(this.options.room.id, invitation.seatId, invitation.seatSecret);
        this.player.room.seatCredentialVersion = invitation.credentialVersion;
        await this.options.repository.saveRoom(this.player.room);
      }
      this.assertActive();
    }
    if (!this.host.world.activeModule) {
      const storedModule = await this.options.repository.getModule(this.metadata.moduleId, this.metadata.moduleRevision);
      this.assertActive();
      if (!storedModule) throw new Error("这局单人调查引用的模组版本已不在本机，请恢复模组后重试");
      await this.host.submitConfirmed({ type: "module.switched", audience: { kind: "room" }, payload: {
        moduleId: this.metadata.moduleId, revision: this.metadata.moduleRevision, title: storedModule.package.metadata.title,
      } });
    }
    this.assertActive();
    await this.player.start();
    this.assertActive();
    await this.waitUntilSynced();
    this.assertActive();
    // These are ordinary, authorized room commands. The character really
    // occupies a table position and therefore participates in checks and play.
    if (!this.host.world.tableSeats.has(this.metadata.tableSeatId)) {
      await this.host.submitConfirmed({ type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId: this.metadata.tableSeatId, name: "调查员" } });
    }
    this.assertActive();
    const tableSeat = this.host.world.tableSeats.get(this.metadata.tableSeatId)!;
    if (!tableSeat.occupantSeatId) await this.player.submitConfirmed({ type: "table.seat.claimed", audience: { kind: "room" }, payload: { tableSeatId: this.metadata.tableSeatId } });
    this.assertActive();
    if (!this.host.world.latestCharacters.has(this.metadata.character.id)) {
      await this.player.submitConfirmed({ type: "table.seat.character.assigned", audience: { kind: "room" }, payload: { tableSeatId: this.metadata.tableSeatId, character: this.metadata.character } });
    }
    this.assertActive();
    await this.waitUntilSynced();
  }

  private waitUntilSynced(): Promise<void> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 15_000;
      const timer = globalThis.setInterval(() => {
        if (this.stopped || Date.now() > deadline) {
          globalThis.clearInterval(timer);
          reject(new Error(this.stopped ? "单人调查连接已关闭" : "本机调查席位同步超时"));
        } else if (this.player.isAuthenticated && this.player.lastContiguousSequence >= this.host.lastContiguousSequence) {
          globalThis.clearInterval(timer);
          resolve();
        }
      }, 10);
    });
  }

  private async acquireAuthority(): Promise<void> {
    const id = this.options.room.id;
    await closingSoloAuthorities.get(id);
    if (activeSoloAuthorities.has(id)) throw new Error("这局单人调查已经在另一个窗口运行，请先关闭那里的调查");
    activeSoloAuthorities.add(id);
    let releaseLock: (() => void) | undefined;
    let lockCompletion: Promise<void> = Promise.resolve();
    this.releaseAuthority = async () => {
      releaseLock?.();
      // Resolving the held callback asks the lock manager to release. The
      // request promise acknowledges that release; a replacement must wait
      // for that acknowledgement before using ifAvailable again.
      await lockCompletion;
      activeSoloAuthorities.delete(id);
    };
    if (typeof navigator === "undefined") return; // Node protocol tests have one process authority.
    if (!navigator.locks) throw new Error("当前环境不支持单人调查的本机独占锁，请更新浏览器后重试");
    const acquired = new Promise<void>((resolve, reject) => {
      const request = navigator.locks.request(`coc-room-solo:${id}`, { ifAvailable: true }, async (lock) => {
        if (!lock) { reject(new Error("这局单人调查已经在另一个窗口运行，请先关闭那里的调查")); return; }
        await new Promise<void>((release) => {
          releaseLock = release;
          if (this.stopped) release();
          resolve();
        });
      });
      lockCompletion = request.then(() => undefined, () => undefined);
      void request.catch(reject);
    });
    await acquired;
  }

  stop(): void {
    this.stopped = true;
    this.onHostWorld = undefined;
    this.player.stop();
    this.host.stop();
    const release = this.releaseAuthority;
    this.releaseAuthority = undefined;
    if (release) {
      const finish = async () => { await release(); closingSoloAuthorities.delete(this.options.room.id); };
      const closing = this.host.whenCommandsIdle()
        .then(() => Promise.all([drainSoloScopedRepository(this.hostRepository), drainSoloScopedRepository(this.playerRepository)]))
        .then(finish, finish);
      closingSoloAuthorities.set(this.options.room.id, closing);
    }
  }
}
