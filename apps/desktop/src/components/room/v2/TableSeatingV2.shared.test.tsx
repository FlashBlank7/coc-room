// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, roomEventV2Schema, type AssetDescriptorV1, type ChargenPreviewMessage, type GameRoleV2, type RoomInvitationPayloadV2, type TableSeatV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { miniHostSeat, miniPlayerSeat, miniModule, miniInvestigator } from "../../../test/scenarios/mini-investigation";
import { TableSeatingV2, SharedTableSeatsV2, SharedTableSeatsReadOnlyV2, TableModulePicker } from "./TableSeatingV2";
import { sessionCanKeep } from "./table-authority-ui";
import { getRepository } from "../../../data/repository";
import { useAppStore } from "../../../store/app-store";
import * as seatMedia from "../../../lib/seat-media";
import { CharacterAiRequestsContext } from "../../characters/HostCharacterRequests";
import { PregenClaimDeck, PregenSecretCard } from "./PregenClaimDeck";

vi.mock("./AiInvestigatorSeatPanel", () => ({
  AiInvestigatorSeatPanel: ({ tableSeat, onPickFromLibrary }: { tableSeat: TableSeatV2; onPickFromLibrary(): void }) => <div>
    <p>塑造席位 {tableSeat.tableSeatId}</p><button onClick={onPickFromLibrary}>从已有角色库指派</button>
  </div>,
}));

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
  world.tableSeats.set("empty", { tableSeatId: "empty", name: "空位", keeperSeatId: miniHostSeat.seatId });
  const session = {
    isHost: creator, gameRole, canKeep: gameRole === "keeper", world, localSeat, selectGameRole: vi.fn().mockResolvedValue(undefined),
    createEmptyTableSeat: vi.fn().mockResolvedValue(undefined), assignAiSeat: vi.fn().mockResolvedValue(undefined),
    submitConfirmed: vi.fn().mockResolvedValue("ok"), removeTableSeat: vi.fn().mockResolvedValue(undefined),
    getSeatInvitationForTableSeat: vi.fn(), issueSeatInvitation: vi.fn(), disableSeat: vi.fn().mockResolvedValue(undefined),
    isSeatCredentialDisabled: vi.fn().mockReturnValue(false),
    rotateSeatInvitation: vi.fn(), switchModule: vi.fn().mockResolvedValue(undefined), provideKeeperModule: vi.fn().mockResolvedValue(undefined), chargenPreviews: new Map(),
  } as unknown as RoomSessionV2;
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
  expect(screen.queryByRole("button", { name: /移除|换新邀请|请离/ })).toBeNull();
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
  expect(within(friend).getByRole("heading", { name: miniInvestigator.name })).toBeTruthy();
  expect(within(friend).queryByRole("button", { name: /我来当|详细车卡|修改角色卡|设为 AI|从座位取下/ })).toBeNull();
  expect(within(friend).queryByRole("combobox")).toBeNull();
  expect(within(friend).queryByLabelText("上传玩家头像")).toBeNull();
  expect(within(friend).queryByLabelText("上传席位封面")).toBeNull();
  fireEvent.click(within(friend).getByRole("button", { name: /关闭/ }));
  const empty = openSeat("空位 · 空位");
  fireEvent.click(within(empty).getByRole("button", { name: /唤入 AI 调查员补位/ }));
  expect(within(screen.getByRole("dialog", { name: "AI 队友一键塑造" })).getByText("塑造席位 empty")).toBeTruthy();
});

it("opens an unbuilt AI investigator in place and lets the host remove its physical chair", async () => {
  const { session, world } = setup(true, "investigator");
  world.tableSeats.set("ai", { tableSeatId: "ai", name: "AI 同伴", keeperSeatId: miniHostSeat.seatId, occupantSeatId: "ai-person", occupantKind: "ai", gameRole: "investigator" });
  render(<TableSeatingV2 session={session} world={world} participants={[miniHostSeat]} />);
  const dialog = openSeat(/AI 同伴 · AI/);
  expect(within(dialog).getByText("塑造席位 ai")).toBeTruthy();
  expect(useAppStore.getState().characterTableTarget).toBeUndefined();
  fireEvent.click(within(dialog).getByRole("button", { name: /撤下并移除席位/ }));
  await waitFor(() => expect(session.removeTableSeat).toHaveBeenCalledWith("ai"));
});

it("places a library character on the selected AI investigator without rendering library private notes", async () => {
  const { session, world } = setup(true, "investigator");
  world.tableSeats.set("ai", { tableSeatId: "ai", name: "AI 同伴", keeperSeatId: miniHostSeat.seatId, occupantSeatId: "ai-person", occupantKind: "ai", gameRole: "investigator" });
  const now = new Date().toISOString();
  const portrait = imageAsset("d");
  const resolvePortrait = vi.spyOn(seatMedia, "resolveCardPortrait").mockResolvedValue(portrait);
  await (await getRepository()).savePersonalCharacterV2({ characterId: miniInvestigator.id, revision: 1, character: miniInvestigator, avatarAssetId: portrait.assetId, privateNotes: "PRIVATE_CHARACTER_NOTES", createdAt: now, updatedAt: now });
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat]} />);
  const sculpt = openSeat(/AI 同伴 · AI/);
  fireEvent.click(within(sculpt).getByRole("button", { name: "从已有角色库指派" }));
  const dialog = screen.getByRole("dialog", { name: "从角色库指派 AI 调查员" });
  await waitFor(() => expect(within(dialog).getByRole("option", { name: /林默/ })).toBeTruthy());
  fireEvent.change(within(dialog).getByRole("combobox", { name: "AI 同伴的角色库" }), { target: { value: miniInvestigator.id } });
  fireEvent.click(within(dialog).getByRole("button", { name: "放到座位" }));
  await waitFor(() => expect(session.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "table.seat.character.assigned", payload: expect.objectContaining({ tableSeatId: "ai", portrait, character: expect.objectContaining({ name: miniInvestigator.name, ownerPeerId: "ai-person" }) }) })));
  expect(resolvePortrait).toHaveBeenCalledWith(portrait.assetId);
  expect(screen.queryByText("PRIVATE_CHARACTER_NOTES")).toBeNull();
});

