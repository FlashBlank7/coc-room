// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomRecord } from "../data/repository";
import { encodeInvitationV2 } from "../lib/invitation";
import { useAppStore } from "../store/app-store";
import { miniModule } from "../test/scenarios/mini-investigation";
import { LobbyView } from "./LobbyView";

const room: RoomRecord = {
  id: "room-offline",
  name: "旧日调查",
  localRole: "player",
  localPeerId: "player-local",
  hostPeerId: "host-peer",
  inviteToken: "saved-token",
  relayUrl: "ws://127.0.0.1:8787/v1/rooms/room-offline/ws",
  lastSeq: 12,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

const modernRoom: RoomRecord = {
  ...room,
  id: "room-current",
  name: "雾港来信",
  protocolVersion: 2,
  localSeatId: "seat-player",
  hostSeatId: "seat-host",
  seatCredentialVersion: 1,
};

const forceRelayLabel = "始终使用中继连接";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  useAppStore.setState({ activeView: "lobby", pendingRoomModule: undefined, currentRoom: undefined, rooms: [room], modules: [], relayUrl: "http://127.0.0.1:8787", connectionPhase: "idle" });
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  useAppStore.setState({ activeView: "lobby", pendingRoomModule: undefined, currentRoom: undefined, rooms: [], modules: [], connectionPhase: "idle" });
});

