// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, type AssetDescriptorV1, type GameRoleV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { miniHostSeat, miniPlayerSeat, miniModule, miniInvestigator } from "../../../test/scenarios/mini-investigation";
import { TableSeatingV2, SharedTableSeatsV2, SharedTableSeatsReadOnlyV2, TableModulePicker } from "./TableSeatingV2";
import { sessionCanKeep } from "./table-authority-ui";
import { getRepository } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";
import * as seatMedia from "../../../lib/seat-media";

beforeEach(async () => {
  const repository = await getRepository();
  for (const card of await repository.listPersonalCharactersV2()) await repository.deletePersonalCharacterV2(card.characterId);
  useAppStore.setState({ characterTableTarget: undefined, pendingRoomModule: undefined });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); useAppStore.setState({ pendingRoomModule: undefined }); });
function setup(creator: boolean, gameRole: GameRoleV2) {
  const world = { ...createRoomWorldStateV2("shared-ui"), sharedTable: true, members: new Map(), tableSeats: new Map(), latestCharacters: new Map() };
  const localSeat = creator ? miniHostSeat : miniPlayerSeat;
  world.members.set(localSeat.seatId, { seatId: localSeat.seatId, displayName: localSeat.displayName, gameRole });
  world.tableSeats.set("mine", { tableSeatId: "mine", name: "我的座位", keeperSeatId: miniHostSeat.seatId, occupantSeatId: localSeat.seatId, occupantKind: "human", gameRole });
  world.tableSeats.set("empty", { tableSeatId: "empty", name: "空位", keeperSeatId: miniHostSeat.seatId, occupantKind: "empty", gameRole: "unassigned" });
  const session = { isHost: creator, gameRole, canKeep: gameRole === "keeper", world, localSeat, selectGameRole: vi.fn().mockResolvedValue(undefined), createEmptyTableSeat: vi.fn().mockResolvedValue(undefined), assignAiSeat: vi.fn().mockResolvedValue(undefined), submitConfirmed: vi.fn().mockResolvedValue("ok") } as unknown as RoomSessionV2;
  return { session, world };
}

function openSeat(name: string | RegExp) {
  const button = within(screen.getByRole("list", { name: "桌上座位" })).getByRole("button", { name });
  button.focus();
  fireEvent.click(button);
  return screen.getByRole("dialog");
}

const imageAsset = (hex: string): AssetDescriptorV1 => ({ schemaVersion: 1, assetId: `sha256:${hex.repeat(64)}`, mediaType: "image/png", byteLength: 4096, width: 640, height: 480 });

it("renders an archived table's artwork without live seat controls or a room session", async () => {
  const { world } = setup(false, "investigator");
  const portrait = imageAsset("f");
  world.tableSeats.set("mine", { ...world.tableSeats.get("mine"), characterId: miniInvestigator.id, portrait });
  world.latestCharacters.set(miniInvestigator.id, miniInvestigator);
  const resolveAsset = vi.fn(async (asset: AssetDescriptorV1) => `blob:${asset.assetId}`);
  render(<SharedTableSeatsReadOnlyV2 world={world} participants={[miniPlayerSeat]} localSeatId={miniPlayerSeat.seatId} resolveAsset={resolveAsset} />);
  await waitFor(() => expect(document.querySelector(`img[src="blob:${portrait.assetId}"]`)).toBeTruthy());
  expect(screen.getAllByRole("article")).toHaveLength(2);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByLabelText("上传玩家头像")).toBeNull();
});

it("renders the local investigator portrait and another human's public cover and avatar in the gallery", async () => {
  const { session, world } = setup(false, "investigator");
  const portrait = imageAsset("a"), avatar = imageAsset("b"), cover = imageAsset("c");
  world.tableSeats.set("mine", { ...world.tableSeats.get("mine"), characterId: miniInvestigator.id, portrait });
  world.latestCharacters.set(miniInvestigator.id, miniInvestigator);
  world.tableSeats.set("friend", { tableSeatId: "friend", name: "朋友座位", keeperSeatId: miniHostSeat.seatId, occupantSeatId: miniHostSeat.seatId, occupantKind: "human", gameRole: "keeper", avatar, cover });
  const resolveAsset = vi.fn(async (asset: AssetDescriptorV1) => `blob:${asset.assetId}`);
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat, miniPlayerSeat]} resolveAsset={resolveAsset} />);
  await waitFor(() => {
    for (const asset of [portrait, avatar, cover]) expect(resolveAsset).toHaveBeenCalledWith(asset);
    for (const asset of [portrait, avatar, cover]) expect(document.querySelector(`img[src="blob:${asset.assetId}"]`)).toBeTruthy();
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows each physical human, AI and empty seat once without an expanded management panel", () => {
  const { session, world } = setup(true, "unassigned");
  world.tableSeats.set("ai", { tableSeatId: "ai", name: "AI 同伴", keeperSeatId: miniHostSeat.seatId, occupantSeatId: "ai-person", occupantKind: "ai", gameRole: "investigator" });
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat]} />);
  expect(within(screen.getByRole("list", { name: "桌上座位" })).getAllByRole("button")).toHaveLength(3);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "我来当 KP" })).toBeNull();
  expect(screen.queryByRole("button", { name: "管理座位" })).toBeNull();
  expect(screen.queryByLabelText("本桌模组")).toBeNull();
  expect(document.getElementById("room-own-table-seat")).toBeTruthy();
});

