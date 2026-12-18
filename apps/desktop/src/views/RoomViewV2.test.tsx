// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { webcrypto } from "node:crypto";
import * as assetStore from "../lib/asset-store";
import { codexImageExecutor } from "../lib/codex-image-executor";
import * as pdfViewer from "../components/module/PdfSourceViewer";
import { asModulePackageV1View, publicEntityProfileKeyV2, createRoomWorldStateV2, modulePackageV2Schema, reduceRoomWorldStateV2, type BoardV1, type CheckAuthorizationV2, type CheckOutcomeV2, type CheckRequestV2, type Coc7Character, type ModulePackageV1, type RoomArtifactV2, type RoomEntityV2, type RoomEventViewV2, type SeatV2, type TableSeatV2 } from "@coc-room/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as repository from "../data/repository";
import { getRepository, type RoomRecord } from "../data/repository";
import { downloadTextInBrowser } from "../lib/browser-download";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { useAppStore } from "../store/app-store";
import { SoloKeeperControls } from "../components/SoloKeeperControls";
import type { SoloKeeperEngine, SoloKeeperSnapshot } from "../ai/solo-keeper-engine";
import { ActionError } from "../lib/action-error";
import { ROOM_EVENT_REFERENCE_MIME } from "../lib/public-event-reference-v2";
import { prepareModuleInventory, RoomViewV2 as RoomViewV2Implementation, type RoomViewV2Props } from "./RoomViewV2";

function RoomViewV2(props: RoomViewV2Props) {
  if (props.session) props.session.getKeeperModule = async () => props.world.activeModule
    ? (await getRepository()).getModule(props.world.activeModule.moduleId, props.world.activeModule.revision)
    : undefined;
  return <RoomViewV2Implementation {...props} />;
}

function openCurrentAction() {
  fireEvent.click(screen.getByRole("button", { name: /打开 KP 导演台|打开调查员工具/ }));
  const drawer = screen.getByRole("dialog", { name: /导演台|我的工具/ });
  fireEvent.click(within(drawer).getByRole("button", { name: /^当前行动/ }));
}

function locateDrawerTool(tool: HTMLElement) {
  vi.spyOn(tool, "getBoundingClientRect").mockReturnValue({ ...tool.getBoundingClientRect(), top: 280 });
  return tool.closest<HTMLElement>("[data-room-tools-scroll]")!;
}

const { generateNpcStatsDraft, draftSceneNpcReply } = vi.hoisted(() => ({
  generateNpcStatsDraft: vi.fn(),
  draftSceneNpcReply: vi.fn(),
}));

vi.mock("../ai/web-development-ai-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai/web-development-ai-bridge")>();
  return { ...actual, runWebDevelopmentAiTask: draftSceneNpcReply };
});

vi.mock("../ai/tauri-npc-stats-draft-executor", () => ({
  tauriNpcStatsDraftExecutor: { generateDraft: generateNpcStatsDraft },
}));
vi.mock("../lib/browser-download", () => ({ downloadTextInBrowser: vi.fn() }));

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.removeItem("coc-room:tools-width");
  localStorage.removeItem("coc-room:force-relay-mode");
  generateNpcStatsDraft.mockReset();
  draftSceneNpcReply.mockReset();
  vi.mocked(downloadTextInBrowser).mockReset();
  Reflect.deleteProperty(navigator, "clipboard");
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  Reflect.deleteProperty(globalThis, "indexedDB");
  Reflect.deleteProperty(URL, "createObjectURL");
  useAppStore.setState({ activeView: "lobby", currentRoom: undefined, connectionPhase: "idle", pendingRoomModule: undefined, keeperPreparationTarget: undefined, roomModuleUpgrade: undefined });
});

it("changes the live relay mode from connection details without leaving the room", () => {
  const room = { ...roomRecord("room-force-relay", "player"), relayUrl: "wss://relay.example.test/v1/rooms/room-force-relay/ws" };
  let forceRelay = false;
  const setForceRelay = vi.fn((enabled: boolean) => { forceRelay = enabled; });
  const session = {
    isHost: false,
    localSeat: { seatId: room.localSeatId, role: "player", displayName: "调查员" },
    isForceRelay: () => forceRelay,
    setForceRelay,
    stop: vi.fn(),
  } as unknown as RoomSessionV2;
  const onLeave = vi.fn();
  render(<RoomViewV2 room={room} session={session} world={createRoomWorldStateV2(room.id)} views={[]} seats={[]}
    paths={{ [room.hostPeerId]: "direct" }} relayConnected authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={onLeave} />);

  fireEvent.click(screen.getByText("连接详情"));
  const panel = screen.getByRole("region", { name: "房间连接详情" });
  const toggle = within(panel).getByRole<HTMLInputElement>("checkbox", { name: "始终使用中继连接" });
  expect(toggle.checked).toBe(false);
  fireEvent.click(toggle);
  expect(setForceRelay).toHaveBeenLastCalledWith(true);
  expect(toggle.checked).toBe(true);
  expect(localStorage.getItem("coc-room:force-relay-mode")).toBe("true");
  fireEvent.click(toggle);
  expect(setForceRelay).toHaveBeenLastCalledWith(false);
  expect(toggle.checked).toBe(false);
  expect(localStorage.getItem("coc-room:force-relay-mode")).toBe("false");
  expect(session.stop).not.toHaveBeenCalled();
  expect(onLeave).not.toHaveBeenCalled();
});

describe("RoomViewV2 session chat drafts", () => {
  function propsFor(id = "room-chat-draft", seatId = "seat-player") {
    const room = roomRecord(id, "player");
    const submitConfirmed = vi.fn().mockResolvedValue("confirmed");
    const session = { isHost: false, submitConfirmed, localSeat: { seatId, role: "player", displayName: "调查员" } } as unknown as RoomSessionV2;
    return { room, session, world: createRoomWorldStateV2(id), views: recordSearchViews(id), seats: [], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
  }
  const reference = { kind: "clue", eventId: "00000000-0000-4000-8000-000000000003" };
  const storageKey = (roomId: string, seatId = "seat-player") => `coc-room:v2:chat-draft:${roomId}:${seatId}`;
  function attachReference() {
    fireEvent.drop(screen.getByLabelText("现场发言"), { dataTransfer: {
      types: [ROOM_EVENT_REFERENCE_MIME], getData: (type: string) => type === ROOM_EVENT_REFERENCE_MIME ? JSON.stringify(reference) : "",
    } });
  }

  it("restores text and public references after changing room tabs and remounting", () => {
    const props = propsFor();
    const first = render(<RoomViewV2 {...props} />);
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "我想检查票根。" } });
    attachReference();
    fireEvent.click(screen.getByRole("button", { name: "记录" }));
    fireEvent.click(screen.getByRole("button", { name: "调查案卷" }));
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("我想检查票根。");
    expect(within(screen.getByLabelText("发言引用")).getByRole("button", { name: "移除引用：染血票根" })).toBeTruthy();
    first.unmount();

    render(<RoomViewV2 {...props} />);
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("我想检查票根。");
    expect(screen.getByLabelText("发言引用")).toBeTruthy();
    expect(JSON.parse(sessionStorage.getItem(storageKey(props.room.id))!).references).toEqual([reference]);
  });

  it("isolates drafts when room or local seat changes on the mounted view", () => {
    const first = propsFor();
    const second = propsFor(first.room.id, "seat-other");
    const otherRoom = propsFor("room-other");
    const view = render(<RoomViewV2 {...first} />);
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "属于第一位调查员" } });
    attachReference();
    view.rerender(<RoomViewV2 {...second} />);
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByLabelText("发言引用")).toBeNull();
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "属于另一席位" } });
    view.rerender(<RoomViewV2 {...otherRoom} />);
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("");
    view.rerender(<RoomViewV2 {...first} />);
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("属于第一位调查员");
    expect(screen.getByLabelText("发言引用")).toBeTruthy();
    view.rerender(<RoomViewV2 {...second} />);
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("属于另一席位");
  });

  it("preserves failed sends and only clears the confirmed text and references", async () => {
    const props = propsFor();
    const submit = vi.mocked(props.session.submitConfirmed).mockRejectedValueOnce(new ActionError("ack_timeout", "ack timeout"));
    render(<RoomViewV2 {...props} />);
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "检查票根" } });
    attachReference();
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(props.setConnectionError).toHaveBeenCalledWith(expect.stringContaining("结果待对账")));
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("检查票根");
    expect(JSON.parse(sessionStorage.getItem(storageKey(props.room.id))!).references).toEqual([reference]);

    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe(""));
    expect(submit).toHaveBeenLastCalledWith(expect.objectContaining({ payload: { message: "检查票根", format: "plain", references: [reference] } }));
    expect(screen.queryByLabelText("发言引用")).toBeNull();
    expect(sessionStorage.getItem(storageKey(props.room.id))).toBeNull();
  });

  it("keeps new edits and references entered while a send is awaiting confirmation", async () => {
    const props = propsFor();
    let confirm!: (value: string) => void;
    vi.mocked(props.session.submitConfirmed).mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    render(<RoomViewV2 {...props} />);
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "已经发送的句子" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(props.session.submitConfirmed).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "下一句还没发送" } });
    attachReference();
    await act(async () => confirm("confirmed"));
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("下一句还没发送");
    expect(screen.getByLabelText("发言引用")).toBeTruthy();
  });

  it("applies late confirmation only to the original room and identity", async () => {
    const first = propsFor();
    const second = propsFor(first.room.id, "seat-other");
    let confirm!: (value: string) => void;
    vi.mocked(first.session.submitConfirmed).mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    const view = render(<RoomViewV2 {...first} />);
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "原席位的发言" } });
    attachReference();
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(first.session.submitConfirmed).toHaveBeenCalledOnce());
    view.rerender(<RoomViewV2 {...second} />);
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "新席位的草稿" } });
    await act(async () => confirm("confirmed"));
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("新席位的草稿");
    expect(sessionStorage.getItem(storageKey(first.room.id))).toBeNull();
    view.rerender(<RoomViewV2 {...first} />);
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByLabelText("发言引用")).toBeNull();
  });

  it.each(["", "切回现场后写的新句子"])("reconciles a late confirmation with an already remounted composer (%j)", async (nextMessage) => {
    const props = propsFor();
    let confirm!: (value: string) => void;
    vi.mocked(props.session.submitConfirmed).mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    const first = render(<RoomViewV2 {...props} />);
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "此前提交，等待确认" } });
    attachReference();
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(props.session.submitConfirmed).toHaveBeenCalledOnce());
    first.unmount();

    const second = render(<RoomViewV2 {...props} />);
    const composer = screen.getByLabelText<HTMLTextAreaElement>("现场发言");
    expect(composer.value).toBe("此前提交，等待确认");
    if (nextMessage) fireEvent.change(composer, { target: { value: nextMessage } });
    await act(async () => confirm("confirmed"));
    expect(composer.value).toBe(nextMessage);
    expect(screen.queryByLabelText("发言引用")).toBeNull();
    second.unmount();

    render(<RoomViewV2 {...props} />);
    expect(screen.getByLabelText<HTMLTextAreaElement>("现场发言").value).toBe(nextMessage);
  });

  it("ignores malformed saved data and stays usable when storage is unavailable", () => {
    const props = propsFor();
    sessionStorage.setItem(storageKey(props.room.id), "{broken");
    const view = render(<RoomViewV2 {...props} />);
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("");
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage blocked"); });
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "仍然能输入" } });
    expect((screen.getByLabelText("现场发言") as HTMLTextAreaElement).value).toBe("仍然能输入");
    write.mockRestore();
    view.unmount();
  });
});

describe("SoloKeeperControls action choices", () => {
  function engineFor(status: SoloKeeperSnapshot["status"], pendingCount = 0, error?: string) {
    return {
      snapshot: { status, pendingCount, completedCount: 0, error }, subscribe: () => () => {},
      continue: vi.fn().mockResolvedValue(undefined), pause: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined), cancel: vi.fn().mockResolvedValue(undefined),
    } satisfies Pick<SoloKeeperEngine, "snapshot" | "subscribe" | "continue" | "pause" | "resume" | "cancel">;
  }

  it.each(["thinking", "applying", "error"] as const)("allows stopping %s even with no queued count", async status => {
    const engine = engineFor(status);
    render(<SoloKeeperControls engine={engine} shared />);
    fireEvent.click(screen.getByRole("button", { name: "停止并清空队列" }));
    await waitFor(() => expect(engine.cancel).toHaveBeenCalledOnce());
  });

  it("separates error retry, pause, and resume", async () => {
    const engine = engineFor("error", 0, "AI service unavailable: failed to fetch");
    const view = render(<SoloKeeperControls engine={engine} />);
    expect(screen.getByRole("alert").textContent).toContain("AI 操作失败");
    fireEvent.click(screen.getByRole("button", { name: "重试本回合" }));
    await waitFor(() => expect(engine.continue).toHaveBeenCalledOnce());
    expect(engine.resume).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "暂停主持" }));
    expect(engine.pause).toHaveBeenCalledOnce();
    view.rerender(<SoloKeeperControls engine={{ ...engine, snapshot: { ...engine.snapshot, status: "paused", pendingCount: 1 } }} />);
    fireEvent.click(screen.getByRole("button", { name: "恢复主持" }));
    expect(engine.resume).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "停止并清空队列" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重试本回合" })).toBeNull();
  });

  it("uses the shared acknowledgement uncertainty message for rejected controls", async () => {
    const engine = engineFor("idle");
    engine.continue.mockRejectedValueOnce(new ActionError("ack_timeout", "ack timeout"));
    render(<SoloKeeperControls engine={engine} />);
    expect(screen.queryByRole("button", { name: "停止并清空队列" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "请 KP 继续" }));
    expect((await screen.findByRole("alert")).textContent).toContain("结果待对账");
    expect(screen.getByRole("alert").textContent).not.toContain("没有发出");
  });
});

