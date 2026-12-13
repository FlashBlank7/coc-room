// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { applyActivityAction, createRoomWorldStateV2, roomEventV2Schema, type ActivityAction, type ModulePackageV1, type RoomEventProposalV2, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { miniHostSeat, miniPlayerSeat, miniInvestigator, miniModule } from "../../../test/scenarios/mini-investigation";
import { TableActivityCanvas, TableActivityCard, TableActivityLauncher } from "./TableActivities";
import { moduleLocationReferenceId } from "./TableActivities.helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([false, true])("keeps soft-pin drafts and reconnects upgraded published locations with changed parser ID=%s", async changedId => {
  const t = setup();
  const original = t.module.locations[0]!;
  const ui = render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  fireEvent.click(screen.getByRole("button", { name: "图书馆" }));
  await screen.findByLabelText("公开地点名称");
  fireEvent.change(screen.getByLabelText("公开地点名称"), { target: { value: "手写公开别名" } });
  fireEvent.change(screen.getByLabelText("公开地点描述"), { target: { value: "保留这份手写草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "仅存为 KP 暗置点" }));
  expect(t.host.submitConfirmed).not.toHaveBeenCalled();
  const nextId = changedId ? "reparsed-library" : original.id;
  const next = { ...t.module, revision: 2, locations: [{ ...original, id: nextId }, { ...original, id: "entry", name: "门厅" }],
    relations: [{ id: "route", fromEntityId: nextId, toEntityId: "entry", kind: "connected", description: "", sourceRefs: [] }] };
  t.setWorld({ ...t.world, tableActivities: { ...t.world.tableActivities, locations: {
    published: { locationId: "published", name: "先前公开的门厅", text: "旧修订公开文字", position: { x: 30, y: 30 },
      sourceModuleId: next.moduleId, sourceRevision: 1, sourceLocationId: await moduleLocationReferenceId(t.module, "entry") },
  } } });
  ui.rerender(<TableActivityCanvas session={t.host} world={t.world} modulePackage={next} />);
  fireEvent.click(screen.getByRole("button", { name: "🔒 暗置：手写公开别名" }));
  await screen.findByLabelText("公开地点名称");
  expect(screen.getByLabelText("公开地点名称")).toHaveValue("手写公开别名");
  expect(screen.getByLabelText("公开地点描述")).toHaveValue("保留这份手写草稿");
  expect(screen.getByRole("checkbox", { name: "先前公开的门厅" })).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "确认公开地点" }));
  await waitFor(() => expect(t.host.submitConfirmed).toHaveBeenCalledOnce());
  expect(t.host.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ payload: { action: expect.objectContaining({
    name: "手写公开别名", text: "保留这份手写草稿", sourceRevision: 2,
    sourceLocationId: await moduleLocationReferenceId(next, nextId), connectedLocationIds: ["published"],
  }) } }));
});

function setup() {
  let world: RoomWorldStateV2 = { ...createRoomWorldStateV2(), latestCharacters: new Map([[miniInvestigator.id, miniInvestigator]]), tableSeats: new Map([["chair", { tableSeatId: "chair", name: "第一席", keeperSeatId: miniHostSeat.seatId, occupantSeatId: miniPlayerSeat.seatId, characterId: miniInvestigator.id }]]) };
  const session = (host: boolean) => {
    const seat = host ? miniHostSeat : miniPlayerSeat;
    return { localSeat: seat, isHost: host, submitConfirmed: vi.fn(async (proposal: RoomEventProposalV2) => {
      if (proposal.type === "table.action") world = { ...world, tableActivities: applyActivityAction(world.tableActivities, proposal.payload.action as ActivityAction, { world, seatId: seat.seatId, role: seat.role, occurredAt: "2026-11-27T00:00:00.000Z" }) };
      return "accepted";
    }) } as unknown as RoomSessionV2;
  };
  const module: ModulePackageV1 = { ...structuredClone(miniModule), locations: [{ id: "loc", name: "图书馆", description: "KEEPER_SECRET_LOCATION_TRUTH", playerDescription: "窗边亮着一盏灯。", aliases: [], sourceRefs: [] }] };
  return { get world() { return world; }, setWorld(next: RoomWorldStateV2) { world = next; }, host: session(true), player: session(false), module };
}
function tableEvent(action: ActivityAction): RoomEventV2 {
  return roomEventV2Schema.parse({ protocolVersion: 2, roomId: "room-table-activity-test", eventId: crypto.randomUUID(), sequence: 1, sender: miniHostSeat, occurredAt: "2026-11-27T00:00:00.000Z", audience: { kind: "room" }, type: "table.action", payload: { action } });
}
function opening(kind: "activity.entry.open" | "activity.investigation.open", activityId: string): RoomEventV2 { return tableEvent(kind === "activity.entry.open" ? { kind, activityId, tableSeatIds: ["chair"] } : { kind, activityId, tableSeatIds: ["chair"], locationId: "loc" }); }