it("opens the named local seat for its own role choice without KP gameplay permission", async () => {
  const { session, world } = setup(true, "unassigned");
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat]} />);
  const dialog = openSeat(/我的座位$/);
  expect(within(dialog).getByText("你已经入座，选择本团分工")).toBeTruthy();
  expect(within(dialog).getByLabelText("上传玩家头像")).toBeTruthy();
  expect(within(dialog).getByLabelText("上传席位封面")).toBeTruthy();
  expect(sessionCanKeep(session)).toBe(false);
  fireEvent.click(within(dialog).getByRole("button", { name: "我来当调查员" }));
  await waitFor(() => expect(session.selectGameRole).toHaveBeenCalledWith("investigator"));
  expect(screen.queryByRole("button", { name: "坐在这里" })).toBeNull();
});

it("lets the creator playing investigator add a seat and assign an empty seat to AI KP", async () => {
  const { session, world } = setup(true, "investigator");
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat]} />);
  fireEvent.click(screen.getByRole("button", { name: "添加座位" }));
  await waitFor(() => expect(session.createEmptyTableSeat).toHaveBeenCalledWith("座位 3"));
  await waitFor(() => expect((screen.getByRole("button", { name: "添加座位" }) as HTMLButtonElement).disabled).toBe(false));
  const dialog = openSeat("空位 · 空位");
  expect(within(dialog).queryByRole("button", { name: "详细车卡" })).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "设为 AI KP" }));
  await waitFor(() => expect(session.assignAiSeat).toHaveBeenCalledWith("empty", "keeper", "AI KP"));
});

it("lets a remote KP arrange empty seats while another human retains their role and card ownership", async () => {
  const { session, world } = setup(false, "keeper");
  world.tableSeats.set("friend", { tableSeatId: "friend", name: "朋友座位", keeperSeatId: miniHostSeat.seatId, occupantSeatId: miniHostSeat.seatId, occupantKind: "human", gameRole: "investigator", characterId: miniInvestigator.id });
  world.latestCharacters.set(miniInvestigator.id, miniInvestigator);
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat, miniPlayerSeat]} />);
  const friend = openSeat(new RegExp(`${miniHostSeat.displayName} · 真人`));
  expect(within(friend).getByText(`${miniInvestigator.name} · ${miniInvestigator.occupation}`)).toBeTruthy();
  expect(within(friend).queryByRole("button", { name: /我来当|详细车卡|修改角色卡|设为 AI|从座位取下/ })).toBeNull();
  expect(within(friend).queryByRole("combobox")).toBeNull();
  expect(within(friend).queryByLabelText("上传玩家头像")).toBeNull();
  expect(within(friend).queryByLabelText("上传席位封面")).toBeNull();
  fireEvent.click(within(friend).getByRole("button", { name: /关闭/ }));
  const empty = openSeat("空位 · 空位");
  fireEvent.click(within(empty).getByRole("button", { name: "设为 AI 调查员" }));
  await waitFor(() => expect(session.assignAiSeat).toHaveBeenCalledWith("empty", "investigator", "AI 调查员"));
});

it("shows only relevant controls for an AI investigator and opens its actual character editor", async () => {
  const { session, world } = setup(true, "investigator");
  world.tableSeats.set("ai", { tableSeatId: "ai", name: "AI 同伴", keeperSeatId: miniHostSeat.seatId, occupantSeatId: "ai-person", occupantKind: "ai", gameRole: "investigator" });
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat]} />);
  const dialog = openSeat(/AI 同伴 · AI/);
  expect(within(dialog).queryByRole("button", { name: /我来当|设为 AI/ })).toBeNull();
  expect(within(dialog).getByLabelText("上传玩家头像")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "详细车卡" }));
  expect(useAppStore.getState().characterTableTarget).toEqual({ roomId: "shared-ui", tableSeatId: "ai" });
  fireEvent.click(within(dialog).getByRole("button", { name: "移除 AI" }));
  await waitFor(() => expect(session.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "table.seat.released", payload: { tableSeatId: "ai" } })));
});