describe("RoomViewV2 room recovery entry points", () => {
  function hostProps(sharedTable = false) {
    const room = { ...roomRecord("room-recovery", "host"), relayUrl: "local://table" };
    const session = { isHost: true, canKeep: true, submitConfirmed: vi.fn(), switchModule: vi.fn().mockResolvedValue(undefined), localSeat: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} } } as unknown as RoomSessionV2;
    return { room, session, world: { ...createRoomWorldStateV2(room.id), sharedTable }, views: [], seats: [], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
  }

  it("shows current presence and persistent public profiles on each stage, even after a departure", () => {
    const props = hostProps();
    Object.assign(props.session, { isHost: false, canKeep: false, localSeat: { seatId: "seat-player", role: "player" } });
    const hall = roomEntity("hall", "scene", "前厅", "风很大。", {});
    const yard = roomEntity("yard", "location", "后院", "正在落雨。", {});
    const npc = roomEntity("actor", "npc", "旧称呼", "旧介绍", { presentedInSceneEntityIds: [hall.entityId] });
    const profile = { moduleId: props.room.id, kind: "npc" as const, entityId: npc.entityId, roomEntityId: npc.entityId,
      name: "老管家", description: "袖口沾着雨水。", artifactIds: [] };
    const world = {
      ...props.world, activeSceneEntityId: hall.entityId,
      entities: new Map([hall, yard, npc].map(entity => [entity.entityId, entity])),
      publicEntityProfiles: new Map([[publicEntityProfileKeyV2(profile.moduleId, profile.kind, profile.entityId), profile]]),
      stageAppearanceHistory: new Map([[hall.entityId, new Set([npc.entityId])]]),
      currentStagePresence: new Map([[hall.entityId, new Set<string>()], [yard.entityId, new Set([npc.entityId])]]),
    };
    const view = render(<RoomViewV2 {...props} world={world} />);
    const stage = within(screen.getByLabelText("当前情境"));
    fireEvent.click(stage.getByRole("button", { name: "展开详情" }));
    expect(stage.queryByLabelText("当前情境中的人物")).toBeNull();
    expect(screen.queryByText(/场景切换/)).toBeNull();
    view.rerender(<RoomViewV2 {...props} world={{ ...world, activeSceneEntityId: yard.entityId }} />);
    expect(screen.getByText("📍 场景切换 · 后院")).toBeTruthy();
    const chip = stage.getByRole("button", { name: "老管家" });
    expect(chip.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(chip);
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    expect(stage.getAllByText(profile.description)).toHaveLength(2);
    fireEvent.click(chip);
    expect(stage.getByText(profile.description)).toBeTruthy();
    expect(stage.queryByText(npc.description)).toBeNull();
    view.rerender(<RoomViewV2 {...props} world={world} />);
    expect(screen.getByText("📍 场景切换 · 前厅")).toBeTruthy();
    expect(stage.queryByLabelText("当前情境中的人物")).toBeNull();
  });

  it("RoomViewV2 filters silent stage events and renders ceremonies separately from chat", () => {
    const props = hostProps();
    const scene = roomEntity("hall", "scene", "前厅", "雨停了。", {});
    const world = { ...props.world, activeSceneEntityId: scene.entityId, publicStageEntityId: scene.entityId,
      entities: new Map([[scene.entityId, scene]]) };
    const entry = (sequence: number, payload: object) => fullView({
      roomId: props.room.id, eventId: crypto.randomUUID(), occurredAt: new Date().toISOString(), sequence,
      sender: props.session.localSeat, type: "entity.upserted", payload,
    });
    const npc = roomEntity("actor", "npc", "车夫", "衣领上别着徽章。", {});
    const views = [entry(1, { entity: npc, presentation: "banner", stagePresence: { sceneEntityId: "hall", inScene: true } }),
      entry(2, { entity: npc, presentation: "silent", stagePresence: { sceneEntityId: "hall", inScene: false } }),
      entry(3, { entity: npc, presentation: "silent", stagePresence: { sceneEntityId: "hall", inScene: true } }),
      entry(4, { entity: scene, updateMode: "description" })];
    const ui = render(<RoomViewV2 {...props} world={world} views={views} />);
    expect(document.querySelectorAll("[id^=table-event-]")).toHaveLength(2);
    const banner = screen.getByText("✦ 车夫 出现在现场");
    expect(banner.closest("article")).toBeNull();
    fireEvent.click(banner);
    expect(banner.closest("details")?.open).toBe(true);
    expect(screen.getByText("场景描述已更新")).toBeTruthy();
    expect(screen.queryByText(/场景状态变化/)).toBeNull();
    const changed = [...views, entry(5, { entity: scene, updateMode: "state_change" })];
    ui.rerender(<RoomViewV2 {...props} world={world} views={changed} />);
    expect(screen.getAllByText(/场景状态变化/)).toHaveLength(2);
    expect(screen.queryByText(/场景切换/)).toBeNull();
    ui.unmount();
    render(<RoomViewV2 {...props} world={world} views={changed} />);
    expect(screen.getAllByText(/场景状态变化/)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /打开 KP 导演台/ }));
    expect(screen.getByText("更多主持工具").closest("details")?.open).toBe(false);
  });

  it.each([true, false])("links public chat to one adjudication and hides handled actions (roll %s)", async roll => {
    const props = hostProps();
    const card = roomInvestigator();
    const message = "我抬起唱片机，检查下面的木板。";
    const view = fullView({ roomId: props.room.id, eventId: crypto.randomUUID(), sequence: 1, type: "chat.message",
      sender: { seatId: card.ownerPeerId, displayName: card.name, role: "player", gameRole: "investigator", extensions: {} },
      payload: { message, format: "plain" } });
    if (view.view !== "full") throw new Error("missing public message");
    const world = reduceRoomWorldStateV2({ ...props.world, latestCharacters: new Map([[card.id, card]]) }, view.event);
    Object.assign(props.session, { world });
    const room = render(<RoomViewV2 {...props} world={world} views={[view]} />);
    fireEvent.click(screen.getByRole("button", { name: "🎲 要求检定" }));
    expect((screen.getByLabelText("直接检定公开说明") as HTMLInputElement).value).toBe(message);
    if (roll) {
      fireEvent.change(screen.getByLabelText("直接检定技能"), { target: { value: "侦查" } });
      fireEvent.click(screen.getByRole("button", { name: "请调查员掷骰" }));
    } else {
      fireEvent.click(screen.getByText("免骰直接给结果"));
      fireEvent.change(screen.getByLabelText("免骰结果（全桌可见）"), { target: { value: "木板下面有个暗格。" } });
      fireEvent.click(screen.getByRole("button", { name: "发送免骰结果" }));
    }
    const submit = vi.mocked(props.session.submitConfirmed);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    const request = submit.mock.calls[0]![0];
    if (request.type !== "check.requested") throw new Error("missing check request");
    expect(request.payload).toMatchObject({ characterId: card.id, reason: message, sourceMessageId: view.event.eventId });
    const { requestId } = request.payload;
    expect(submit.mock.calls[1]![0]).toMatchObject(roll
      ? { type: "check.authorized", payload: { requestId, skillName: "侦查", target: 60 } }
      : { type: "check.closed", payload: { requestId, outcome: "no-roll", note: "木板下面有个暗格。" } });
    let adjudicated = world;
    for (const [index, [proposal]] of submit.mock.calls.entries()) {
      const next = fullView({ ...proposal, roomId: props.room.id, eventId: crypto.randomUUID(),
        sequence: index + 2, sender: props.session.localSeat });
      if (next.view !== "full") throw new Error("missing public adjudication");
      adjudicated = reduceRoomWorldStateV2(adjudicated, next.event);
    }
    expect(adjudicated.checkRequestIdsByAction.get(view.event.eventId)).toBe(requestId);
    if (roll) expect(adjudicated.checkAuthorizations.get(requestId)?.sourceMessageId).toBe(view.event.eventId);
    else expect(adjudicated.checkClosures.get(requestId)?.outcome).toBe("no-roll");
    const duplicate = fullView({ ...request, payload: { ...request.payload, requestId: crypto.randomUUID() },
      roomId: props.room.id, eventId: crypto.randomUUID(), sequence: 4, sender: { ...props.session.localSeat, seatId: "another-kp", role: "player", gameRole: "keeper" } });
    if (duplicate.view !== "full") throw new Error("missing second KP request");
    expect(() => reduceRoomWorldStateV2(adjudicated, duplicate.event)).toThrow(/已有检定申请或裁定/);
    room.rerender(<RoomViewV2 {...props} views={[view]} world={adjudicated} />);
    expect(screen.queryByRole("button", { name: "🎲 要求检定" })).toBeNull();
  });

  it("publishes the reviewed caption without the KP image prompt or its revision", async () => {
    const props = hostProps();
    const location = roomEntity("location:yard", "location", "旧宅庭院", "蕨类。", {});
    const world = { ...props.world, entities: new Map([[location.entityId, location]]) };
    const submit = vi.fn();
    Object.assign(props.session, { world, submit });
    const spies = [
      vi.spyOn(assetStore, "hasManagedAssetStore").mockReturnValue(true),
      vi.spyOn(assetStore, "addManagedAssetReference").mockResolvedValue(undefined),
      vi.spyOn(assetStore, "resolveManagedAssetUrl").mockResolvedValue("blob:preview"),
      vi.spyOn(codexImageExecutor, "capabilities").mockResolvedValue({ installed: true, compatible: true, authenticated: true, imageGeneration: true }),
      vi.spyOn(codexImageExecutor, "generateDraft").mockResolvedValue({ kind: "location", status: "awaitingReview",
        revisedPrompt: "秘密改写", deduplicated: false, asset: { schemaVersion: 1, assetId: `sha256:${"a".repeat(64)}`, mediaType: "image/png", byteLength: 10 } }),
    ];
    try {
      render(<RoomViewV2 {...props} world={world} />);
      fireEvent.click(screen.getByText("图片草稿", { selector: "span" }));
      fireEvent.click(screen.getByText("检测图片生成能力"));
      await screen.findByText("图片能力可用");
      fireEvent.change(screen.getByLabelText("图片使用位置"), { target: { value: "entity:location:yard" } });
      fireEvent.change(screen.getByLabelText("图片生成要求"), { target: { value: "秘密提示词" } });
      fireEvent.click(screen.getByText("生成图片草稿"));
      const caption = await screen.findByLabelText<HTMLTextAreaElement>("图片说明（选填，随图发送）");
      expect(caption.value).toBe("");
      await screen.findByAltText("待审核的 Codex 图片草稿");
      fireEvent.change(caption, { target: { value: "雨中的庭院" } });
      fireEvent.click(screen.getByText("确认发布图片和说明"));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
      expect(submit.mock.calls[0]![0]).toMatchObject({ type: "artifact.upserted", audience: { kind: "room" },
        payload: { artifact: { sourceEntityId: location.entityId, description: "雨中的庭院" } } });
      expect(JSON.stringify(submit.mock.calls)).not.toContain("秘密");
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

  it("loads only the mounted local PDF on demand and closes the reader when KP rights end", async () => {
    vi.stubGlobal("crypto", webcrypto);
    const repo = new repository.MemoryRepository();
    const getLocal = vi.spyOn(repository, "getRepository").mockResolvedValue(repo);
    const viewer = vi.spyOn(pdfViewer, "PdfSourceViewer").mockImplementation(() => <div />);
    const load = vi.spyOn(repo, "loadModuleOriginalSource");
    try {
      const pkg = { ...openingModuleFixture(), moduleId: "mounted-pdf",
        sourceDocuments: [{ id: "book", name: "原件.pdf", mediaType: "text/markdown" as const }] };
      const bytes = new TextEncoder().encode("%PDF-1.7\nprivate\n%%EOF");
      await repo.saveModule({ package: pkg, sourceText: "KP 原文", originalSource: { bytes, mimeType: "application/pdf", fileName: "原件.pdf" } });
      const props = hostProps();
      const world = { ...props.world, activeModule: { moduleId: pkg.moduleId, revision: pkg.revision, title: pkg.metadata.title } };
      const room = render(<RoomViewV2 {...props} world={world} />);
      fireEvent.click(screen.getByRole("button", { name: "打开 KP 导演台" }));
      const open = await screen.findByText("查看原版 PDF");
      expect(load).not.toHaveBeenCalled();
      fireEvent.click(open);
      expect(screen.queryByRole("dialog", { name: "导演台" })).toBeNull();
      expect(screen.getByRole("button", { name: "原版 PDF" }).getAttribute("aria-pressed")).toBe("true");
      const pdf = viewer.mock.calls[0]![0].originalPdf;
      expect(Array.from(await pdf.loadBytes?.() ?? [])).toEqual(Array.from(bytes));
      expect(load).toHaveBeenCalledWith(pkg.moduleId, pkg.revision);
      Object.assign(props.session, { canKeep: false, gameRole: "investigator" });
      room.rerender(<RoomViewV2 {...props} world={world} />);
      expect(screen.queryByLabelText("原文视图")).toBeNull();
      expect(screen.queryByText("查看原版 PDF")).toBeNull();
    } finally {
      load.mockRestore();
      viewer.mockRestore();
      getLocal.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("shows no module banner on an empty table and follows mounting, revision changes, and unmounting", async () => {
    const props = hostProps(true);
    const view = render(<RoomViewV2 {...props} />);
    const table = () => within(screen.getByRole("region", { name: "开团整备桌" }));
    expect(table().queryByRole("region", { name: "本桌模组" })).toBeNull();
    expect(table().getByRole("button", { name: /选择本桌模组/ })).toBeTruthy();
    fireEvent.click(table().getByRole("button", { name: /选择本桌模组/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "本桌模组" })).getByRole("button", { name: "关闭弹窗" }));

    const mounted = { moduleId: "setup-module", revision: 1, title: "夜雨", era: "1920s · 普罗维登斯", publicIntro: "第一版公开导语" };
    view.rerender(<RoomViewV2 {...props} world={{ ...props.world, activeModule: mounted }} />);
    expect(within(table().getByRole("region", { name: "本桌模组" })).getByText(mounted.publicIntro)).toBeTruthy();
    expect(table().getByText(mounted.era)).toBeTruthy();
    const revision = { ...mounted, revision: 2, publicIntro: "第二版公开导语" };
    view.rerender(<RoomViewV2 {...props} world={{ ...props.world, activeModule: revision }} />);
    expect(table().queryByText(mounted.publicIntro)).toBeNull();
    expect(table().getByText(revision.publicIntro)).toBeTruthy();
    fireEvent.click(table().getByRole("button", { name: "取消使用模组" }));
    await waitFor(() => expect(props.session.switchModule).toHaveBeenCalledWith(null));
    view.rerender(<RoomViewV2 {...props} />);
    expect(table().queryByRole("region", { name: "本桌模组" })).toBeNull();
    expect(table().getByRole("button", { name: /选择本桌模组/ })).toBeTruthy();
  });

  it("projects only public names into portable V2 inventory drafts", async () => {
    const anchor = { passageId: "intro", sourceId: "book", utf16Start: 0, utf16End: 1 };
    const item = { trueName: "私密真名", keeperTruth: "私密内容", initialHolder: { kind: "unplaced" }, anchors: [anchor] };
    const blueprint = modulePackageV2Schema.parse({
      schemaVersion: 2, moduleId: "book", revision: 1, metadata: openingModuleFixture().metadata, overview: "", extensions: {},
      sourceDocuments: [{ id: "book", name: "书", mediaType: "text/plain", utf16Length: 1,
        normalizedTextSha256: "a".repeat(64), fileSha256: "b".repeat(64) }],
      passages: [{ ...anchor, pageNumber: 1, headingPath: [], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
      items: [
        { ...item, id: "v2_item_001", portable: true, publicName: "[VISIBLE_TEXT]v2_item_002的钥匙[/VISIBLE_TEXT]",
          publicAppearance: "<!-- coc-room-pdf-page:1 -->匹配 v2_item_002，刻着 v2_item_003" },
        { ...item, id: "v2_item_002", portable: false, publicName: "壁柜", publicAppearance: "" },
        { ...item, id: "v2_item_long", portable: false, publicName: "木".repeat(19) + "😀", publicAppearance: "" },
        { ...item, id: "v2_item_note", portable: true, publicName: "甲".repeat(220) + "v2_item_long",
          publicAppearance: "乙".repeat(7980) + "v2_item_long" },
      ],
      chapters: [], scenes: [], locations: [], locationEdges: [], checks: [], npcs: [], pregenCharacters: [],
      clues: [], handouts: [], sentinelRules: [], endings: [], keeperNotes: [],
      diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
    });
    expect(await prepareModuleInventory(asModulePackageV1View(blueprint))).toEqual([
      expect.objectContaining({ name: "壁柜的钥匙", description: "匹配 壁柜，刻着 相关对象", legacySourceItemId: "v2_item_001" }),
      expect.objectContaining({ name: "甲".repeat(220) + "木".repeat(19), description: "乙".repeat(7980) + "木".repeat(19) }),
    ]);
    expect(blueprint.items[0]?.publicName).toContain("v2_item_002");
  });

  it("cleans legacy scene status, tooltip and both banner modes without changing the location", () => {
    const props = hostProps(true);
    const location = { locationId: "hall", name: "[VISIBLE_TEXT]大厅 v2_location_001[/VISIBLE_TEXT]",
      text: "<!-- coc-room-pdf-page:7 -->通往 v2_location_002", position: { x: 0, y: 0 } };
    const world = { ...props.world, activeSceneEntityId: location.locationId,
      tableActivities: { ...props.world.tableActivities, locations: { hall: location } } };
    render(<RoomViewV2 {...props} world={world} />);
    const status = screen.getByLabelText("当前场景状态");
    expect(status.title).toBe("大厅 相关对象");
    expect(status.textContent).toBe("当前场景：大厅 相关对象");
    const banner = within(screen.getByLabelText("当前情境"));
    expect(banner.getByText("大厅 相关对象")).toBeTruthy();
    expect(banner.getByText("通往 相关对象")).toBeTruthy();
    fireEvent.click(banner.getByRole("button", { name: "展开详情" }));
    expect(banner.getByRole("heading", { name: "大厅 相关对象" })).toBeTruthy();
    expect(banner.getByText("通往 相关对象")).toBeTruthy();
    expect(location.name).toContain("v2_location_001");
  });

  it("collapses setup on the first public scene and can reopen it without replacing the live stage", () => {
    const props = hostProps(true);
    const view = render(<RoomViewV2 {...props} />);
    expect(screen.getByRole("button", { name: /手写开场/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /席位与整备/ })).toBeNull();
    const scene = roomEntity("first-public-scene", "scene", "雨夜的门廊", "雨落在门前", {});
    view.rerender(<RoomViewV2 {...props} world={{ ...props.world, activeSceneEntityId: scene.entityId, entities: new Map([[scene.entityId, scene]]) }} />);
    const pill = screen.getByRole("button", { name: /席位与整备/ });
    expect(pill.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "开团整备桌" })).toBeNull();
    const situation = screen.getByRole("region", { name: "当前情境" });
    expect(within(situation).getByText(scene.name)).toBeTruthy();
    fireEvent.click(pill);
    expect(screen.getByRole("region", { name: "开团整备桌" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "当前情境" })).toBe(situation);
  });

  it("offers the replacement module intro without automatically publishing it", async () => {
    const props = hostProps(true);
    const submit = vi.fn().mockResolvedValue(undefined);
    Object.assign(props.session, { submit });
    const oldModule = { moduleId: "old-intro-module", revision: 1, title: "旧剧院" };
    const newModule = { moduleId: "new-intro-module", revision: 1, title: "新剧院", publicIntro: "新的公开导语。" };
    const view = render(<RoomViewV2 {...props} world={{
      ...props.world, activeModule: oldModule,
      characterBriefing: { moduleId: oldModule.moduleId, moduleRevision: 1, text: "旧的桌上导语", recommendedSkills: [] },
    }} />);
    view.rerender(<RoomViewV2 {...props} world={{ ...props.world, activeModule: newModule }} />);
    const replace = screen.getByRole("button", { name: "采用新模组的公开导语" });
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(replace);
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      type: "room.settings.updated", payload: expect.objectContaining({
        characterBriefing: expect.objectContaining({ moduleId: newModule.moduleId, moduleRevision: 1, text: newModule.publicIntro }),
      }),
    })));
  });

  it.each([false, true])("keeps supplied AI controls reachable from the room menu (shared=%s)", shared => {
    render(<RoomViewV2 {...hostProps(shared)} aiControls={<button>测试 AI 控制</button>} />);
    fireEvent.click(screen.getByLabelText("房间菜单"));
    fireEvent.click(within(screen.getByLabelText("房间菜单").closest("details")!).getByRole("button", { name: "AI 席位设置" }));
    expect(within(screen.getByRole("dialog", { name: "AI 席位设置" })).getByRole("button", { name: "测试 AI 控制" })).toBeTruthy();
  });

  it.each([
    { error: "AI service unavailable: failed to fetch", message: "AI 操作失败" },
    { error: "等待房主确认超时", message: "结果待对账" },
  ])("shows the correct category for $error", ({ error, message }) => {
    render(<RoomViewV2 {...hostProps()} connectionError={error} />);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain(message);
    expect(alert.textContent).not.toContain("没有发出");
    expect(alert.textContent).not.toContain("房间连接暂时不稳定");
  });

  it.each(["http://localhost:8787", "http://127.0.0.2:8787", "http://[::1]:8787"])("recognizes a loopback relay including a port: %s", relayUrl => {
    const props = hostProps(true);
    render(<RoomViewV2 {...props} room={{ ...props.room, relayUrl }} />);
    fireEvent.click(screen.getByLabelText("房间菜单"));
    fireEvent.click(screen.getByRole("button", { name: "邀请朋友" }));
    expect(screen.getByText(/本机中继（/).textContent).toContain(new URL(relayUrl).host);
  });

  it.each([
    { isHost: true, canKeep: true }, { isHost: false, canKeep: true },
    { isHost: true, canKeep: false }, { isHost: false, canKeep: false },
  ])("shows a pending upgrade only for the current human KP (host=$isHost, keeper=$canKeep)", async ({ isHost, canKeep }) => {
    const props = hostProps(true);
    const activeModule = { moduleId: "header-upgrade", revision: 2, title: "旧宅" };
    const world = { ...props.world, activeModule };
    const room = { ...props.room, localRole: isHost ? "host" as const : "player" as const };
    const selection = { ...activeModule, revision: 3 };
    const gameRole = canKeep ? "keeper" : "investigator";
    Object.assign(props.session, { world, isHost, canKeep, gameRole, localSeat: { ...props.session.localSeat, gameRole } });
    useAppStore.setState({ currentRoom: room, connectionPhase: "live",
      roomModuleUpgrade: { roomId: room.id, selection, baseRevision: 2 } });
    const view = render(<RoomViewV2 {...props} room={room} world={world} />);
    const upgrade = () => screen.queryByRole("button", { name: /本桌改用第 3 版/ });
    expect(Boolean(upgrade())).toBe(canKeep);
    expect(Boolean(screen.queryByRole("button", { name: "查看备团资料" }))).toBe(canKeep);
    if (canKeep) {
      Object.assign(props.session, { localSeat: { ...props.session.localSeat, seatId: "ai:keeper" } });
      view.rerender(<RoomViewV2 {...props} room={room} world={world} />);
      expect(upgrade()).toBeNull();
    }
  });

  it("ignores a stale lobby selection and opens the exact mounted revision for KP preparation", async () => {
    const modulePackage = { ...openingModuleFixture(), moduleId: "module-pending-local" };
    await (await getRepository()).saveModule({ package: modulePackage, sourceText: "本地 KP 原文" });
    useAppStore.setState({ pendingRoomModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title } });
    const props = hostProps(true);
    const view = render(<RoomViewV2 {...props} />);
    expect(screen.queryByRole("status", { name: "已选模组待用于本桌" })).toBeNull();
    fireEvent.click(screen.getByLabelText("房间菜单"));
    fireEvent.click(screen.getByRole("button", { name: "本桌模组" }));
    const dialog = screen.getByRole("dialog", { name: "本桌模组" });
    await within(dialog).findByRole("option", { name: /第 1 版/ });
    expect((within(dialog).getByLabelText("本桌模组") as HTMLSelectElement).value).toBe("");
    expect(props.session.submitConfirmed).not.toHaveBeenCalled();
    expect(useAppStore.getState().pendingRoomModule?.moduleId).toBe(modulePackage.moduleId);
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭弹窗" }));
    const activeModule = { moduleId: modulePackage.moduleId, revision: 4, title: modulePackage.metadata.title };
    view.rerender(<RoomViewV2 {...props} world={{ ...props.world, activeModule }} />);
    fireEvent.click(screen.getByRole("button", { name: "查看备团资料" }));
    expect(useAppStore.getState().keeperPreparationTarget).toEqual(activeModule);
    expect(useAppStore.getState().activeView).toBe("modules");
  });
});

