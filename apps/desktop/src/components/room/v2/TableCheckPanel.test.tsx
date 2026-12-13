// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, type CheckRequestV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { miniHostSeat, miniInvestigator } from "../../../test/scenarios/mini-investigation";
import { TableCheckRequestCard } from "./TableCheckPanel";

afterEach(cleanup);

it.each([true, false])("keeps the linked request and its audience when KP adjudicates (roll %s)", roll => {
  const submitConfirmed = vi.fn().mockResolvedValue("accepted");
  const session = { isHost: true, localSeat: miniHostSeat, submitConfirmed } as unknown as RoomSessionV2;
  const request: CheckRequestV2 = { requestId: "request", requesterSeatId: miniInvestigator.ownerPeerId,
    characterId: miniInvestigator.id, characterName: miniInvestigator.name, skillName: "聆听",
    sourceMessageId: crypto.randomUUID(), reason: "检查门把手", requestedAt: new Date().toISOString(), audience: { kind: "room" } };
  const world = { ...createRoomWorldStateV2("table"), latestCharacters: new Map([[miniInvestigator.id, miniInvestigator]]),
    checkRequests: new Map([[request.requestId, request]]) };
  render(<TableCheckRequestCard session={session} world={world} requestId={request.requestId} />);
  fireEvent.change(screen.getByLabelText("批准检定项目"), { target: { value: "知识" } });
  expect(screen.getByLabelText("批准检定值")).toHaveProperty("value", String(miniInvestigator.characteristics.edu));
  if (roll) {
    fireEvent.click(screen.getByRole("button", { name: "批准检定" }));
    expect(submitConfirmed).toHaveBeenCalledWith({ type: "check.authorized", audience: request.audience,
      payload: expect.objectContaining({ requestId: request.requestId, skillName: "知识", target: miniInvestigator.characteristics.edu }) });
    return;
  }
  fireEvent.change(screen.getByLabelText("检定裁定说明"), { target: { value: "门把上有墨迹。" } });
  fireEvent.click(screen.getByRole("button", { name: "无需掷骰，直接裁定" }));
  expect(submitConfirmed).toHaveBeenCalledWith({ type: "check.closed", audience: request.audience,
    payload: { requestId: request.requestId, outcome: "no-roll", note: "门把上有墨迹。" } });
});
