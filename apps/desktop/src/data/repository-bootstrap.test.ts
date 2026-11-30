import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const indexedDb = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("./indexeddb-repository", () => ({ IndexedDbRepository: { open: indexedDb.open } }));

describe("repository initialization", () => {
  beforeEach(() => {
    vi.resetModules();
    indexedDb.open.mockReset();
    vi.stubGlobal("window", {});
    vi.stubEnv("MODE", "production");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("does not report successful storage by falling back to memory in a browser without IndexedDB", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const { getRepository } = await import("./repository");
    await expect(getRepository()).rejects.toThrow(/IndexedDB/);
  });

  it("retries a failed database open and still shares a successful initialization", async () => {
    vi.stubGlobal("indexedDB", {});
    const repository = { listModules: vi.fn() };
    indexedDb.open.mockRejectedValueOnce(new Error("temporarily blocked"));
    indexedDb.open.mockResolvedValueOnce(repository);
    const { getRepository } = await import("./repository");
    const firstAttempt = getRepository();
    expect(getRepository()).toBe(firstAttempt);
    await expect(firstAttempt).rejects.toThrow("temporarily blocked");
    expect(await getRepository()).toBe(repository);
    expect(await getRepository()).toBe(repository);
    expect(indexedDb.open).toHaveBeenCalledTimes(2);
  });

  it("keeps the explicit test environment usable without browser storage", async () => {
    vi.stubEnv("MODE", "test");
    vi.stubGlobal("indexedDB", undefined);
    const { getRepository, MemoryRepository } = await import("./repository");
    expect(await getRepository()).toBeInstanceOf(MemoryRepository);
  });
});