it("places an existing library card directly on an empty chair after confirming its AI assignment", async () => {
  const { session, world } = setup(true, "investigator");
  const repository = await getRepository();
  const now = "2026-12-11T00:00:00.000Z";
  await repository.savePersonalCharacterV2({ characterId: miniInvestigator.id, character: miniInvestigator, revision: 1, privateNotes: "", createdAt: now, updatedAt: now });
  const commandId = "11111111-1111-4111-8111-111111111111";
  const eventId = "22222222-2222-4222-8222-222222222222";
  const event = roomEventV2Schema.parse({
    protocolVersion: 2, type: "table.seat.ai.assigned", roomId: "shared-ui", eventId, sequence: 4, occurredAt: now,
    sender: miniHostSeat, audience: { kind: "room" }, causedByCommandId: commandId,
    payload: { tableSeatId: "empty", gameRole: "investigator", displayName: miniInvestigator.name },
  });
  Object.assign(session, { projectForSeat: () => ({ world, views: [{ view: "full", event }] }) });
  vi.mocked(session.submitConfirmed).mockImplementationOnce(async () => {
    world.tableSeats.set("empty", { ...world.tableSeats.get("empty"), occupantKind: "ai", occupantSeatId: "ai:empty", gameRole: "investigator", aiAssignmentId: eventId });
    Object.assign(world, { seatEpochs: new Map([["empty", 4]]) });
    return commandId;
  });
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat]} setup />);
  const chair = openSeat("空位 · 空位");
  fireEvent.click(within(chair).getByRole("button", { name: /唤入 AI 调查员补位/ }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "AI 队友一键塑造" })).getByRole("button", { name: "从已有角色库指派" }));
  const library = within(screen.getByRole("dialog", { name: "从角色库指派 AI 调查员" }));
  await waitFor(() => expect(library.getByRole("option", { name: /林默/ })).toBeTruthy());
  fireEvent.change(library.getByRole("combobox"), { target: { value: miniInvestigator.id } });
  expect(session.submitConfirmed).not.toHaveBeenCalled();
  fireEvent.click(library.getByRole("button", { name: "放到座位" }));
  await waitFor(() => expect(session.submitConfirmed).toHaveBeenNthCalledWith(2, expect.objectContaining({
    type: "table.seat.character.assigned", payload: expect.objectContaining({
      tableSeatId: "empty", expectedSeatEpoch: 4, character: expect.objectContaining({ ownerPeerId: "ai:empty", name: miniInvestigator.name }),
    }),
  }), expect.any(String)));
});

it("keeps the real investigator portrait when taking a card back into the personal library", async () => {
  const { session, world } = setup(true, "investigator");
  const portrait = imageAsset("e");
  world.tableSeats.set("mine", { ...world.tableSeats.get("mine"), characterId: miniInvestigator.id, portrait });
  world.latestCharacters.set(miniInvestigator.id, miniInvestigator);
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat]} resolveAsset={async asset => `blob:${asset.assetId}`} />);
  const dialog = openSeat(/我的座位$/);
  fireEvent.click(within(dialog).getByText("分工与角色库"));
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