describe("RoomViewV2 all-AI gentle banner", () => {
  const pureAiMessage = "目前还没有真人担任 KP 或调查员。可以继续观察 AI 试团，也可以选一个角色加入。";
  const humanKeeperMessage = "目前调查员都由 AI 扮演。你可以按自己的节奏主持，也可以邀请朋友加入。";
  const aiInvestigator: TableSeatV2 = { tableSeatId: "table-ai-investigator", keeperSeatId: "seat-host", occupantSeatId: "seat-ai-investigator", occupantKind: "ai", gameRole: "investigator", name: "AI 调查员" };
  const aiKeeper: TableSeatV2 = { tableSeatId: "table-ai-keeper", keeperSeatId: "seat-host", occupantSeatId: "seat-ai-keeper", occupantKind: "ai", gameRole: "keeper", name: "AI KP" };
  const humanKeeper: TableSeatV2 = { tableSeatId: "table-human-keeper", keeperSeatId: "seat-host", occupantSeatId: "seat-host", occupantKind: "human", gameRole: "keeper", name: "真人 KP" };
  const humanInvestigator: TableSeatV2 = { tableSeatId: "table-human-investigator", keeperSeatId: "seat-host", occupantSeatId: "seat-player", occupantKind: "human", gameRole: "investigator", name: "真人调查员" };
  const humanUnassigned: TableSeatV2 = { ...humanInvestigator, gameRole: "unassigned" };

  function sharedTableProps(tableSeats: TableSeatV2[]) {
    const room = roomRecord("room-all-ai-banner", "host");
    const session = { isHost: true, canKeep: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" } } as unknown as RoomSessionV2;
    const world = { ...createRoomWorldStateV2(room.id), sharedTable: true, tableSeats: new Map(tableSeats.map(seat => [seat.tableSeatId, seat])) };
    return { room, session, world, views: [], seats: [], paths: {}, authenticationState: "authenticated", setConnectionError: vi.fn(), onLeave: vi.fn() } satisfies RoomViewV2Props;
  }

  it.each([
    { name: "AI keeper and investigators", seats: [aiKeeper, aiInvestigator], message: pureAiMessage },
    { name: "human keeper and AI investigators", seats: [humanKeeper, aiInvestigator], message: humanKeeperMessage },
    { name: "AI keeper with no investigator", seats: [aiKeeper], message: pureAiMessage },
    { name: "human with no chosen role", seats: [aiInvestigator, humanUnassigned], message: pureAiMessage },
  ])("shows a polite inline status for $name", ({ seats, message }) => {
    render(<RoomViewV2 {...sharedTableProps(seats)} />);

    const banner = screen.getByTestId("all-ai-gentle-banner");
    expect(banner.textContent).toBe(message);
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.getAttribute("aria-live")).toBe("polite");
    expect(screen.getByLabelText("桌上座位与分工").nextElementSibling).toBe(banner);
    expect(within(banner).queryByRole("button")).toBeNull();
  });

  it("updates immediately when a human keeper or investigator joins", () => {
    const props = sharedTableProps([aiKeeper, aiInvestigator]);
    const { rerender } = render(<RoomViewV2 {...props} />);
    expect(screen.getByTestId("all-ai-gentle-banner").textContent).toBe(pureAiMessage);
    const banner = screen.getByTestId("all-ai-gentle-banner");

    props.world.tableSeats.set(humanKeeper.tableSeatId, humanKeeper);
    rerender(<RoomViewV2 {...props} />);
    expect(screen.getByTestId("all-ai-gentle-banner").textContent).toBe(humanKeeperMessage);
    expect(screen.getByTestId("all-ai-gentle-banner")).toBe(banner);

    props.world.tableSeats.set(humanInvestigator.tableSeatId, humanInvestigator);
    rerender(<RoomViewV2 {...props} />);
    expect(screen.queryByTestId("all-ai-gentle-banner")).toBeNull();
    expect(screen.queryByText(/工具人队友/)).toBeNull();
    expect(screen.getByRole("region", { name: "开团整备桌" }).contains(screen.getByLabelText("桌上座位与分工"))).toBe(true);
    expect(screen.getByRole("navigation", { name: "现场视图" })).toBeTruthy();
  });

  it("removes the banner immediately when the last AI seat is cleared", () => {
    const props = sharedTableProps([humanKeeper, aiInvestigator]);
    const { rerender } = render(<RoomViewV2 {...props} />);
    expect(screen.getByTestId("all-ai-gentle-banner")).toBeTruthy();

    props.world.tableSeats.set(aiInvestigator.tableSeatId, { tableSeatId: aiInvestigator.tableSeatId, keeperSeatId: "seat-host", name: "空位", occupantKind: "empty", gameRole: "unassigned" });
    rerender(<RoomViewV2 {...props} />);
    expect(screen.queryByTestId("all-ai-gentle-banner")).toBeNull();
  });

  it("keeps a qualifying archived table free of live guidance", () => {
    render(<RoomViewV2 {...sharedTableProps([aiKeeper, aiInvestigator])} readOnly />);
    expect(screen.getByLabelText("桌上座位与分工")).toBeTruthy();
    expect(screen.queryByTestId("all-ai-gentle-banner")).toBeNull();
    expect(screen.queryByRole("region", { name: "开团整备桌" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "现场视图" })).toBeTruthy();
  });

  it.each([
    { name: "an empty table", seats: [] },
    { name: "a table with only humans", seats: [humanKeeper, humanUnassigned] },
    { name: "AI teammates led by a human investigator", seats: [aiKeeper, aiInvestigator, humanInvestigator] },
  ])("does not show guidance for $name", ({ seats }) => {
    render(<RoomViewV2 {...sharedTableProps(seats)} />);
    expect(screen.queryByTestId("all-ai-gentle-banner")).toBeNull();
    expect(screen.queryByText(/工具人队友/)).toBeNull();
    expect(screen.getByRole("region", { name: "开团整备桌" }).contains(screen.getByLabelText("桌上座位与分工"))).toBe(true);
    expect(screen.getByRole("navigation", { name: "现场视图" })).toBeTruthy();
  });
});