it("places a library character on the selected AI investigator without rendering library private notes", async () => {
  const { session, world } = setup(true, "investigator");
  world.tableSeats.set("ai", { tableSeatId: "ai", name: "AI 同伴", keeperSeatId: miniHostSeat.seatId, occupantSeatId: "ai-person", occupantKind: "ai", gameRole: "investigator" });
  const now = new Date().toISOString();
  const portrait = imageAsset("d");
  const resolvePortrait = vi.spyOn(seatMedia, "resolveCardPortrait").mockResolvedValue(portrait);
  await (await getRepository()).savePersonalCharacterV2({ characterId: miniInvestigator.id, revision: 1, character: miniInvestigator, avatarAssetId: portrait.assetId, privateNotes: "PRIVATE_CHARACTER_NOTES", createdAt: now, updatedAt: now });
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat]} />);
  const dialog = openSeat(/AI 同伴 · AI/);
  await waitFor(() => expect(within(dialog).getByRole("option", { name: /林默/ })).toBeTruthy());
  fireEvent.change(within(dialog).getByRole("combobox", { name: "AI 同伴的角色库" }), { target: { value: miniInvestigator.id } });
  fireEvent.click(within(dialog).getByRole("button", { name: "放到座位" }));
  await waitFor(() => expect(session.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "table.seat.character.assigned", payload: expect.objectContaining({ tableSeatId: "ai", portrait, character: expect.objectContaining({ name: miniInvestigator.name, ownerPeerId: "ai-person" }) }) })));
  expect(resolvePortrait).toHaveBeenCalledWith(portrait.assetId);
  expect(screen.queryByText("PRIVATE_CHARACTER_NOTES")).toBeNull();
});

it("keeps the real investigator portrait when taking a card back into the personal library", async () => {
  const { session, world } = setup(true, "investigator");
  const portrait = imageAsset("e");
  world.tableSeats.set("mine", { ...world.tableSeats.get("mine"), characterId: miniInvestigator.id, portrait });
  world.latestCharacters.set(miniInvestigator.id, miniInvestigator);
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat]} resolveAsset={async asset => `blob:${asset.assetId}`} />);
  const dialog = openSeat(/我的座位$/);
  fireEvent.click(within(dialog).getByRole("button", { name: "从座位取下角色卡" }));
  await waitFor(() => expect(session.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "table.seat.character.assigned", payload: { tableSeatId: "mine", character: null, portrait: null } })));
  expect((await (await getRepository()).listPersonalCharactersV2()).find(card => card.characterId === miniInvestigator.id)?.avatarAssetId).toBe(portrait.assetId);
});

it("hides AI and other-human controls from an ordinary investigator", () => {
  const { session, world } = setup(false, "investigator");
  world.tableSeats.set("ai", { tableSeatId: "ai", name: "AI KP", keeperSeatId: miniHostSeat.seatId, occupantSeatId: "ai-person", occupantKind: "ai", gameRole: "keeper" });
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniPlayerSeat]} />);
  expect(screen.queryByRole("button", { name: "添加座位" })).toBeNull();
  const dialog = openSeat(/AI KP · AI/);
  expect(within(dialog).queryByRole("button", { name: /移除 AI|详细车卡|我来当|设为 AI/ })).toBeNull();
  expect(within(dialog).queryByRole("combobox")).toBeNull();
  expect(within(dialog).queryByLabelText("上传玩家头像")).toBeNull();
});

it("handles native dialog cancellation and restores focus to the selected named seat", async () => {
  const { session, world } = setup(true, "investigator");
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat]} />);
  const trigger = screen.getByRole("button", { name: /我的座位$/ });
  openSeat(/我的座位$/);
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { bubbles: false, cancelable: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(trigger);
});

it("exports metadata-only module selection for the room menu and applies the pending saved module", async () => {
  const { session, world } = setup(true, "investigator");
  const modulePackage = { ...miniModule, moduleId: "shared-ui-pending", keeperNotes: [{ id: "private-note", title: "PRIVATE_KEEPER_TRUTH", content: "PRIVATE_KEEPER_TRUTH", relatedEntityIds: [], sourceRefs: [] }] };
  await (await getRepository()).saveModule({ package: modulePackage, sourceText: "PRIVATE_SOURCE" });
  useAppStore.setState({ pendingRoomModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title } });
  const onApplied = vi.fn();
  render(<TableModulePicker session={session} world={world} onApplied={onApplied} />);
  await waitFor(() => expect((screen.getByLabelText("本桌模组") as HTMLSelectElement).value).toBe(`${modulePackage.moduleId}:${modulePackage.revision}`));
  expect(screen.queryByText("PRIVATE_KEEPER_TRUTH")).toBeNull();
  expect(screen.queryByText("PRIVATE_SOURCE")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "用于本桌" }));
  await waitFor(() => expect(session.submitConfirmed).toHaveBeenCalledWith({ type: "module.switched", audience: { kind: "room" }, payload: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title } }));
  expect(useAppStore.getState().pendingRoomModule).toBeUndefined();
  expect(onApplied).toHaveBeenCalledOnce();
});
