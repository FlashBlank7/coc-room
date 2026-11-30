// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { checkTableActionSchema, createRoomWorldStateV2, type RoomEventProposalV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { miniHostSeat, miniInvestigator, miniPlayerSeat } from "../../../test/scenarios/mini-investigation";
import { TableCheckComposer, type TableCheckComposerHandle } from "./TableCheckComposer";

afterEach(cleanup);
function fixture(count = 2, host = true) {
  const cards = [miniInvestigator, { ...miniInvestigator, id: "second-character", name: "余晓", ownerPeerId: "second-player" }].slice(0, count);
  const world = { ...createRoomWorldStateV2(), latestCharacters: new Map(cards.map(character => [character.id, character])), tableSeats: new Map(cards.map((character, index) => [`seat-${index}`, { tableSeatId: `seat-${index}`, name: `座位 ${index + 1}`, keeperSeatId: miniHostSeat.seatId, occupantSeatId: character.ownerPeerId, characterId: character.id }])) };
  const submitConfirmed = vi.fn<(proposal: RoomEventProposalV2) => Promise<string>>().mockResolvedValue("accepted");
  const session = { isHost: host, localSeat: host ? miniHostSeat : miniPlayerSeat, submitConfirmed } as unknown as RoomSessionV2;
  const consumed = vi.fn(); const ref = createRef<TableCheckComposerHandle>(); const preset = { skill: "侦查", difficulty: "hard" as const };
  const props = { ref, session, world, onConsumed: consumed, preset, message: "请调查员仔细查看门框上留下的痕迹。" };
  return { ...props, props, submitConfirmed, consumed };
}

it("KP sends before choosing targets: defers publication, retains the clicked sentence and confirms one event", async () => {
  const f = fixture(); const ui = render(<TableCheckComposer {...f.props} />);
  await act(async () => { expect(await f.ref.current!.submitAttached()).toBe(true); });
  const dialog = screen.getByRole("dialog", { name: "选择检定调查员" });
  expect(f.submitConfirmed).not.toHaveBeenCalled(); expect(f.consumed).not.toHaveBeenCalled();
  expect(within(dialog).getByText(f.message)).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "确认目标并发送检定" })).toBeDisabled();
  ui.rerender(<TableCheckComposer {...f.props} message="之后传入的句子不能替换已点发送的原句。" />);
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "林默" }));
  fireEvent.change(within(dialog).getByLabelText("林默检定值"), { target: { value: "55" } });
  fireEvent.change(within(dialog).getByLabelText("林默检定难度"), { target: { value: "extreme" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "确认目标并发送检定" }));
  await waitFor(() => expect(f.consumed).toHaveBeenCalledOnce());
  expect(f.submitConfirmed).toHaveBeenCalledOnce();
  const proposal = f.submitConfirmed.mock.calls[0]![0];
  if (proposal.type !== "table.action") throw new Error("expected a single table event");
  const action = checkTableActionSchema.parse(proposal.payload.action);
  expect(action).toMatchObject({ kind: "checkTable.create", skill: "侦查", reason: f.message, participants: [{ characterId: miniInvestigator.id, target: 55, difficulty: "extreme" }] });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("cancel preserves draft and attachment and asks again on the next send", async () => {
  const f = fixture(1); render(<TableCheckComposer {...f.props} />);
  await act(async () => { await f.ref.current!.submitAttached(); });
  fireEvent.click(screen.getByRole("checkbox", { name: "林默" }));
  fireEvent.click(screen.getByRole("button", { name: "取消，继续编辑" }));
  expect(f.submitConfirmed).not.toHaveBeenCalled(); expect(f.consumed).not.toHaveBeenCalled();
  expect(screen.getByLabelText("附加检定项目")).toHaveValue("侦查");
  await act(async () => { await f.ref.current!.submitAttached(); });
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(screen.getByRole("checkbox", { name: "林默" })).not.toBeChecked();
  expect(screen.getByText(f.message)).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("supports multiple targets and distinct target values and difficulties", async () => {
  const f = fixture(); render(<TableCheckComposer {...f.props} />);
  await act(async () => { await f.ref.current!.submitAttached(); });
  fireEvent.click(screen.getByRole("checkbox", { name: "林默" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "余晓" }));
  fireEvent.change(screen.getByLabelText("余晓检定值"), { target: { value: "72" } });
  fireEvent.change(screen.getByLabelText("余晓检定难度"), { target: { value: "regular" } });
  fireEvent.click(screen.getByRole("button", { name: "确认目标并发送检定" }));
  await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledOnce());
  expect(f.submitConfirmed.mock.calls[0]![0]).toMatchObject({ payload: { action: { participants: [{ characterName: "林默", target: 60, difficulty: "hard" }, { characterName: "余晓", target: 72, difficulty: "regular" }] } } });
});

it("rejects out-of-range and fractional target values without losing the dialog or draft", async () => {
  const f = fixture(1); render(<TableCheckComposer {...f.props} />);
  await act(async () => { await f.ref.current!.submitAttached(); });
  fireEvent.click(screen.getByRole("checkbox", { name: "林默" }));
  for (const value of ["0", "101", "60.5", ""]) {
    fireEvent.change(screen.getByLabelText("林默检定值"), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "确认目标并发送检定" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("1 至 100 的整数"));
    expect(f.submitConfirmed).not.toHaveBeenCalled(); expect(f.consumed).not.toHaveBeenCalled();
    expect(screen.getByText(f.message)).toBeTruthy();
  }
  fireEvent.change(screen.getByLabelText("林默检定值"), { target: { value: "65" } });
  fireEvent.click(screen.getByRole("button", { name: "确认目标并发送检定" }));
  await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledOnce());
});

it("keeps the explicit preselection path and single-player request path", async () => {
  const host = fixture(1); const ui = render(<TableCheckComposer {...host.props} />);
  fireEvent.click(screen.getByRole("checkbox", { name: "林默" }));
  await act(async () => { await host.ref.current!.submitAttached(); });
  expect(screen.queryByRole("dialog")).toBeNull(); expect(host.submitConfirmed).toHaveBeenCalledOnce();
  ui.unmount();
  const player = fixture(1, false); render(<TableCheckComposer {...player.props} />);
  await act(async () => { await player.ref.current!.submitAttached(); });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(player.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "check.requested", payload: expect.objectContaining({ characterId: miniInvestigator.id, proposedTarget: 60, suggestedDifficulty: "hard" }) }));
});

it("retains the pending selection on rejection and submits only once while awaiting authority", async () => {
  const f = fixture(1); f.submitConfirmed.mockRejectedValueOnce(new Error("房间暂停"));
  render(<TableCheckComposer {...f.props} />);
  await act(async () => { await f.ref.current!.submitAttached(); });
  fireEvent.click(screen.getByRole("checkbox", { name: "林默" }));
  fireEvent.click(screen.getByRole("button", { name: "确认目标并发送检定" }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("房间暂停"));
  expect(f.consumed).not.toHaveBeenCalled();
  let settle!: (id: string) => void;
  f.submitConfirmed.mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "确认目标并发送检定" }));
  await act(async () => { expect(await f.ref.current!.submitAttached()).toBe(true); });
  expect(f.submitConfirmed).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "正在发送…" })).toBeDisabled();
  await act(async () => { settle("accepted"); });
  await waitFor(() => expect(f.consumed).toHaveBeenCalledOnce());
  expect(f.submitConfirmed).toHaveBeenCalledTimes(2);
});
