// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, type GameRoleV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { miniHostSeat, miniPlayerSeat, miniModule } from "../../../test/scenarios/mini-investigation";
import { TableSeatingV2 } from "./TableSeatingV2";
import { sessionCanKeep } from "./table-authority-ui";
import { getRepository } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";

afterEach(() => { cleanup(); vi.restoreAllMocks(); useAppStore.setState({ pendingRoomModule: undefined }); });
function setup(creator: boolean, gameRole: GameRoleV2) {
  const world = { ...createRoomWorldStateV2("shared-ui"), sharedTable: true, members: new Map(), tableSeats: new Map() };
  const localSeat = creator ? miniHostSeat : miniPlayerSeat;
  world.members.set(localSeat.seatId, { seatId: localSeat.seatId, displayName: localSeat.displayName, gameRole });
  world.tableSeats.set("mine", { tableSeatId: "mine", name: "我的座位", keeperSeatId: miniHostSeat.seatId, occupantSeatId: localSeat.seatId, occupantKind: "human", gameRole });
  world.tableSeats.set("empty", { tableSeatId: "empty", name: "空位", keeperSeatId: miniHostSeat.seatId, occupantKind: "empty", gameRole: "unassigned" });
  const session = { isHost: creator, gameRole, canKeep: gameRole === "keeper", world, localSeat, selectGameRole: vi.fn().mockResolvedValue(undefined), createEmptyTableSeat: vi.fn().mockResolvedValue(undefined), assignAiSeat: vi.fn().mockResolvedValue(undefined), submitConfirmed: vi.fn().mockResolvedValue("ok") } as unknown as RoomSessionV2;
  return { session, world };
}
it("gives an unassigned creator visible human role choices without KP gameplay permission", async () => {
  const { session, world } = setup(true, "unassigned");
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat]} />);
  expect(screen.getByText("你已经入座，选择本团分工")).toBeTruthy();
  expect(sessionCanKeep(session)).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "我来当调查员" }));
  await waitFor(() => expect(session.selectGameRole).toHaveBeenCalledWith("investigator"));
  expect(screen.queryByRole("button", { name: "坐在这里" })).toBeNull();
});
it("lets the creator playing investigator add and assign AI seats", async () => {
  const { session, world } = setup(true, "investigator");
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat]} />);
  fireEvent.click(screen.getByRole("button", { name: "管理座位" }));
  fireEvent.click(screen.getByRole("button", { name: "添加座位" }));
  await waitFor(() => expect(session.createEmptyTableSeat).toHaveBeenCalledWith("座位 3"));
  await waitFor(() => expect((screen.getByRole("button", { name: "设为 AI KP" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "设为 AI KP" }));
  await waitFor(() => expect(session.assignAiSeat).toHaveBeenCalledWith("empty", "keeper", "AI KP"));
});
it("lets a remote KP manage AI but does not let them edit another human card", async () => {
  const { session, world } = setup(false, "keeper");
  world.tableSeats.set("friend", { tableSeatId: "friend", name: "朋友座位", keeperSeatId: miniHostSeat.seatId, occupantSeatId: miniHostSeat.seatId, occupantKind: "human", gameRole: "investigator" });
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat, miniPlayerSeat]} />);
  fireEvent.click(screen.getByRole("button", { name: "管理座位" }));
  expect(screen.getByRole("button", { name: "添加座位" })).toBeTruthy();
  expect(within(screen.getByRole("article", { name: "朋友座位" })).queryByRole("button", { name: "详细车卡" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "设为 AI 调查员" }));
  await waitFor(() => expect(session.assignAiSeat).toHaveBeenCalledWith("empty", "investigator", "AI 调查员"));
});
it("shows an AI investigator's real card editor and allows explicit AI removal", async () => {
  const { session, world } = setup(true, "investigator");
  world.tableSeats.set("ai", { tableSeatId: "ai", name: "AI 同伴", keeperSeatId: miniHostSeat.seatId, occupantSeatId: "ai-person", occupantKind: "ai", gameRole: "investigator" });
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat]} />);
  fireEvent.click(screen.getByRole("button", { name: "管理座位" }));
  const ai = screen.getByRole("article", { name: "AI 同伴" });
  fireEvent.click(within(ai).getByRole("button", { name: "详细车卡" }));
  expect(useAppStore.getState().characterTableTarget).toEqual({ roomId: "shared-ui", tableSeatId: "ai" });
  expect(within(ai).getAllByRole("button", { name: "移除 AI" })).toHaveLength(1);
  fireEvent.click(within(ai).getByRole("button", { name: "移除 AI" }));
  await waitFor(() => expect(session.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "table.seat.released", payload: { tableSeatId: "ai" } })));
});

it("retains the pending saved module for an investigator creator without rendering its private material", async () => {
  const { session, world } = setup(true, "investigator");
  const modulePackage = { ...miniModule, moduleId: "shared-ui-pending", keeperNotes: [{ id: "private-note", title: "PRIVATE_KEEPER_TRUTH", content: "PRIVATE_KEEPER_TRUTH", relatedEntityIds: [], sourceRefs: [] }] };
  await (await getRepository()).saveModule({ package: modulePackage, sourceText: "PRIVATE_SOURCE" });
  useAppStore.setState({ pendingRoomModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title } });
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat]} />);
  fireEvent.click(screen.getByRole("button", { name: "管理座位" }));
  await waitFor(() => expect((screen.getByLabelText("本桌模组") as HTMLSelectElement).value).toBe(`${modulePackage.moduleId}:${modulePackage.revision}`));
  expect(screen.queryByText("PRIVATE_KEEPER_TRUTH")).toBeNull();
  expect(screen.queryByText("PRIVATE_SOURCE")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "用于本桌" }));
  await waitFor(() => expect(session.submitConfirmed).toHaveBeenCalledWith({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title } }));
  expect(useAppStore.getState().pendingRoomModule).toBeUndefined();
});

it("keeps seat setup open after choosing a role and collapses it in one click without losing the panel", () => {
  const { session, world } = setup(true, "unassigned");
  const view = render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat]} />);
  const assigned = { ...session, gameRole: "investigator" } as RoomSessionV2;
  view.rerender(<TableSeatingV2 session={assigned} world={world} participants={[miniHostSeat]} />);
  fireEvent.click(screen.getByRole("button", { name: "收起座位" }));
  expect(screen.queryByRole("button", { name: "我来当 KP" })).toBeNull();
  expect(screen.getByLabelText("桌上座位与分工")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "管理座位" }));
  expect(screen.getByRole("button", { name: "我来当 KP" })).toBeTruthy();
});