function sharedSetup() {
  const t = setup();
  t.setWorld({ ...t.world, sharedTable: true });
  Object.assign(t.host, { canKeep: true }); Object.assign(t.player, { canKeep: false });
  return t;
}

it.each([
  { split: false, override: undefined, expected: "all" },
  { split: true, override: undefined, expected: "present_only" },
  { split: true, override: "全桌", expected: "all" },
  { split: false, override: "仅在场者", expected: "present_only" },
])("matches reveal confirmation and actual recipients with split=$split override=$override", async ({ split, override, expected }) => {
  const t = setup();
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "loc", name: "图书馆", text: "", position: { x: 300, y: 300 } } } });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.investigation.open", activityId: "investigation", locationId: "loc", tableSeatIds: ["chair"] } } });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.investigation.start", activityId: "investigation", force: true } } });
  // 开始调查不会移动调查员；限定接收者必须依据已经入场的真实位置。
  t.setWorld({ ...t.world, tableActivities: { ...t.world.tableActivities,
    characterLocations: { ...t.world.tableActivities.characterLocations, [miniInvestigator.id]: "loc" },
  } });
  if (split) {
    const other = { ...miniInvestigator, id: "other-character", name: "夏", ownerPeerId: "other-player" };
    t.setWorld({ ...t.world,
      latestCharacters: new Map(t.world.latestCharacters).set(other.id, other),
      tableSeats: new Map(t.world.tableSeats).set("other-chair", { tableSeatId: "other-chair", keeperSeatId: miniHostSeat.seatId, occupantSeatId: "other-player", characterId: other.id, name: "另一席" }),
      tableActivities: { ...t.world.tableActivities, characterLocations: { ...t.world.tableActivities.characterLocations, [other.id]: "elsewhere" } },
    });
  }
  render(<TableActivityCard session={t.host} world={t.world} event={opening("activity.investigation.open", "investigation")} />);
  expect(screen.getByRole("radio", { name: split ? "仅在场者" : "全桌" })).toBeChecked();
  if (override) fireEvent.click(screen.getByRole("radio", { name: override }));
  fireEvent.change(screen.getByLabelText("调查员发现了什么？"), { target: { value: "书页中藏着一张纸条。" } });
  fireEvent.click(screen.getByRole("button", { name: expected === "all" ? "向全桌公开" : "仅告诉在场者" }));
  await waitFor(() => expect(t.host.submitConfirmed).toHaveBeenCalledTimes(4));
  expect(t.host.submitConfirmed).toHaveBeenLastCalledWith({ type: "table.action",
    audience: expected === "all" ? { kind: "room" } : { kind: "seats", seatIds: [miniPlayerSeat.seatId] },
    payload: { action: { kind: "activity.investigation.reveal", activityId: "investigation", text: "书页中藏着一张纸条。", clueIds: [], audience: expected } },
  });
});

it("labels unready investigation starts and KP date visibility accurately", async () => {
  const t = setup();
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "loc", name: "图书馆", text: "", position: { x: 300, y: 300 } } } });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.investigation.open", activityId: "investigation", locationId: "loc", tableSeatIds: ["chair"] } } });
  render(<><TableActivityLauncher session={t.host} world={t.world} /><TableActivityCard session={t.host} world={t.world} event={opening("activity.investigation.open", "investigation")} /></>);
  expect(screen.getByText("剧情日期（仅 KP）")).toBeInTheDocument();
  expect(screen.queryByText(/仅自己可见/u)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "不等所有人准备，开始调查" }));
  await waitFor(() => expect(t.world.tableActivities.investigations.investigation?.status).toBe("active"));
});