it("reserves the chosen chair, reopens its invitation, revokes it, and removes that physical chair", async () => {
  const { session, world } = setup(true, "investigator");
  const invite: RoomInvitationPayloadV2 = {
    protocolVersion: 2, roomId: "shared-ui", roomName: "本桌", seatId: "friend-credential", role: "player",
    relayToken: "j".repeat(43), seatSecret: "x".repeat(43), credentialVersion: 1, hostSeatId: miniHostSeat.seatId,
    hostPeerId: "host-peer", relayUrl: "wss://relay.example.test/v1/rooms/shared-ui/ws",
  };
  vi.mocked(session.issueSeatInvitation).mockImplementation(async () => {
    vi.mocked(session.getSeatInvitationForTableSeat).mockReturnValue({
      roomId: invite.roomId, seat: { ...miniPlayerSeat, seatId: invite.seatId, displayName: "雨子" },
      credentialVersion: 1, disabled: false, reservedTableSeatId: "empty", createdAt: "2026-12-11", updatedAt: "2026-12-11",
    });
    return invite;
  });
  vi.mocked(session.disableSeat).mockImplementation(async () => { vi.mocked(session.getSeatInvitationForTableSeat).mockReturnValue(undefined); });
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const onSeatInvitationIssued = vi.fn();
  const onSeatInvitationRevoked = vi.fn();
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat]} setup
    onSeatInvitationIssued={onSeatInvitationIssued} onSeatInvitationRevoked={onSeatInvitationRevoked} />);
  const openInvitation = () => {
    const chair = openSeat("空位 · 空位");
    fireEvent.click(within(chair).getByRole("button", { name: /生成\/查看朋友专属邀请/ }));
    return screen.getByRole("dialog", { name: "朋友专属邀请" });
  };
  let invitation = openInvitation();
  fireEvent.change(within(invitation).getByRole("textbox", { name: "朋友称呼" }), { target: { value: "雨子" } });
  fireEvent.click(within(invitation).getByRole("button", { name: "生成专属邀请" }));
  await waitFor(() => expect(session.issueSeatInvitation).toHaveBeenCalledWith("雨子", { reservedTableSeatId: "empty" }));
  expect(await screen.findByLabelText("本席邀请内容")).toBeTruthy();
  expect(onSeatInvitationIssued).toHaveBeenCalledWith(expect.objectContaining({ seatId: invite.seatId, credentialVersion: 1, displayName: "雨子" }));
  fireEvent.click(within(invitation).getByRole("button", { name: "关闭弹窗" }));
  invitation = openInvitation();
  expect(within(invitation).getByText(/已为「雨子」保留/)).toBeTruthy();
  fireEvent.click(within(invitation).getByRole("button", { name: "撤销邀请" }));
  await waitFor(() => expect(session.disableSeat).toHaveBeenCalledWith(invite.seatId));
  expect(onSeatInvitationRevoked).toHaveBeenCalledWith(invite.seatId);
  await waitFor(() => expect(within(invitation).queryByLabelText("本席邀请内容")).toBeNull());
  fireEvent.click(within(invitation).getByRole("button", { name: /移除此空座/ }));
  await waitFor(() => expect(session.removeTableSeat).toHaveBeenCalledWith("empty"));
});

it("shows the live roll set and contrast to the host without rendering any draft character fields", async () => {
  const { session, world } = setup(true, "keeper");
  const tableSeatId = "rolling";
  world.tableSeats.set(tableSeatId, {
    tableSeatId, keeperSeatId: miniHostSeat.seatId, occupantSeatId: miniPlayerSeat.seatId,
    occupantKind: "human", gameRole: "investigator", name: "朋友",
  });
  const draft = {
    seatId: miniPlayerSeat.seatId, draftId: "draft-1", seq: 1, mode: "classic_dice" as const,
    stepIndex: 1, stepLabel: "属性设定" as const, rollSetNumber: 2, characteristics: { str: 90, siz: 40 },
    recentRoll: { attemptId: "attempt-1", characteristic: "str" as const, dice: [6, 6, 6], formula: "3D6×5" as const,
      total: 90, source: "local" as const, rolledAt: "2026-12-11T00:00:00Z", rerollIndex: 0 },
    name: "SECRET_DRAFT_NAME", occupation: "SECRET_OCCUPATION", age: 117, publicBackstory: "SECRET_DRAFT_BACKSTORY",
    weapons: [{ instanceId: "weapon-1", snapshot: { name: "SECRET_WEAPON", damage: "1D6" } }],
  };
  const message: ChargenPreviewMessage = {
    kind: "chargen.preview", connectionId: "connection-1", expiresAt: "2026-12-11T01:00:00Z", revision: 1,
    seatId: draft.seatId, tableSeatId, seatEpoch: 0, preview: draft,
  };
  Object.assign(session, { chargenPreviews: new Map([[miniPlayerSeat.seatId, message]]) });
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat, miniPlayerSeat]} setup />);
  const theater = openSeat(/正在锚定身份/);
  const dialog = within(theater);
  expect(dialog.getByRole("heading", { name: "查看调查员投点" })).toBeTruthy();
  expect(dialog.getByText("第 2 组投点")).toBeTruthy();
  expect(dialog.getByText(/力量 90 \/ 体型 40/)).toBeTruthy();
  expect(dialog.getAllByText("—")).toHaveLength(7);
  expect(dialog.getByText(/刚投出 力量/)).toBeTruthy();
  expect(dialog.getByRole("button", { name: /换新邀请/ })).toBeTruthy();
  expect(dialog.getByRole("button", { name: /请离房间/ })).toBeTruthy();
  expect(theater.textContent).not.toMatch(/SECRET_|117|属性设定/);
  act(() => session.onChargenPreviews?.(new Map([[draft.seatId, { ...message, preview: { ...draft, seq: 2, rollSetNumber: 3, characteristics: { luck: 85 }, recentRoll: undefined } }]])));
  expect(dialog.getByText("第 3 组投点")).toBeTruthy();
  expect(dialog.getByText("幸运出众")).toBeTruthy();
  expect(dialog.queryByText(/力量 90 \/ 体型 40/)).toBeNull();
});

