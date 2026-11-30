import type { RoomEventV2 } from "@coc-room/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  execute: vi.fn(),
  select: vi.fn(),
  load: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke }));
vi.mock("@tauri-apps/plugin-sql", () => ({ default: { load: bridge.load } }));

const event: RoomEventV2 = {
  protocolVersion: 2,
  roomId: "room-native-authority",
  eventId: "eeb21bf6-5695-4c44-bf45-b5122142d034",
  sequence: 1,
  occurredAt: "2026-11-07T00:00:00.000Z",
  sender: { seatId: "native-keeper-seat", peerId: "native-keeper-peer", role: "host", displayName: "Keeper", extensions: {} },
  type: "chat.message",
  audience: { kind: "room" },
  payload: { message: "Native authority 🦋", format: "plain" },
};

describe("SQLite authority persistence bridge", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    bridge.execute.mockResolvedValue({ rowsAffected: 1 });
    bridge.select.mockResolvedValue([]);
    bridge.load.mockImplementation(async (path: string) => ({ path, execute: bridge.execute, select: bridge.select }));
    bridge.invoke.mockImplementation(async (command: string) => command === "network_smoke_database" ? null : true);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("delegates the complete authority write to one native transaction instead of issuing pool-wide BEGIN and COMMIT", async () => {
    const { getRepository } = await import("./repository");
    const repository = await getRepository();
    bridge.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await repository.saveAuthorityEventV2(event)).toBe(true);
    expect(await repository.saveAuthorityEventV2(event)).toBe(false);
    expect(bridge.invoke).toHaveBeenCalledWith("save_authority_event_v2", { databaseUrl: "sqlite:coc-room.db", event });
    expect(bridge.execute).not.toHaveBeenCalled();
    expect(bridge.select).not.toHaveBeenCalled();
  });

  it("passes the currently opened isolated SQLite name and propagates the native conflict without a second pool rollback", async () => {
    bridge.invoke.mockResolvedValueOnce("session-smoke-safe.db");
    const { getRepository } = await import("./repository");
    const repository = await getRepository();
    bridge.execute.mockClear();
    bridge.invoke.mockRejectedValueOnce(new Error("V2 authority event ID or sequence conflict"));
    await expect(repository.saveAuthorityEventV2(event)).rejects.toThrow("V2 authority event ID or sequence conflict");
    expect(bridge.invoke).toHaveBeenLastCalledWith("save_authority_event_v2", { databaseUrl: "sqlite:session-smoke-safe.db", event });
    expect(bridge.execute).not.toHaveBeenCalled();
  });

  it("rejects an invalid event before invoking native persistence", async () => {
    const { getRepository } = await import("./repository");
    const repository = await getRepository();
    bridge.invoke.mockClear();
    await expect(repository.saveAuthorityEventV2({ ...event, sequence: 0 })).rejects.toThrow();
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(bridge.execute).not.toHaveBeenCalled();
  });
});
