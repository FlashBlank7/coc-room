import type { RoomEventProposalV2, RoomWorldStateV2 } from "@coc-room/protocol";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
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

// 切换和更新是不同意图；携带名单由测试显式确认，不替用户保留在场人物。
export function switchDirectorStage() {
  clickDirector("切换并呈现新舞台");
  const confirm = screen.queryByRole("button", { name: "确认切换" });
  if (confirm) {
    const choices = screen.getByRole("group", { name: "切换时要带去新场景的人物 / 地点？" });
    expect(within(choices).getAllByRole<HTMLInputElement>("checkbox").every(box => !box.checked)).toBe(true);
    fireEvent.click(confirm);
  }
}

export function selectDirectorClue(name: string) {
  // 搜索会展开命中的分组，确保点击的是主持人在实际页面中能看到的线索。
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索全部模组线索" }), { target: { value: name } });
  clickDirector(name);
  expect(screen.getByRole("article", { name })).toBeTruthy();
}

export async function placeInvestigator(name: string) {
  fireEvent.click(screen.getByText("调查员棋子"));
  const button = screen.getByRole<HTMLButtonElement>("button", { name: name + " · 放置角色棋子" });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
}
