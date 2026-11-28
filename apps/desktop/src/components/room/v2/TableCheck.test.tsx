// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyCheckTableAction, createRoomWorldStateV2, type Coc7Character, type RoomEventViewV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { TableCheckComposer, parseTableCheckDrop, TABLE_SKILL_DRAG_MIME, type TableCheckComposerHandle } from "./TableCheckComposer";
import { TableCheckOverlay, TableCheckPanel, TableCheckRequestCard } from "./TableCheckPanel";
import { TableCheckFloatingDice } from "./TableCheckFloatingDice";

afterEach(() => { cleanup(); vi.useRealTimers(); localStorage.clear(); });
function fixture(host = false) {
  const card = { id: "card", name: "森川", ownerPeerId: "player", skills: [{ id: "skill", name: "博学", value: 70 }], characteristics: {} } as unknown as Coc7Character;
  const world = { ...createRoomWorldStateV2("room"), latestCharacters: new Map([[card.id, card]]) };
  const submitConfirmed = vi.fn().mockResolvedValue("ok"); const rollDiceConfirmed = vi.fn().mockResolvedValue("dice");
  const session = { isHost: host, localSeat: { seatId: host ? "keeper" : "player", role: host ? "host" : "player", displayName: "玩家" }, submitConfirmed, rollDiceConfirmed } as unknown as RoomSessionV2;
  return { world, session, card, submitConfirmed, rollDiceConfirmed };
}
describe("table check chat flow", () => {
  it("uses an external settings dialog without unmounting ongoing result notices", () => {
    vi.useFakeTimers(); localStorage.setItem("coc-room.check-animation", "off");
    const f = fixture(); const close = vi.fn();
    const ui = render(<TableCheckOverlay world={f.world} onCloseSettings={close} />);
    expect(screen.queryByText("检定演出设置")).toBeNull();
    const views = [{ view: "full", event: { type: "dice.result", eventId: "settings-result", occurredAt: new Date().toISOString(), sender: { seatId: "player", displayName: "森川" }, payload: { reason: "仍在显示的结果", result: { kind: "standard", total: 4 } } } }] as unknown as RoomEventViewV2[];
    ui.rerender(<TableCheckOverlay world={f.world} views={views} onCloseSettings={close} settingsOpen />);
    expect(screen.getByRole("dialog", { name: "检定演出设置" })).toBeTruthy();
    expect(screen.getByLabelText("选择掷骰演出素材")).toBeTruthy();
    expect(ui.container.querySelector("details")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭弹窗" })); expect(close).toHaveBeenCalledOnce();
    ui.rerender(<TableCheckOverlay world={f.world} views={views} onCloseSettings={close} settingsOpen={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByLabelText("检定结果提示").textContent).toContain("仍在显示的结果");
    act(() => vi.advanceTimersByTime(2100));
    expect(screen.queryByLabelText("检定结果提示")).toBeNull();
  });
  it("attaches a dragged hard skill to the shared message while autonomy is off", async () => {
    const f = fixture(); const consumed = vi.fn(); const changed = vi.fn(); const ref = createRef<TableCheckComposerHandle>();
    render(<TableCheckComposer ref={ref} session={f.session} world={f.world} message="我仔细比对古书上的文字。" preset={{ skill: "博学", difficulty: "hard" }} onConsumed={consumed} onAttachmentChange={changed} />);
    await act(async () => { expect(await ref.current!.submitAttached()).toBe(true); });
    expect(f.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "check.requested", payload: expect.objectContaining({ characterId: "card", skillName: "博学", suggestedDifficulty: "hard", proposedTarget: 70, reason: "我仔细比对古书上的文字。" }) }));
    expect(consumed).toHaveBeenCalledOnce(); expect(changed).toHaveBeenLastCalledWith(false);
    const transfer = { getData: (mime: string) => mime === TABLE_SKILL_DRAG_MIME ? JSON.stringify({ skill: "博学", difficulty: "hard" }) : "" };
    expect(parseTableCheckDrop(transfer)).toEqual({ skill: "博学", difficulty: "hard" });
  });
  it("retains the message and attachment on a rejected request", async () => {
    const f = fixture(); f.submitConfirmed.mockRejectedValue(new Error("房间暂停")); const consumed = vi.fn(); const ref = createRef<TableCheckComposerHandle>();
    render(<TableCheckComposer ref={ref} session={f.session} world={f.world} message="保留我的字" preset={{ skill: "博学", difficulty: "regular" }} onConsumed={consumed} />);
    await act(async () => { await expect(ref.current!.submitAttached()).rejects.toThrow("房间暂停"); });
    expect(consumed).not.toHaveBeenCalled(); expect(screen.getByLabelText("附加检定项目")).toHaveProperty("value", "博学");
  });
  it("auto-rolls a normal authorization once across rerenders and remounts, and never rolls for another player", async () => {
    const f = fixture(); const request = { requestId: "request", characterId: "card", characterName: "森川", skillName: "博学", suggestedDifficulty: "hard" as const, reason: "辨识文字", requesterSeatId: "player", requestedAt: new Date().toISOString(), audience: { kind: "room" as const } };
    const authorization = { requestId: request.requestId, skillName: "博学", target: 70, requiredDifficulty: "hard" as const, bonusDice: 0, penaltyDice: 0, note: "批准", requesterSeatId: "player", authorizedAt: new Date().toISOString() };
    const world: RoomWorldStateV2 = { ...f.world, checkRequests: new Map([[request.requestId, request]]), checkAuthorizations: new Map([[request.requestId, authorization]]) };
    let settle!: (id: string) => void; f.rollDiceConfirmed.mockImplementation(() => new Promise((resolve) => { settle = resolve; }));
    const ui = render(<TableCheckPanel session={f.session} world={world} />);
    await waitFor(() => expect(f.rollDiceConfirmed).toHaveBeenCalledOnce());
    expect((screen.getByRole("button", { name: "重试本人掷骰" }) as HTMLButtonElement).disabled).toBe(true);
    ui.rerender(<TableCheckPanel session={f.session} world={{ ...world }} />); ui.unmount();
    render(<TableCheckPanel session={f.session} world={world} />); expect(f.rollDiceConfirmed).toHaveBeenCalledOnce();
    await act(async () => { settle("done"); });
    const other = fixture(true); render(<TableCheckPanel session={other.session} world={world} />); expect(other.rollDiceConfirmed).not.toHaveBeenCalled();
  });
  it("waits for a solo investigator to click even after approval", async () => {
    const f = fixture(false);
    Object.assign(f.session, { room: { relayUrl: "local://solo" } });
    const request = { requestId: "solo-roll", characterId: "card", characterName: "森川", skillName: "博学", reason: "阅读碑文", requesterSeatId: "player", requestedAt: new Date().toISOString(), audience: { kind: "room" as const } };
    const authorization = { requestId: request.requestId, skillName: "博学", target: 70, requiredDifficulty: "hard" as const, bonusDice: 0, penaltyDice: 0, note: "批准", requesterSeatId: "player", authorizedAt: new Date().toISOString() };
    const world = { ...f.world, checkRequests: new Map([[request.requestId, request]]), checkAuthorizations: new Map([[request.requestId, authorization]]) };
    render(<TableCheckPanel session={f.session} world={world} />);
    const button = screen.getByRole("button", { name: "准备好了，掷骰" });
    expect(f.rollDiceConfirmed).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(f.rollDiceConfirmed).toHaveBeenCalledOnce());
  });
  it("offers KP approval in the chat request card and honors the requested hard difficulty", async () => {
    const f = fixture(true); const request = { requestId: "approve", characterId: "card", characterName: "森川", skillName: "博学", suggestedDifficulty: "hard" as const, proposedTarget: 70, reason: "阅读碑文", requesterSeatId: "player", requestedAt: new Date().toISOString(), audience: { kind: "room" as const } };
    render(<TableCheckRequestCard session={f.session} world={{ ...f.world, checkRequests: new Map([[request.requestId, request]]) }} requestId="approve" />);
    fireEvent.click(screen.getByRole("button", { name: "批准检定" }));
    await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "check.authorized", payload: expect.objectContaining({ target: 70, requiredDifficulty: "hard" }) })));
  });
  it("waits for the authority before returning to chat after an automatically ordered roll", async () => {
    const f = fixture(); const action = { kind: "checkTable.create" as const, id: "single", skill: "博学", reason: "我读出文字", participants: [{ seatId: "player", characterId: "card", characterName: "森川", target: 70, difficulty: "hard" as const, bonusDice: 0, penaltyDice: 0 }] };
    const state = applyCheckTableAction(f.world.tableChecks, action, { seatId: "keeper", role: "host", occurredAt: new Date().toISOString(), world: f.world });
    let settle!: (id: string) => void; f.rollDiceConfirmed.mockImplementation(() => new Promise((resolve) => { settle = resolve; })); const returned = vi.fn();
    render(<TableCheckPanel session={f.session} world={{ ...f.world, tableChecks: state }} onReturnToChat={returned} />);
    await waitFor(() => expect(f.rollDiceConfirmed).toHaveBeenCalledOnce()); expect(returned).not.toHaveBeenCalled();
    await act(async () => { settle("done"); }); expect(returned).toHaveBeenCalledWith("single");
  });
  it("shows result text for ordinary dice with animation disabled and hides it after two seconds", async () => {
    vi.useFakeTimers(); localStorage.setItem("coc-room.check-animation", "off"); const f = fixture();
    const ui = render(<TableCheckOverlay world={f.world} views={[]} />);
    const views = [{ view: "full", event: { type: "dice.result", eventId: "public-dice", occurredAt: new Date().toISOString(), sender: { seatId: "player", displayName: "森川" }, payload: { reason: "查看脚印", result: { kind: "standard", total: 4 } } } }] as unknown as RoomEventViewV2[];
    ui.rerender(<TableCheckOverlay world={f.world} views={views} />);
    expect(screen.getByLabelText("检定结果提示").textContent).toContain("查看脚印"); expect(screen.queryByText("⚄")).toBeNull();
    act(() => vi.advanceTimersByTime(2100)); expect(screen.queryByLabelText("检定结果提示")).toBeNull();
  });
  it("opens the newest-first pending list directly from the red dot and approves without a second panel", async () => {
    const f = fixture(true); const jump = vi.fn();
    const request = (id: string, day: number) => ({ requestId: id, characterId: "card", characterName: "森川", skillName: "博学", suggestedDifficulty: "hard" as const, proposedTarget: 70, reason: `附言${id}`, requesterSeatId: "player", requestedAt: new Date(2026, 10, day).toISOString(), audience: { kind: "room" as const } });
    const world = { ...f.world, tableChecks: { ...f.world.tableChecks, inbox: ["new", "old"] }, checkRequests: new Map([["old", request("old", 1)], ["new", request("new", 2)]]) };
    render(<TableCheckFloatingDice session={f.session} world={world} onReturnToChat={jump} />);
    fireEvent.click(screen.getByRole("button", { name: "展开骰子，2 条待批准检定" }));
    const list = screen.getByLabelText("待批准检定列表"); expect(list.textContent!.indexOf("附言new")).toBeLessThan(list.textContent!.indexOf("附言old"));
    fireEvent.click(screen.getAllByRole("button", { name: "直接批准" })[0]!);
    await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledWith(expect.objectContaining({ type: "check.authorized", payload: expect.objectContaining({ requestId: "new", requiredDifficulty: "hard", target: 70 }) })));
    fireEvent.click(screen.getAllByRole("button", { name: "跳到原消息" })[0]!); expect(jump).toHaveBeenCalledWith("new");
  });
  it("never mounts more than five result notices and ignores redacted results", () => {
    localStorage.setItem("coc-room.check-animation", "off");
    const f = fixture(); const ui = render(<TableCheckOverlay world={f.world} views={[]} />);
    const views = Array.from({ length: 6 }, (_, index) => ({ view: "full", event: { type: "dice.result", eventId: `result${index}`, occurredAt: new Date().toISOString(), sender: { seatId: "player", displayName: "森川" }, payload: { reason: `第${index}条`, result: { kind: "standard", total: 4 } } } })) as unknown as RoomEventViewV2[];
    ui.rerender(<TableCheckOverlay world={f.world} views={[...views, { view: "redacted" } as RoomEventViewV2]} />);
    expect(screen.queryByText(/第0条/)).toBeNull(); expect(screen.getByLabelText("检定结果提示").querySelectorAll("p").length).toBe(5);
  });
  it("plays animations one at a time, then shows independent short notices and leaves no idle timer", () => {
    vi.useFakeTimers(); const f = fixture(); const ui = render(<TableCheckOverlay world={f.world} views={[]} />);
    expect(vi.getTimerCount()).toBe(0);
    const views = [1, 2].map((index) => ({ view: "full", event: { type: "dice.result", eventId: `ordered-${index}`, occurredAt: new Date().toISOString(), sender: { seatId: "player", displayName: "森川" }, payload: { reason: `第${index}个演出`, result: { kind: "percentile", total: 35, check: { target: 60, requiredDifficulty: "hard", outcome: "regular", success: false } } } } })) as unknown as RoomEventViewV2[];
    ui.rerender(<TableCheckOverlay world={f.world} views={views} />);
    expect(screen.getByLabelText("检定掷骰演出").textContent).toContain("第1个演出");
    expect(screen.getByLabelText("检定掷骰演出").textContent).not.toContain("第2个演出");
    expect(screen.getByLabelText("检定掷骰演出").textContent).toContain("困难检定 ≤30");
    expect(screen.getByText("骰面：普通成功")).toBeTruthy(); expect(screen.getByText("未通过困难要求")).toBeTruthy();
    expect(screen.queryByLabelText("检定结果提示")).toBeNull();
    act(() => vi.advanceTimersByTime(1100));
    expect(screen.getByLabelText("检定结果提示").textContent).toContain("第1个演出");
    expect(screen.getByLabelText("检定掷骰演出").textContent).toContain("第2个演出");
    act(() => vi.advanceTimersByTime(1100));
    expect(screen.queryByLabelText("检定掷骰演出")).toBeNull();
    expect(screen.getByLabelText("检定结果提示").querySelectorAll("p").length).toBe(2);
    act(() => vi.advanceTimersByTime(2100));
    expect(screen.queryByLabelText("检定结果提示")).toBeNull(); expect(vi.getTimerCount()).toBe(0);
  });
});