describe("RoomViewV2 board creation", () => {
  it("opens a directly editable keeper check dialog without leaving the current room tab", () => {
    const room = roomRecord("room-direct-check-context", "host");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" } } as unknown as RoomSessionV2;
    const character = roomInvestigator();
    const world = { ...createRoomWorldStateV2(room.id), latestCharacters: new Map([[character.id, character]]) };
    render(<RoomViewV2 room={room} session={session} world={world} views={[]} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()}/>);
    fireEvent.click(screen.getByRole("button", { name: "记录" }));
    fireEvent.click(screen.getByRole("button", { name: "打开 KP 导演台" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "导演台" })).getByRole("button", { name: "KP 直接发起检定" }));
    const form = screen.getByRole("dialog", { name: "KP 直接发起检定" });
    expect(within(form).getByLabelText("直接检定技能")).toBeTruthy();
    expect(within(form).getByLabelText("直接检定技能").closest("details")).toBeNull();
    expect(screen.getByRole("button", { name: "记录" }).getAttribute("aria-current")).toBe("page");
  });
  it.each([false, true])("opens an event consequence from its compact menu in the tool drawer (shared=%s)", async sharedTable => {
    const room = roomRecord(`room-event-context-${sharedTable}`, "host");
    const session = { isHost: true, canKeep: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" } } as unknown as RoomSessionV2;
    const base = createRoomWorldStateV2(room.id);
    const eventId = "00000000-0000-4000-8000-000000000211";
    const world = { ...base, sharedTable, tableStory: { ...base.tableStory, facts: new Map([[eventId, "门廊的灯熄灭了"]]) } };
    const views = [fullView({ roomId: room.id, eventId, sequence: 1, sender: session.localSeat, type: "chat.message", payload: { message: "门廊的灯熄灭了", format: "plain" } })];
    render(<RoomViewV2 room={room} session={session} world={world} views={views} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()}/>);
    expect((screen.getByRole("button", { name: "裁定后果" }).closest("details") as HTMLDetailsElement).open).toBe(false);
    fireEvent.click(screen.getByLabelText("消息操作"));
    fireEvent.click(screen.getByRole("button", { name: "裁定后果" }));
    const drawer = screen.getByRole("dialog", { name: "导演台" });
    const cause = within(drawer).getByLabelText("根据哪件事推进剧情？") as HTMLSelectElement;
    expect(within(drawer).getByText("更多主持工具").closest("details")?.open).toBe(true);
    expect(cause.value).toBe(eventId);
    await waitFor(() => expect(document.activeElement).toBe(cause));
    expect(screen.getAllByLabelText("根据哪件事推进剧情？")).toHaveLength(1);
  });
  it("lets the keeper handle player AI requests without leaving the live room", () => {
    const room = roomRecord("room-live-ai-approval", "host");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" } } as unknown as RoomSessionV2;
    const onApprove = vi.fn();
    const onReject = vi.fn();
    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()}
      hostCharacterRequests={[{ jobId: "job-car", requesterSeatId: "seat-player", requesterName: "小林", playerName: "小林", prompt: "我想演记者" }]} onApproveHostCharacterRequest={onApprove} onRejectHostCharacterRequest={onReject} />);
    const request = screen.getByLabelText("AI 车卡申请");
    fireEvent.click(within(request).getByRole("button", { name: "同意并开始生成" }));
    expect(onApprove).toHaveBeenCalledWith("job-car");
    fireEvent.click(within(request).getByRole("button", { name: "拒绝" }));
    expect(onReject).toHaveBeenCalledWith("job-car");
  });
  it("treats the mobile tools as a dismissible focus-managed dialog", async () => {
    const room = roomRecord("room-v2-mobile-tools", "player");
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    expect(screen.getByText("已进入调查")).toBeTruthy();
    const trigger = screen.getByRole("button", { name: "打开调查员工具" });
    trigger.focus();
    fireEvent.click(trigger);

    expect(screen.getByRole("dialog", { name: "我的工具" })).toBeTruthy();
    const close = screen.getByRole("button", { name: "关闭工具" });
    await waitFor(() => expect(document.activeElement).toBe(close));

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "我的工具" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("lets the tools sidebar be resized and reset by its drag separator", () => {
    const room = roomRecord("room-v2-resizable-tools", "player");
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;

    const props = { room, session, views: [], world: createRoomWorldStateV2(room.id), seats: [], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
    fireEvent.click(render(<RoomViewV2 {...props} />).getByRole("button", { name: "打开调查员工具" }));
    const drawer = screen.getByRole("dialog", { name: "我的工具" });
    const separator = within(drawer).getByRole("separator", { name: "调整工具栏宽度" });
    const grid = drawer.parentElement!;
    const width = () => grid.style.getPropertyValue("--room-tools-width");
    const capture = vi.fn();
    Object.defineProperty(separator, "setPointerCapture", { value: capture });
    const pointer = (type: string, clientX: number, pointerId = 7) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX });
      Object.defineProperty(event, "pointerId", { value: pointerId });
      fireEvent(separator, event);
    };

    const scroll = drawer.querySelector<HTMLElement>("[data-room-tools-scroll]")!;
    scroll.scrollTop = 280;
    expect(scroll.contains(separator)).toBe(false);
    expect(width()).toBe("360px");
    pointer("pointerdown", 600);
    expect(capture).toHaveBeenCalledWith(7);
    pointer("pointermove", 500);
    expect(width()).toBe("460px");
    pointer("pointermove", 100, 2);
    expect(width()).toBe("460px");
    pointer("pointermove", 100);
    expect(width()).toBe("760px");
    pointer("pointermove", 900);
    expect(width()).toBe("300px");
    pointer("pointerup", 900);
    expect(localStorage.getItem("coc-room:tools-width")).toBe("300");
    pointer("pointermove", 500);
    expect(width()).toBe("300px");

    fireEvent.doubleClick(separator);
    expect(width()).toBe("360px");
    expect(localStorage.getItem("coc-room:tools-width")).toBe("360");
  });

  it("turns a raw connection failure into a recoverable room message", () => {
    const setConnectionError = vi.fn();
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-readable-error", "player");

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" connectionError="relay websocket timeout" setConnectionError={setConnectionError} onLeave={vi.fn()} />);

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("无法连接房间信令服务器");
    expect(alert.textContent).not.toContain("没有发出");
    expect((screen.getByText("查看失败原因").closest("details") as HTMLDetailsElement).open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "关闭错误提示" }));
    expect(setConnectionError).toHaveBeenCalledWith(undefined);
  });

  it("keeps record export feedback separate from room connectivity and lets people retry", async () => {
    vi.mocked(downloadTextInBrowser).mockImplementationOnce(() => {
      throw new Error("browser download blocked");
    });
    const setConnectionError = vi.fn();
    const room = roomRecord("room-v2-export", "player");
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={setConnectionError} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("房间菜单"));
    fireEvent.click(screen.getByRole("button", { name: "导出网页记录" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("导出没有完成，记录仍安全保存在本机");
    expect((screen.getByText("查看失败原因").closest("details") as HTMLDetailsElement).open).toBe(false);
    expect(setConnectionError).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "重试导出" }));
    await waitFor(() => expect(downloadTextInBrowser).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("网页记录已开始下载。")).toBeTruthy();
  });

  it("filters and searches the readable record with a few table-friendly categories", () => {
    const room = roomRecord("room-v2-record-search", "player");
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "林默" },
    } as unknown as RoomSessionV2;
    const views = recordSearchViews(room.id);

    render(<RoomViewV2 room={room} session={session} views={views} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "记录" }));

    expect(screen.getByText("我听见门后有唱针声。")).toBeTruthy();
    expect(screen.getByText("侦查：检查唱片机")).toBeTruthy();
    expect(screen.getByText("染血票根")).toBeTruthy();
    expect(screen.getByText("显示 4 / 4 条记录")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "对话" }));
    expect(screen.getByText("我听见门后有唱针声。")).toBeTruthy();
    expect(screen.queryByText("染血票根")).toBeNull();
    expect(screen.getByText("显示 1 / 4 条记录")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "检定" }));
    expect(screen.getByText("侦查：检查唱片机")).toBeTruthy();
    expect(screen.queryByText("我听见门后有唱针声。")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "发现" }));
    expect(screen.getByText("染血票根")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "角色与状态" }));
    expect(screen.getByText(/更新角色卡/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索团务记录" }), { target: { value: "林默 侦查" } });
    expect(screen.getByText("侦查：检查唱片机")).toBeTruthy();
    expect(screen.queryByText("我听见门后有唱针声。")).toBeNull();
    expect(screen.getByText("显示 1 / 4 条记录")).toBeTruthy();

    fireEvent.change(screen.getByRole("textbox", { name: "搜索团务记录" }), { target: { value: "染血票根" } });
    expect(screen.getByText("染血票根")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect((screen.getByRole("textbox", { name: "搜索团务记录" }) as HTMLInputElement).value).toBe("");
    expect(screen.getByText("显示 4 / 4 条记录")).toBeTruthy();
  });

  it("exports every visible record even while the on-screen record is filtered", async () => {
    const room = roomRecord("room-v2-record-export-all", "player");
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "林默" },
    } as unknown as RoomSessionV2;
    const views = recordSearchViews(room.id).slice(0, 3);

    render(<RoomViewV2 room={room} session={session} views={views} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "记录" }));
    fireEvent.click(screen.getByRole("button", { name: "对话" }));
    expect(screen.queryByText("染血票根")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "导出 Markdown" }));

    await waitFor(() => expect(downloadTextInBrowser).toHaveBeenCalledOnce());
    const exported = String(vi.mocked(downloadTextInBrowser).mock.calls[0]?.[1]);
    expect(exported).toContain("我听见门后有唱针声");
    expect(exported).toContain("染血票根");
    expect(exported).toContain("侦查：检查唱片机");
  });

  it("lets the table write multi-line narration without accidentally sending it", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const room = roomRecord("room-v2-multiline-chat", "player");
    const session = {
      isHost: false,
      submitConfirmed: submit,
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    const composer = screen.getByRole("textbox", { name: "现场发言" });
    const send = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);

    fireEvent.change(composer, { target: { value: "我检查门锁。\n然后听门后的声音。" } });
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: true });
    expect(submit).not.toHaveBeenCalled();
    expect(send.disabled).toBe(false);

    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      type: "chat.message",
      payload: { message: "我检查门锁。\n然后听门后的声音。", format: "plain" },
    })));
  });

  it("does not claim a missing keeper module is ready and offers a repair path", async () => {
    useAppStore.setState({ activeView: "room" });
    const room = roomRecord("room-v2-missing-module", "host");
    const session = {
      isHost: true,
      submit: vi.fn(),
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeModule: { moduleId: "module-not-on-this-computer", revision: 27, title: "遗失的备团资料" },
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("本机暂时打不开对应的备团资料");
    expect(screen.queryByText(/已打开《遗失的备团资料》/)).toBeNull();
    expect(screen.getByRole("button", { name: "重新读取" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "去模组库处理" })).toBeTruthy();

    const situation = screen.getByLabelText("当前情境");
    const continueTemporarily = within(situation).getByRole("button", { name: "先用临时开场继续" });
    const prepare = within(situation).getByRole("button", { name: "去 KP 备团" });
    const presenter = screen.getByLabelText("即兴呈现当前情境");
    const drawer = locateDrawerTool(presenter);

    fireEvent.click(prepare);
    expect(useAppStore.getState().activeView).toBe("modules");
    useAppStore.setState({ activeView: "room" });
    fireEvent.click(continueTemporarily);

    await waitFor(() => expect(drawer.scrollTop).toBe(280));
    expect(screen.getByRole("dialog", { name: "导演台" })).toBeTruthy();
  });

  it("takes a keeper with a loaded module straight from the empty situation to the private scene workbench", async () => {
    const modulePackage = openingModuleFixture();
    await (await getRepository()).saveModule({ package: modulePackage, sourceText: "本地 KP 原文" });
    const room = roomRecord("room-v2-module-opening", "host");
    const session = {
      isHost: true,
      submit: vi.fn(),
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title },
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const situation = screen.getByLabelText("当前情境");
    const openingAction = await within(situation).findByRole("button", { name: "选择开场场景" });
    expect(within(situation).queryByRole("button", { name: "临时开场" })).toBeNull();
    expect(within(situation).queryByRole("button", { name: "去备团页补充场景" })).toBeNull();
    expect(within(situation).queryByText("这是 KP 才能看的场景摘要")).toBeNull();
    const workbench = screen.getByLabelText("沙盒导演台");
    expect(screen.queryByLabelText("即兴呈现当前情境")).toBeNull();
    const drawer = locateDrawerTool(workbench);

    fireEvent.click(openingAction);

    await waitFor(() => expect(drawer.scrollTop).toBe(280));
    expect(screen.getByRole("dialog", { name: "导演台" })).toBeTruthy();
    // The existing summary and the human-only original-reference card may both
    // show this text; the private workbench must still make it reachable.
    expect(within(workbench).getAllByText("这是 KP 才能看的场景摘要").length).toBeGreaterThan(0);
  });

  it.each([undefined, "雨水顺着剧院后门流下。"])("previews only public opening copy and never falls back to keeper summaries (%s)", async (publicCopy) => {
    const modulePackage = { ...openingModuleFixture(), moduleId: publicCopy ? "module-public-opening" : "module-private-opening-preview" };
    modulePackage.scenes[0]!.playerDescription = publicCopy;
    await (await getRepository()).saveModule({ package: modulePackage, sourceText: "本地 KP 原文" });
    const room = roomRecord("room-v2-quick-opening", "host");
    const submitConfirmed = vi.fn().mockResolvedValue(undefined);
    const session = {
      isHost: true,
      submit: vi.fn(),
      submitConfirmed,
      world: { entities: new Map() },
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title },
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "预览推荐开场 · 剧院后门" }));
    const preview = screen.getByRole("region", { name: "开场公开预览" });
    const workbench = screen.getByLabelText("沙盒导演台");
    expect(workbench.closest("[data-room-tools-scroll]")?.firstElementChild).toBe(workbench);
    expect(screen.queryByText("下一步做什么")).toBeNull();
    expect((within(preview).getByLabelText("开场公开正文") as HTMLTextAreaElement).value).toBe(publicCopy ?? "");
    expect(preview.textContent).not.toContain("这是 KP 才能看的场景摘要");
    expect(submitConfirmed).not.toHaveBeenCalled();
    if (!publicCopy) {
      expect((within(preview).getByRole("button", { name: "确认开场，向所有玩家呈现" }) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.change(within(preview).getByLabelText("开场公开正文"), { target: { value: "雨水顺着剧院后门流下。" } });
    }
    fireEvent.click(within(preview).getByRole("button", { name: "确认开场，向所有玩家呈现" }));
    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledTimes(2));
    expect(submitConfirmed.mock.calls[0]![0]).toMatchObject({
      type: "entity.upserted",
      payload: { entity: expect.objectContaining({ kind: "scene", name: "剧院后门", description: "雨水顺着剧院后门流下。" }) },
    });
    expect(submitConfirmed.mock.calls[1]![0]).toMatchObject({ type: "scene.focused" });
  });

  it("lets a keeper recover a loaded zero-scene module with a private manual opening", async () => {
    useAppStore.setState({ activeView: "room" });
    const modulePackage = zeroSceneModuleFixture();
    await (await getRepository()).saveModule({ package: modulePackage, sourceText: "只供 KP 阅读的模组原文" });
    const room = roomRecord("room-v2-zero-scene-opening", "host");
    const submitConfirmed = vi.fn().mockResolvedValue(undefined);
    const session = {
      isHost: true,
      submit: vi.fn(),
      submitConfirmed,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title },
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const situation = screen.getByLabelText("当前情境");
    const situationRecovery = await within(situation).findByLabelText("模组还没有场景");
    expect(within(situation).getByRole("heading", { name: "这个模组还没有可用场景" })).toBeTruthy();
    expect(within(situationRecovery).getByRole("button", { name: "临时开场" })).toBeTruthy();
    const repairModule = within(situationRecovery).getByRole("button", { name: "去备团页补充场景" });
    expect(repairModule).toBeTruthy();
    expect(within(situation).queryByRole("button", { name: "选择开场场景" })).toBeNull();
    expect(within(screen.getByLabelText("沙盒导演台")).getByLabelText("导演台抽屉")).toBeTruthy();
    expect(screen.queryByText("绝不能公开的模组概览")).toBeNull();
    expect(screen.queryByText("绝不能公开的主持人笔记")).toBeNull();

    const director = screen.getByLabelText("KP 导演台");
    const toolsRecovery = within(director).getByLabelText("模组还没有场景");
    expect(within(toolsRecovery).getByRole("button", { name: "临时开场" })).toBeTruthy();
    expect(within(toolsRecovery).getByRole("button", { name: "去备团页补充场景" })).toBeTruthy();

    const presenter = screen.getByLabelText("即兴呈现当前情境");
    const drawer = locateDrawerTool(presenter);
    fireEvent.click(within(situationRecovery).getByRole("button", { name: "临时开场" }));
    await waitFor(() => expect(drawer.scrollTop).toBe(280));

    fireEvent.change(screen.getByRole("textbox", { name: "当前情境名称" }), { target: { value: "雨夜的车站" } });
    fireEvent.change(screen.getByRole("textbox", { name: "当前情境公开描述" }), { target: { value: "末班车已经离开，站台只剩一盏忽明忽暗的灯。" } });
    fireEvent.click(screen.getByRole("button", { name: "把开场公开给所有玩家" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledTimes(2));
    const publishedEntity = submitConfirmed.mock.calls[0]?.[0]?.payload.entity;
    expect(submitConfirmed.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      type: "entity.upserted",
      audience: { kind: "room" },
      payload: { entity: expect.objectContaining({
        kind: "scene",
        name: "雨夜的车站",
        description: "末班车已经离开，站台只剩一盏忽明忽暗的灯。",
        data: { roomRole: "manual-current-scene" },
      }) },
    }));
    expect(submitConfirmed.mock.calls[1]?.[0]).toEqual({
      type: "scene.focused",
      audience: { kind: "room" },
      payload: { sceneEntityId: publishedEntity.entityId },
    });

    fireEvent.click(repairModule);
    expect(useAppStore.getState().activeView).toBe("modules");
  });

  it("gives a keeper without a module direct temporary-opening and preparation choices", async () => {
    useAppStore.setState({ activeView: "room" });
    const room = roomRecord("room-v2-manual-opening", "host");
    const session = {
      isHost: true,
      submit: vi.fn(),
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const situation = screen.getByLabelText("当前情境");
    const temporaryOpening = within(situation).getByRole("button", { name: "临时开场（不使用模组）" });
    const prepare = within(situation).getByRole("button", { name: "去 KP 备团" });
    const presenter = screen.getByLabelText("即兴呈现当前情境");
    const drawer = locateDrawerTool(presenter);

    fireEvent.click(prepare);
    expect(useAppStore.getState().activeView).toBe("modules");
    useAppStore.setState({ activeView: "room" });
    fireEvent.click(temporaryOpening);

    await waitFor(() => expect(drawer.scrollTop).toBe(280));
    expect(screen.getByRole("dialog", { name: "导演台" })).toBeTruthy();
  });

  it("shows a waiting state to players without mounting any keeper opening controls or private module content", () => {
    const room = roomRecord("room-v2-player-waits-opening", "player");
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeModule: { moduleId: "module-private-opening", revision: 1, title: "私密模组" },
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const situation = screen.getByLabelText("当前情境");
    expect(within(situation).getByRole("heading", { name: "等待 KP 呈现开场" })).toBeTruthy();
    expect(within(situation).getByRole("button", { name: "📖 本团背景" })).toBeTruthy();
    expect(within(situation).queryByRole("button", { name: "编辑 / 公开本团背景" })).toBeNull();
    expect(screen.queryByRole("button", { name: "选择开场场景" })).toBeNull();
    expect(screen.queryByRole("button", { name: "临时开场（不使用模组）" })).toBeNull();
    expect(screen.queryByLabelText("沙盒导演台")).toBeNull();
    expect(screen.queryByText("这是 KP 才能看的场景摘要")).toBeNull();
  });

  it("does not expose the temporary fallback while a host record is read only", () => {
    const room = roomRecord("room-v2-read-only-module-opening", "host");
    const session = {
      isHost: true,
      submit: vi.fn(),
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeModule: { moduleId: "module-missing-read-only", revision: 1, title: "本机缺失的模组" },
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" readOnly setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const situation = screen.getByLabelText("当前情境");
    expect(within(situation).getByRole("heading", { name: "记录中没有公开开场" })).toBeTruthy();
    expect(within(situation).getByRole("button", { name: "📖 本团背景" })).toBeTruthy();
    expect(within(situation).queryByRole("button", { name: "编辑 / 公开本团背景" })).toBeNull();
    expect(screen.queryByRole("button", { name: "先用临时开场继续" })).toBeNull();
    expect(screen.queryByLabelText("即兴呈现当前情境")).toBeNull();
  });

  it("puts the first player invitation in the live scene and keeps it there until copied", async () => {
    const issueSeatInvitation = vi.fn().mockResolvedValue({
      protocolVersion: 2,
      roomId: "room-v2-invite-copy",
      seatId: "seat-alice",
      role: "player",
      relayToken: "relay-token-12345678901234567890",
      seatSecret: "seat-secret-123456789012345678901234567890",
      credentialVersion: 1,
      hostSeatId: "seat-host",
      hostPeerId: "peer-host",
      relayUrl: "ws://127.0.0.1:8787/v1/rooms/room-v2-invite-copy/ws",
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const session = {
      isHost: true,
      submit: vi.fn(),
      issueSeatInvitation,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-invite-copy", "host");

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const situation = screen.getByLabelText("当前情境");
    const invitationCard = screen.getByLabelText("发送第一份玩家邀请");
    expect(situation.compareDocumentPosition(invitationCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText("玩家与邀请")).toBeNull();
    const generate = screen.getByRole("button", { name: "生成专属邀请" }) as HTMLButtonElement;
    expect(generate.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("第一位玩家称呼"), { target: { value: "Alice" } });
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);
    const copy = await screen.findByRole("button", { name: "复制邀请" });
    expect(screen.getByLabelText("发送第一份玩家邀请")).toBeTruthy();
    expect(screen.getByLabelText("第一份玩家邀请内容").textContent).toMatch(/^coc-room:v2:/);
    fireEvent.click(copy);

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^coc-room:v2:/)));
    await waitFor(() => expect(screen.queryByLabelText("发送第一份玩家邀请")).toBeNull());
    expect(screen.getByText("玩家与邀请")).toBeTruthy();
    expect(screen.getByRole("button", { name: "已复制，请单独发给对方。" })).toBeTruthy();
  });

  it("separates invited seats from who is online and lets the keeper rotate an offline invitation", async () => {
    const rotateSeatInvitation = vi.fn().mockResolvedValue({
      protocolVersion: 2,
      roomId: "room-v2-seat-roster",
      seatId: "seat-alice",
      role: "player",
      relayToken: "relay-token-12345678901234567890",
      seatSecret: "rotated-secret-123456789012345678901234567890",
      credentialVersion: 2,
      hostSeatId: "seat-host",
      hostPeerId: "peer-host",
      relayUrl: "ws://127.0.0.1:8787/v1/rooms/room-v2-seat-roster/ws",
    });
    const session = {
      isHost: true,
      submit: vi.fn(),
      rotateSeatInvitation,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP", peerId: "peer-host", extensions: {} },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-seat-roster", "host");
    const seats: SeatV2[] = [
      { seatId: "seat-host", role: "host", displayName: "KP", peerId: "peer-host", extensions: {} },
      { seatId: "seat-alice", role: "player", displayName: "尚未加入的 Alice", extensions: {} },
      { seatId: "seat-bob", role: "player", displayName: "已经在线的 Bob", peerId: "peer-bob", extensions: {} },
    ];

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={seats} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    expect(screen.getByText("1 位调查员在线")).toBeTruthy();
    fireEvent.click(screen.getByText("玩家与邀请"));
    expect(screen.getByText("已邀请 2 位调查员")).toBeTruthy();
    expect(screen.getAllByText("在线（连接方式确认中）")).toHaveLength(2);
    const playerStatus = screen.getByRole("heading", { name: "玩家状态" }).parentElement as HTMLElement;
    const aliceName = within(playerStatus).getByText("尚未加入的 Alice");
    const aliceRow = aliceName.parentElement as HTMLElement;
    expect(within(aliceRow).getByText("离线")).toBeTruthy();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(within(aliceRow).getByRole("button", { name: "为 尚未加入的 Alice 换新邀请" }));

    await waitFor(() => expect(rotateSeatInvitation).toHaveBeenCalledWith("seat-alice"));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("旧邀请会立即失效"));
    confirm.mockRestore();
  });

  it("lets the keeper create a map instead of hard-coding a scene", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const session = { isHost: true, submit, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" } } as unknown as RoomSessionV2;
    const room = {
      id: "room-v2-board",
      name: "Board room",
      localPeerId: "peer-host",
      hostPeerId: "peer-host",
      localRole: "host",
      localSeatId: "seat-host",
      protocolVersion: 2,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    } as RoomRecord;

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: /打开 KP 导演台/ }));
    fireEvent.click(screen.getByText("更多主持工具"));
    fireEvent.click(screen.getByText("地图与画布"));
    fireEvent.change(screen.getByLabelText("画面类型"), { target: { value: "map" } });
    fireEvent.click(screen.getByRole("button", { name: "创建可选画面" }));

    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[0]![0].payload.board).toMatchObject({ kind: "map", name: "新的调查地图" });
    expect(submit.mock.calls[1]![0]).toMatchObject({ type: "board.activated" });
  });

  it("lets the keeper create and activate a second, explicitly named map", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const session = { isHost: true, submit, submitConfirmed: submit, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, sendPreview: vi.fn() } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-second-board", "host");
    const base = createRoomWorldStateV2(room.id);
    const firstBoard = { schemaVersion: 1 as const, boardId: "board-first-scene", revision: 1, kind: "scene" as const, name: "剧院后台", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [], edges: [], extensions: {} };
    const world = { ...base, boards: new Map([[firstBoard.boardId, firstBoard]]), activeBoardId: firstBoard.boardId };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    expect(screen.queryByLabelText("新建现场画面")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开画面：剧院后台" }));
    fireEvent.click(screen.getByText("新建另一张画面"));
    fireEvent.change(screen.getByLabelText("新画面名称"), { target: { value: "  港区追逐路线  " } });
    fireEvent.change(screen.getByLabelText("画面类型"), { target: { value: "map" } });
    fireEvent.click(screen.getByRole("button", { name: "创建并切换" }));

    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    const created = submit.mock.calls[0]![0];
    expect(created).toMatchObject({
      type: "board.created",
      audience: { kind: "room" },
      payload: { board: { kind: "map", name: "港区追逐路线", archived: false } },
    });
    expect(created.payload.board.boardId).not.toBe(firstBoard.boardId);
    expect(submit.mock.calls[1]![0]).toMatchObject({
      type: "board.activated",
      audience: { kind: "room" },
      payload: { boardId: created.payload.board.boardId },
    });
    expect(submit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "board.updated" }));
  });

  it("lists boards and lets only the keeper archive through a revisioned event", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const session = { isHost: true, submit, submitConfirmed: submit, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, sendPreview: vi.fn() } as unknown as RoomSessionV2;
    const room = { id: "room-v2-board", name: "Board room", localPeerId: "peer-host", hostPeerId: "peer-host", localRole: "host", localSeatId: "seat-host", protocolVersion: 2, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" } as RoomRecord;
    const base = createRoomWorldStateV2(room.id);
    const board = { schemaVersion: 1 as const, boardId: "board-map", revision: 3, kind: "map" as const, name: "旧宅地图", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [], edges: [], extensions: {} };
    const world = { ...base, boards: new Map([[board.boardId, board]]), activeBoardId: board.boardId };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "展开画面：旧宅地图" }));
    fireEvent.click(screen.getByRole("button", { name: "归档画面 旧宅地图" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({ type: "board.updated", payload: { board: { boardId: "board-map", revision: 4, archived: true } } });
  });

  it("lets the keeper select and lock a board item from the human inspector", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const session = { isHost: true, submit, submitConfirmed: submit, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, sendPreview: vi.fn() } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-board-inspector", "host");
    const base = createRoomWorldStateV2(room.id);
    const item = { schemaVersion: 1 as const, itemId: "item-actor", reference: { kind: "text" as const, text: "沉默的演员" }, label: "沉默的演员", position: { x: 400, y: 300 }, size: { width: 180, height: 100 }, rotationDegrees: 0, scale: 1, zIndex: 1, locked: false, audience: { kind: "room" as const }, extensions: {} };
    const board = { schemaVersion: 1 as const, boardId: "board-stage", revision: 2, kind: "scene" as const, name: "剧院后台", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [item], edges: [], extensions: {} };
    const world = { ...base, boards: new Map([[board.boardId, board]]), activeBoardId: board.boardId };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "展开画面：剧院后台" }));
    fireEvent.click(screen.getByTestId("board-item-item-actor"));
    fireEvent.click(screen.getByRole("button", { name: "锁定项目" }));

    await waitFor(() => expect(submit).toHaveBeenCalledWith({
      type: "board.item.upserted",
      audience: { kind: "room" },
      payload: { boardId: board.boardId, boardRevision: 3, item: { ...item, locked: true } },
    }));
  });

  it("keeps scene and map composition in the keeper's hands", () => {
    const session = { isHost: false, submit: vi.fn(), localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" }, sendPreview: vi.fn() } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-player-map-composition", "player");
    const base = createRoomWorldStateV2(room.id);
    const clue = roomEntity("clue-map-secret", "clue", "潮湿火柴盒", "从剧院后门捡到。", {});
    const first = { schemaVersion: 1 as const, itemId: "map-item-a", reference: { kind: "text" as const, text: "门厅" }, label: "门厅", position: { x: 200, y: 200 }, rotationDegrees: 0, scale: 1, zIndex: 0, locked: false, audience: { kind: "room" as const }, extensions: {} };
    const second = { ...first, itemId: "map-item-b", reference: { kind: "text" as const, text: "后台" }, label: "后台", position: { x: 600, y: 300 }, zIndex: 1 };
    const board = { schemaVersion: 1 as const, boardId: "board-player-map-composition", revision: 1, kind: "map" as const, name: "剧院地图", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [first, second], edges: [], extensions: {} };
    const world = { ...base, entities: new Map([[clue.entityId, clue]]), boards: new Map([[board.boardId, board]]), activeBoardId: board.boardId };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "展开画面：剧院地图" }));

    expect(screen.queryByLabelText("新建现场画面")).toBeNull();
    expect(screen.queryByText("新建另一张画面")).toBeNull();
    expect(screen.queryByRole("button", { name: "放到当前画面" })).toBeNull();
    expect(screen.queryByRole("button", { name: "画关系线" })).toBeNull();
  });

  it("keeps an evidence-only room out of the live scene while leaving its board usable in the case file", async () => {
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: {} });
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn() });
    const submitConfirmed = vi.fn().mockResolvedValue("confirmed");
    const room = roomRecord("room-v2-player-evidence-composition", "player");
    const base = createRoomWorldStateV2(room.id);
    const clue = roomArtifact("clue-evidence-public", "clue", "潮湿火柴盒", { kind: "room" });
    const first = { schemaVersion: 1 as const, itemId: "evidence-item-a", reference: { kind: "text" as const, text: "旧剧院" }, label: "旧剧院", position: { x: 200, y: 200 }, rotationDegrees: 0, scale: 1, zIndex: 0, locked: false, audience: { kind: "room" as const }, extensions: {} };
    const second = { ...first, itemId: "evidence-item-b", reference: { kind: "text" as const, text: "失踪案" }, label: "失踪案", position: { x: 600, y: 300 }, zIndex: 1 };
    const board = { schemaVersion: 1 as const, boardId: "board-player-evidence-composition", revision: 1, kind: "evidence" as const, name: "共享推理板", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [first, second], edges: [], extensions: {} };
    const world = { ...base, artifacts: new Map([[clue.artifactId, clue]]), boards: new Map([[board.boardId, board]]), activeBoardId: board.boardId };
    const session = {
      isHost: false,
      submit: vi.fn(),
      submitConfirmed,
      world,
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
      sendPreview: vi.fn(),
    } as unknown as RoomSessionV2;

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    expect(screen.getByText("本场暂不使用画面")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "展开画面：共享推理板" })).toBeNull();
    expect(screen.queryByLabelText("协作画面：共享推理板")).toBeNull();
    expect(screen.queryByRole("button", { name: "上传背景图" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "调查案卷" }));
    expect(screen.getByLabelText("协作画面：共享推理板")).toBeTruthy();
    expect(screen.getByRole("button", { name: "画关系线" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "放到大家的推理板" }));
    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({
      type: "board.item.upserted",
      payload: expect.objectContaining({
        boardId: board.boardId,
        boardRevision: 2,
        item: expect.objectContaining({ reference: { kind: "artifact", artifactId: clue.artifactId } }),
      }),
    })));
  });

  it("does not fall back to an evidence board when no live board was explicitly activated", () => {
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: {} });
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn() });
    const room = roomRecord("room-v2-no-live-board-fallback", "host");
    const evidenceBoard = { schemaVersion: 1 as const, boardId: "board-case-file-only", revision: 1, kind: "evidence" as const, name: "案件关系板", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [], edges: [], extensions: {} };
    const location = roomEntity("location-lobby", "location", "剧院大厅", "铺着褪色红毯。", {});
    const world = {
      ...createRoomWorldStateV2(room.id),
      entities: new Map([[location.entityId, location]]),
      boards: new Map([[evidenceBoard.boardId, evidenceBoard]]),
      activeBoardId: undefined,
    };
    const session = { isHost: true, submit: vi.fn(), world, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" } } as unknown as RoomSessionV2;

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    expect(screen.getByText("本场暂不使用画面")).toBeTruthy();
    expect(screen.queryByLabelText("协作画面：案件关系板")).toBeNull();
    expect(screen.queryByRole("button", { name: "放到当前画面" })).toBeNull();
    expect(screen.queryByRole("button", { name: "上传背景图" })).toBeNull();
    const kindSelect = screen.getByLabelText("画面类型") as HTMLSelectElement;
    expect([...kindSelect.options].map(({ value }) => value)).toEqual(["scene", "map"]);

    fireEvent.click(screen.getByRole("button", { name: "调查案卷" }));
    expect(screen.getByLabelText("协作画面：案件关系板")).toBeTruthy();
  });

  it("keeps the collapsed board with the current situation, above the live record", () => {
    const session = { isHost: false, submit: vi.fn(), localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" } } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-optional-board", "player");
    const base = createRoomWorldStateV2(room.id);
    const scene = roomEntity("scene-current", "scene", "旧宅门厅", "雨水从破裂的彩窗渗进来。", {});
    const board = { schemaVersion: 1 as const, boardId: "board-map", revision: 1, kind: "map" as const, name: "旧宅地图", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [], edges: [], extensions: {} };
    const world = { ...base, entities: new Map([[scene.entityId, scene]]), activeSceneEntityId: scene.entityId, boards: new Map([[board.boardId, board]]), activeBoardId: board.boardId };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const situation = screen.getByLabelText("当前情境");
    const liveRecord = screen.getByRole("heading", { name: "房间聊天" }).closest("section") as HTMLElement;
    const optionalVisual = screen.getByLabelText("可选现场画面");
    const toggle = screen.getByRole("button", { name: "展开画面：旧宅地图" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("group", { name: "旧宅地图 画面内容" })).toBeNull();
    // 情境 → 画面 → 故事流：地图跟着当前情境走，最新对话不再被顶到屏幕外。
    expect(Boolean(situation.compareDocumentPosition(optionalVisual) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(optionalVisual.compareDocumentPosition(liveRecord) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    fireEvent.click(toggle);
    expect(screen.getByRole("group", { name: "旧宅地图 画面内容" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起画面：旧宅地图" }));
    expect(screen.queryByRole("group", { name: "旧宅地图 画面内容" })).toBeNull();
  });

  it("puts an actionable map prompt in the player flow when their token can move", () => {
    const session = { isHost: false, submit: vi.fn(), localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" }, sendPreview: vi.fn() } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-player-map-action", "player");
    const base = createRoomWorldStateV2(room.id);
    const actor = roomEntity("character-entity-player", "character", "林默", "调查记者", {
      ownerSeatId: "seat-player",
      characterId: "character-player",
    });
    const item = {
      schemaVersion: 1 as const,
      itemId: "item-player-token",
      reference: { kind: "entity" as const, entityId: actor.entityId },
      label: "林默",
      position: { x: 300, y: 240 },
      size: { width: 120, height: 120 },
      rotationDegrees: 0,
      scale: 1,
      zIndex: 1,
      locked: false,
      audience: { kind: "room" as const },
      extensions: {},
    };
    const board = { schemaVersion: 1 as const, boardId: "board-active-map", revision: 1, kind: "map" as const, name: "旧宅一层", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [item], edges: [], extensions: {} };
    const world = { ...base, entities: new Map([[actor.entityId, actor]]), boards: new Map([[board.boardId, board]]), activeBoardId: board.boardId };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const prompt = screen.getByLabelText("地图行动提示");
    expect(within(prompt).getByText(/移动表达你准备前往的位置/)).toBeTruthy();
    expect(screen.queryByRole("group", { name: "旧宅一层 画面内容" })).toBeNull();

    fireEvent.click(within(prompt).getByRole("button", { name: "打开地图：旧宅一层" }));

    const mapDialog = screen.getByRole("dialog", { name: "旧宅一层" });
    expect(within(mapDialog).getByRole("group", { name: "旧宅一层 画面内容" })).toBeTruthy();
    fireEvent.click(within(mapDialog).getByRole("button", { name: "关闭弹窗" }));
    expect(screen.queryByRole("dialog", { name: "旧宅一层" })).toBeNull();
    expect(within(prompt).getByRole("button", { name: "打开地图：旧宅一层" })).toBeTruthy();
  });

  it("surfaces module-scene entry movement in the keeper's main flow and tab badge", async () => {
    const baseModule = openingModuleFixture();
    const modulePackage: ModulePackageV1 = {
      ...baseModule,
      moduleId: "module-map-entry-banner",
      scenes: [
        { ...baseModule.scenes[0]!, id: "scene-foyer", name: "剧院门厅" },
        { ...baseModule.scenes[0]!, id: "scene-records", name: "后台唱片室", synopsis: "不可出现在移动提醒中的 KP 摘要" },
      ],
    };
    await (await getRepository()).saveModule({ package: modulePackage, sourceText: "本地 KP 原文" });
    const room = roomRecord("room-v2-keeper-map-entry", "host");
    const base = createRoomWorldStateV2(room.id);
    const foyer = roomEntity("entity-scene-foyer", "scene", "剧院门厅", "玩家已经看见的门厅。", {
      sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-foyer" },
    });
    const records = roomEntity("entity-scene-records", "scene", "后台唱片室", "", {
      sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-records" },
    });
    const actor = roomEntity("entity-character-map-entry", "character", "林默", "调查记者", {
      ownerSeatId: "seat-player",
      characterId: "character-player",
    });
    const sceneItem = { schemaVersion: 1 as const, itemId: "item-scene-records", reference: { kind: "entity" as const, entityId: records.entityId }, label: records.name, position: { x: 800, y: 450 }, size: { width: 420, height: 260 }, rotationDegrees: 0, scale: 1, zIndex: 1, locked: true, audience: { kind: "room" as const }, extensions: {} };
    const actorItem = { schemaVersion: 1 as const, itemId: "item-character-map-entry", reference: { kind: "entity" as const, entityId: actor.entityId }, label: actor.name, position: { x: 800, y: 450 }, size: { width: 120, height: 120 }, rotationDegrees: 0, scale: 1, zIndex: 2, locked: false, audience: { kind: "room" as const }, extensions: {} };
    const board = { schemaVersion: 1 as const, boardId: "board-map-entry", revision: 1, kind: "map" as const, name: "剧院平面图", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [sceneItem, actorItem], edges: [], extensions: {} };
    const world = {
      ...base,
      activeModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title },
      activeSceneEntityId: foyer.entityId,
      activeBoardId: board.boardId,
      entities: new Map([[foyer.entityId, foyer], [records.entityId, records], [actor.entityId, actor]]),
      boards: new Map([[board.boardId, board]]),
    };
    const session = { isHost: true, submit: vi.fn(), localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world } as unknown as RoomSessionV2;

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const notice = await screen.findByLabelText("地图移动等待 KP 回应");
    expect(notice.textContent).toContain("林默 → 后台唱片室");
    expect(notice.textContent).not.toContain("不可出现在移动提醒中的 KP 摘要");
    expect(screen.getByRole("button", { name: "现场" }).textContent).toContain("1");
    const workbench = screen.getByLabelText("沙盒导演台");
    const drawer = locateDrawerTool(workbench);

    fireEvent.click(within(notice).getByRole("button", { name: "准备呈现场景" }));

    await waitFor(() => expect(drawer.scrollTop).toBe(280));
    expect(screen.getByRole("dialog", { name: "导演台" })).toBeTruthy();
  });

  it("does not let a legacy character reference override an explicit different seat owner", () => {
    const session = { isHost: false, submit: vi.fn(), localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" }, sendPreview: vi.fn() } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-conflicting-token-owner", "player");
    const base = createRoomWorldStateV2(room.id);
    const character = roomInvestigator();
    const actor = roomEntity("character-entity-conflict", "character", character.name, "调查记者", {
      ownerSeatId: "seat-someone-else",
      characterId: character.id,
    });
    const item = { schemaVersion: 1 as const, itemId: "item-conflicting-token", reference: { kind: "entity" as const, entityId: actor.entityId }, label: character.name, position: { x: 300, y: 240 }, size: { width: 120, height: 120 }, rotationDegrees: 0, scale: 1, zIndex: 1, locked: false, audience: { kind: "room" as const }, extensions: {} };
    const board = { schemaVersion: 1 as const, boardId: "board-conflicting-token", revision: 1, kind: "map" as const, name: "旧宅一层", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [item], edges: [], extensions: {} };
    const world = { ...base, latestCharacters: new Map([[character.id, character]]), entities: new Map([[actor.entityId, actor]]), boards: new Map([[board.boardId, board]]), activeBoardId: board.boardId };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    expect(screen.queryByLabelText("地图行动提示")).toBeNull();
  });

  it("makes the board background a local-preview-first keeper action", () => {
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: {} });
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn() });
    const session = { isHost: true, submit: vi.fn(), localSeat: { seatId: "seat-host", role: "host", displayName: "KP" } } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-background-language", "host");
    const base = createRoomWorldStateV2(room.id);
    const board = { schemaVersion: 1 as const, boardId: "board-map", revision: 1, kind: "map" as const, name: "镇区地图", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [], edges: [], extensions: {} };
    const world = { ...base, boards: new Map([[board.boardId, board]]), activeBoardId: board.boardId };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "展开画面：镇区地图" }));
    expect(screen.getByRole("button", { name: "选择背景图" })).toBeTruthy();
    expect(screen.getByText(/点击“确认公开背景”前，玩家不会收到这张图/)).toBeTruthy();
  });

  it("shows a usable fallback instead of silently hiding a background transfer failure", async () => {
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: {} });
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn() });
    const session = { isHost: false, submit: vi.fn(), localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" } } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-background-failure", "player");
    const base = createRoomWorldStateV2(room.id);
    const asset = {
      schemaVersion: 1 as const,
      assetId: `sha256:${"a".repeat(64)}`,
      mediaType: "image/webp",
      byteLength: 1024,
      width: 1600,
      height: 900,
    };
    const background = { ...roomArtifact("artifact-map-background", "map-background", "旧宅地图背景", { kind: "room" as const }), asset };
    const board = { schemaVersion: 1 as const, boardId: "board-map-failed-background", revision: 1, kind: "map" as const, name: "旧宅地图", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, backgroundArtifactId: background.artifactId, archived: false, items: [], edges: [], extensions: {} };
    const world = { ...base, artifacts: new Map([[background.artifactId, background]]), boards: new Map([[board.boardId, board]]), activeBoardId: board.boardId };
    const resolveAsset = vi.fn().mockRejectedValue(new Error("transfer unavailable"));

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} resolveAsset={resolveAsset} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "展开画面：旧宅地图" }));

    await waitFor(() => expect(screen.getByLabelText("画面背景状态").textContent).toContain("背景未能载入"));
    expect(screen.getByTestId("board-fallback-background")).toBeTruthy();
    expect(screen.getByRole("group", { name: "旧宅地图 画面内容" })).toBeTruthy();
  });

  it("keeps an NPC stats result local until the keeper explicitly confirms it", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const session = { isHost: true, submit, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" } } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-npc-stats", "host");
    const world = createRoomWorldStateV2(room.id);
    const npc: RoomEntityV2 = {
      schemaVersion: 2,
      entityId: "npc:watchman",
      revision: 3,
      kind: "npc",
      name: "守夜人",
      description: "博物馆的年迈守卫。",
      artifactIds: [],
      audience: { kind: "room" },
      data: {},
      extensions: {},
    };
    (world.entities as Map<string, RoomEntityV2>).set(npc.entityId, npc);
    generateNpcStatsDraft.mockResolvedValue({
      npcId: npc.entityId,
      provider: "codex",
      model: "",
      character: {
        characteristics: { str: 45, con: 50, siz: 55, dex: 40, int: 65, pow: 50 },
        skills: { "Spot Hidden": 70 },
        hitPoints: 10,
        sanity: 50,
      },
    });

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("NPC 属性草稿目标"), { target: { value: npc.entityId } });
    fireEvent.change(screen.getByLabelText("NPC 属性补充要求"), { target: { value: "观察敏锐，不擅长战斗" } });
    fireEvent.click(screen.getByRole("button", { name: "生成属性草稿" }));

    expect(await screen.findByText(/只有你能看到 · 确认后才会更新「/)).toBeTruthy();
    expect(generateNpcStatsDraft).toHaveBeenCalledWith(expect.objectContaining({
      npcId: npc.entityId,
      name: npc.name,
      description: npc.description,
      guidance: "观察敏锐，不擅长战斗",
    }), expect.any(AbortSignal));
    expect(submit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "确认并更新人物" }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({
      type: "entity.upserted",
      payload: {
        entity: {
          entityId: npc.entityId,
          revision: 4,
          data: { character: { hitPoints: 10, sanity: 50 } },
        },
      },
    });
  });

  it("shows players only the clue entity type", () => {
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-player-entity", "player");

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const entityType = screen.getByLabelText("内容类型") as HTMLSelectElement;
    expect(entityType.value).toBe("clue");
    expect(within(entityType).queryByRole("option", { name: "地点" })).toBeNull();
    expect(within(entityType).queryByRole("option", { name: "人物" })).toBeNull();
    expect(within(entityType).getByRole("option", { name: "线索" })).toBeTruthy();
  });

  it("creates a manual clue as an artifact and opens it in the shared case file", async () => {
    const submitConfirmed = vi.fn().mockResolvedValue(undefined);
    const session = {
      isHost: false,
      submitConfirmed,
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-manual-clue", "player");
    const world = createRoomWorldStateV2(room.id);
    const props = { room, session, views: [] as RoomEventViewV2[], seats: [] as SeatV2[], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
    const view = render(<RoomViewV2 {...props} world={world} />);
    const supplement = screen.getByText("临时补充内容").closest("details") as HTMLDetailsElement;
    const form = within(supplement);

    fireEvent.change(form.getByLabelText("名称"), { target: { value: "沾血的戏票" } });
    fireEvent.change(form.getByLabelText("线索正文"), { target: { value: "背面写着午夜十二点与后台入口。" } });
    fireEvent.click(form.getByRole("button", { name: "公开到调查案卷" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledOnce());
    const proposal = submitConfirmed.mock.calls[0]![0];
    expect(proposal).toMatchObject({
      type: "artifact.upserted",
      audience: { kind: "room" },
      payload: {
        artifact: {
          schemaVersion: 2,
          revision: 1,
          kind: "clue",
          title: "沾血的戏票",
          description: "",
          body: "背面写着午夜十二点与后台入口。",
          attachments: [],
          locked: false,
          archived: false,
          audience: { kind: "room" },
        },
      },
    });
    expect(proposal.type).not.toBe("entity.upserted");

    const artifact = proposal.payload.artifact as RoomArtifactV2;
    view.rerender(<RoomViewV2 {...props} world={{ ...world, artifacts: new Map([[artifact.artifactId, artifact]]) }} />);
    const caseFile = screen.getByText(/这里的线索全桌可见/).closest('[aria-label="调查案卷"]') as HTMLElement;
    expect(within(caseFile).getByText("沾血的戏票")).toBeTruthy();
    expect(within(caseFile).getByText("背面写着午夜十二点与后台入口。")).toBeTruthy();
  });

  it("creates a manual location already presented in the current situation", async () => {
    const submitConfirmed = vi.fn().mockResolvedValue(undefined);
    const room = roomRecord("room-v2-manual-location", "host");
    const base = createRoomWorldStateV2(room.id);
    const scene = roomEntity("scene-current", "scene", "后台唱片室", "雨水拍打着剧院后门。", {});
    const world = {
      ...base,
      entities: new Map([[scene.entityId, scene]]),
      activeSceneEntityId: scene.entityId,
    };
    const session = {
      isHost: true,
      submitConfirmed,
      world,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const props = { room, session, views: [] as RoomEventViewV2[], seats: [] as SeatV2[], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
    const view = render(<RoomViewV2 {...props} world={world} />);
    const supplement = screen.getByText("临时补充内容").closest("details") as HTMLDetailsElement;
    const form = within(supplement);

    fireEvent.change(form.getByLabelText("内容类型"), { target: { value: "location" } });
    fireEvent.change(form.getByLabelText("名称"), { target: { value: "暗门后的楼梯" } });
    fireEvent.change(form.getByLabelText("玩家会看到的描述"), { target: { value: "狭窄台阶向地下延伸。" } });
    expect(form.getByLabelText(`创建后立即在当前情境“${scene.name}”登场`)).toHaveProperty("checked", true);
    fireEvent.click(form.getByRole("button", { name: "创建并在当前情境登场" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledOnce());
    const proposal = submitConfirmed.mock.calls[0]![0];
    expect(proposal).toMatchObject({
      type: "entity.upserted",
      audience: { kind: "room" },
      payload: {
        entity: {
          revision: 1,
          kind: "location",
          name: "暗门后的楼梯",
          description: "狭窄台阶向地下延伸。",
          data: { presentedInSceneEntityIds: [scene.entityId] },
        },
      },
    });

    const entity = proposal.payload.entity as RoomEntityV2;
    view.rerender(<RoomViewV2 {...props} world={{ ...world, entities: new Map([[scene.entityId, scene], [entity.entityId, entity]]) }} />);
    fireEvent.click(screen.getByRole("button", { name: "展开详情" }));
    expect(within(screen.getByLabelText("当前情境中的地点")).getByText("暗门后的楼梯")).toBeTruthy();
  });

  it("lets the keeper present an existing loose NPC in the current situation", async () => {
    const submitConfirmed = vi.fn().mockResolvedValue(undefined);
    const room = roomRecord("room-v2-present-loose-npc", "host");
    const base = createRoomWorldStateV2(room.id);
    const scene = roomEntity("scene-current", "scene", "后台唱片室", "雨水拍打着剧院后门。", {});
    const npc = roomEntity("npc-loose", "npc", "陌生售票员", "他一直避开众人的目光。", {});
    const world = {
      ...base,
      entities: new Map([[scene.entityId, scene], [npc.entityId, npc]]),
      activeSceneEntityId: scene.entityId,
    };
    const session = {
      isHost: true,
      submitConfirmed,
      world,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    const supplement = screen.getByText("临时补充内容").closest("details") as HTMLDetailsElement;
    fireEvent.click(within(supplement).getByRole("button", { name: "让它在当前情境登场" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledOnce());
    expect(submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({
      type: "entity.upserted",
      payload: {
        entity: expect.objectContaining({
          entityId: npc.entityId,
          revision: 2,
          data: { presentedInSceneEntityIds: [scene.entityId] },
        }),
      },
    }));
  });

  it("keeps the mobile scene full-height and opens tools as a dismissible drawer", () => {
    const session = {
      isHost: true,
      submit: vi.fn(),
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-mobile-tools", "host");

    render(<RoomViewV2 room={room} session={session} views={[]} world={createRoomWorldStateV2(room.id)} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const director = screen.getByLabelText("KP 导演台");
    expect(director.className).toContain("hidden");
    fireEvent.click(screen.getByRole("button", { name: "打开 KP 导演台" }));
    expect(director.className).toContain("fixed");
    fireEvent.click(screen.getByRole("button", { name: "关闭工具" }));
    expect(director.className).toContain("hidden");
  });

  it("keeps public locations and NPC appearances attached to the durable current situation", () => {
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-current-situation", "player");
    const base = createRoomWorldStateV2(room.id);
    const scene = roomEntity("scene-current", "scene", "后台唱片室", "雨水拍打着剧院后门。", {});
    const location = roomEntity("location-door", "location", "剧院后门", "锈蚀铁门上挂着一道崭新的锁。", { presentedInSceneEntityIds: [scene.entityId] });
    const npc = roomEntity("npc-actor", "npc", "沉默的演员", "浑身湿透、神情紧张。", { presentedInSceneEntityIds: [scene.entityId] });
    const world = {
      ...base,
      entities: new Map([[scene.entityId, scene], [location.entityId, location], [npc.entityId, npc]]),
      activeSceneEntityId: scene.entityId,
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const current = screen.getByLabelText("当前情境");
    const chatViewport = screen.getByLabelText("现场聊天记录");
    expect(chatViewport.contains(current)).toBe(false);
    expect(current.closest("details")).toBeNull();
    chatViewport.scrollTop = 700;
    fireEvent.scroll(chatViewport);
    expect(within(current).getByText("后台唱片室")).toBeTruthy();
    expect(within(current).getByText("地点 1 · 人物 1")).toBeTruthy();
    expect(within(current).getByText("雨水拍打着剧院后门。")).toBeTruthy();
    expect(screen.queryByLabelText("当前情境中的人物")).toBeNull();

    fireEvent.click(within(current).getByRole("button", { name: "展开详情" }));
    expect(within(screen.getByLabelText("当前情境中的地点")).getByText("剧院后门")).toBeTruthy();
    expect(within(screen.getByLabelText("当前情境中的人物")).getByText("沉默的演员")).toBeTruthy();
    fireEvent.click(within(current).getByRole("button", { name: "放大" }));
    expect(document.getElementById("room-scene-details")?.classList.contains("max-h-[65vh]")).toBe(true);
    fireEvent.click(within(current).getByRole("button", { name: "缩小" }));
    expect(document.getElementById("room-scene-details")?.classList.contains("max-h-[38vh]")).toBe(true);
    fireEvent.click(within(current).getByRole("button", { name: "收起" }));
    expect(within(current).getByRole("button", { name: "展开详情" }).getAttribute("aria-expanded")).toBe("false");
    expect(chatViewport.scrollTop).toBe(700);
  });

  it("hides chargen dice from live chat but keeps them in the record", () => {
    const room = roomRecord("room-v2-chargen-record", "player");
    const reasons = ["车卡 · 力量", "车卡：体质", "检查足迹"];
    const views = reasons.map((reason, index) => fullView({
      roomId: room.id, eventId: "roll-" + index, sequence: index + 1,
      sender: { seatId: "seat-player", role: "player", displayName: "调查员", extensions: {} },
      type: "dice.result",
      payload: { reason, result: { kind: "standard", expression: "1d6", count: 1, sides: 6, rolls: [4], modifier: 0, total: 4 } },
    }));
    render(<RoomViewV2 room={room} world={createRoomWorldStateV2(room.id)} views={views} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const chat = within(screen.getByLabelText("现场聊天记录"));
    expect(chat.getByText(/检查足迹/u)).toBeTruthy();
    expect(chat.queryByText(/车卡/u)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "记录" }));
    expect(screen.getByText(/车卡 · 力量/u)).toBeTruthy();
    expect(screen.getByText(/车卡：体质/u)).toBeTruthy();
    expect(screen.getByText(/检查足迹/u)).toBeTruthy();
  });

  it("lets the KP stage and publish module background without overwriting chargen rules, then exposes only the committed text to players", async () => {
    const modulePackage = openingModuleFixture();
    modulePackage.moduleId = "module-room-public-background";
    modulePackage.metadata.summary = "一封信请调查员前往剧院。";
    modulePackage.overview = "不应选择的剧透概览。";
    await (await getRepository()).saveModule({ package: modulePackage, sourceText: "本地 KP 原文" });
    const room = roomRecord("room-v2-public-background", "host");
    const world = {
      ...createRoomWorldStateV2(room.id),
      defaultVisibility: "secret" as const,
      activeModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title },
      characterBriefing: { text: "调查员彼此认识，这是本桌的共同约定。", recommendedSkills: ["侦查"], enforceLimits: true, characteristicMin: 15,
        allowAttributeRerolls: 0, allowFullSetRerolls: 0, allowAttributeSwap: false },
    };
    const submit = vi.fn().mockResolvedValue("command-background");
    const host = { isHost: true, submit, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" } } as unknown as RoomSessionV2;
    const props = { room, views: [], seats: [], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
    const keeperView = render(<RoomViewV2 {...props} session={host} world={world} />);
    fireEvent.click(screen.getByRole("button", { name: "📖 本团背景" }));
    const background = screen.getByRole("region", { name: "本团公开背景与说明" });
    expect(within(background).getByText(world.characterBriefing.text)).toBeTruthy();
    fireEvent.click(within(background).getByRole("button", { name: "编辑 / 公开本团背景" }));
    fireEvent.click(await within(background).findByRole("button", { name: "填入模组公开简介" }));
    const draft = within(background).getByRole("textbox", { name: "本团背景草稿" });
    expect(draft).toHaveProperty("value", modulePackage.metadata.summary);
    expect(submit).not.toHaveBeenCalled();
    const text = "雨夜里，一封信请调查员前往剧院。";
    fireEvent.change(draft, { target: { value: text } });
    fireEvent.click(within(background).getByRole("button", { name: "公开并置顶给全桌" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith({
      type: "room.settings.updated", audience: { kind: "room" },
      payload: { defaultVisibility: "secret", characterBriefing: {
        ...world.characterBriefing, text, moduleId: modulePackage.moduleId, moduleRevision: modulePackage.revision,
      } },
    }));
    await waitFor(() => expect(within(background).queryByRole("textbox", { name: "本团背景草稿" })).toBeNull());
    expect(within(background).queryByText(text)).toBeNull();
    keeperView.unmount();

    const event = fullView({
      ...submit.mock.calls[0]![0],
      roomId: room.id, eventId: "00000000-0000-4000-8000-000000000071", sequence: 1,
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
    });
    if (event.view !== "full") throw new Error("Expected the public settings event");
    const publishedWorld = reduceRoomWorldStateV2(world, event.event);
    const switchedWorld = reduceRoomWorldStateV2(publishedWorld, {
      ...event.event, eventId: "00000000-0000-4000-8000-000000000072", sequence: 2,
      type: "module.switched", payload: { moduleId: "another-module", revision: 1, title: "另一场调查" },
    });
    expect(switchedWorld.characterBriefing).toEqual(world.characterBriefing);
    const player = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" } } as unknown as RoomSessionV2;
    const playerView = render(<RoomViewV2 {...props} session={player} world={world} />);
    const toggle = screen.getByRole("button", { name: "📖 本团背景" });
    fireEvent.click(toggle);
    playerView.rerender(<RoomViewV2 {...props} session={player} world={reduceRoomWorldStateV2(world, event.event)} views={[event]} />);
    const published = within(screen.getByRole("region", { name: "本团公开背景与说明" }));
    expect(published.getByText(text)).toBeTruthy();
    expect(published.queryByText("不应选择的剧透概览。")).toBeNull();
    expect(published.queryByRole("button", { name: "编辑 / 公开本团背景" })).toBeNull();
    expect(screen.getByLabelText("现场聊天记录").contains(published.getByText(text))).toBe(false);
    fireEvent.click(toggle);
    expect(screen.queryByRole("region", { name: "本团公开背景与说明" })).toBeNull();
  });

  it("keeps a successful player check waiting through unrelated room events until its own KP outcome arrives", () => {
    const room = roomRecord("room-v2-player-waits-for-outcome", "player");
    const { world, request } = playerCheckWorldFixture(room.id, { authorization: "resolved-success" });
    const session = {
      isHost: false,
      submitConfirmed: vi.fn(),
      rollDice: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "林默" },
    } as unknown as RoomSessionV2;
    const rollView = fullView({
      roomId: room.id,
      eventId: "event-player-roll",
      sequence: 1,
      sender: { seatId: "seat-player", role: "player", displayName: "林默", extensions: {} },
      type: "dice.result",
      payload: {
        result: {
          kind: "percentile",
          expression: "1d100",
          rolls: [24],
          total: 24,
          check: { target: 60, requiredDifficulty: "regular", outcome: "hard", success: true },
        },
        reason: `侦查：${request.reason}`,
        checkRequestId: request.requestId,
      },
    });
    const props = { room, session, seats: [] as SeatV2[], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
    const view = render(<RoomViewV2 {...props} views={[rollView]} world={world} />);

    expect(screen.queryByLabelText("你想怎么做")).toBeNull();
    openCurrentAction();

    expect(screen.getByRole("heading", { name: "检定已完成，可以继续行动" })).toBeTruthy();
    expect(screen.getByLabelText("你想怎么做")).toBeTruthy();

    const narrationView = fullView({
      roomId: room.id,
      eventId: "event-keeper-outcome",
      sequence: 2,
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
      type: "chat.message",
      payload: { message: "你在夹层里找到一张被折起的曲目单。", format: "plain" },
    });
    view.rerender(<RoomViewV2 {...props} views={[rollView, narrationView]} world={world} />);

    expect(screen.getByRole("heading", { name: "检定已完成，可以继续行动" })).toBeTruthy();

    const sceneView = fullView({
      roomId: room.id,
      eventId: "event-keeper-scene-outcome",
      sequence: 2,
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
      type: "scene.focused",
      payload: { sceneEntityId: "scene-next" },
    });
    view.rerender(<RoomViewV2 {...props} views={[rollView, sceneView]} world={world} />);
    expect(screen.getByRole("heading", { name: "检定已完成，可以继续行动" })).toBeTruthy();

    const publicClue = roomArtifact("artifact-check-result", "clue", "夹层里的曲目单", { kind: "room" });
    const publicArtifactView = fullView({
      roomId: room.id,
      eventId: "event-keeper-artifact-outcome",
      sequence: 2,
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
      type: "artifact.upserted",
      payload: { artifact: publicClue },
    });
    view.rerender(<RoomViewV2 {...props} views={[rollView, publicArtifactView]} world={world} />);
    expect(screen.getByRole("heading", { name: "检定已完成，可以继续行动" })).toBeTruthy();

    const privateNote = roomArtifact("artifact-private-follow-up", "note", "我的私人推测", { kind: "seats", seatIds: ["seat-player"] });
    const privateArtifactView = fullView({
      roomId: room.id,
      eventId: "event-private-artifact-after-roll",
      sequence: 2,
      audience: { kind: "seats", seatIds: ["seat-player"] },
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
      type: "artifact.upserted",
      payload: { artifact: privateNote },
    });
    view.rerender(<RoomViewV2 {...props} views={[rollView, privateArtifactView]} world={world} />);
    expect(screen.getByRole("heading", { name: "检定已完成，可以继续行动" })).toBeTruthy();

    (world.checkOutcomes as Map<string, CheckOutcomeV2>).set(request.requestId, {
      requestId: request.requestId,
      text: "你在夹层里找到一张被折起的曲目单。",
      describedBySeatId: "seat-host",
      describedAt: "2026-01-01T00:00:03.000Z",
      audience: { kind: "room" },
    });
    const outcomeView = fullView({
      roomId: room.id,
      eventId: "event-explicit-check-outcome",
      sequence: 3,
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
      type: "check.outcome.described",
      payload: { requestId: request.requestId, text: "你在夹层里找到一张被折起的曲目单。" },
    });
    view.rerender(<RoomViewV2 {...props} views={[rollView, narrationView, outcomeView]} world={world} />);
    expect(screen.queryByRole("heading", { name: "检定已完成，可以继续行动" })).toBeNull();
    expect(screen.getByRole("heading", { name: "你想怎么做？" })).toBeTruthy();
  });

  it.each([
    { pushed: false, expectedHeading: "第一次检定失败了" },
    { pushed: true, expectedHeading: "检定已完成，可以继续行动" },
  ])("waits after a pushed failure=$pushed but keeps an ordinary failure actionable", ({ pushed, expectedHeading }) => {
    const room = roomRecord(`room-v2-player-failed-${pushed ? "push" : "ordinary"}`, "player");
    const { world, request } = playerCheckWorldFixture(room.id, { authorization: "resolved-failure", pushed });
    if (!pushed) {
      (world.checkOutcomes as Map<string, CheckOutcomeV2>).set(request.requestId, {
        requestId: request.requestId,
        text: "锁芯没有转动，门内却响了一声。",
        describedBySeatId: "seat-host",
        describedAt: "2026-01-01T00:00:02.000Z",
        audience: { kind: "room" },
      });
    }
    const session = {
      isHost: false,
      submitConfirmed: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "林默" },
    } as unknown as RoomSessionV2;
    const rollView = fullView({
      roomId: room.id,
      eventId: "event-player-roll",
      sequence: 1,
      sender: { seatId: "seat-player", role: "player", displayName: "林默", extensions: {} },
      type: "dice.result",
      payload: {
        result: { kind: "percentile", expression: "1d100", rolls: [81], total: 81, check: { target: 60, requiredDifficulty: "regular", outcome: "failure", success: false } },
        reason: `侦查：${request.reason}`,
        checkRequestId: request.requestId,
      },
    });

    render(<RoomViewV2 room={room} session={session} views={[rollView]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    openCurrentAction();

    expect(screen.getByRole("heading", { name: expectedHeading })).toBeTruthy();
    if (pushed) {
      expect(screen.getByLabelText("你想怎么做")).toBeTruthy();
    } else {
      expect(screen.getByRole("button", { name: "换一种做法申请强推" })).toBeTruthy();
    }
  });

  it("opens a newly authorized roll in context while preserving the case-file tab", () => {
    const room = roomRecord("room-v2-player-ready-handoff", "player");
    const pending = playerCheckWorldFixture(room.id, { authorization: "none" });
    const ready = playerCheckWorldFixture(room.id, { authorization: "ready" });
    const session = {
      isHost: false,
      submitConfirmed: vi.fn(),
      rollDice: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "林默" },
    } as unknown as RoomSessionV2;
    const props = { room, session, views: [] as RoomEventViewV2[], seats: [] as SeatV2[], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
    const view = render(<RoomViewV2 {...props} world={pending.world} />);

    fireEvent.click(screen.getByRole("button", { name: "调查案卷" }));
    fireEvent.click(screen.getByRole("button", { name: "打开调查员工具" }));
    expect(screen.getByRole("dialog", { name: "我的工具" })).toBeTruthy();

    view.rerender(<RoomViewV2 {...props} world={ready.world} />);
    const tools = screen.getByRole("dialog", { name: "我的工具" });
    const handoff = within(tools).getByRole("status", { name: "工具中的行动结果" });
    expect(within(handoff).getByText(/侦查 60/)).toBeTruthy();
    fireEvent.click(within(handoff).getByRole("button", { name: "回到现场掷骰" }));

    expect(screen.queryByRole("dialog", { name: "我的工具" })).toBeNull();
    expect(screen.getByRole("button", { name: "调查案卷" }).getAttribute("aria-current")).toBe("page");
    const action = screen.getByRole("dialog", { name: "当前行动" });
    expect(within(action).getByRole("heading", { name: "KP 已允许你掷骰" })).toBeTruthy();
    fireEvent.click(within(action).getByRole("button", { name: "关闭弹窗" }));
    expect(screen.queryByRole("dialog", { name: "当前行动" })).toBeNull();
    expect(screen.getByRole("button", { name: "调查案卷" }).getAttribute("aria-current")).toBe("page");
  });

  it("labels an authorized pushed roll as a consequence decision across room tabs", () => {
    const room = roomRecord("room-v2-player-push-handoff", "player");
    const { world } = playerCheckWorldFixture(room.id, { authorization: "ready", pushed: true });
    const session = {
      isHost: false,
      submitConfirmed: vi.fn(),
      rollDice: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "林默" },
    } as unknown as RoomSessionV2;

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "记录" }));

    const handoff = screen.getByRole("status", { name: "行动结果" });
    expect(within(handoff).getByText("KP 已说明强推代价")).toBeTruthy();
    fireEvent.click(within(handoff).getByRole("button", { name: "查看代价并决定" }));
    expect(screen.getByRole("button", { name: "记录" }).getAttribute("aria-current")).toBe("page");
    expect(within(screen.getByRole("dialog", { name: "当前行动" })).getByLabelText("决定是否进行强推")).toBeTruthy();
  });

  it.each([
    { outcome: "no-roll" as const, heading: "这项行动无需掷骰", note: "信件就摊在桌面上，你直接看见了落款。" },
    { outcome: "declined" as const, heading: "KP 判断这项做法当前不可行", note: "门从里面焊死了，需要换一种进入方式。" },
  ])("shows and acknowledges a $outcome keeper closure without leaving the current tab", ({ outcome, heading, note }) => {
    const room = roomRecord(`room-v2-player-closure-${outcome}`, "player");
    const fixture = playerCheckWorldFixture(room.id, { authorization: "none" });
    const closure = {
      requestId: fixture.request.requestId,
      outcome,
      note,
      closedBySeatId: "seat-host",
      closedByRole: "host" as const,
      closedAt: "2026-01-01T00:00:02.000Z",
    };
    const closedWorld = { ...fixture.world, checkClosures: new Map([[fixture.request.requestId, closure]]) };
    const session = {
      isHost: false,
      submitConfirmed: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "林默" },
    } as unknown as RoomSessionV2;
    const closureView = fullView({
      roomId: room.id,
      eventId: `event-closure-${outcome}`,
      sequence: 2,
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
      type: "check.closed",
      payload: { requestId: fixture.request.requestId, outcome, note },
    });
    const props = { room, session, seats: [] as SeatV2[], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
    const view = render(<RoomViewV2 {...props} views={[]} world={fixture.world} />);
    fireEvent.click(screen.getByRole("button", { name: "记录" }));

    view.rerender(<RoomViewV2 {...props} views={[closureView]} world={closedWorld} />);
    const handoff = screen.getByRole("status", { name: "行动结果" });
    expect(within(handoff).getByText(heading)).toBeTruthy();
    expect(within(handoff).getByText(note)).toBeTruthy();
    expect(screen.getByRole("button", { name: "现场" }).textContent).toContain("1");

    fireEvent.click(within(handoff).getByRole("button", { name: "知道了，继续" }));
    expect(screen.queryByRole("status", { name: "行动结果" })).toBeNull();
    expect(screen.getByRole("button", { name: "记录" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "现场" }).textContent).toBe("现场");
  });

  it.each([true, false])("keeps the keeper in the human loop after a check result (written %s)", written => {
    const room = roomRecord("room-v2-after-check", "host");
    const { world, request } = playerCheckWorldFixture(room.id, { authorization: "resolved-success" });
    const submitConfirmed = vi.fn().mockResolvedValue("confirmed");
    const session = {
      isHost: true,
      submitConfirmed,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const rollView = fullView({
      roomId: room.id,
      eventId: "event-roll",
      sequence: 1,
      sender: { seatId: "seat-player", role: "player", displayName: "林默", extensions: {} },
      type: "dice.result",
      payload: {
        result: {
          kind: "percentile",
          expression: "1d100",
          rolls: [31],
          total: 31,
          check: { target: 60, requiredDifficulty: "regular", outcome: "regular", success: true },
        },
        reason: "侦查：检查唱片机夹层",
        checkRequestId: request.requestId,
      },
    });
    const props = {
      room,
      session,
      world,
      seats: [],
      paths: {},
      authenticationState: "authenticated" as const,
      setConnectionError: vi.fn(),
      onLeave: vi.fn(),
    };

    const view = render(<RoomViewV2 {...props} views={[rollView]} />);
    expect(screen.queryByLabelText(/^检定叙述结果：/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "记录" }));
    expect(screen.getByText("有 1 次检定还没说明结果。若玩家想强推，请先交代失败的后果。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "说明检定结果" }));
    expect(screen.getByRole("heading", { name: /描述 .* 这次成功带来的变化/ })).toBeTruthy();
    const text = written ? "你在夹层里摸到一张被折起的曲目单。" : "（KP 已说明本次检定的结果。）";
    if (written) fireEvent.change(screen.getByLabelText(/^检定叙述结果：/), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: written ? "发送检定结果" : "结果已说明" }));
    expect(submitConfirmed).toHaveBeenCalledWith({
      type: "check.outcome.described",
      audience: { kind: "room" },
      payload: { requestId: request.requestId, text },
    });

    const outcomeView = fullView({
      roomId: room.id,
      eventId: "event-consequence",
      sequence: 2,
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
      type: "check.outcome.described",
      payload: { requestId: request.requestId, text },
    });
    (world.checkOutcomes as Map<string, CheckOutcomeV2>).set(request.requestId, {
      requestId: request.requestId,
      text,
      describedBySeatId: "seat-host",
      describedAt: "2026-01-01T00:00:02.000Z",
      audience: { kind: "room" },
    });
    view.rerender(<RoomViewV2 {...props} world={world} views={[rollView, outcomeView]} />);
    expect(screen.getByRole("heading", { name: "这次行动带来了线索吗？" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "这次没有线索，继续" }));
    expect(screen.queryByRole("heading", { name: "这次行动带来了线索吗？" })).toBeNull();
  });

  it("explains an ordinary failure but yields the stage when a push is pending", () => {
    const room = roomRecord("room-v2-after-failed-check", "host");
    const base = createRoomWorldStateV2(room.id);
    const session = {
      isHost: true,
      submit: vi.fn(),
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const originalRequest: CheckRequestV2 = {
      requestId: "check-door",
      characterId: "character-player",
      characterName: "林默",
      skillName: "锁匠",
      proposedTarget: 50,
      reason: "尝试打开地窖门锁",
      requesterSeatId: "seat-player",
      requestedAt: "2026-01-01T00:00:00.000Z",
      audience: { kind: "room" },
    };
    const authorization: CheckAuthorizationV2 = {
      requestId: originalRequest.requestId,
      skillName: originalRequest.skillName,
      target: 50,
      requiredDifficulty: "regular",
      bonusDice: 0,
      penaltyDice: 0,
      note: "可以检定",
      requesterSeatId: "seat-player",
      authorizedAt: "2026-01-01T00:00:01.000Z",
      resolvedByEventId: "event-failed-roll",
      resolvedSuccess: false,
    };
    const failedRoll = fullView({
      roomId: room.id,
      eventId: "event-failed-roll",
      sequence: 1,
      sender: { seatId: "seat-player", role: "player", displayName: "林默", extensions: {} },
      type: "dice.result",
      payload: {
        result: {
          kind: "percentile",
          expression: "1d100",
          rolls: [78],
          total: 78,
          check: { target: 50, requiredDifficulty: "regular", outcome: "failure", success: false },
        },
        reason: "锁匠：尝试打开地窖门锁",
        checkRequestId: originalRequest.requestId,
      },
    });
    const worldAfterFailure = {
      ...base,
      checkRequests: new Map([[originalRequest.requestId, originalRequest]]),
      checkAuthorizations: new Map([[authorization.requestId, authorization]]),
    };
    const props = { room, session, views: [failedRoll], seats: [], paths: {}, authenticationState: "authenticated" as const, setConnectionError: vi.fn(), onLeave: vi.fn() };
    const view = render(<RoomViewV2 {...props} world={worldAfterFailure} />);

    fireEvent.click(screen.getByRole("button", { name: "处理当前行动" }));

    expect(screen.getByRole("heading", { name: /说明 .* 这次失败目前如何表现/ })).toBeTruthy();
    expect(screen.getByText(/玩家想强推时，需要换一种做法/)).toBeTruthy();

    const pushedRequest: CheckRequestV2 = {
      ...originalRequest,
      requestId: "check-door-push",
      reason: "改用铁锹作杠杆，从门轴一侧撬开",
      pushOfRequestId: originalRequest.requestId,
      requestedAt: "2026-01-01T00:00:03.000Z",
    };
    const worldWithPendingPush = {
      ...worldAfterFailure,
      checkRequests: new Map([
        [originalRequest.requestId, originalRequest],
        [pushedRequest.requestId, pushedRequest],
      ]),
      checkOutcomes: new Map([[originalRequest.requestId, {
        requestId: originalRequest.requestId,
        text: "锁芯没有转动，门内却传来一声金属碰撞。",
        describedBySeatId: "seat-host",
        describedAt: "2026-01-01T00:00:02.000Z",
        audience: { kind: "room" as const },
      }]]),
    };
    view.rerender(<RoomViewV2 {...props} world={worldWithPendingPush} />);

    expect(screen.queryByRole("heading", { name: /说明 .* 这次失败目前如何表现/ })).toBeNull();
    expect(screen.getByLabelText("当前行动")).toBeTruthy();
  });

  it("shows each public clue once while keeping shared notes in the case-file workspace", () => {
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-case-file", "player");
    const base = createRoomWorldStateV2(room.id);
    const publicClue = roomArtifact("artifact-matchbox", "clue", "潮湿的火柴盒", { kind: "room" });
    const handout = roomArtifact("artifact-diary", "handout", "失踪者日记", { kind: "room" });
    const world = {
      ...base,
      artifacts: new Map([[publicClue.artifactId, publicClue], [handout.artifactId, handout]]),
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "调查案卷" }));

    expect(screen.getAllByText("潮湿的火柴盒")).toHaveLength(1);
    expect(screen.getByText("失踪者日记")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "手记与笔记" })).toBeTruthy();
  });

  it("keeps a new-clue handoff visible after later chat until the player opens the case file", async () => {
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-unread-clue", "player");
    const base = createRoomWorldStateV2(room.id);
    const clue = roomArtifact("artifact-wet-ticket", "clue", "被雨打湿的车票", { kind: "room" });
    const world = { ...base, artifacts: new Map([[clue.artifactId, clue]]) };
    const views = [
      fullView({
        roomId: room.id,
        eventId: "00000000-0000-4000-8000-000000000071",
        sequence: 1,
        sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
        type: "artifact.upserted",
        payload: { artifact: clue },
      }),
      fullView({
        roomId: room.id,
        eventId: "00000000-0000-4000-8000-000000000072",
        sequence: 2,
        sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
        type: "chat.message",
        payload: { message: "远处传来列车驶离站台的声音。", format: "plain" },
      }),
    ];

    const rendered = render(<RoomViewV2 room={room} session={session} views={views} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const handoff = screen.getByRole("button", { name: "查看 1 条新线索" });
    expect(handoff.textContent).toContain("查看新线索");
    expect(screen.getByText("远处传来列车驶离站台的声音。")).toBeTruthy();
    fireEvent.click(handoff);
    expect(screen.getByRole("heading", { name: "调查案卷" })).toBeTruthy();
    await waitFor(() => expect(sessionStorage.getItem(`coc-room:v2:seen-public-clue:${room.id}:seat-player`)).toBe("1"));

    fireEvent.click(screen.getByRole("button", { name: "现场" }));
    expect(screen.queryByRole("button", { name: "查看 1 条新线索" })).toBeNull();
    rendered.unmount();
    render(<RoomViewV2 room={room} session={session} views={views} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "查看 1 条新线索" })).toBeNull();
  });

  it("hands public notes and their attachments from the live story into the case file", async () => {
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-unread-handout", "player");
    const image = {
      schemaVersion: 1 as const,
      assetId: `sha256:${"b".repeat(64)}`,
      mediaType: "image/webp",
      byteLength: 1_024,
      width: 640,
      height: 480,
    };
    const handout = {
      ...roomArtifact("artifact-stage-letter", "handout", "剧院经理的信", { kind: "room" }),
      attachments: [image],
    };
    const world = {
      ...createRoomWorldStateV2(room.id),
      artifacts: new Map([[handout.artifactId, handout]]),
    };
    const views = [fullView({
      roomId: room.id,
      eventId: "00000000-0000-4000-8000-000000000073",
      sequence: 1,
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
      type: "artifact.upserted",
      payload: { artifact: handout },
    })];
    const resolveAsset = vi.fn().mockResolvedValue("blob:stage-letter");

    render(<RoomViewV2 room={room} session={session} views={views} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} resolveAsset={resolveAsset} onLeave={vi.fn()} />);

    const handoff = screen.getByRole("button", { name: "查看 1 项新资料" });
    expect(handoff.textContent).toContain("打开案卷查看正文与附件");
    expect(screen.getByText("剧院经理的信正文")).toBeTruthy();
    expect(await screen.findByRole("img", { name: "剧院经理的信，图片附件 1" })).toBeTruthy();
    expect(resolveAsset).toHaveBeenCalledWith(image);

    fireEvent.click(handoff);
    expect(screen.getByRole("heading", { name: "手记与笔记" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "剧院经理的信" })).toBeTruthy();
  });

  it("opens an evidence board inside the case file even while a map remains the active scene board", () => {
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-case-file-board", "player");
    const clue = roomArtifact("artifact-station-key", "clue", "刻着站名的钥匙", { kind: "room" });
    const activeMap: BoardV1 = {
      schemaVersion: 1,
      boardId: "board-active-map",
      revision: 1,
      kind: "map",
      name: "当前车站地图",
      description: "",
      audience: { kind: "room" },
      logicalSize: { width: 1600, height: 900 },
      archived: false,
      items: [],
      edges: [],
      extensions: {},
    };
    const evidenceBoard: BoardV1 = {
      ...activeMap,
      boardId: "board-public-evidence",
      kind: "evidence",
      name: "公开关系板",
      items: [{
        schemaVersion: 1,
        itemId: "item-station-key",
        reference: { kind: "artifact", artifactId: clue.artifactId },
        label: clue.title,
        position: { x: 320, y: 220 },
        size: { width: 310, height: 180 },
        rotationDegrees: 0,
        scale: 1,
        zIndex: 0,
        locked: false,
        audience: { kind: "room" },
        extensions: {},
      }],
    };
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeBoardId: activeMap.boardId,
      artifacts: new Map([[clue.artifactId, clue]]),
      boards: new Map([[activeMap.boardId, activeMap], [evidenceBoard.boardId, evidenceBoard]]),
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "调查案卷" }));

    expect(screen.getByLabelText("共享推理板")).toBeTruthy();
    expect(screen.getByLabelText("协作画面：公开关系板")).toBeTruthy();
    expect(screen.queryByLabelText("协作画面：当前车站地图")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /刻着站名的钥匙/ }));
    const detail = screen.getByLabelText("选中的公开资料");
    expect(detail.textContent).toContain("刻着站名的钥匙正文");
  });

  it("lets the keeper create a case-file board without replacing the live scene map", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const session = {
      isHost: true,
      submit,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-create-case-board", "host");
    const map: BoardV1 = {
      schemaVersion: 1,
      boardId: "board-live-map",
      revision: 1,
      kind: "map",
      name: "仍在使用的现场地图",
      description: "",
      audience: { kind: "room" },
      logicalSize: { width: 1600, height: 900 },
      archived: false,
      items: [],
      edges: [],
      extensions: {},
    };
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeBoardId: map.boardId,
      boards: new Map([[map.boardId, map]]),
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "调查案卷" }));
    fireEvent.click(screen.getByRole("button", { name: "新建推理板" }));

    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      type: "board.created",
      payload: { board: expect.objectContaining({ kind: "evidence", name: "共同推理板" }) },
    })));
    expect(submit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "board.activated" }));
  });

  it("shows which sound is ready and lets the keeper cancel a pending synchronized play", async () => {
    let releasePlayers!: () => void;
    const waitForAssetReady = vi.fn(() => new Promise<void>((resolve) => { releasePlayers = resolve; }));
    const submit = vi.fn().mockResolvedValue(undefined);
    const session = {
      isHost: true,
      submit,
      waitForAssetReady,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-audio-wait", "host");
    const asset = {
      schemaVersion: 1 as const,
      assetId: `sha256:${"a".repeat(64)}`,
      mediaType: "audio/ogg",
      byteLength: 2 * 1024 * 1024,
      durationMs: 90_000,
    };
    const ambience = { ...roomArtifact("audio-rain", "ambience-audio", "雨夜环境音", { kind: "room" }), attachments: [asset] };
    const world = { ...createRoomWorldStateV2(room.id), artifacts: new Map([[ambience.artifactId, ambience]]) };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByText("声音", { selector: "span" }));
    expect(screen.getByText("已准备：雨夜环境音")).toBeTruthy();
    expect(screen.getByText("1:30 · 2.0 MiB")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    await waitFor(() => expect(waitForAssetReady).toHaveBeenCalledOnce());
    expect(screen.getByText("正在等待在线玩家接收完成…")).toBeTruthy();
    expect((screen.getByRole("button", { name: "播放" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "取消这次播放" }));
    releasePlayers();

    await waitFor(() => expect(screen.queryByText("正在等待在线玩家接收完成…")).toBeNull());
    expect(submit).not.toHaveBeenCalledWith(expect.objectContaining({ type: "audio.cued" }));
  });

  it("chooses a legal image destination before spending generation quota", () => {
    const session = {
      isHost: true,
      submit: vi.fn(),
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-image-targets", "host");
    const base = createRoomWorldStateV2(room.id);
    const location = roomEntity("location-yard", "location", "旧宅庭院", "长满潮湿的蕨类。", {});
    const npc = roomEntity("npc-gardener", "npc", "园丁", "沉默寡言。", {});
    const character = roomEntity("character-lin", "character", "林默", "调查记者。", {});
    const mapBoard = { schemaVersion: 1 as const, boardId: "board-town-map", revision: 1, kind: "map" as const, name: "城镇方位图", description: "", audience: { kind: "room" as const }, logicalSize: { width: 1600, height: 900 }, archived: false, items: [], edges: [], extensions: {} };
    const sceneBoard = { ...mapBoard, boardId: "board-mood", kind: "scene" as const, name: "雨夜氛围" };
    const world = {
      ...base,
      entities: new Map([[location.entityId, location], [npc.entityId, npc], [character.entityId, character]]),
      boards: new Map<string, BoardV1>([[mapBoard.boardId, mapBoard], [sceneBoard.boardId, sceneBoard]]),
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByText("图片草稿", { selector: "span" }));
    const kind = screen.getByLabelText("图片类型") as HTMLSelectElement;
    const target = screen.getByLabelText("图片使用位置") as HTMLSelectElement;

    expect(within(kind).queryByRole("option", { name: "模组封面" })).toBeNull();
    expect(within(target).getByRole("option", { name: "地点“旧宅庭院”" })).toBeTruthy();
    expect(within(target).queryByRole("option", { name: /园丁/ })).toBeNull();
    fireEvent.change(kind, { target: { value: "npc" } });
    expect(within(target).getByRole("option", { name: "人物“园丁”" })).toBeTruthy();
    expect(within(target).queryByRole("option", { name: /旧宅庭院/ })).toBeNull();
    fireEvent.change(kind, { target: { value: "textlessMap" } });
    expect(within(target).getByRole("option", { name: "地图“城镇方位图”的背景" })).toBeTruthy();
    expect(within(target).queryByRole("option", { name: /雨夜氛围/ })).toBeNull();
  });

  it("offers local preview-first image binding only to the keeper for published entities", () => {
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: {} });
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn() });
    const room = roomRecord("room-v2-local-entity-images", "host");
    const base = createRoomWorldStateV2(room.id);
    const location = roomEntity("location-yard-local", "location", "旧宅庭院", "长满潮湿的蕨类。", {});
    const npc = roomEntity("npc-gardener-local", "npc", "园丁", "沉默寡言。", {});
    const character = roomEntity("character-lin-local", "character", "林默", "调查记者。", {});
    const world = {
      ...base,
      entities: new Map([[location.entityId, location], [npc.entityId, npc], [character.entityId, character]]),
    };
    const hostSession = {
      isHost: true,
      submit: vi.fn(),
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;

    const view = render(<RoomViewV2 room={room} session={hostSession} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    fireEvent.click(screen.getByText("地点与人物图片", { selector: "span" }));
    const target = screen.getByLabelText("这张图片用于哪里？") as HTMLSelectElement;
    expect(within(target).getByRole("option", { name: "地点“旧宅庭院”" })).toBeTruthy();
    expect(within(target).getByRole("option", { name: "人物“园丁”" })).toBeTruthy();
    expect(within(target).getByRole("option", { name: "调查员“林默”" })).toBeTruthy();
    fireEvent.change(target, { target: { value: npc.entityId } });
    expect(screen.getByRole("button", { name: "选择实体图片" })).toBeTruthy();
    expect(screen.getByText(/确认绑定并公开.*玩家不会收到这张图或它的资源描述/)).toBeTruthy();
    expect(hostSession.submit).not.toHaveBeenCalled();

    const playerSession = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    view.rerender(<RoomViewV2 room={roomRecord(room.id, "player")} session={playerSession} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);
    expect(screen.queryByText("地点与人物图片", { selector: "span" })).toBeNull();
  });

  it("lets the keeper speak as a scene NPC in the shared story stream", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const session = {
      isHost: true,
      submitConfirmed: submit,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-speak-as", "host");
    const scene = roomEntity("scene-foyer", "scene", "剧院门厅", "雨水淌过磨石地面。", {});
    const npc = roomEntity("npc-doorkeeper", "npc", "守门人", "脸色苍白的剧院守门人。", {
      presentedInSceneEntityIds: [scene.entityId],
    });
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeSceneEntityId: scene.entityId,
      entities: new Map([[scene.entityId, scene], [npc.entityId, npc]]),
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "展开详情" }));
    fireEvent.click(screen.getByRole("button", { name: "以守门人的身份发言" }));
    expect(screen.getByText(/正在以「守门人」的身份发言/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "这么晚了，剧院不接待客人。" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      type: "chat.message",
      payload: expect.objectContaining({
        message: "这么晚了，剧院不接待客人。",
        persona: { name: "守门人", entityId: "npc-doorkeeper" },
      }),
    })));

    // Dropping the mask sends the next line as the keeper again.
    fireEvent.click(screen.getByRole("button", { name: "回到自己的身份" }));
    fireEvent.change(screen.getByLabelText("现场发言"), { target: { value: "雨声盖过了你们的脚步。" } });
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    const second = submit.mock.calls[1]![0] as { payload: { persona?: unknown } };
    expect(second.payload.persona).toBeUndefined();
  });

  it("drafts an assistant reply the keeper can publish in the NPC's voice", async () => {
    draftSceneNpcReply.mockResolvedValue([{
      type: "result",
      result: { reply: { spokenText: "昨夜我一直守在温室。", stageDirection: "低头擦拭钥匙" } },
    }]);
    const submit = vi.fn().mockResolvedValue(undefined);
    const session = {
      isHost: true,
      submit,
      localSeat: { seatId: "seat-host", role: "host", displayName: "KP" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-npc-draft", "host");
    const scene = roomEntity("scene-foyer", "scene", "剧院门厅", "雨水淌过磨石地面。", {});
    const npc = roomEntity("npc-doorkeeper", "npc", "守门人", "脸色苍白的剧院守门人。", {
      presentedInSceneEntityIds: [scene.entityId],
    });
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeSceneEntityId: scene.entityId,
      entities: new Map([[scene.entityId, scene], [npc.entityId, npc]]),
    };

    render(<RoomViewV2 room={room} session={session} views={[]} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "展开详情" }));
    fireEvent.click(screen.getByRole("button", { name: "让助手代答：守门人" }));
    expect(await screen.findByText(/「守门人」的代答草稿 · 只有你能看到/)).toBeTruthy();
    expect(screen.getByText("昨夜我一直守在温室。")).toBeTruthy();
    expect(screen.getByText(/低头擦拭钥匙/)).toBeTruthy();
    expect(draftSceneNpcReply).toHaveBeenCalledWith("npc-reply", expect.objectContaining({
      provider: "codex",
      npcCard: expect.objectContaining({ id: "npc-doorkeeper" }),
    }), expect.anything());
    // Nothing reaches the table until the keeper says so.
    expect(submit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "让 TA 说出" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      type: "chat.message",
      payload: expect.objectContaining({
        message: "昨夜我一直守在温室。",
        persona: { name: "守门人", entityId: "npc-doorkeeper" },
      }),
    })));
    expect(screen.queryByText(/「守门人」的代答草稿/)).toBeNull();
  });

  it("shows an NPC-voiced line under the NPC's name and hides speak-as from players", () => {
    const session = {
      isHost: false,
      submit: vi.fn(),
      localSeat: { seatId: "seat-player", role: "player", displayName: "调查员" },
    } as unknown as RoomSessionV2;
    const room = roomRecord("room-v2-npc-line", "player");
    const scene = roomEntity("scene-foyer", "scene", "剧院门厅", "雨水淌过磨石地面。", {});
    const npc = roomEntity("npc-doorkeeper", "npc", "守门人", "脸色苍白的剧院守门人。", {
      presentedInSceneEntityIds: [scene.entityId],
    });
    const world = {
      ...createRoomWorldStateV2(room.id),
      activeSceneEntityId: scene.entityId,
      entities: new Map([[scene.entityId, scene], [npc.entityId, npc]]),
    };
    const views = [fullView({
      roomId: room.id,
      eventId: "00000000-0000-4000-8000-000000000201",
      sequence: 1,
      sender: { seatId: "seat-host", role: "host", displayName: "KP 本名" },
      type: "chat.message",
      payload: { message: "这么晚了，剧院不接待客人。", format: "plain", persona: { name: "守门人", entityId: "npc-doorkeeper" } },
    })];

    render(<RoomViewV2 room={room} session={session} views={views} world={world} seats={[]} paths={{}} authenticationState="authenticated" setConnectionError={vi.fn()} onLeave={vi.fn()} />);

    const line = screen.getByText("这么晚了，剧院不接待客人。").closest("article") as HTMLElement;
    expect(within(line).getByText("守门人")).toBeTruthy();
    expect(within(line).getByText("NPC")).toBeTruthy();
    expect(within(line).queryByText("KP 本名")).toBeNull();

    // Expanded details still offer no impersonation tools to players.
    fireEvent.click(screen.getByRole("button", { name: "展开详情" }));
    expect(screen.queryByRole("button", { name: "以守门人的身份发言" })).toBeNull();
    expect(screen.queryByRole("button", { name: "让助手代答：守门人" })).toBeNull();
  });
});

