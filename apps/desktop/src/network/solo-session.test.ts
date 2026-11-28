import { describe, expect, it, vi } from "vitest";
import type { Coc7Character, ModulePackageV1 } from "@coc-room/protocol";
import { MemoryRepository } from "../data/repository";
import { soloRepositoryKey } from "../data/solo-scoped-repository";
import { createSoloRoom, getSoloRoomMetadata, SoloRoomRuntime } from "./solo-session";

describe("single-window solo room", () => {
  it("waits for the lock manager to acknowledge release before an immediate reopen", async () => {
    let held = false;
    let delayRelease = false;
    let acknowledge: (() => void) | undefined;
    const request = vi.fn(async (_name: string, _options: unknown, callback: (lock: object | null) => Promise<unknown>) => {
      if (held) return callback(null);
      held = true;
      await callback({});
      if (delayRelease) await new Promise<void>(resolve => { acknowledge = resolve; });
      held = false;
    });
    vi.stubGlobal("navigator", { locks: { request } });
    const repository = new MemoryRepository();
    const module = scenario();
    await repository.saveModule({ package: module, sourceText: "source" });
    const room = await createSoloRoom({ repository, module, nickname: "调查员", character: character(), provider: "codex", model: "" });
    const original = await SoloRoomRuntime.create({ room, repository, displayName: "调查员" });
    let restored: SoloRoomRuntime | undefined;
    try {
      await original.start();
      delayRelease = true;
      original.stop();
      restored = await SoloRoomRuntime.create({ room, repository, displayName: "调查员" });
      const starting = restored.start();
      await vi.waitFor(() => expect(acknowledge).toBeTypeOf("function"));
      // No second ifAvailable request may race the old request's completion.
      expect(request).toHaveBeenCalledTimes(1);
      delayRelease = false;
      acknowledge!();
      await starting;
      expect(request).toHaveBeenCalledTimes(2);
      expect(restored.player.isAuthenticated).toBe(true);
    } finally {
      delayRelease = false;
      acknowledge?.();
      restored?.stop();
      original.stop();
      vi.unstubAllGlobals();
    }
  });
  it("retains an empty Codex model as the inherited local model", async () => {
    const repository = new MemoryRepository();
    const room = await createSoloRoom({ repository, module: scenario(), nickname: "调查员", character: character(), provider: "codex", model: "" });
    expect((await getSoloRoomMetadata(repository, room.id))?.model).toBe("");
  });

  it("uses real seat auth and player commands, isolates private host events, and restores exactly once", async () => {
    const repository = new MemoryRepository();
    const module = scenario();
    await repository.saveModule({ package: module, sourceText: "主持秘密：银钥匙在钟内" });
    const room = await createSoloRoom({ repository, module, nickname: "调查员", character: character(), provider: "codex", model: "gpt-6.2-sol" });
    const runtime = await SoloRoomRuntime.create({ room, repository, displayName: "调查员" });
    const hostConnections: boolean[] = [];
    runtime.host.onRelayStateChange = (connected) => hostConnections.push(connected);
    await Promise.all([runtime.start(), runtime.start()]);
    const metadata = (await getSoloRoomMetadata(repository, room.id))!;
    expect(runtime.player.isAuthenticated).toBe(true);
    expect(runtime.player.isHost).toBe(false);
    expect(runtime.player.world.tableSeats.get(metadata.tableSeatId)).toMatchObject({ occupantSeatId: room.localSeatId, characterId: metadata.character.id });
    expect(runtime.player.world.latestCharacters.get(metadata.character.id)?.ownerPeerId).toBe(room.localSeatId);
    expect((await repository.listRooms()).map(({ localRole }) => localRole)).toEqual(["player"]);

    await runtime.host.submitConfirmed({ type: "chat.message", audience: { kind: "host" }, payload: { message: "主持秘密：银钥匙在钟内", format: "plain" } });
    await runtime.player.submitConfirmed({ type: "chat.message", audience: { kind: "room" }, payload: { message: "我走向门口。", format: "plain" } });
    await eventually(() => runtime.player.lastContiguousSequence === runtime.host.lastContiguousSequence);
    const lastSequence = runtime.host.lastContiguousSequence;
    const playerSnapshot = JSON.stringify(await runtime.playerRepository.listEventViewsV2(room.id));
    const hostSnapshot = JSON.stringify(await runtime.hostRepository.listAuthorityEventsV2(room.id));
    expect(playerSnapshot).not.toContain("银钥匙");
    expect(hostSnapshot).toContain("银钥匙");
    expect((await repository.getSetting(soloRepositoryKey(room.id, "host")))!).not.toContain("银钥匙");
    const secondWindow = await SoloRoomRuntime.create({ room, repository, displayName: "调查员" });
    await expect(secondWindow.start()).rejects.toThrow("已经在另一个窗口运行");
    expect(await runtime.playerRepository.listAuthorityEventsV2(room.id)).toEqual([]);
    expect(await runtime.playerRepository.getModule(module.moduleId)).toBeUndefined();
    runtime.stop();
    runtime.stop();
    expect(hostConnections.at(-1)).not.toBe(true);

    const restored = await SoloRoomRuntime.create({ room: (await repository.listRooms())[0]!, repository, displayName: "调查员" });
    try {
      await restored.start();
      expect(restored.host.lastContiguousSequence).toBe(lastSequence);
      expect(restored.player.lastContiguousSequence).toBe(lastSequence);
      expect(restored.player.localSeat.seatId).toBe(room.localSeatId);
      expect(restored.player.world.latestCharacters.size).toBe(1);
      expect(restored.host.world.tableSeats.size).toBe(1);
    } finally { restored.stop(); }
  });

  it("stops a pending startup without leaving a connected hidden host", async () => {
    const repository = new MemoryRepository();
    const module = scenario();
    await repository.saveModule({ package: module, sourceText: "source" });
    const room = await createSoloRoom({ repository, module, nickname: "调查员", character: character(), provider: "codex", model: "gpt-6.2-sol" });
    const runtime = await SoloRoomRuntime.create({ room, repository, displayName: "调查员" });
    const hostConnections: boolean[] = [];
    runtime.host.onRelayStateChange = (connected) => hostConnections.push(connected);
    const starting = runtime.start();
    runtime.stop();
    await expect(starting).rejects.toThrow("连接已关闭");
    expect(hostConnections.at(-1)).not.toBe(true);
    await expect(runtime.start()).rejects.toThrow("连接已关闭");
  });

  it("reloads durable authority after an event write fails and can retry without a phantom event", async () => {
    class FlakyRepository extends MemoryRepository {
      failEvent = false;
      override async setSetting(key: string, value: string) {
        if (this.failEvent && key.includes(":authority:")) { this.failEvent = false; throw new Error("disk write failed"); }
        return super.setSetting(key, value);
      }
    }
    const repository = new FlakyRepository();
    const module = scenario();
    await repository.saveModule({ package: module, sourceText: "source" });
    const room = await createSoloRoom({ repository, module, nickname: "调查员", character: character(), provider: "codex", model: "" });
    const runtime = await SoloRoomRuntime.create({ room, repository, displayName: "调查员" });
    try {
      await runtime.start();
      const before = runtime.host.lastContiguousSequence;
      repository.failEvent = true;
      const proposal = { type: "chat.message" as const, audience: { kind: "room" as const }, payload: { message: "可重试的裁定", format: "plain" as const } };
      await expect(runtime.host.submitConfirmed(proposal)).rejects.toThrow("disk write failed");
      expect(await runtime.hostRepository.listAuthorityEventsV2(room.id)).toHaveLength(before);
      await runtime.host.submitConfirmed(proposal);
      expect(runtime.host.lastContiguousSequence).toBe(before + 1);
    } finally { runtime.stop(); }
  });
});