it("zooms a ready human's public dossier without private notes, hidden background, or stowed gear", () => {
  const { session, world } = setup(false, "investigator");
  const character = {
    ...miniInvestigator, notes: "SECRET_NOTES", privateNotes: "SECRET_LIBRARY_NOTES",
    background: { ...miniInvestigator.background, personalDescription: "公开的履历与外貌", arcaneTomesSpellsAndArtifacts: "SECRET_TOME" },
    inventory: [
      { id: "public-gear", name: "外露的手电筒", quantity: 1, description: "SECRET_ITEM_DESCRIPTION", equipped: true },
      { id: "hidden-gear", name: "SECRET_HIDDEN_GEAR", quantity: 1, description: "", equipped: false },
    ],
  };
  world.latestCharacters.set(character.id, character);
  world.tableSeats.set("friend", { tableSeatId: "friend", keeperSeatId: miniHostSeat.seatId, occupantSeatId: miniHostSeat.seatId, occupantKind: "human", gameRole: "investigator", name: "朋友", characterId: character.id });
  render(<SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat, miniPlayerSeat]} setup />);
  const dossier = openSeat(new RegExp(`${miniHostSeat.displayName} · 真人`));
  expect(within(dossier).getByRole("heading", { name: character.name })).toBeTruthy();
  expect(within(dossier).getByText("公开的履历与外貌")).toBeTruthy();
  expect(within(dossier).getByText("外露的手电筒")).toBeTruthy();
  expect(within(dossier).getByLabelText("九维属性").querySelectorAll("dd")).toHaveLength(9);
  expect(dossier.textContent).not.toContain("SECRET_");
  fireEvent.keyDown(dossier, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("applies an explicitly selected saved module without consuming the lobby selection", async () => {
  const { session, world } = setup(true, "investigator");
  const modulePackage = { ...miniModule, moduleId: "shared-ui-pending", metadata: { ...miniModule.metadata, summary: "PRIVATE_SUMMARY" }, overview: "PRIVATE_OVERVIEW",
    extensions: { ...miniModule.extensions, era: "1920 年代", publicIntro: "调查员受邀在港口会合。", secretContext: "PRIVATE_EXTENSION" },
    keeperNotes: [{ id: "private-note", title: "PRIVATE_KEEPER_TRUTH", content: "PRIVATE_KEEPER_TRUTH", relatedEntityIds: [], sourceRefs: [] }] };
  await (await getRepository()).saveModule({ package: modulePackage, sourceText: "PRIVATE_SOURCE" });
  useAppStore.setState({ pendingRoomModule: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title } });
  const onApplied = vi.fn();
  render(<TableModulePicker session={session} world={world} onApplied={onApplied} />);
  await waitFor(() => expect(screen.getByLabelText("本桌模组").querySelector(`option[value="${modulePackage.moduleId}:${modulePackage.revision}"]`)).toBeTruthy());
  expect((screen.getByLabelText("本桌模组") as HTMLSelectElement).value).toBe("");
  fireEvent.change(screen.getByLabelText("本桌模组"), { target: { value: `${modulePackage.moduleId}:${modulePackage.revision}` } });
  expect(screen.queryByText("PRIVATE_KEEPER_TRUTH")).toBeNull();
  expect(screen.queryByText("PRIVATE_SOURCE")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "用于本桌" }));
  await waitFor(() => expect(session.switchModule).toHaveBeenCalledWith({ moduleId: modulePackage.moduleId, revision: modulePackage.revision,
    title: modulePackage.metadata.title, era: modulePackage.extensions.era, publicIntro: modulePackage.extensions.publicIntro }));
  expect(JSON.stringify(vi.mocked(session.switchModule).mock.calls)).not.toMatch(/PRIVATE_/);
  expect(useAppStore.getState().pendingRoomModule?.moduleId).toBe(modulePackage.moduleId);
  expect(session.provideKeeperModule).not.toHaveBeenCalled();
  expect(onApplied).toHaveBeenCalledOnce();
});

it("provides a remote KP's private package before mounting metadata on the table", async () => {
  const { session, world } = setup(false, "keeper");
  const stored = { package: { ...miniModule, moduleId: "remote-picker-private" }, sourceText: "PRIVATE_REMOTE_SOURCE" };
  await (await getRepository()).saveModule(stored);
  let acceptOffer!: () => void;
  vi.mocked(session.provideKeeperModule).mockImplementation(() => new Promise<void>(resolve => { acceptOffer = resolve; }));
  const onApplied = vi.fn();
  render(<TableModulePicker session={session} world={world} onApplied={onApplied} />);
  const value = `${stored.package.moduleId}:${stored.package.revision}`;
  await waitFor(() => expect(screen.getByLabelText("本桌模组").querySelector(`option[value="${value}"]`)).toBeTruthy());
  fireEvent.change(screen.getByLabelText("本桌模组"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "用于本桌" }));
  await waitFor(() => expect(session.provideKeeperModule).toHaveBeenCalledWith(stored));
  expect(session.switchModule).not.toHaveBeenCalled();
  expect(onApplied).not.toHaveBeenCalled();
  expect(screen.queryByText(stored.sourceText)).toBeNull();
  await act(async () => { acceptOffer(); });
  await waitFor(() => expect(session.switchModule).toHaveBeenCalledWith(expect.objectContaining({ moduleId: stored.package.moduleId, revision: stored.package.revision })));
  expect(JSON.stringify(vi.mocked(session.switchModule).mock.calls)).not.toContain(stored.sourceText);
  expect(onApplied).toHaveBeenCalledOnce();
});