it("uses readable ordinals for separate canvas copies without exposing instance IDs", () => {
  const t = setup();
  t.setWorld({ ...t.world, tableActivities: { ...t.world.tableActivities, locations: {
    first: { locationId: "first", name: "图书馆", text: "", position: { x: 100, y: 100 } },
    second: { locationId: "second", name: "图书馆", text: "", position: { x: 300, y: 100 } },
  } } });
  render(<TableActivityCanvas session={t.host} world={t.world} />);
  expect(screen.getByRole("button", { name: "地点：图书馆①" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "地点：图书馆②" }));
  expect(screen.getByRole("region", { name: "当前选中的地点" })).toHaveTextContent("图书馆②");
  expect(screen.queryByText(/实例/u)).toBeNull();
});

it("sanitizes location public seeds and edited publication without using private labels", async () => {
  const t = setup();
  const raw = "find v2_location_007, ask v2_npc_001 <!-- coc-room-pdf-page -->";
  t.module.locations[0]!.name = "[VISIBLE_TEXT]公开门厅[/VISIBLE_TEXT]<!-- coc-room-pdf-page -->";
  t.module.locations[0]!.playerDescription = raw;
  render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  fireEvent.click(screen.getByRole("button", { name: "公开门厅" }));
  await screen.findByLabelText("公开地点名称");
  expect(screen.getByLabelText("公开地点名称")).toHaveValue("公开门厅");
  expect(screen.getByLabelText("公开地点描述")).toHaveValue("find 相关对象, ask 相关对象");
  fireEvent.change(screen.getByLabelText("公开地点名称"), { target: { value: raw } });
  fireEvent.change(screen.getByLabelText("公开地点描述"), { target: { value: raw } });
  expect(screen.getByLabelText("公开地点描述")).toHaveValue(raw);
  fireEvent.click(screen.getByRole("button", { name: "确认公开地点" }));
  await waitFor(() => expect(t.host.submitConfirmed).toHaveBeenCalledOnce());
  expect(t.host.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ payload: { action: expect.objectContaining({ name: "find 相关对象, ask 相关对象", text: "find 相关对象, ask 相关对象" }) } }));
  expect(t.module.locations[0]!.playerDescription).toBe(raw);
});

it("copies sanitized clue prose into reveal drafts and cleans the final manual edit", async () => {
  const t = setup();
  const raw = "find v2_location_007, ask v2_npc_001 <!-- coc-room-pdf-page -->";
  t.module.scenes[0]!.locationIds = ["loc"];
  t.module.clues[0]!.revealText = raw;
  t.module.clues.unshift({ ...t.module.clues[0]!, id: "far", name: "远处的信", revealText: "另一条发现" });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "loc", name: "图书馆", text: "", sourceLocationId: "loc", position: { x: 300, y: 300 } } } });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.investigation.open", activityId: "investigation", locationId: "loc", tableSeatIds: ["chair"] } } });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.investigation.start", activityId: "investigation", force: true } } });
  render(<TableActivityCard session={t.host} world={t.world} event={opening("activity.investigation.open", "investigation")} modulePackage={t.module} />);
  fireEvent.click(screen.getByText("模组线索草稿"));
  const add = screen.getAllByRole("button", { name: "加入调查结果" });
  expect(add).toHaveLength(2);
  expect(add[0]!.parentElement).toHaveTextContent("当前相关");
  fireEvent.click(add[1]!);
  expect(screen.getByLabelText("调查员发现了什么？")).toHaveValue("另一条发现");
  fireEvent.change(screen.getByLabelText("调查员发现了什么？"), { target: { value: "" } });
  fireEvent.click(add[0]!);
  expect(screen.getByLabelText("调查员发现了什么？")).toHaveValue("find 相关对象, ask 相关对象");
  fireEvent.change(screen.getByLabelText("调查员发现了什么？"), { target: { value: raw } });
  expect(screen.getByLabelText("调查员发现了什么？")).toHaveValue(raw);
  await waitFor(() => expect(screen.getByRole("button", { name: "向全桌公开" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "向全桌公开" }));
  await waitFor(() => expect(t.world.tableActivities.investigations.investigation?.revelation?.text).toBe("find 相关对象, ask 相关对象"));
  expect(t.module.clues[1]!.revealText).toBe(raw);
});

