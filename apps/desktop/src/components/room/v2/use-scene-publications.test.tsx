// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, keeperGuideSchema, type KeeperGuideV1 } from "@coc-room/protocol";
import { generateKeeperGuide } from "../../../ai/keeper-guide";
import { getRepository, type StoredModule } from "../../../data/repository";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { miniModule } from "../../../test/scenarios/mini-investigation";
import { useScenePublications } from "./use-scene-publications";

vi.mock("../../../ai/keeper-guide", () => ({ generateKeeperGuide: vi.fn() }));
vi.mock("../../../data/repository", () => ({ getRepository: vi.fn() }));

const scene = { ...miniModule.scenes[0]!, npcIds: [], locationIds: [] };
const modulePackage = { ...miniModule, scenes: [scene] };
const note = { title: "场景", text: "依据原文", kind: "source", sources: [] };
const guide = keeperGuideSchema.parse({
  schemaVersion: 1, truth: "", hook: "", clueTrail: [], timeline: [], endings: [], pacing: "",
  preparation: {
    truth: note, hook: note, essentials: [note], playerBriefing: note, timeline: [], endings: [], cast: [],
    scenes: [{ sceneId: scene.id, purpose: note, openingDraft: "", publicEntities: [], actions: [], exits: [], pitfalls: [] }],
  },
});

function setup(isHost = false) {
  const world = { ...createRoomWorldStateV2("publication-source"),
    activeModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title } };
  const authoritative = { package: { ...modulePackage, overview: "ROOM_AUTHORITY" }, sourceText: "ROOM_SOURCE" };
  const session = { isHost, canKeep: true, world, getKeeperModule: vi.fn().mockResolvedValue(authoritative) } as unknown as RoomSessionV2;
  return { session, world, authoritative };
}

beforeEach(() => {
  vi.mocked(generateKeeperGuide).mockReset().mockResolvedValue(guide);
  vi.mocked(getRepository).mockReset().mockRejectedValue(new Error("unverified local repository must not be read"));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("generates remote KP publications from the authoritative package and source", async () => {
  const { session, authoritative } = setup();
  const setText = vi.fn();
  const { result } = renderHook(() => useScenePublications(modulePackage, setText, session));
  await act(async () => { await result.current.generate(scene.id); });
  expect(session.getKeeperModule).toHaveBeenCalledOnce();
  expect(getRepository).not.toHaveBeenCalled();
  expect(generateKeeperGuide).toHaveBeenCalledWith(expect.objectContaining({ modulePackage: authoritative.package, sourceText: "ROOM_SOURCE" }));
  expect(setText).toHaveBeenCalledWith(`phase:${scene.id}`, "[]");
  expect(result.current.error).toBe("");
});

it("does not substitute local text when the authoritative wire package has no source", async () => {
  const { session, authoritative } = setup();
  vi.mocked(session.getKeeperModule).mockResolvedValue({ package: authoritative.package, sourceText: "" });
  const { result } = renderHook(() => useScenePublications(modulePackage, vi.fn(), session));
  await act(async () => { await result.current.generate(scene.id); });
  expect(generateKeeperGuide).toHaveBeenCalledWith(expect.objectContaining({ sourceText: "" }));
  expect(getRepository).not.toHaveBeenCalled();
});

it.each([undefined, { package: { ...modulePackage, revision: modulePackage.revision + 1 }, sourceText: "" }])("rejects missing or mismatched authoritative packages", async returned => {
  const { session } = setup();
  vi.mocked(session.getKeeperModule).mockResolvedValue(returned);
  const setText = vi.fn();
  const { result } = renderHook(() => useScenePublications(modulePackage, setText, session));
  await act(async () => { await result.current.generate(scene.id); });
  expect(generateKeeperGuide).not.toHaveBeenCalled();
  expect(setText).not.toHaveBeenCalled();
  expect(result.current.error).toMatch(/不可用|变化/);
  expect(getRepository).not.toHaveBeenCalled();
});

it("rejects a revision switch while awaiting authoritative source before calling AI", async () => {
  const { session, world, authoritative } = setup();
  let receive!: (stored: StoredModule) => void;
  vi.mocked(session.getKeeperModule).mockImplementation(() => new Promise(resolve => { receive = resolve; }));
  const setText = vi.fn();
  const { result } = renderHook(() => useScenePublications(modulePackage, setText, session));
  let pending!: Promise<void>;
  act(() => { pending = result.current.generate(scene.id); });
  world.activeModule = { ...world.activeModule!, revision: modulePackage.revision + 1 };
  await act(async () => { receive(authoritative); await pending; });
  expect(generateKeeperGuide).not.toHaveBeenCalled();
  expect(setText).not.toHaveBeenCalled();
  expect(result.current.error).toMatch(/变化/);
});

it("discards generated text when the active revision changes during AI generation", async () => {
  const { session, world } = setup();
  let finish!: (guide: KeeperGuideV1) => void;
  vi.mocked(generateKeeperGuide).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const setText = vi.fn();
  const { result } = renderHook(() => useScenePublications(modulePackage, setText, session));
  let pending!: Promise<void>;
  await act(async () => { pending = result.current.generate(scene.id); });
  expect(generateKeeperGuide).toHaveBeenCalledOnce();
  world.activeModule = { ...world.activeModule!, revision: modulePackage.revision + 1 };
  await act(async () => { finish(guide); await pending; });
  expect(setText).not.toHaveBeenCalled();
  expect(result.current.error).toMatch(/变化/);
});

it("aborts an old source request on revision change and allows generating the new revision", async () => {
  const { session, world, authoritative } = setup();
  let receive!: (stored: StoredModule) => void;
  vi.mocked(session.getKeeperModule).mockImplementationOnce(() => new Promise(resolve => { receive = resolve; }));
  const setText = vi.fn();
  const { result, rerender } = renderHook(({ pkg }) => useScenePublications(pkg, setText, session), { initialProps: { pkg: modulePackage } });
  let pending!: Promise<void>;
  act(() => { pending = result.current.generate(scene.id); });
  const next = { ...modulePackage, revision: modulePackage.revision + 1 };
  world.activeModule = { ...world.activeModule!, revision: next.revision };
  rerender({ pkg: next });
  await act(async () => { receive(authoritative); await pending; });
  expect(generateKeeperGuide).not.toHaveBeenCalled();
  vi.mocked(session.getKeeperModule).mockResolvedValue({ package: next, sourceText: "NEXT_SOURCE" });
  await act(async () => { await result.current.generate(scene.id); });
  expect(generateKeeperGuide).toHaveBeenCalledOnce();
  expect(setText).toHaveBeenCalledOnce();
});
