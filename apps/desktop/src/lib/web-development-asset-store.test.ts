// @vitest-environment jsdom

import { webcrypto } from "node:crypto";
import { Blob as NodeBlob } from "node:buffer";
import { ASSET_CHUNK_BYTES, type AssetDescriptorV1 } from "@coc-room/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WebDevelopmentAssetStore,
  detectAudioMediaType,
  type WebDevelopmentAssetBackend,
} from "./web-development-asset-store";

type AssetRecord = NonNullable<Awaited<ReturnType<WebDevelopmentAssetBackend["getAsset"]>>>;
type ReferenceRecord = Parameters<WebDevelopmentAssetBackend["putReference"]>[0];
type DownloadRecord = NonNullable<Awaited<ReturnType<WebDevelopmentAssetBackend["getDownload"]>>>;
type ChunkRecord = Parameters<WebDevelopmentAssetBackend["putDownloadChunk"]>[0];

// Actual 8x8 static WebP bitstream; unlike the former stub it has a complete RIFF/chunk header.
const STATIC_WEBP = Uint8Array.from(atob("UklGRnIAAABXRUJQVlA4IGYAAABwAgCdASoIAAgAAUAmJagCdLoAEgAJ/zFdJ5AAAP6KaDIL+id6PCE3rQt6Rm/qEfNQMZPa4iFRvJZVgc/XMLUH869ZzY7brb//ouf0rnL+nD+LvvN52eET/zAfPhL/g32Lrav4AAA="), (character) => character.charCodeAt(0));

function riffChunk(id: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(8 + data.length + (data.length & 1));
  chunk.set(new TextEncoder().encode(id));
  new DataView(chunk.buffer).setUint32(4, data.length, true);
  chunk.set(data, 8);
  return chunk;
}

function riff(...chunks: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(12 + chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  bytes.set(new TextEncoder().encode("RIFF"));
  new DataView(bytes.buffer).setUint32(4, bytes.length - 8, true);
  bytes.set(new TextEncoder().encode("WEBP"), 8);
  let offset = 12;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

function mockImageEncoding(output: Uint8Array, width = 8, height = 8) {
  const bitmap = { width, height, close: vi.fn() };
  const getContext = vi.fn(() => ({ drawImage: vi.fn() }));
  vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap));
  const originalCreate = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
    if (tagName !== "canvas") return originalCreate(tagName);
    return {
      width: 0, height: 0, getContext,
      toBlob: (callback: BlobCallback) => callback(new NodeBlob([output], { type: "image/webp" }) as unknown as Blob),
    } as unknown as HTMLCanvasElement;
  }) as typeof document.createElement);
  return { bitmap, getContext };
}

class MemoryAssetBackend implements WebDevelopmentAssetBackend {
  assets = new Map<string, AssetRecord>();
  references = new Map<string, ReferenceRecord>();
  downloads = new Map<string, DownloadRecord>();
  chunks = new Map<string, ChunkRecord>();

  async getAsset(assetId: string) { return this.assets.get(assetId); }
  async putAsset(record: AssetRecord) { this.assets.set(record.assetId, structuredClone(record)); }
  async putReference(record: ReferenceRecord) { this.references.set(record.key, structuredClone(record)); }
  async getDownload(key: string) { return this.downloads.get(key); }
  async putDownload(record: DownloadRecord) { this.downloads.set(record.key, structuredClone(record)); }
  async putDownloadChunk(record: ChunkRecord) { this.chunks.set(record.key, structuredClone(record)); }
  async listDownloadChunks(downloadKey: string, transferId: string) {
    return [...this.chunks.values()].filter((record) => record.downloadKey === downloadKey && record.transferId === transferId);
  }
  async deleteDownload(downloadKey: string, transferId?: string) {
    this.downloads.delete(downloadKey);
    for (const [key, record] of this.chunks) {
      if (record.downloadKey === downloadKey && (transferId === undefined || record.transferId === transferId)) this.chunks.delete(key);
    }
  }
}

