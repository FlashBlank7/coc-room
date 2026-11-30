// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, type TableCheck } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { TableCheckCard } from "./TableCheckPanel";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function setup(phase: TableCheck["phase"] = "choosing", count = 3) {
  const participants = ["林默", "夏", "周"].slice(0, count).map((characterName, index) => ({ seatId: `seat-${index}`, characterId: `character-${index}`, characterName, target: 60, difficulty: "regular" as const, bonusDice: 0, penaltyDice: 0 }));
  const check: TableCheck = { id: "multi-check", skill: "侦查", reason: "一起观察候车室", createdAt: new Date().toISOString(), participants, readySeatIds: phase === "ready" ? [] : participants.map((entry) => entry.seatId), choices: phase === "choosing" ? { "seat-1": 1, "seat-2": 1 } : {}, order: phase === "rolling" ? participants.map((entry) => entry.seatId) : [], phase, rolls: [], effects: [], ...(["ready", "choosing"].includes(phase) ? { deadline: new Date(Date.now() + 30_000).toISOString() } : {}) };
  const base = createRoomWorldStateV2("check-stage-room");
  const world = { ...base, tableChecks: { ...base.tableChecks, checks: new Map([[check.id, check]]) } };
  const submit = vi.fn(async () => undefined);
  const session = { isHost: false, localSeat: { seatId: "seat-0", role: "player", displayName: "林默" }, submitConfirmed: submit } as unknown as RoomSessionV2;
  return { check, world, submit, session };
}

describe("multiplayer check stage", () => {
  it("opens in a dialog with exactly N slots, right-hand initials and visible collisions; closing never submits", () => {
    const t = setup();
    render(<TableCheckCard session={t.session} world={t.world} checkId={t.check.id} />);
    fireEvent.click(screen.getByRole("button", { name: /打开多人检定台/ }));
    const dialog = screen.getByRole("dialog", { name: "多人检定台：侦查" });
    expect(within(dialog).getAllByTestId(/check-stage-position-/)).toHaveLength(3);
    expect(within(dialog).getByRole("timer")).toHaveTextContent("30 秒");
    expect(within(dialog).getByLabelText("夏的头像")).toHaveTextContent("夏");
    expect(within(dialog).getByLabelText("周的头像")).toHaveTextContent("周");
    expect(within(dialog).getByText(/撞位 · 2 人/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭检定台，回到聊天" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(t.submit).not.toHaveBeenCalled();
  });

  it("chooses through the existing authoritative action and Escape preserves the progress", () => {
    const t = setup(); render(<TableCheckCard session={t.session} world={t.world} checkId={t.check.id} />);
    fireEvent.click(screen.getByRole("button", { name: /打开多人检定台/ }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "选择检定席位 2" }));
    expect(t.submit).toHaveBeenCalledWith({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.choose", id: t.check.id, position: 2 } } });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(t.submit).toHaveBeenCalledTimes(1);
    expect(t.check.choices["seat-1"]).toBe(1);
  });

  it("shows preparation, preserves the single-person path and hides as soon as rolling starts", async () => {
    const t = setup("ready"); const ui = render(<TableCheckCard session={t.session} world={t.world} checkId={t.check.id} />);
    fireEvent.click(screen.getByRole("button", { name: /打开多人检定台/ }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("0 / 3 位已就绪")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "我已就绪" }));
    expect(t.submit).toHaveBeenCalledWith({ type: "table.action", audience: { kind: "room" }, payload: { action: { kind: "checkTable.ready", id: t.check.id } } });
    const rolling = setup("rolling");
    ui.rerender(<TableCheckCard session={rolling.session} world={rolling.world} checkId={rolling.check.id} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    const single = setup("ready", 1);
    ui.rerender(<TableCheckCard session={single.session} world={single.world} checkId={single.check.id} />);
    expect(screen.queryByRole("button", { name: /打开多人检定台/ })).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "我已就绪" })).toBeEnabled());
  });

  it("starts countdown timers only during phases with a deadline, never for finished historical cards", () => {
    const timer = vi.spyOn(globalThis, "setInterval"); const clear = vi.spyOn(globalThis, "clearInterval");
    const complete = setup("complete"); const ui = render(<TableCheckCard session={complete.session} world={complete.world} checkId={complete.check.id} />);
    expect(timer).not.toHaveBeenCalled();
    const ready = setup("ready"); ui.rerender(<TableCheckCard session={ready.session} world={ready.world} checkId={ready.check.id} />);
    expect(timer).toHaveBeenCalledTimes(1);
    ui.rerender(<TableCheckCard session={complete.session} world={complete.world} checkId={complete.check.id} />);
    expect(clear).toHaveBeenCalledTimes(1);
  });
});