it("sanitizes reveal and start location labels without resolving private module names for players", async () => {
  const t = setup();
  t.module.locations[0]!.id = "v2_location_private_1234";
  t.module.locations[0]!.name = "KEEPER_SECRET_TRUE_NAME";
  const name = "[VISIBLE_TEXT]门口 v2_location_private_1234[/VISIBLE_TEXT]<!-- coc-room-pdf-page:2 -->";
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "loc", name, text: "", position: { x: 300, y: 300 } } } });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.investigation.open", activityId: "investigation", locationId: "loc", tableSeatIds: ["chair"] } } });
  const reveal = tableEvent({ kind: "activity.investigation.reveal", activityId: "investigation", text: "<!-- coc-room-pdf-vision:2 -->[VISIBLE_TEXT]门锁已开[/VISIBLE_TEXT]", clueIds: [] });
  const start = tableEvent({ kind: "activity.investigation.start", activityId: "investigation" });
  const view = render(<><TableActivityCard session={t.player} world={t.world} modulePackage={t.module} event={reveal} /><TableActivityCard session={t.player} world={t.world} modulePackage={t.module} event={start} /></>);
  expect(screen.getByText("门锁已开")).toBeTruthy();
  expect(view.container.textContent).toContain("门口");
  expect(view.container.textContent).not.toMatch(/v2_location|KEEPER_SECRET|VISIBLE_TEXT|coc-room-pdf/u);
  expect(t.world.tableActivities.locations.loc!.name).toBe(name);
});

it("opens an inline shared-table location palette and confirms a clicked central placement privately", async () => {
  const t = sharedSetup();
  render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  const toggle = screen.getByRole("button", { name: "地点素材" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("button", { name: "图书馆" })).toBeNull();
  fireEvent.click(toggle);
  const source = screen.getByRole("button", { name: "图书馆" });
  expect(source).toHaveAttribute("draggable", "true");
  source.focus(); expect(source).toHaveFocus();
  fireEvent.click(source);
  await screen.findByLabelText("公开地点名称");
  expect(t.host.submitConfirmed).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "确认公开地点" }));
  await waitFor(() => expect(t.host.submitConfirmed).toHaveBeenCalledOnce());
  expect(t.host.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ payload: { action: expect.objectContaining({ kind: "activity.location.publish", position: { x: 500, y: 250 } }) } }));
  fireEvent.click(toggle);
  expect(screen.queryByRole("button", { name: "图书馆" })).toBeNull();
});

it("keeps genuine source drag/drop available and publishes the dropped coordinates only after confirmation", async () => {
  const t = sharedSetup();
  render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  fireEvent.click(screen.getByRole("button", { name: "地点素材" }));
  const data = new Map<string, string>();
  const dataTransfer = { setData: (key: string, value: string) => data.set(key, value), getData: (key: string) => data.get(key) ?? "", effectAllowed: "none" };
  fireEvent.dragStart(screen.getByRole("button", { name: "图书馆" }), { dataTransfer });
  expect(screen.queryByLabelText("地点私密确认")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  const dropEvent = new MouseEvent("drop", { bubbles: true, clientX: 240, clientY: 180 });
  Object.defineProperty(dropEvent, "dataTransfer", { value: dataTransfer });
  fireEvent(screen.getByRole("img", { name: "无底图共享画布" }), dropEvent);
  await screen.findByLabelText("公开地点名称");
  expect(t.host.submitConfirmed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "确认公开地点" }));
  await waitFor(() => expect(t.host.submitConfirmed).toHaveBeenCalledOnce());
  expect(t.host.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ payload: { action: expect.objectContaining({ position: { x: 240, y: 180 } }) } }));
});

it("keeps shared-table sources private from players and locks source publication in read-only mode", () => {
  const t = sharedSetup();
  const ui = render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} disabled />);
  fireEvent.click(screen.getByRole("button", { name: "地点素材" }));
  expect(screen.getByRole("button", { name: "图书馆" })).toBeDisabled();
  ui.rerender(<TableActivityCanvas session={t.player} world={t.world} modulePackage={t.module} />);
  expect(screen.queryByRole("button", { name: "地点素材" })).toBeNull();
  expect(screen.queryByRole("button", { name: "图书馆" })).toBeNull();
  expect(screen.queryByText(/KEEPER_SECRET/)).toBeNull();
});

