// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, type CheckRequestV2, type RoomEventProposalV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { miniInvestigator, miniPlayerSeat } from "../../../test/scenarios/mini-investigation";
import { TableCheckComposer, type TableCheckComposerHandle } from "./TableCheckComposer";

afterEach(cleanup);

async function prepareReplacement() {
  const old: CheckRequestV2 = { requestId: "previous", requesterSeatId: miniPlayerSeat.seatId,
    characterId: miniInvestigator.id, characterName: miniInvestigator.name, skillName: "聆听",
    reason: "门后有声音吗？", requestedAt: new Date().toISOString(), audience: { kind: "room" } };
  const world = { ...createRoomWorldStateV2("table"), latestCharacters: new Map([[miniInvestigator.id, miniInvestigator]]),
    checkRequests: new Map([[old.requestId, old]]) };
  const submitConfirmed = vi.fn<(proposal: RoomEventProposalV2) => Promise<string>>();
  const session = { isHost: false, localSeat: miniPlayerSeat, world, submitConfirmed } as unknown as RoomSessionV2;
  const onConsumed = vi.fn(), onOpenAction = vi.fn();
  const ref = createRef<TableCheckComposerHandle>();
  const props = { session, world, onConsumed, onOpenAction, preset: { skill: "侦查", difficulty: "regular" as const } };
  const composer = (message: string) => <TableCheckComposer compact ref={ref} {...props} message={message} />;
  const view = render(composer("检查门锁"));
  await act(async () => { await ref.current!.submitAttached(); });
  expect(submitConfirmed).not.toHaveBeenCalled();
  expect(screen.getByText("门后有声音吗？")).toBeTruthy();
  expect(screen.getByText("这次发出「检查门锁」")).toBeTruthy();
  const editMessage = (message: string) => view.rerender(composer(message));
  return { submitConfirmed, onConsumed, onOpenAction, editMessage, confirm: screen.getByRole("button", { name: "发出新申请并尝试撤回上一项" }) };
}

it("keeps the original request and the draft when the new request is unconfirmed", async () => {
  const { submitConfirmed, onConsumed, confirm } = await prepareReplacement();
  submitConfirmed.mockRejectedValueOnce(new Error("timeout"));
  fireEvent.click(confirm);
  expect((await screen.findByRole("alert")).textContent).toContain("未尝试撤回上一项");
  expect(submitConfirmed).toHaveBeenCalledTimes(1);
  expect(onConsumed).not.toHaveBeenCalled();
});

it("keeps a partial success visible after collapsing the composer and links to the pending requests", async () => {
  const { submitConfirmed, onConsumed, onOpenAction, editMessage, confirm } = await prepareReplacement();
  editMessage("另一个行动暂时不发送");
  submitConfirmed.mockResolvedValueOnce("new").mockRejectedValueOnce(new Error("transport detail"));
  fireEvent.click(confirm);
  const receipt = await screen.findByRole("status");
  expect(receipt.textContent).toContain("新申请已发出。上一项可能仍在等待裁定");
  expect(receipt.textContent).not.toContain("transport detail");
  expect(submitConfirmed.mock.calls.map(([p]) => p.type)).toEqual(["check.requested", "check.closed"]);
  expect(submitConfirmed.mock.calls[0]![0].payload).toMatchObject({ reason: "检查门锁" });
  expect(submitConfirmed.mock.calls[1]![0].payload).toMatchObject({ requestId: "previous", onlyIfPending: true });
  expect(onConsumed).toHaveBeenCalledWith("检查门锁");
  fireEvent.click(screen.getByRole("button", { name: "查看当前行动" }));
  expect(onOpenAction).toHaveBeenCalledOnce();
});