it.each([["other", 1], ["current", 2], ["current", 1]] as const)(
  "checks the live module after a remote offer before upgrading (now %s:%i)", async (moduleId, revision) => {
    const { session, world } = setup(false, "keeper");
    const id = `remote-baseline-${moduleId}-${revision}`;
    world.activeModule = { moduleId: id, revision: 1, title: "原模组" };
    const stored = { package: { ...miniModule, moduleId: id, revision: 3 }, sourceText: "PRIVATE" };
    await (await getRepository()).saveModule(stored);
    vi.mocked(session.provideKeeperModule).mockImplementation(async () => {
      world.activeModule = { moduleId: moduleId === "current" ? id : moduleId, revision, title: "更新后的桌面" };
    });
    const onApplied = vi.fn();
    render(<TableModulePicker session={session} world={world} onApplied={onApplied} />);
    const picker = screen.getByLabelText("本桌模组");
    await waitFor(() => expect(picker.querySelector(`option[value="${id}:3"]`)).toBeTruthy());
    fireEvent.change(picker, { target: { value: `${id}:3` } });
    fireEvent.click(screen.getByRole("button", { name: "用于本桌" }));
    await waitFor(() => expect(session.provideKeeperModule).toHaveBeenCalledOnce());
    if (moduleId === "current" && revision === 1) {
      expect(session.switchModule).toHaveBeenCalledWith(expect.objectContaining({ moduleId: id, revision: 3 }), 1);
      expect(onApplied).toHaveBeenCalledOnce();
    } else {
      expect(screen.getByRole("alert").textContent).toContain("本桌模组已变更");
      expect(session.switchModule).not.toHaveBeenCalled();
      expect(onApplied).not.toHaveBeenCalled();
    }
  },
);

it("keeps the table unchanged when the remote KP's module offer is rejected", async () => {
  const { session, world } = setup(false, "keeper");
  const stored = { package: { ...miniModule, moduleId: "remote-picker-rejected" }, sourceText: "PRIVATE_REMOTE_SOURCE" };
  await (await getRepository()).saveModule(stored);
  vi.mocked(session.provideKeeperModule).mockRejectedValue(new Error("同版内容冲突"));
  const onApplied = vi.fn();
  render(<TableModulePicker session={session} world={world} onApplied={onApplied} />);
  const value = `${stored.package.moduleId}:${stored.package.revision}`;
  await waitFor(() => expect(screen.getByLabelText("本桌模组").querySelector(`option[value="${value}"]`)).toBeTruthy());
  fireEvent.change(screen.getByLabelText("本桌模组"), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "用于本桌" }));
  expect((await screen.findByRole("alert")).textContent).toBe("同版内容冲突");
  expect(session.switchModule).not.toHaveBeenCalled();
  expect(onApplied).not.toHaveBeenCalled();
});