function playerCheckWorldFixture(
  roomId: string,
  options: { authorization: "none" | "ready" | "resolved-success" | "resolved-failure"; pushed?: boolean },
): { world: ReturnType<typeof createRoomWorldStateV2>; request: CheckRequestV2 } {
  const world = createRoomWorldStateV2(roomId);
  const character = roomInvestigator();
  const request: CheckRequestV2 = {
    requestId: options.pushed ? "check-player-push" : "check-player",
    characterId: character.id,
    characterName: character.name,
    skillName: "侦查",
    proposedTarget: 60,
    reason: options.pushed ? "拆下铰链销，从门背面拨锁" : "检查唱片机夹层",
    ...(options.pushed ? { pushOfRequestId: "check-player-original" } : {}),
    requesterSeatId: "seat-player",
    requestedAt: "2026-01-01T00:00:00.000Z",
    audience: { kind: "room" },
  };
  (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
  (world.checkRequests as Map<string, CheckRequestV2>).set(request.requestId, request);
  if (options.authorization !== "none") {
    const authorization: CheckAuthorizationV2 = {
      requestId: request.requestId,
      skillName: request.skillName,
      target: 60,
      requiredDifficulty: "regular",
      bonusDice: 0,
      penaltyDice: 0,
      note: options.pushed ? "KP 已说明强推再次失败的代价。" : "可以检定。",
      ...(options.pushed ? { failureConsequence: "撬棍会折断，巨响惊醒地下沉睡的东西。" } : {}),
      requesterSeatId: "seat-player",
      authorizedAt: "2026-01-01T00:00:01.000Z",
      ...(options.authorization === "resolved-success" || options.authorization === "resolved-failure"
        ? { resolvedByEventId: "event-player-roll", resolvedSuccess: options.authorization === "resolved-success" }
        : {}),
    };
    (world.checkAuthorizations as Map<string, CheckAuthorizationV2>).set(request.requestId, authorization);
  }
  return { world, request };
}

function roomInvestigator(): Coc7Character {
  return {
    schemaVersion: 1,
    id: "character-player",
    ownerPeerId: "seat-player",
    name: "林默",
    playerName: "玩家",
    occupation: "调查记者",
    age: 29,
    residence: "东京",
    birthplace: "横滨",
    characteristics: { str: 45, con: 55, siz: 50, dex: 60, app: 55, int: 70, pow: 60, edu: 65, luck: 50 },
    derived: { hitPoints: 10, maxHitPoints: 10, magicPoints: 12, maxMagicPoints: 12, sanity: 60, maxSanity: 99, movementRate: 8, build: 0, damageBonus: "0" },
    skills: [{ id: "skill-spot", name: "侦查", baseValue: 25, value: 60, checked: false }],
    inventory: [],
    status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false },
    background: { personalDescription: "", ideologyAndBeliefs: "", significantPeople: "", meaningfulLocations: "", treasuredPossessions: "", traits: "", injuriesAndScars: "", phobiasAndManias: "", arcaneTomesSpellsAndArtifacts: "", encountersWithStrangeEntities: "" },
    notes: "",
    updatedAt: "2026-01-01T00:00:00.000Z",
    extensions: {},
  };
}

