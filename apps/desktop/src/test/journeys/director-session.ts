import type { RoomEventProposalV2, RoomWorldStateV2 } from "@coc-room/protocol";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { expect, vi } from "vitest";
import { RoomSessionV2 } from "../../network/RoomSessionV2";
import { miniHostSeat } from "../scenarios/mini-investigation";

// 只替换传输。每次确认后重新读取权威状态，登场必须引用刚刚公开的名片。
export function directorSession(source: { readonly world: RoomWorldStateV2 }, commit: (proposal: RoomEventProposalV2) => void) {
  const submitConfirmed = vi.fn(async (proposal: RoomEventProposalV2) => {
    commit(proposal);
    return "confirmed";
  });
  const session: RoomSessionV2 = Object.create(RoomSessionV2.prototype, {
    world: { get: () => source.world }, room: { value: { id: source.world.roomId } },
    isHost: { value: true }, canKeep: { value: true }, localSeat: { value: miniHostSeat },
    submitConfirmed: { value: submitConfirmed },
  });
  return { session, submitConfirmed };
}

export function clickDirector(name: string | RegExp) {
  fireEvent.click(screen.getByRole("button", { name }));
}

export async function placeInvestigator(name: string) {
  fireEvent.click(screen.getByText("调查员棋子"));
  const button = screen.getByRole<HTMLButtonElement>("button", { name: name + " · 放置角色棋子" });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}