it.each(["era", "publicIntro"] as const)("rejects an invalid %s before applying the saved module", async field => {
  const { session, world } = setup(true, "investigator");
  const extensions = field === "era" ? { era: 1920 } : { publicIntro: "x".repeat(8_001) };
  const modulePackage = { ...miniModule, moduleId: `shared-ui-invalid-${Object.keys(extensions)[0]}`, extensions };
  await (await getRepository()).saveModule({ package: modulePackage, sourceText: "PRIVATE_SOURCE" });
  const pending = { moduleId: modulePackage.moduleId, revision: modulePackage.revision, title: modulePackage.metadata.title };
  useAppStore.setState({ pendingRoomModule: pending });
  const onApplied = vi.fn();
  render(<TableModulePicker session={session} world={world} onApplied={onApplied} />);
  await waitFor(() => expect(screen.getByLabelText("本桌模组").querySelector(`option[value="${modulePackage.moduleId}:${modulePackage.revision}"]`)).toBeTruthy());
  fireEvent.change(screen.getByLabelText("本桌模组"), { target: { value: `${modulePackage.moduleId}:${modulePackage.revision}` } });
  fireEvent.click(screen.getByRole("button", { name: "用于本桌" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/era|publicIntro/);
  expect(session.switchModule).not.toHaveBeenCalled();
  expect(onApplied).not.toHaveBeenCalled();
  expect(useAppStore.getState().pendingRoomModule).toEqual(pending);
});

it("surfaces the host reservation error when a second KP generates an AI investigator for a reserved chair", async () => {
  const { AiInvestigatorSeatPanel } = await vi.importActual<typeof import("./AiInvestigatorSeatPanel")>("./AiInvestigatorSeatPanel");
  const { session, world } = setup(false, "keeper");
  Object.assign(session, { isAuthenticated: true, room: { id: world.roomId } });
  const reservationError = "该席位已为受邀朋友预留，请先撤销邀请或改选其他空座";
  vi.mocked(session.submitConfirmed).mockImplementation(async proposal => {
    if (proposal.type === "table.seat.ai.assigned") throw new Error(reservationError);
    return "unexpected-character-assignment";
  });
  const complete = vi.fn().mockResolvedValue({ character: miniInvestigator });
  const onSeated = vi.fn();
  const emptySeat = world.tableSeats.get("empty")!;
  render(<CharacterAiRequestsContext.Provider value={{ complete, assist: async () => ({}) }}>
    <AiInvestigatorSeatPanel roomSession={session} tableSeat={emptySeat} seatedInvestigators={[]}
      onPickFromLibrary={() => {}} onClose={() => {}} onSeated={onSeated} />
  </CharacterAiRequestsContext.Provider>);
  fireEvent.click(screen.getByRole("button", { name: "✨ 结合本团背景生成并入座" }));
  expect((await screen.findByRole("alert")).textContent).toBe(reservationError);
  expect(complete).toHaveBeenCalledOnce();
  expect(session.submitConfirmed).toHaveBeenCalledOnce();
  expect(vi.mocked(session.submitConfirmed).mock.calls[0]?.[0]).toMatchObject({
    type: "table.seat.ai.assigned", payload: { tableSeatId: "empty", gameRole: "investigator", displayName: miniInvestigator.name },
  });
  expect(onSeated).not.toHaveBeenCalled();
  expect(world.tableSeats.get("empty")).toEqual(emptySeat);
  const saved = await (await getRepository()).listPersonalCharactersV2();
  expect(saved).toHaveLength(1);
  expect(saved[0]?.character.name).toBe(miniInvestigator.name);
});

it("lets the host remove a legacy human chair only after its invitation has been disabled", async () => {
  const { session, world } = setup(true, "keeper");
  world.tableSeats.set("legacy-human", { tableSeatId: "legacy-human", name: "旧人类席位", keeperSeatId: miniHostSeat.seatId,
    occupantSeatId: miniPlayerSeat.seatId, occupantKind: "human", gameRole: "investigator" });
  const component = <SharedTableSeatsV2 session={session} world={world} participants={[miniHostSeat]} />;
  const view = render(component);
  openSeat("旧人类席位 · 真人 · 调查员");
  expect(screen.queryByRole("button", { name: "🗑️ 撤下并移除席位" })).toBeNull();
  vi.mocked(session.isSeatCredentialDisabled).mockReturnValue(true);
  view.rerender(<SharedTableSeatsV2 session={session} world={{ ...world }} participants={[miniHostSeat]} />);
  fireEvent.click(screen.getByRole("button", { name: "🗑️ 撤下并移除席位" }));
  await waitFor(() => expect(session.removeTableSeat).toHaveBeenCalledWith("legacy-human"));
  expect(session.removeTableSeat).toHaveBeenCalledOnce();
  expect(session.disableSeat).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

function pregenDeckSetup(keeper = false) {
  const fixture = setup(keeper, keeper ? "keeper" : "investigator");
  const { session, world } = fixture;
  Object.assign(world, { activeModule: {
    moduleId: "deck-module", revision: 1, title: "雨中来信",
    pregenDirectory: Array.from({ length: 6 }, (_, index) => ({
      id: `pregen-${index + 1}`, name: `调查员 ${index + 1}`, occupation: "新闻记者",
      characteristics: { STR: 45, CON: 60, SIZ: 65, DEX: 50, APP: 65, INT: 70, POW: 60, EDU: 75 },
      skills: { 侦查: 70, 聆听: 60, 图书馆使用: 55, 话术: 50, 摄影: 40, 游泳: 20 },
      initialItemIds: [], publicBackstory: `第 ${index + 1} 封来信邀请你调查旧宅。`,
      secretHook: "DECK_MUST_NEVER_RENDER_SECRET", anchors: [{ exactQuote: "KEEPER_SOURCE_NEVER_RENDER" }],
    })),
  } });
  Object.assign(session, { claimPregenCharacter: vi.fn().mockResolvedValue("claim-command"), releasePregenClaim: vi.fn().mockResolvedValue("release-command") });
  return fixture;
}

const deckClaimId = "11111111-2222-4333-8444-555555555555";
function pregenSecretSetup() {
  const fixture = pregenDeckSetup();
  const { session, world } = fixture;
  const owner = session.localSeat.seatId;
  Object.assign(world, { claimedPregenIdsBySeat: new Map([[owner, "pregen-1"]]), pregenClaimEventIdsBySeat: new Map([[owner, deckClaimId]]) });
  const character = { ...miniInvestigator, id: `pregen:${deckClaimId}`, ownerPeerId: owner };
  world.latestCharacters.set(character.id, character);
  world.tableSeats.set("mine", { ...world.tableSeats.get("mine"), characterId: character.id });
  const claim = roomEventV2Schema.parse({
    protocolVersion: 2, roomId: world.roomId, eventId: deckClaimId, sequence: 1,
    occurredAt: "2026-12-13T00:00:00.000Z", sender: session.localSeat, audience: { kind: "room" }, type: "chat.message",
    payload: { message: "领取预设角色", format: "plain", pregenClaim: { moduleId: "deck-module", moduleRevision: 1, pregenId: "pregen-1" } },
  });
  const secret = roomEventV2Schema.parse({
    protocolVersion: 2, roomId: world.roomId, eventId: "66666666-7777-4888-8999-000000000000", sequence: 3,
    occurredAt: "2026-12-13T00:00:01.000Z", sender: { ...miniHostSeat, seatId: "system:table" },
    audience: { kind: "seats", seatIds: [owner] }, type: "system.notice", causedByCommandId: deckClaimId,
    payload: { level: "info", message: "AMBER_ONLY_LOCAL_CLAIMER", pregenSecret: { kind: "claimer_only", claimEventId: deckClaimId, claimantSeatId: owner } },
  });
  const projection = { world, views: [{ view: "full" as const, event: claim }, { view: "full" as const, event: secret }] };
  Object.assign(session, { projectForSeat: vi.fn(() => projection) });
  return { ...fixture, projection, secret };
}

it("presents six public pregen cards and flips to the public background without rendering secrets or source anchors", () => {
  const { session } = pregenDeckSetup();
  render(<PregenClaimDeck session={session} />);
  expect(screen.getAllByRole("article")).toHaveLength(6);
  const card = within(screen.getByRole("article", { name: "调查员 1" }));
  expect(card.getByRole("heading", { name: "调查员 1" })).toBeTruthy();
  expect(card.getByText("新闻记者")).toBeTruthy();
  expect(card.getByText("70%")).toBeTruthy();
  expect(card.getByText("40%")).toBeTruthy();
  expect(card.queryByText("游泳")).toBeNull();
  expect(card.getByText("智力")).toBeTruthy();
  fireEvent.click(card.getByRole("button", { name: "翻开调查员 1的人物背景" }));
  expect(card.getByText("第 1 封来信邀请你调查旧宅。")).toBeTruthy();
  expect(card.getByRole("button", { name: "合上调查员 1的人物背景" })).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/DECK_MUST_NEVER_RENDER_SECRET|KEEPER_SOURCE_NEVER_RENDER|pregen-1/);
});

it("blocks incomplete cards on either face and names the missing characteristics", () => {
  const { session, world } = pregenDeckSetup();
  Object.assign(world.activeModule!.pregenDirectory![0]!, { characteristics: { STR: 45, INT: 70, POW: 60 } });
  render(<PregenClaimDeck session={session} />);
  const first = within(screen.getByRole("article", { name: "调查员 1" }));
  for (const flip of [false, true]) {
    if (flip) fireEvent.click(first.getByRole("button", { name: "翻开调查员 1的人物背景" }));
    expect(first.getByText("待 KP 补齐属性")).toBeTruthy();
    const button = first.getByRole<HTMLButtonElement>("button", { name: "认领并入座" });
    expect(button.disabled).toBe(true);
    expect(button.title).toContain("体质");
    fireEvent.click(button);
  }
  expect(session.claimPregenCharacter).not.toHaveBeenCalled();
});

it("keeps the newest personal receipt across a revision of the same module", () => {
  const { session, world, projection, secret } = pregenSecretSetup();
  if (secret.type !== "system.notice") throw new Error("Expected system notice");
  Object.assign(world, { activeModule: { ...world.activeModule, revision: 2 } });
  projection.views.push({ view: "full", event: { ...secret, sequence: 4, eventId: crypto.randomUUID(),
    payload: { ...secret.payload, message: "新回执" } } });
  render(<PregenSecretCard session={session} />);
  expect(screen.getByText("新回执")).toBeTruthy();
  expect(screen.queryByText("AMBER_ONLY_LOCAL_CLAIMER")).toBeNull();
});

it("claims directly in one click and sends only optional trimmed name and gender customization", async () => {
  const { session } = pregenDeckSetup();
  render(<PregenClaimDeck session={session} />);
  const first = within(screen.getByRole("article", { name: "调查员 1" }));
  fireEvent.click(first.getByRole("button", { name: "认领并入座" }));
  await waitFor(() => expect(session.claimPregenCharacter).toHaveBeenCalledWith("pregen-1", {}));
  await waitFor(() => expect((first.getByRole("button", { name: "认领并入座" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(first.getByRole("button", { name: "翻开调查员 1的人物背景" }));
  fireEvent.click(first.getByText("微调姓名与性别（可选）"));
  fireEvent.change(first.getByLabelText("调查员 1的姓名"), { target: { value: "  林默  " } });
  fireEvent.change(first.getByLabelText("调查员 1的性别"), { target: { value: "  女  " } });
  fireEvent.click(first.getByRole("button", { name: "认领并入座" }));
  await waitFor(() => expect(session.claimPregenCharacter).toHaveBeenLastCalledWith("pregen-1", { name: "林默", gender: "女" }));
});

it("disables a live exclusive claim immediately and exposes release only to another KP before play", async () => {
  const { session, world } = pregenDeckSetup(true);
  Object.assign(world, { claimedPregenIdsBySeat: new Map([[miniPlayerSeat.seatId, "pregen-1"]]), pregenClaimEventIdsBySeat: new Map([[miniPlayerSeat.seatId, deckClaimId]]) });
  world.members.set(miniPlayerSeat.seatId, { seatId: miniPlayerSeat.seatId, displayName: "雨子", gameRole: "investigator" });
  const view = render(<PregenClaimDeck session={session} />);
  const first = within(screen.getByRole("article", { name: "调查员 1" }));
  expect((first.getByRole("button", { name: "已被 雨子 认领" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(first.getByRole("button", { name: "解除认领" }));
  await waitFor(() => expect(session.releasePregenClaim).toHaveBeenCalledWith(miniPlayerSeat.seatId));
  Object.assign(world, { sessionPhase: "playing" });
  view.rerender(<PregenClaimDeck session={session} />);
  expect(screen.queryByRole("button", { name: "解除认领" })).toBeNull();
});

it("prevents self-release and prevents another claim while already owning a pregen", () => {
  const { session, world } = pregenDeckSetup(true);
  const owner = session.localSeat.seatId;
  Object.assign(world, { claimedPregenIdsBySeat: new Map([[owner, "pregen-1"]]), pregenClaimEventIdsBySeat: new Map([[owner, deckClaimId]]) });
  render(<PregenClaimDeck session={session} />);
  expect(screen.queryByRole("button", { name: "解除认领" })).toBeNull();
  for (const button of screen.getAllByRole("button", { name: "认领并入座" })) expect((button as HTMLButtonElement).disabled).toBe(true);
});

it("reports claim failures without inventing a successful claim", async () => {
  const { session } = pregenDeckSetup();
  vi.mocked(session.claimPregenCharacter).mockRejectedValue(new Error("这张预设卡已被其他调查员领取，请选择另一张"));
  render(<PregenClaimDeck session={session} />);
  fireEvent.click(within(screen.getByRole("article", { name: "调查员 1" })).getByRole("button", { name: "认领并入座" }));
  expect((await screen.findByRole("alert")).textContent).toContain("已被其他调查员领取");
  expect(screen.queryByText("已被 玩家 认领")).toBeNull();
});

it("asks before replacing an existing character and stops when the user cancels", async () => {
  const { session, world } = pregenDeckSetup();
  world.tableSeats.set("mine", { ...world.tableSeats.get("mine"), characterId: miniInvestigator.id });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<PregenClaimDeck session={session} />);
  fireEvent.click(within(screen.getByRole("article", { name: "调查员 1" })).getByRole("button", { name: "认领并入座" }));
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(session.claimPregenCharacter).not.toHaveBeenCalled();
});

it("rejects a module switch that occurs while confirming character replacement", async () => {
  const { session, world } = pregenDeckSetup();
  world.tableSeats.set("mine", { ...world.tableSeats.get("mine"), characterId: miniInvestigator.id });
  vi.spyOn(window, "confirm").mockImplementation(() => {
    Object.assign(session, { world: { ...world, activeModule: { ...world.activeModule, moduleId: "other-module" } } });
    return true;
  });
  render(<PregenClaimDeck session={session} />);
  fireEvent.click(within(screen.getByRole("article", { name: "调查员 1" })).getByRole("button", { name: "认领并入座" }));
  expect((await screen.findByRole("alert")).textContent).toContain("已变更");
  expect(session.claimPregenCharacter).not.toHaveBeenCalled();
});

it("renders only the local claimer's projected receipt and removes it immediately after release or card replacement", () => {
  const { session, world } = pregenSecretSetup();
  const view = render(<PregenSecretCard session={session} />);
  expect(screen.getByText("AMBER_ONLY_LOCAL_CLAIMER")).toBeTruthy();
  expect(session.projectForSeat).toHaveBeenCalledWith(session.localSeat.seatId);
  world.tableSeats.set("mine", { ...world.tableSeats.get("mine"), characterId: miniInvestigator.id });
  view.rerender(<PregenSecretCard session={session} />);
  expect(screen.queryByText("AMBER_ONLY_LOCAL_CLAIMER")).toBeNull();
  world.tableSeats.set("mine", { ...world.tableSeats.get("mine"), characterId: `pregen:${deckClaimId}` });
  Object.assign(world, { claimedPregenIdsBySeat: new Map(), pregenClaimEventIdsBySeat: new Map() });
  view.rerender(<PregenSecretCard session={session} />);
  expect(screen.queryByText("AMBER_ONLY_LOCAL_CLAIMER")).toBeNull();
});

it.each(["room-audience", "other-seat", "stale-claim", "other-room", "not-host", "before-claim"])("rejects an unsafe projected secret: %s", (kind) => {
  const { session, projection, secret } = pregenSecretSetup();
  if (secret.type !== "system.notice") throw new Error("Expected system notice");
  projection.views[1] = { view: "full", event: {
    ...secret,
    ...(kind === "room-audience" && { audience: { kind: "room" } }),
    ...(kind === "other-seat" && { audience: { kind: "seats", seatIds: [miniHostSeat.seatId] } }),
    ...(kind === "other-room" && { roomId: "other-room" }),
    ...(kind === "not-host" && { sender: miniPlayerSeat }),
    ...(kind === "before-claim" && { sequence: 0 }),
    ...(kind === "stale-claim" && { payload: { ...secret.payload, pregenSecret: { kind: "claimer_only", claimantSeatId: session.localSeat.seatId, claimEventId: "99999999-9999-4999-8999-999999999999" } } }),
  } };
  render(<PregenSecretCard session={session} />);
  expect(screen.queryByText("AMBER_ONLY_LOCAL_CLAIMER")).toBeNull();
});

it("hides stale secrets after module switches, claim replacement and stale projection snapshots", () => {
  const { session, world, projection } = pregenSecretSetup();
  const snapshot = { ...world };
  const view = render(<PregenSecretCard session={session} />);
  expect(screen.getByText("AMBER_ONLY_LOCAL_CLAIMER")).toBeTruthy();
  Object.assign(world, { activeModule: { ...world.activeModule, moduleId: "new-module" } });
  view.rerender(<PregenSecretCard session={session} />);
  expect(screen.queryByText("AMBER_ONLY_LOCAL_CLAIMER")).toBeNull();
  Object.assign(world, { activeModule: snapshot.activeModule, pregenClaimEventIdsBySeat: new Map([[session.localSeat.seatId, "99999999-9999-4999-8999-999999999999"]]) });
  projection.world = snapshot;
  view.rerender(<PregenSecretCard session={session} />);
  expect(screen.queryByText("AMBER_ONLY_LOCAL_CLAIMER")).toBeNull();
});

it("keeps the private pregen card absent for the host and other investigators even if the secret is in projected views", () => {
  const { session, world, projection } = pregenSecretSetup();
  Object.assign(session, { localSeat: miniHostSeat, isHost: true, canKeep: true, gameRole: "keeper" });
  Object.assign(world, { claimedPregenIdsBySeat: new Map([[miniHostSeat.seatId, "pregen-2"]]), pregenClaimEventIdsBySeat: new Map([[miniHostSeat.seatId, deckClaimId]]) });
  projection.world = world;
  render(<PregenSecretCard session={session} />);
  expect(screen.queryByText("AMBER_ONLY_LOCAL_CLAIMER")).toBeNull();
});