it("privately confirms module locations, creates distinct instances with the same parent and allows closing the canvas", async () => {
  const t = setup(); t.module.locations[0]!.id = "KEEPER_SECRET_SOURCE_ID";
  const ui = render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  fireEvent.click(screen.getByRole("button", { name: "图书馆" }));
  await screen.findByLabelText("公开地点描述");
  expect(t.host.submitConfirmed).not.toHaveBeenCalled();
  expect(screen.getByLabelText("公开地点描述")).toHaveValue("窗边亮着一盏灯。");
  expect(screen.getByText("KEEPER_SECRET_LOCATION_TRUTH")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("公开地点名称"), { target: { value: "门口的图书馆" } });
  fireEvent.click(screen.getByRole("button", { name: "确认公开地点" }));
  await waitFor(() => expect(Object.keys(t.world.tableActivities.locations)).toHaveLength(1));
  expect(JSON.stringify(vi.mocked(t.host.submitConfirmed).mock.calls)).not.toContain("KEEPER_SECRET");
  const originalId = Object.keys(t.world.tableActivities.locations)[0];
  expect(t.world.tableActivities.locations[originalId!]!.sourceLocationId).toMatch(/^module-location-[a-f0-9]{64}$/);
  ui.rerender(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  fireEvent.click(screen.getByRole("button", { name: "图书馆" }));
  await screen.findByLabelText("公开地点名称");
  expect(screen.getByLabelText("公开地点名称")).toHaveValue("图书馆");
  fireEvent.click(screen.getByRole("button", { name: "确认公开地点" }));
  await waitFor(() => expect(t.host.submitConfirmed).toHaveBeenCalledTimes(2));
  expect(Object.keys(t.world.tableActivities.locations)).toHaveLength(2);
  expect(new Set(Object.values(t.world.tableActivities.locations).map(location => location.sourceLocationId)).size).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "收起画布" }));
  expect(screen.queryByRole("img", { name: "无底图共享画布" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "展开画布" }));
  expect(screen.getByRole("img", { name: "无底图共享画布" })).toBeTruthy();
});

it("players control their own preparation and destination through the entry chat card", async () => {
  const t = setup();
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "loc", name: "公开图书馆", text: "", position: { x: 300, y: 300 } } } });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.entry.open", activityId: "entry", tableSeatIds: ["chair"] } } });
  const event = opening("activity.entry.open", "entry");
  const ui = render(<TableActivityCard session={t.player} world={t.world} event={event} />);
  expect(screen.queryByRole("button", { name: "正式入场" })).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "准备入场" }));
  await waitFor(() => expect(t.world.tableActivities.entries.entry?.ready.chair).toBe(true));
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.entry.selection.open", activityId: "entry" } } });
  ui.rerender(<TableActivityCard session={t.player} world={t.world} event={event} />);
  fireEvent.change(screen.getByLabelText("林默的入场地点"), { target: { value: "loc" } });
  fireEvent.click(screen.getByRole("button", { name: "确认地点" }));
  await waitFor(() => expect(t.world.tableActivities.entries.entry?.choices.chair).toBe("loc"));
  expect(t.world.tableActivities.characterLocations).toEqual({});
});

it("lets KP enter one selected shared location after confirmation and keeps current-instance entry disabled", async () => {
  const t = setup();
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "site-one", name: "地点A", text: "公开门厅", position: { x: 200, y: 200 } } } });
  const ui = render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  fireEvent.click(screen.getByRole("button", { name: "地点：地点A" }));
  fireEvent.click(screen.getByRole("button", { name: "进入调查：地点A" }));
  expect(t.host.submitConfirmed).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "确认进入：地点A" }));
  await waitFor(() => expect(t.host.submitConfirmed).toHaveBeenCalledTimes(2));
  expect(t.host.submitConfirmed).toHaveBeenLastCalledWith({ type: "scene.focused", audience: { kind: "room" }, payload: { sceneEntityId: "site-one", announcement: "地点A调查" } });
  t.setWorld({ ...t.world, activeSceneEntityId: "site-one" });
  ui.rerender(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  expect(screen.getByRole("status")).toHaveTextContent("当前调查场景");
  expect(screen.queryByRole("button", { name: "进入调查：地点A" })).toBeNull();
});

it("prefills an editable location name without player prose and never falls back to keeper description", async () => {
  const t = setup(); t.module.locations[0]!.playerDescription = undefined;
  render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  fireEvent.click(screen.getByRole("button", { name: "图书馆" }));
  await screen.findByLabelText("公开地点描述");
  expect(screen.getByLabelText("公开地点名称")).toHaveValue("图书馆");
  expect(screen.getByLabelText("公开地点描述")).toHaveValue("");
  expect(screen.getByRole("button", { name: "确认公开地点" })).toBeEnabled();
  fireEvent.change(screen.getByLabelText("公开地点名称"), { target: { value: "窗边阅览室" } });
  expect(screen.getByLabelText("公开地点名称")).toHaveValue("窗边阅览室");
  expect(t.host.submitConfirmed).not.toHaveBeenCalled();
});