function roomRecord(id: string, role: "host" | "player"): RoomRecord {
  return {
    id,
    name: "V2 room",
    localPeerId: `peer-${role}`,
    hostPeerId: "peer-host",
    localRole: role,
    localSeatId: `seat-${role}`,
    protocolVersion: 2,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  } as RoomRecord;
}

function roomEntity(entityId: string, kind: RoomEntityV2["kind"], name: string, description: string, data: Record<string, unknown>): RoomEntityV2 {
  return { schemaVersion: 2, entityId, revision: 1, kind, name, description, artifactIds: [], audience: { kind: "room" }, data, extensions: {} };
}

function roomArtifact(
  artifactId: string,
  kind: RoomArtifactV2["kind"],
  title: string,
  audience: RoomArtifactV2["audience"],
): RoomArtifactV2 {
  return {
    schemaVersion: 2,
    artifactId,
    revision: 1,
    kind,
    title,
    description: "",
    body: `${title}正文`,
    attachments: [],
    audience,
    locked: false,
    archived: false,
    extensions: {},
  };
}

function openingModuleFixture(): ModulePackageV1 {
  return {
    schemaVersion: 1,
    moduleId: "module-private-opening",
    revision: 1,
    metadata: {
      title: "雨夜终幕",
      authors: [],
      language: "zh-CN",
      summary: "",
      createdAt: "2026-08-30T00:00:00.000Z",
      updatedAt: "2026-08-30T00:00:00.000Z",
    },
    overview: "",
    sourceDocuments: [],
    chapters: [],
    scenes: [{
      id: "scene-private-opening",
      name: "剧院后门",
      description: "这是 KP 才能看的场景摘要",
      synopsis: "这是 KP 才能看的场景摘要",
      locationIds: [],
      npcIds: [],
      clueIds: [],
      handoutIds: [],
      suggestedCheckIds: [],
      keeperNotes: "不要提前说出门后的真相",
      sourceRefs: [],
    }],
    locations: [],
    npcs: [],
    clues: [],
    handouts: [],
    suggestedChecks: [],
    keeperNotes: [],
    relations: [],
    extensions: {},
  };
}