beforeEach(() => Object.defineProperty(globalThis, "crypto", { configurable: true, value: webcrypto }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("browser development asset store", () => {
  it("persists canonical audio by hash and can be reopened through the same IndexedDB-shaped backend", async () => {
    const backend = new MemoryAssetBackend();
    const bytes = Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
    const first = new WebDevelopmentAssetStore(backend);
    const imported = await first.importBytes("audio", bytes, "audio/mp3");
    expect(imported.asset.mediaType).toBe("audio/mpeg");
    expect(imported.asset.assetId).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(imported.deduplicated).toBe(false);

    const reopened = new WebDevelopmentAssetStore(backend);
    expect(await reopened.verify(imported.asset.assetId)).toEqual(imported.asset);
    expect((await reopened.importBytes("audio", bytes)).deduplicated).toBe(true);
    await reopened.addReference({
      assetId: imported.asset.assetId,
      ownerType: "artifact",
      ownerId: "artifact-1",
      ownerRevision: 1,
      slot: "audio.source",
    });
    expect(backend.references.size).toBe(1);
    expect((await reopened.readChunk(imported.asset.assetId, 3, 4)).bytes).toEqual(bytes.slice(3, 7));
  });

  it("persists received transfer chunks before ACK and resumes them after recreation", async () => {
    const backend = new MemoryAssetBackend();
    const bytes = new Uint8Array(ASSET_CHUNK_BYTES + 3);
    bytes.set([0x49, 0x44, 0x33]);
    const asset: AssetDescriptorV1 = {
      schemaVersion: 1,
      assetId: `sha256:${await sha256(bytes)}`,
      mediaType: "audio/mpeg",
      byteLength: bytes.byteLength,
    };
    const first = new WebDevelopmentAssetStore(backend);
    await first.persistDownloadChunk({
      roomId: "room-browser",
      sourcePeerId: "peer-browser-source",
      transferId: "transfer-browser",
      asset,
      chunkIndex: 1,
      chunkCount: 2,
      bytes: bytes.slice(ASSET_CHUNK_BYTES),
    });
    await first.persistDownloadChunk({
      roomId: "room-browser",
      sourcePeerId: "peer-browser-source",
      transferId: "transfer-browser",
      asset,
      chunkIndex: 0,
      chunkCount: 2,
      bytes: bytes.slice(0, ASSET_CHUNK_BYTES),
    });

    const reopened = new WebDevelopmentAssetStore(backend);
    const restored = await reopened.loadDownload("room-browser", "peer-browser-source", asset);
    expect(restored?.chunks.map(({ chunkIndex }) => chunkIndex)).toEqual([0, 1]);
    await expect(reopened.importReceived(asset, restored!.chunks.map(({ bytes: chunk }) => chunk))).resolves.toMatchObject({ asset });
    await reopened.discardDownload("room-browser", asset.assetId, "transfer-browser");
    expect(await reopened.loadDownload("room-browser", "peer-browser-source", asset)).toBeUndefined();
  });

  it("re-encodes static browser images to bounded WebP descriptors", async () => {
    const backend = new MemoryAssetBackend();
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const { bitmap, getContext } = mockImageEncoding(STATIC_WEBP, 10_000, 4_000);

    const imported = await new WebDevelopmentAssetStore(backend).importBytes("image", png, "image/png");
    expect(imported.asset).toMatchObject({ mediaType: "image/webp", width: 8_192, height: 3_276 });
    expect(getContext).toHaveBeenCalledWith("2d", { alpha: false, colorSpace: "srgb" });
    expect(imported.asset.assetId).toBe(`sha256:${await sha256(STATIC_WEBP)}`);
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it("strips encoded metadata and its flags before hashing while preserving the pixel bitstream and old assets", async () => {
    const backend = new MemoryAssetBackend();
    const header = Uint8Array.from([0x2c, 0, 0, 0, 7, 0, 0, 7, 0, 0]);
    const output = riff(
      riffChunk("VP8X", header),
      riffChunk("ICCP", new TextEncoder().encode("profile")),
      STATIC_WEBP.slice(12),
      riffChunk("EXIF", Uint8Array.of(1, 2, 3)),
      riffChunk("XMP ", Uint8Array.of(4, 5, 6, 7, 8)),
    );
    const oldId = `sha256:${await sha256(output)}`;
    const oldDescriptor: AssetDescriptorV1 = { schemaVersion: 1, assetId: oldId, mediaType: "image/webp", byteLength: output.length, width: 8, height: 8 };
    await backend.putAsset({ assetId: oldId, descriptor: oldDescriptor, bytes: output.slice().buffer });
    mockImageEncoding(output);
    const store = new WebDevelopmentAssetStore(backend);
    const imported = await store.importBytes("image", STATIC_WEBP, "image/webp");
    header[0] = 0;
    const expected = riff(riffChunk("VP8X", header), STATIC_WEBP.slice(12));
    expect((await store.readChunk(imported.asset.assetId, 0, expected.length)).bytes).toEqual(expected);
    expect(imported.asset.assetId).toBe(`sha256:${await sha256(expected)}`);
    expect(imported.asset.byteLength).toBe(expected.length);
    expect((await store.readChunk(oldId, 0, output.length)).bytes).toEqual(output);
    expect(await store.verify(oldId)).toEqual(oldDescriptor);
  });

  it("rejects malformed encoded chunk bounds instead of storing an invalid WebP", async () => {
    const backend = new MemoryAssetBackend();
    const truncated = STATIC_WEBP.slice(0, -2);
    new DataView(truncated.buffer).setUint32(4, truncated.length - 8, true);
    const { bitmap } = mockImageEncoding(truncated);
    await expect(new WebDevelopmentAssetStore(backend).importBytes("image", STATIC_WEBP, "image/webp")).rejects.toThrow(/容器无效/);
    expect(backend.assets.size).toBe(0);
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it("rejects spoofed and unsupported media instead of trusting extensions or MIME labels", async () => {
    const store = new WebDevelopmentAssetStore(new MemoryAssetBackend());
    const mp3 = Uint8Array.from([0x49, 0x44, 0x33, 4, 0, 0]);
    await expect(store.importBytes("audio", mp3, "audio/wav")).rejects.toThrow(/声明类型/);
    await expect(store.importBytes("image", new TextEncoder().encode("<svg></svg>"), "image/svg+xml")).rejects.toThrow(/SVG/);
    expect(() => detectAudioMediaType(new Uint8Array([1, 2, 3]))).toThrow(/只支持/);
  });
});

async function sha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes);
  const digest = await webcrypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