it("reuses the confirmed public location profile instead of its keeper name and description", async () => {
  const t = setup();
  Object.assign(t.host, { getPublicEntityProfile: vi.fn(() => ({ name: "门口的旧楼", description: "公开确认过的门廊。" })) });
  render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} />);
  fireEvent.click(screen.getByRole("button", { name: "图书馆" }));
  await screen.findByLabelText("公开地点名称");
  expect(t.host.getPublicEntityProfile).toHaveBeenCalledWith("location", "loc");
  expect(screen.getByLabelText("公开地点名称")).toHaveValue("门口的旧楼");
  expect(screen.getByLabelText("公开地点描述")).toHaveValue("公开确认过的门廊。");
  fireEvent.click(screen.getByRole("button", { name: "确认公开地点" }));
  await waitFor(() => expect(t.host.submitConfirmed).toHaveBeenCalledOnce());
  expect(t.host.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ payload: { action: expect.objectContaining({ name: "门口的旧楼", text: "公开确认过的门廊。" }) } }));
});

it("read-only disables publishing and drawing, while players never receive the KP launcher or module sources", () => {
  const t = setup(); const ui = render(<TableActivityCanvas session={t.host} world={t.world} modulePackage={t.module} disabled />);
  expect(screen.getByRole("button", { name: "随手画" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "图书馆" })).toBeDisabled();
  ui.rerender(<><TableActivityLauncher session={t.player} world={t.world} modulePackage={t.module} /><TableActivityCanvas session={t.player} world={t.world} modulePackage={t.module} /></>);
  expect(screen.queryByLabelText("发起桌上活动")).toBeNull();
  expect(screen.queryByRole("button", { name: "图书馆" })).toBeNull();
  expect(screen.queryByText(/KEEPER_SECRET/)).toBeNull();
  expect(screen.queryByRole("button", { name: "清空笔迹" })).toBeNull();
});

it("shows source excerpts only in the KP reveal draft and publishes only edited prose", async () => {
  const t = setup(); t.module.scenes[0]!.locationIds = ["loc"];
  t.module.clues[0]!.sourceRefs = [{ sourceId: "module-source", start: 12, end: 33, excerpt: "KEEPER_SOURCE_EXCERPT" }];
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.location.publish", locationId: "loc", name: "图书馆", text: "", sourceLocationId: "loc", position: { x: 300, y: 300 } } } });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.investigation.open", activityId: "investigation", locationId: "loc", tableSeatIds: ["chair"] } } });
  await t.player.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.investigation.ready", activityId: "investigation", tableSeatId: "chair", ready: true } } });
  await t.host.submitConfirmed({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "activity.investigation.start", activityId: "investigation" } } });
  const event = opening("activity.investigation.open", "investigation");
  const ui = render(<TableActivityCard session={t.host} world={t.world} event={event} modulePackage={t.module} />);
  expect(screen.getByText("KEEPER_SOURCE_EXCERPT")).toBeTruthy();
  fireEvent.click(screen.getByText("模组线索草稿"));
  fireEvent.click(screen.getByRole("button", { name: "加入调查结果" }));
  fireEvent.change(screen.getByLabelText("调查员发现了什么？"), { target: { value: "经过编辑的公开调查结论。" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "向全桌公开" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "向全桌公开" }));
  await waitFor(() => expect(t.world.tableActivities.investigations.investigation?.status).toBe("revealed"));
  const last = vi.mocked(t.host.submitConfirmed).mock.calls.at(-1)?.[0];
  expect(JSON.stringify(last)).not.toContain("KEEPER_SOURCE_EXCERPT");
  expect(JSON.stringify(last)).not.toContain(t.module.clues[0]!.id);
  if (last?.type === "table.action" && last.payload.action.kind === "activity.investigation.reveal") expect(last.payload.action.clueIds[0]).toMatch(/^module-clue-[a-f0-9]{64}$/);
  const revealEvent = tableEvent({ kind: "activity.investigation.reveal", activityId: "investigation", text: "经过编辑的公开调查结论。", clueIds: [] });
  ui.rerender(<><TableActivityCard session={t.player} world={t.world} event={event} modulePackage={t.module} /><TableActivityCard session={t.player} world={t.world} event={revealEvent} modulePackage={t.module} /></>);
  expect(screen.getByText("经过编辑的公开调查结论。")).toBeTruthy();
  expect(screen.queryByText("KEEPER_SOURCE_EXCERPT")).toBeNull();
});
