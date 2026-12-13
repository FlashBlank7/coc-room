// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRoomWorldStateV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomRecord } from "../data/repository";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { codexImageExecutor, type CodexImageCapabilities } from "../lib/codex-image-executor";
import * as assetStore from "../lib/asset-store";
import { useAppStore } from "../store/app-store";
import { RoomViewV2 } from "./RoomViewV2";

const room: RoomRecord = {
  id: "room-ai-opt-in", name: "旧模组房间", protocolVersion: 2,
  localPeerId: "peer-host", hostPeerId: "peer-host", localRole: "host",
  localSeatId: "seat-host", hostSeatId: "seat-host",
  inviteToken: "test-local-token", relayUrl: "ws://127.0.0.1:8787", lastSeq: 0,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
};
const world: RoomWorldStateV2 = {
  ...createRoomWorldStateV2(room.id),
  entities: new Map([["location-yard", {
    schemaVersion: 2, entityId: "location-yard", revision: 1, kind: "location", name: "旧宅庭院",
    description: "潮湿的蕨类", artifactIds: [], audience: { kind: "room" }, data: {}, extensions: {},
  }]]),
};
const session = {
  isHost: true, submit: vi.fn(), localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
} as unknown as RoomSessionV2;
const capabilities: CodexImageCapabilities = {
  installed: true, compatible: true, authenticated: true, imageGeneration: true,
};
const props = {
  room, session, world, views: [], seats: [], paths: {}, authenticationState: "authenticated" as const,
  setConnectionError: vi.fn(), onLeave: vi.fn(),
};

beforeEach(() => {
  // Reproduce a capable host: the old eager effect was hidden in tests with
  // no managed asset store or no hostSeatId and therefore never exercised.
  vi.spyOn(assetStore, "hasManagedAssetStore").mockReturnValue(true);
  vi.spyOn(codexImageExecutor, "capabilities").mockResolvedValue(capabilities);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("AI must remain opt-in"));
});
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  useAppStore.setState({ activeView: "lobby" });
  vi.restoreAllMocks();
});

describe("RoomViewV2 opt-in AI capability detection", () => {
  it("makes no AI or bridge requests while opening, browsing, rerendering, and restoring a host room", async () => {
    const view = render(<RoomViewV2 {...props} />);
    fireEvent.click(screen.getByText("图片草稿", { selector: "span" }));
    fireEvent.change(screen.getByLabelText("图片使用位置"), { target: { value: "entity:location-yard" } });
    fireEvent.change(screen.getByLabelText("图片生成要求"), { target: { value: "庭院的雨夜" } });
    view.rerender(<RoomViewV2 {...props} setConnectionError={vi.fn()} />);
    await act(async () => {});
    expect(codexImageExecutor.capabilities).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    view.unmount();
    render(<RoomViewV2 {...props} />);
    await act(async () => {});
    expect(codexImageExecutor.capabilities).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("detects only on request and preserves explicit image generation", async () => {
    const generate = vi.spyOn(codexImageExecutor, "generateDraft").mockRejectedValue(new Error("test-generation-error"));
    render(<RoomViewV2 {...props} />);
    fireEvent.click(screen.getByText("图片草稿", { selector: "span" }));
    fireEvent.click(screen.getByRole("button", { name: "检测图片生成能力" }));
    await screen.findByText("图片能力可用");
    expect(codexImageExecutor.capabilities).toHaveBeenCalledTimes(1);
    expect(codexImageExecutor.capabilities).toHaveBeenCalledWith({ roomId: room.id, seatId: "seat-host" });
    const target = screen.getByLabelText("图片使用位置") as HTMLSelectElement;
    fireEvent.change(target, { target: { value: target.options[1]!.value } });
    fireEvent.change(screen.getByLabelText("图片生成要求"), { target: { value: "庭院的雨夜" } });
    fireEvent.click(screen.getByRole("button", { name: "生成图片草稿" }));
    await waitFor(() => expect(generate).toHaveBeenCalledWith(
      { kind: "location", description: "庭院的雨夜" }, { roomId: room.id, seatId: "seat-host" },
    ));
    expect(codexImageExecutor.capabilities).toHaveBeenCalledTimes(1);
  });

  it("retries a failed explicit check without probing on ordinary rerenders", async () => {
    vi.mocked(codexImageExecutor.capabilities).mockRejectedValueOnce(new Error("Codex unavailable"));
    const view = render(<RoomViewV2 {...props} />);
    fireEvent.click(screen.getByText("图片草稿", { selector: "span" }));
    fireEvent.click(screen.getByRole("button", { name: "检测图片生成能力" }));
    await screen.findByText("图片生成暂不可用；不影响聊天、检定和场景推进。");
    view.rerender(<RoomViewV2 {...props} setConnectionError={vi.fn()} />);
    expect(codexImageExecutor.capabilities).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "重新检测图片能力" }));
    await screen.findByText("图片能力可用");
    expect(codexImageExecutor.capabilities).toHaveBeenCalledTimes(2);
  });

  it("ignores a late capability result after changing rooms and waits for another explicit action", async () => {
    let finish!: (value: CodexImageCapabilities) => void;
    vi.mocked(codexImageExecutor.capabilities).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const view = render(<RoomViewV2 {...props} />);
    fireEvent.click(screen.getByText("图片草稿", { selector: "span" }));
    fireEvent.click(screen.getByRole("button", { name: "检测图片生成能力" }));
    expect((screen.getByRole("button", { name: "正在检测图片能力…" }) as HTMLButtonElement).disabled).toBe(true);
    view.rerender(<RoomViewV2 {...props} room={{ ...room, id: "room-restored" }} />);
    await act(async () => { finish(capabilities); });
    expect(screen.queryByText("图片能力可用")).toBeNull();
    expect(codexImageExecutor.capabilities).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "检测图片生成能力" })).toBeTruthy();
  });
});