async function eventually(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Local room did not synchronize");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
function scenario(): ModulePackageV1 {
  return {
    schemaVersion: 1, moduleId: "solo-scenario", revision: 1,
    metadata: { title: "单人模组", authors: [], language: "zh-CN", summary: "", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
    overview: "", sourceDocuments: [], chapters: [], scenes: [], locations: [], npcs: [], clues: [], handouts: [], suggestedChecks: [], keeperNotes: [], relations: [], extensions: {},
  };
}
function character(): Coc7Character {
  return {
    schemaVersion: 1, id: "character-reporter", ownerPeerId: "personal-owner", name: "林默", playerName: "调查员", occupation: "记者", age: 29, residence: "东京", birthplace: "横滨",
    characteristics: { str: 45, con: 55, siz: 50, dex: 60, app: 55, int: 70, pow: 60, edu: 65, luck: 50 },
    derived: { hitPoints: 10, maxHitPoints: 10, magicPoints: 12, maxMagicPoints: 12, sanity: 60, maxSanity: 99, movementRate: 8, build: 0, damageBonus: "0" },
    skills: [{ id: "skill-spot-hidden", name: "侦查", baseValue: 25, value: 60, checked: false }],
    status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false }, inventory: [],
    background: { personalDescription: "", ideologyAndBeliefs: "", significantPeople: "", meaningfulLocations: "", treasuredPossessions: "", traits: "", injuriesAndScars: "", phobiasAndManias: "", arcaneTomesSpellsAndArtifacts: "", encountersWithStrangeEntities: "" },
    notes: "", updatedAt: "2026-08-29T00:00:00.000Z", extensions: {},
  };
}
