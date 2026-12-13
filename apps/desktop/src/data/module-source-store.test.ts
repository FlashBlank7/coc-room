import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { getModuleOriginalSource } from "@coc-room/protocol";
import { miniModule } from "../test/scenarios/mini-investigation";
import { MemoryRepository } from "./repository";
import { createSoloScopedRepository } from "./solo-scoped-repository";
import { checkedOriginalRead, verifyOriginalSource } from "./module-source-store";

const bytes = new TextEncoder().encode("%PDF-1.7\nprivate\n%%EOF");
const source = { fileName: "原件.pdf", mimeType: "application/pdf" as const, bytes };
const sha256 = createHash("sha256").update(bytes).digest("hex");

describe("KP 原件独立存储", () => {
  it("keeps a prebound PDF private to the host and stamps the new immutable package", async () => {
    const repo = new MemoryRepository();
    const host = createSoloScopedRepository(repo, "room-one", "host");
    const player = createSoloScopedRepository(repo, "room-one", "player");
    const id = miniModule.moduleId;
    await host.saveModuleOriginalSource(id, 1, source);
    await host.saveModule({ package: miniModule, sourceText: "文本", expectedBaseRevision: 0 });
    const saved = (await host.getModule(id))!;
    expect(getModuleOriginalSource(saved.package)).toEqual({
      fileName: source.fileName, mimeType: source.mimeType, byteLength: bytes.length, sha256,
    });
    expect(getModuleOriginalSource(miniModule)).toBeUndefined();
    expect(await player.listModuleRevisions(id)).toEqual([]);
    expect(await player.loadModuleOriginalSource(id, sha256)).toBeUndefined();
    await expect(player.deleteModuleOriginalSource(id, 1)).rejects.toThrow("主持私密");
    await expect(player.saveModuleOriginalSource(id, 2, source)).rejects.toThrow("主持私密");
    expect((await host.loadModuleOriginalSource(id, 1))?.bytes).toEqual(bytes);
    await expect(host.saveModule(saved, { expectedBaseRevision: 0 })).rejects.toMatchObject({ code: "MODULE_REVISION_CONFLICT" });
    expect(await host.listModuleRevisions(id)).toHaveLength(1);
  });

  it("checks signature, file name, digest, length and defensive copies on both boundaries", async () => {
    const input = { ...source, bytes: bytes.slice() };
    const pending = verifyOriginalSource(input);
    input.bytes.fill(0);
    const copy = await pending;
    expect(copy.original.sha256).toBe(sha256);
    expect(copy.bytes).toEqual(bytes);
    await expect(verifyOriginalSource({ ...source, fileName: "../secret.pdf" })).rejects.toThrow();
    await expect(verifyOriginalSource({ ...source, bytes: new Uint8Array([0]) })).rejects.toThrow("PDF");
    await expect(verifyOriginalSource({ ...source, sha256: "0".repeat(64) })).rejects.toThrow("SHA-256");
    await expect(checkedOriginalRead(copy.original, bytes.slice(0, 6))).rejects.toThrow("长度");
    copy.bytes[7] = 48;
    await expect(checkedOriginalRead(copy.original, copy.bytes)).rejects.toThrow("SHA-256");
  });
});