function zeroSceneModuleFixture(): ModulePackageV1 {
  return {
    ...openingModuleFixture(),
    moduleId: "module-zero-scene-opening",
    metadata: {
      ...openingModuleFixture().metadata,
      title: "尚未分场的雨夜终幕",
      summary: "绝不能公开的模组概览",
    },
    overview: "绝不能公开的模组概览",
    scenes: [],
    keeperNotes: [{
      id: "keeper-note-zero-scene",
      title: "绝不能公开的主持人笔记",
      content: "幕后真相只属于 KP。",
      relatedEntityIds: [],
      sourceRefs: [],
    }],
  };
}

function fullView(event: Record<string, unknown>): RoomEventViewV2 {
  return {
    view: "full",
    event: {
      protocolVersion: 2,
      occurredAt: "2026-01-01T00:00:00.000Z",
      audience: { kind: "room" },
      causedByCommandId: "00000000-0000-4000-8000-000000000099",
      ...event,
    },
  } as unknown as RoomEventViewV2;
}

function recordSearchViews(roomId: string): RoomEventViewV2[] {
  return [
    fullView({
      roomId,
      eventId: "00000000-0000-4000-8000-000000000001",
      sequence: 1,
      sender: { seatId: "seat-player", role: "player", displayName: "林默", extensions: {} },
      type: "chat.message",
      payload: { message: "我听见门后有唱针声。", format: "plain" },
    }),
    fullView({
      roomId,
      eventId: "00000000-0000-4000-8000-000000000002",
      sequence: 2,
      sender: { seatId: "seat-player", role: "player", displayName: "林默", extensions: {} },
      type: "dice.result",
      payload: {
        result: {
          kind: "percentile",
          expression: "1d100",
          bonusDice: 0,
          penaltyDice: 0,
          unitsDie: 1,
          tensDice: [3],
          candidates: [31],
          total: 31,
          check: { roll: 31, target: 60, requiredDifficulty: "regular", outcome: "regular", success: true, thresholds: { regular: 60, hard: 30, extreme: 12 } },
        },
        reason: "侦查：检查唱片机",
        checkRequestId: "check-record-search",
      },
    }),
    fullView({
      roomId,
      eventId: "00000000-0000-4000-8000-000000000003",
      sequence: 3,
      sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} },
      type: "artifact.upserted",
      payload: { artifact: roomArtifact("artifact-bloody-ticket", "clue", "染血票根", { kind: "room" }) },
    }),
    fullView({
      roomId,
      eventId: "00000000-0000-4000-8000-000000000004",
      sequence: 4,
      sender: { seatId: "seat-player", role: "player", displayName: "林默", extensions: {} },
      type: "character.updated",
      payload: { character: { name: "林默", playerName: "小林", occupation: "调查记者" } },
    }),
  ];
}
