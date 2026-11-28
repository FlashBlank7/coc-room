// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2 } from "@coc-room/protocol";
import type { TableAiEngineOptions } from "../ai/table-ai-engine";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { useAppStore } from "../store/app-store";
import { useTableAi } from "./useTableAi";

const { construct, instance, repository } = vi.hoisted(() => ({
  construct: vi.fn(),
  instance: { start: vi.fn().mockResolvedValue(undefined), observe: vi.fn().mockResolvedValue(undefined), dispose: vi.fn() },
  repository: { getModule: vi.fn() },
}));
vi.mock("../ai/table-ai-engine", () => ({ TableAiEngine: vi.fn(function (options: TableAiEngineOptions) { construct(options); return instance; }) }));
vi.mock("../data/repository", () => ({ getRepository: vi.fn().mockResolvedValue(repository) }));

afterEach(() => {
  cleanup();
  useAppStore.setState({ parserProvider: "codex", deepseekTeammateModel: "follow" });
  vi.clearAllMocks();
});

it("reads teammate preference at inference time while retaining the live shared-table engine", async () => {
  useAppStore.setState({ parserProvider: "deepseek", deepseekModel: "deepseek-v4-pro", deepseekTeammateModel: "follow" });
  const world = { ...createRoomWorldStateV2(), sharedTable: true, tableSeats: new Map([
    ["ai-investigator", { tableSeatId: "ai-investigator", name: "队友", keeperSeatId: "keeper", occupantKind: "ai" as const, gameRole: "investigator" as const, occupantSeatId: "ai-actor" }],
  ]) };
  const session = { isHost: true, authorityWorld: world } as unknown as RoomSessionV2;
  const { result } = renderHook(() => useTableAi(session, world));
  await waitFor(() => expect(result.current.engine).toBe(instance));
  const options = construct.mock.calls[0]![0] as TableAiEngineOptions;
  expect(options).toMatchObject({ provider: "deepseek", model: "deepseek-v4-pro" });
  const resolveModel = options.investigatorModel as () => string;
  expect(resolveModel()).toBe("deepseek-v4-pro");
  act(() => useAppStore.getState().setDeepseekTeammateModel("deepseek-flash"));
  expect(resolveModel()).toBe("deepseek-flash");
  expect(result.current.engine).toBe(instance);
  expect(construct).toHaveBeenCalledOnce();
  expect(instance.dispose).not.toHaveBeenCalled();
  act(() => useAppStore.getState().setDeepseekTeammateModel("follow"));
  expect(resolveModel()).toBe("deepseek-v4-pro");
  expect(options.model).toBe("deepseek-v4-pro");
});