describe("LobbyView saved rooms", () => {
  it("shows the exact pending historical revision alongside the latest option", () => {
    const pendingRoomModule = { moduleId: miniModule.moduleId, revision: 1, title: "旧版剧场" };
    useAppStore.setState({ pendingRoomModule, modules: [{ ...miniModule, revision: 3 }] });
    render(<LobbyView onConnect={vi.fn()} onOpenLocalRecord={vi.fn()} />);
    const select = screen.getByLabelText<HTMLSelectElement>("预选本团模组");
    expect(select.value).toBe(`${miniModule.moduleId}:1`);
    expect(select.selectedOptions[0]?.textContent).toBe("《旧版剧场》 · 第 1 版");
    expect(select.options).toHaveLength(3);
    fireEvent.change(select, { target: { value: `${miniModule.moduleId}:3` } });
    expect(screen.getByLabelText("新房间待用模组").textContent).toContain("第 3 版");
  });

  it("opens a default empty shared room in one click when the nickname is already known", async () => {
    localStorage.setItem("coc-room.nickname", "雨子");
    const onConnect = vi.fn(async () => undefined);
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    expect(screen.getByRole("button", { name: /建房选项/ })).toBeTruthy();
    const create = screen.getByRole("button", { name: /创建房间/ });
    expect(create.textContent).toContain("本机桌 · 周末调查局 · 直接进入");
    fireEvent.click(create);
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({ name: "周末调查局", relayUrl: "local://table" }), "雨子", { initializeTable: true }));
    expect(useAppStore.getState().pendingRoomModule).toBeUndefined();
  });

  it("makes a module selectable from the optional creation settings before any table exists", () => {
    localStorage.setItem("coc-room.nickname", "雨子");
    useAppStore.setState({ modules: [miniModule] });
    render(<LobbyView onConnect={vi.fn()} onOpenLocalRecord={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /建房选项/ }));
    fireEvent.click(screen.getByText("预选模组（可选）"));
    const select = screen.getByRole("combobox", { name: "预选本团模组" });
    fireEvent.change(select, { target: { value: `${miniModule.moduleId}:${miniModule.revision}` } });
    expect(useAppStore.getState().pendingRoomModule).toEqual({ moduleId: miniModule.moduleId, revision: miniModule.revision, title: miniModule.metadata.title });
    fireEvent.change(select, { target: { value: "" } });
    expect(useAppStore.getState().pendingRoomModule).toBeUndefined();
  });

  it("prioritizes returning to the active investigation instead of reconnecting it", () => {
    useAppStore.setState({ currentRoom: room, connectionPhase: "live" });
    render(<LobbyView onConnect={vi.fn()} onOpenLocalRecord={vi.fn()} />);

    expect(screen.getByRole("heading", { name: room.name })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "继续调查" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "回到现场" }));

    expect(useAppStore.getState().activeView).toBe("room");
  });

  it("does not create a new room when the user declines leaving the active connection", () => {
    const onConnect = vi.fn(async () => undefined);
    const fetchMock = vi.fn();
    const confirmMock = vi.fn(() => false);
    useAppStore.setState({ currentRoom: room, connectionPhase: "live" });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("confirm", confirmMock);
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /创建房间/ }));
    fireEvent.click(screen.getByRole("radio", { name: "联机开桌（邀请朋友）" }));
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "守秘人" } });
    fireEvent.click(screen.getByRole("button", { name: "仅在这台电脑上联机" }));

    expect(confirmMock).toHaveBeenCalledWith(expect.stringContaining("会离开当前房间"));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onConnect).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentRoom).toEqual(room);
  });

  it("does not join another room when the user declines leaving the active connection", async () => {
    const onConnect = vi.fn(async () => undefined);
    const confirmMock = vi.fn(() => false);
    const invitation = encodeInvitationV2({
      protocolVersion: 2,
      roomId: "another-room-id-12345",
      seatId: "seat-alice",
      role: "player",
      relayToken: "host-id-1234." + "s".repeat(43),
      seatSecret: "x".repeat(48),
      credentialVersion: 1,
      hostSeatId: "seat-host",
      hostPeerId: "host-id-1234",
      relayUrl: "ws://127.0.0.1:8787/v1/rooms/another-room-id-12345/ws",
    });
    useAppStore.setState({ currentRoom: room, connectionPhase: "live" });
    vi.stubGlobal("confirm", confirmMock);
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /加入房间/ }));
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "调查员" } });
    fireEvent.change(screen.getByLabelText("房间邀请"), { target: { value: invitation } });
    fireEvent.click(screen.getByRole("button", { name: "加入调查" }));

    await waitFor(() => expect(confirmMock).toHaveBeenCalledWith(expect.stringContaining("会离开当前房间")));
    expect(onConnect).not.toHaveBeenCalled();
    expect(useAppStore.getState().currentRoom).toEqual(room);
  });

  it("creates a host room with separate host and player credentials", async () => {
    const onConnect = vi.fn(async (_room: RoomRecord, _nickname: string, _options?: { forceRelay?: boolean }) => undefined);
    const hostToken = "h".repeat(43);
    const joinToken = `host-peer-placeholder.${"j".repeat(43)}`;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { hostPeerId: string };
      return new Response(JSON.stringify({
        protocolVersion: 1,
        roomId: "created-room-id-1234",
        hostPeerId: request.hostPeerId,
        hostToken,
        joinToken,
        websocketUrl: "ws://127.0.0.1:8787/v1/rooms/created-room-id-1234/ws",
      }), { status: 201, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /创建房间/ }));
    expect(screen.queryByRole("checkbox", { name: forceRelayLabel })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "联机开桌（邀请朋友）" }));
    const forceRelay = screen.getByRole<HTMLInputElement>("checkbox", { name: forceRelayLabel });
    expect(forceRelay.checked).toBe(false);
    expect(screen.getByText("跨地区联机或直连不稳定时可以尝试。")).toBeTruthy();
    fireEvent.click(forceRelay);
    expect(localStorage.getItem("coc-room:force-relay-mode")).toBe("true");
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "守秘人" } });
    fireEvent.change(screen.getByLabelText("房间名"), { target: { value: "周五夜谈" } });
    expect(screen.getByRole("note", { name: "本机联机地址提示" }).textContent).toContain("邀请其他设备前，请先更换联机地址");
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "仅在这台电脑上联机" }));

    await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
    const [createdRoom, nickname, options] = onConnect.mock.calls[0]!;
    expect(nickname).toBe("守秘人");
    expect(options).toEqual({ initializeTable: true, forceRelay: true });
    expect(createdRoom).toMatchObject({
      id: "created-room-id-1234",
      name: "周五夜谈",
      localRole: "host",
      inviteToken: hostToken,
      joinToken,
      relayUrl: "ws://127.0.0.1:8787/v1/rooms/created-room-id-1234/ws",
      lastSeq: 0,
    });
    expect(createdRoom.localPeerId).toBe(createdRoom.hostPeerId);
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:8787/v1/rooms", expect.objectContaining({ method: "POST" }));
  });

  it("binds the selected revision to the new room connection", async () => {
    const pendingRoomModule = { moduleId: "module-ready", revision: 3, title: "见世之蝶", initialGameRole: "keeper" as const };
    const onConnect = vi.fn(async (_room: RoomRecord, _nickname: string) => undefined);
    useAppStore.setState({ pendingRoomModule });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    const selectedModule = screen.getByLabelText("新房间待用模组");
    expect(within(selectedModule).getByText(/新房间将使用这份模组/)).not.toBeNull();
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "守秘人" } });
    fireEvent.click(screen.getByRole("button", { name: "创建房间并进入" }));

    await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
    expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({ relayUrl: "local://table", inviteToken: "", joinToken: undefined }), "守秘人", { initializeTable: true, initialModuleSelection: pendingRoomModule });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not prompt for a second confirmation inside a live room", () => {
    const hostRoom = { ...modernRoom, localRole: "host" as const };
    useAppStore.setState({
      currentRoom: hostRoom,
      connectionPhase: "live",
      pendingRoomModule: { moduleId: "module-ready", revision: 3, title: "见世之蝶" },
    });
    render(<LobbyView onConnect={vi.fn()} onOpenLocalRecord={vi.fn()} />);

    expect(screen.queryByLabelText("待确认房间模组")).toBeNull();
    expect(screen.queryByRole("button", { name: "继续确认模组" })).toBeNull();
  });

  it.each([
    { response: () => new Response("limited", { status: 429 }), message: "HTTP 429" },
    { response: () => new Response("unavailable", { status: 503 }), message: "HTTP 503" },
    { response: () => { throw new TypeError("Failed to fetch"); }, message: "无法连接房间信令服务器" },
  ])("offers an explicit local fallback after $message, without creating it automatically", async ({ response, message }) => {
    const fetchMock = vi.fn(async () => response());
    const onConnect = vi.fn(async () => undefined);
    useAppStore.setState({ relayUrl: "https://relay.example.test" });
    vi.stubGlobal("fetch", fetchMock);
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /创建房间/ }));
    fireEvent.click(screen.getByRole("radio", { name: "联机开桌（邀请朋友）" }));
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "守秘人" } });
    fireEvent.click(screen.getByRole("button", { name: "创建房间并进入" }));

    const alert = await screen.findByRole("alert");
    expect(alert.querySelector("p")?.textContent).toBe("暂时没能确认房间是否建好。请先查看最近房间，或改在本机开桌。");
    expect(alert.querySelector("details")?.textContent).toContain(message);
    expect(alert.querySelector("details")?.textContent).toContain("https://relay.example.test/v1/rooms");
    expect(onConnect).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "创建房间并进入" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByText("查看技术信息").closest("details")?.open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "先在本机开桌" }));
    await waitFor(() => expect(onConnect).toHaveBeenCalledWith(expect.objectContaining({ relayUrl: "local://table" }), "守秘人", { initializeTable: true }));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("restores the selected mode, room name, nickname and unsent invitation after a settings detour", () => {
    const first = render(<LobbyView onConnect={vi.fn()} onOpenLocalRecord={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /加入房间/ }));
    fireEvent.change(screen.getByLabelText("房间邀请"), { target: { value: "朋友的邀请，尚未提交" } });
    fireEvent.click(screen.getByRole("button", { name: "返回选择" }));
    fireEvent.click(screen.getByRole("button", { name: /创建房间/ }));
    fireEvent.click(screen.getByRole("radio", { name: "联机开桌（邀请朋友）" }));
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "林蝶" } });
    fireEvent.change(screen.getByLabelText("房间名"), { target: { value: "周五的雾港" } });
    fireEvent.click(screen.getByRole("button", { name: "去设置更换联机地址" }));
    expect(useAppStore.getState().activeView).toBe("settings");
    first.unmount();

    useAppStore.setState({ activeView: "lobby", relayUrl: "https://relay.example.test" });
    render(<LobbyView onConnect={vi.fn()} onOpenLocalRecord={vi.fn()} />);
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "联机开桌（邀请朋友）" }).checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("房间名").value).toBe("周五的雾港");
    expect(screen.getByLabelText<HTMLInputElement>("你的称呼").value).toBe("林蝶");
    expect(screen.queryByRole("note", { name: "本机联机地址提示" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "返回选择" }));
    fireEvent.click(screen.getByRole("button", { name: /加入房间/ }));
    expect(screen.getByLabelText<HTMLTextAreaElement>("房间邀请").value).toBe("朋友的邀请，尚未提交");
  });

  it("joins from an invitation as a new player without receiving the host credential", async () => {
    const onConnect = vi.fn(async (_room: RoomRecord, _nickname: string, _options?: { seatSecret?: string; forceRelay?: boolean }) => undefined);
    const invitation = encodeInvitationV2({
      protocolVersion: 2,
      roomId: "joined-room-id-12345",
      roomName: "雾港来信",
      seatId: "seat-alice",
      role: "player",
      relayToken: "host-id-1234." + "s".repeat(43),
      seatSecret: "x".repeat(48),
      credentialVersion: 1,
      hostSeatId: "seat-host",
      hostPeerId: "host-id-1234",
      relayUrl: "ws://127.0.0.1:8787/v1/rooms/joined-room-id-12345/ws",
    });
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /加入房间/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: forceRelayLabel }));
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "调查员" } });
    fireEvent.change(screen.getByLabelText("房间邀请"), { target: { value: invitation } });
    fireEvent.click(screen.getByRole("button", { name: "加入调查" }));

    await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
    const [joinedRoom, nickname, connectOptions] = onConnect.mock.calls[0]!;
    expect(nickname).toBe("调查员");
    expect(connectOptions).toEqual({ seatSecret: "x".repeat(48), forceRelay: true });
    expect(joinedRoom).toMatchObject({
      id: "joined-room-id-12345",
      name: "雾港来信",
      localRole: "player",
      hostPeerId: "host-id-1234",
      inviteToken: "host-id-1234." + "s".repeat(43),
      protocolVersion: 2,
      localSeatId: "seat-alice",
      hostSeatId: "seat-host",
      relayUrl: "ws://127.0.0.1:8787/v1/rooms/joined-room-id-12345/ws",
      lastSeq: 0,
    });
    expect(joinedRoom).not.toHaveProperty("joinToken");
    expect(joinedRoom.localPeerId).not.toBe(joinedRoom.hostPeerId);
  });

  it("returns to a current-format saved room with one clear primary action", async () => {
    const onConnect = vi.fn(async () => undefined);
    useAppStore.setState({ rooms: [modernRoom] });
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "继续调查" }));

    await waitFor(() => expect(onConnect).toHaveBeenCalledWith(modernRoom, "房间成员"));
  });

  it("keeps a failed return visible and offers the saved record as recovery", async () => {
    const onConnect = vi.fn(async () => { throw new Error("relay unavailable"); });
    useAppStore.setState({ rooms: [modernRoom] });
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "继续调查" }));

    expect(await screen.findByText(/请确认房主在线后再试/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "只看记录" })).toBeTruthy();
    expect(screen.getByText("查看技术信息").closest("details")?.open).toBe(false);
  });

  it("offers a legacy investigation as a readable record instead of a broken reconnect", async () => {
    const onConnect = vi.fn(async () => undefined);
    const onOpenLocalRecord = vi.fn(async () => undefined);
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={onOpenLocalRecord} />);

    expect(screen.queryByRole("button", { name: "继续调查" })).toBeNull();
    expect(screen.getByText(/旧版房间，仅支持查看和导出记录/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看并导出记录" }));

    await waitFor(() => expect(onOpenLocalRecord).toHaveBeenCalledWith(room));
    expect(onConnect).not.toHaveBeenCalled();
  });

  it("gives a first-time visitor a human choice without protocol vocabulary", () => {
    useAppStore.setState({ rooms: [] });
    render(<LobbyView onConnect={vi.fn()} onOpenLocalRecord={vi.fn()} />);

    expect(screen.getByRole("heading", { name: "开始一次调查" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "进入房间" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /创建房间/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /加入房间/ })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/席位|令牌|协议|coc-room:v2/);
  });

  it("turns a malformed invitation into a concrete recovery step", () => {
    useAppStore.setState({ rooms: [] });
    render(<LobbyView onConnect={vi.fn()} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /加入房间/ }));
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "小林" } });
    fireEvent.change(screen.getByLabelText("房间邀请"), { target: { value: "只复制到一半" } });
    fireEvent.click(screen.getByRole("button", { name: "加入调查" }));

    expect(screen.getByRole("alert").textContent).toContain("重新复制朋友发来的完整内容");
    const technicalDetails = screen.getByText("查看技术信息").closest("details");
    expect(technicalDetails?.open).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("房间邀请"));
  });

  it("keeps connection failures human-readable and retryable", async () => {
    const onConnect = vi.fn(async () => { throw new Error("seat HMAC handshake failed"); });
    const invitation = encodeInvitationV2({
      protocolVersion: 2,
      roomId: "joined-room-id-12345",
      seatId: "seat-alice",
      role: "player",
      relayToken: "host-id-1234." + "s".repeat(43),
      seatSecret: "x".repeat(48),
      credentialVersion: 1,
      hostSeatId: "seat-host",
      hostPeerId: "host-id-1234",
      relayUrl: "ws://127.0.0.1:8787/v1/rooms/joined-room-id-12345/ws",
    });
    useAppStore.setState({ rooms: [] });
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /加入房间/ }));
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "小林" } });
    fireEvent.change(screen.getByLabelText("房间邀请"), { target: { value: invitation } });
    fireEvent.click(screen.getByRole("button", { name: "加入调查" }));

    expect(await screen.findByText(/请确认房主仍在线/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "加入调查" }).hasAttribute("disabled")).toBe(false);
  });

  it("refuses a player invitation for a room this machine hosts instead of overwriting the keeper record", async () => {
    const hostRecord: RoomRecord = {
      ...modernRoom,
      id: "hosted-room-id-12345",
      name: "我主持的调查",
      localRole: "host",
      localPeerId: "host-peer-local",
      hostPeerId: "host-peer-local",
      inviteToken: "host-relay-token-keep",
      joinToken: "host-peer-local." + "j".repeat(43),
      localSeatId: "seat-host",
      lastSeq: 77,
    };
    const onConnect = vi.fn(async () => undefined);
    const invitation = encodeInvitationV2({
      protocolVersion: 2,
      roomId: hostRecord.id,
      roomName: hostRecord.name,
      seatId: "seat-guest",
      role: "player",
      relayToken: "host-peer-local." + "s".repeat(43),
      seatSecret: "x".repeat(48),
      credentialVersion: 1,
      hostSeatId: "seat-host",
      hostPeerId: "host-peer-local",
      relayUrl: "ws://127.0.0.1:8787/v1/rooms/hosted-room-id-12345/ws",
    });
    useAppStore.setState({ rooms: [hostRecord] });
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /加入房间/ }));
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "守秘人" } });
    fireEvent.change(screen.getByLabelText("房间邀请"), { target: { value: invitation } });
    fireEvent.click(screen.getByRole("button", { name: "加入调查" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("你已在本机创建");
    expect(alert.textContent).toContain("回到自己的座位");
    expect(onConnect).not.toHaveBeenCalled();
    expect(useAppStore.getState().rooms[0]).toEqual(hostRecord);
  });

  it("rejoins a known room with a fresh invite without resetting local continuity", async () => {
    const priorRecord: RoomRecord = {
      ...modernRoom,
      id: "joined-room-id-12345",
      name: "旧的房间名字",
      localRole: "player",
      localPeerId: "player-peer-keep",
      hostPeerId: "host-id-old",
      inviteToken: "stale-relay-token",
      lastSeq: 42,
      createdAt: "2026-05-01T00:00:00.000Z",
      localSeatId: "seat-alice",
      seatCredentialVersion: 1,
    };
    const onConnect = vi.fn(async (_room: RoomRecord, _nickname: string) => undefined);
    const invitation = encodeInvitationV2({
      protocolVersion: 2,
      roomId: priorRecord.id,
      roomName: "雾港来信",
      seatId: "seat-alice",
      role: "player",
      relayToken: "host-id-1234." + "n".repeat(43),
      seatSecret: "y".repeat(48),
      credentialVersion: 2,
      hostSeatId: "seat-host",
      hostPeerId: "host-id-1234",
      relayUrl: "ws://127.0.0.1:8787/v1/rooms/joined-room-id-12345/ws",
    });
    useAppStore.setState({ rooms: [priorRecord] });
    render(<LobbyView onConnect={onConnect} onOpenLocalRecord={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /加入房间/ }));
    fireEvent.change(screen.getByLabelText("你的称呼"), { target: { value: "调查员" } });
    fireEvent.change(screen.getByLabelText("房间邀请"), { target: { value: invitation } });
    fireEvent.click(screen.getByRole("button", { name: "加入调查" }));

    await waitFor(() => expect(onConnect).toHaveBeenCalledOnce());
    const [rejoinedRoom, , rejoinOptions] = onConnect.mock.calls[0]! as unknown as [RoomRecord, string, { seatSecret?: string } | undefined];
    expect(rejoinOptions).toEqual({ seatSecret: "y".repeat(48), forceRelay: false });
    expect(rejoinedRoom).toMatchObject({
      id: priorRecord.id,
      localRole: "player",
      // Continuity preserved from the saved record.
      localPeerId: "player-peer-keep",
      lastSeq: 42,
      createdAt: "2026-05-01T00:00:00.000Z",
      // Freshness adopted from the new invite.
      name: "雾港来信",
      hostPeerId: "host-id-1234",
      inviteToken: "host-id-1234." + "n".repeat(43),
      seatCredentialVersion: 2,
      localSeatId: "seat-alice",
      hostSeatId: "seat-host",
    });
    expect(rejoinedRoom).not.toHaveProperty("joinToken");
  });
});
