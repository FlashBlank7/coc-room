// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyCheckTableAction, createRoomWorldStateV2, type AssetDescriptorV1, type CheckRequestV2, type Coc7Character, type RoomEventViewV2, type RoomWorldStateV2, type TableCheck } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { TableCheckComposer, parseTableCheckDrop, submitReplacingCheck, TABLE_SKILL_DRAG_MIME, type TableCheckComposerHandle } from "./TableCheckComposer";
import { registerCheckEffectPlugin, useRegisteredCheckEffectPlugin, TableCheckOverlay, TableCheckPanel, TableCheckRequestCard, type CheckEffectPlugin, type TableCheckAnimationProps } from "./TableCheckPanel";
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
  it("resolves selected participants' seat avatars, ignores artifact pictures, and falls back after media errors or seat changes", async () => {
    const f = fixture();
    const avatar: AssetDescriptorV1 = { schemaVersion: 1, assetId: "seat-avatar", mediaType: "image/png", byteLength: 10 };
    const participant = { seatId: "player", characterId: "card", characterName: "森川", target: 70, difficulty: "regular", bonusDice: 0, penaltyDice: 0 } as const;
    const check: TableCheck = { id: "avatars", skill: "博学", reason: "阅读碑文", createdAt: new Date().toISOString(), participants: [participant, { ...participant, seatId: "other", characterId: "other-card", characterName: "方平" }], readySeatIds: ["player", "other"], choices: { player: 1, other: 1 }, order: [], phase: "choosing", rolls: [], effects: f.world.tableChecks.effects };
    const seat = { tableSeatId: "seat", name: "席位", keeperSeatId: "keeper", occupantSeatId: "player", characterId: "card", avatar };
    const world: RoomWorldStateV2 = {
      ...f.world, tableSeats: new Map([[seat.tableSeatId, seat]]),
      tableChecks: { ...f.world.tableChecks, checks: new Map([[check.id, check]]) },
      artifacts: new Map([["decoy", {
        schemaVersion: 2, artifactId: "decoy", revision: 1, kind: "image", title: "关联图片", description: "", body: "",
        attachments: [], sourceEntityId: "card", audience: { kind: "room" }, asset: { ...avatar, assetId: "wrong-artifact" },
        locked: false, archived: false, extensions: {},
      }]]),
    };
    let resolve!: (url: string) => void;
    const resolver = vi.fn().mockImplementation(() => new Promise<string>((done) => { resolve = done; }));
    const ui = render(<TableCheckPanel session={f.session} world={world} resolveAsset={resolver} />);
    fireEvent.click(screen.getByRole("button", { name: "打开多人检定台 · 选择掷骰顺序" }));
    expect(screen.getByLabelText("森川的头像").textContent).toBe("森");
    await waitFor(() => expect(resolver).toHaveBeenCalledWith(avatar));
    await act(async () => { resolve("blob:seat-avatar"); });
    expect(screen.getByRole("img", { name: "森川" }).getAttribute("src")).toBe("blob:seat-avatar");
    expect(screen.getByLabelText("方平的头像").textContent).toBe("方");
    fireEvent.error(screen.getByRole("img", { name: "森川" }));
    expect(screen.queryByRole("img", { name: "森川" })).toBeNull();
    const changed = { ...world, tableSeats: new Map([[seat.tableSeatId, { ...seat, avatar: { ...avatar, assetId: "replacement-avatar" } }]]) };
    ui.rerender(<TableCheckPanel session={f.session} world={changed} resolveAsset={resolver} />);
    await waitFor(() => expect(resolver).toHaveBeenCalledTimes(2));
    const replaced = { ...changed, tableSeats: new Map([[seat.tableSeatId, { ...seat, occupantSeatId: "replacement" }]]) };
    ui.rerender(<TableCheckPanel session={f.session} world={replaced} resolveAsset={resolver} />);
    await act(async () => { resolve("blob:stale-avatar"); });
    expect(screen.queryByRole("img", { name: "森川" })).toBeNull();
    expect(resolver.mock.calls.every(([asset]) => asset.assetId !== "wrong-artifact")).toBe(true);
  });
  it("keeps distinct original reason and approach in request cards, effects and result notices", () => {
    vi.useFakeTimers(); const f = fixture();
    const request: CheckRequestV2 = { requestId: "words", characterId: "card", characterName: "森川", skillName: "博学", reason: "原始附言", approach: "行动方法", requesterSeatId: "player", requestedAt: new Date().toISOString(), audience: { kind: "room" } };
    const world = { ...f.world, checkRequests: new Map([[request.requestId, request]]) };
    const ui = render(<TableCheckRequestCard session={f.session} world={world} requestId={request.requestId} />);
    expect(screen.getByRole("article", { name: "检定申请：博学" }).textContent).toContain("原始附言\n行动方法");
    const views = [{ view: "full", event: { type: "dice.result", eventId: "words-result", occurredAt: new Date().toISOString(), sender: { seatId: "player", displayName: "森川" }, payload: { checkRequestId: request.requestId, reason: "骰子附言", result: { kind: "standard", total: 4 } } } }] as unknown as RoomEventViewV2[];
    ui.unmount();
    const results = render(<TableCheckOverlay world={world} views={[]} />);
    results.rerender(<TableCheckOverlay world={world} views={views} />);
    expect(screen.getByLabelText("检定掷骰演出").textContent).toContain("原始附言\n行动方法");
    act(() => vi.advanceTimersByTime(1100));
    expect(screen.getByLabelText("检定结果提示").textContent).toContain("原始附言\n行动方法");
  });
  it("reacts to registered effects and restores the previous registration with lifecycle cleanup", () => {
    vi.useFakeTimers(); const f = fixture();
    let finish!: () => void; const cleanupEffect = vi.fn();
    const first: CheckEffectPlugin = { id: "first", mount: vi.fn() };
    const second: CheckEffectPlugin = { id: "second", mount: vi.fn((host: HTMLElement, _payload: TableCheckAnimationProps, done: () => void) => { host.append(document.createElement("canvas")); finish = done; return cleanupEffect; }) };
    function RegisteredResults({ views = [] }: { views?: RoomEventViewV2[] }) {
      const effect = useRegisteredCheckEffectPlugin();
      return <><span data-testid="registered-effect">{effect?.id}</span><TableCheckOverlay world={f.world} views={views} effectPlugin={effect} /></>;
    }
    const ui = render(<RegisteredResults />);
    let removeFirst!: () => void; let removeSecond!: () => void;
    try {
      act(() => { removeFirst = registerCheckEffectPlugin(first); });
      expect(screen.getByTestId("registered-effect").textContent).toBe("first");
      act(() => { removeSecond = registerCheckEffectPlugin(second); });
      const views = [{ view: "full", event: { type: "dice.result", eventId: "plugin-result", occurredAt: new Date().toISOString(), sender: { seatId: "player", displayName: "森川" }, payload: { reason: "插件结果", result: { kind: "standard", total: 4 } } } }] as unknown as RoomEventViewV2[];
      ui.rerender(<RegisteredResults views={views} />);
      expect(second.mount).toHaveBeenCalledOnce();
      expect(ui.container.querySelector('[data-check-effect="second"] canvas')).toBeTruthy();
      act(() => finish());
      expect(cleanupEffect).toHaveBeenCalledOnce();
      expect(screen.getByLabelText("检定结果提示").textContent).toContain("插件结果");
      act(() => { removeSecond(); removeSecond(); });
      expect(screen.getByTestId("registered-effect").textContent).toBe("first");
      act(() => removeFirst());
      expect(screen.getByTestId("registered-effect").textContent).toBe("");
    } finally { act(() => { removeSecond?.(); removeFirst?.(); }); }
  });
  it("requires an explicit skill for legacy KP-decides placeholders", () => {
    const f = fixture(true);
    const request: CheckRequestV2 = { requestId: "placeholder", characterId: "card", characterName: "森川", skillName: "由 KP 决定", suggestedSkillName: "由 KP 决定", proposedTarget: 70, reason: "行动附言", requesterSeatId: "player", requestedAt: new Date().toISOString(), audience: { kind: "room" } };
    render(<TableCheckRequestCard session={f.session} world={{ ...f.world, checkRequests: new Map([[request.requestId, request]]) }} requestId={request.requestId} />);
    expect(screen.getByLabelText("批准检定项目")).toHaveProperty("value", "");
    expect(screen.getByRole("button", { name: "批准检定" })).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("批准检定项目"), { target: { value: "博学" } });
    expect(screen.getByRole("button", { name: "批准检定" })).toHaveProperty("disabled", false);
  });
  it("caps batch result notices at five layout rows and two absolute exits", () => {
    vi.useFakeTimers(); localStorage.setItem("coc-room.check-animation", "off"); const f = fixture();
    const ui = render(<TableCheckOverlay world={f.world} views={[]} />);
    const views = Array.from({ length: 50 }, (_, index) => ({ view: "full", event: { type: "dice.result", eventId: `batch-${index}`, occurredAt: new Date().toISOString(), sender: { seatId: "player", displayName: "森川" }, payload: { reason: `批量${index}`, result: { kind: "standard", total: 4 } } } })) as unknown as RoomEventViewV2[];
    ui.rerender(<TableCheckOverlay world={f.world} views={views} />);
    const notices = screen.getByLabelText("检定结果提示");
    expect(notices.classList.contains("relative")).toBe(true);
    expect(notices.querySelectorAll("p:not([data-exit])").length).toBe(5);
    expect(notices.querySelectorAll("p[data-exit]").length).toBe(2);
    for (const exit of notices.querySelectorAll("p[data-exit]")) {
      expect(exit.classList.contains("absolute")).toBe(true);
      expect(exit.classList.contains("pointer-events-none")).toBe(true);
    }
    act(() => vi.advanceTimersByTime(2050));
    expect(notices.querySelectorAll("p:not([data-exit])").length).toBe(0);
    expect(notices.querySelectorAll("p[data-exit]").length).toBe(2);
    expect(notices.classList.contains("mt-1")).toBe(false);
    act(() => vi.advanceTimersByTime(350));
    expect(screen.queryByLabelText("检定结果提示")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("submits replacements before withdrawing pending requests and leaves approved races intact", async () => {
    const f = fixture(); Object.assign(f.session, { world: f.world });
    const previous: CheckRequestV2 = { requestId: "old", characterId: "card", characterName: "森川", skillName: "博学", reason: "旧附言", requesterSeatId: "player", requestedAt: new Date().toISOString(), audience: { kind: "room" } };
    const proposal = { type: "check.requested", audience: { kind: "room" }, payload: { requestId: "new", characterId: "card", characterName: "森川", skillName: "博学", reason: "新附言" } } as const;
    let submitted!: (id: string) => void;
    f.submitConfirmed.mockImplementationOnce(() => new Promise<string>((done) => { submitted = done; }));
    const pending = submitReplacingCheck(f.session, proposal, previous);
    expect(f.submitConfirmed).toHaveBeenCalledTimes(1);
    submitted("new"); await expect(pending).resolves.toBeUndefined();
    expect(f.submitConfirmed).toHaveBeenNthCalledWith(2, expect.objectContaining({ type: "check.closed", payload: expect.objectContaining({ requestId: "old", onlyIfPending: true }) }));
    f.submitConfirmed.mockClear();
    f.submitConfirmed.mockImplementationOnce(async () => {
      Object.assign(f.session, { world: { ...f.world, checkAuthorizations: new Map([["old", { requestId: "old" }]]) } });
      return "new";
    });
    await expect(submitReplacingCheck(f.session, proposal, previous)).resolves.toBeUndefined();
    expect(f.submitConfirmed).toHaveBeenCalledTimes(1);
  });
  it("keeps the old request on replacement failure and only warns for unrelated cancellation failures", async () => {
    const f = fixture(); Object.assign(f.session, { world: f.world });
    const previous: CheckRequestV2 = { requestId: "old", characterId: "card", characterName: "森川", skillName: "博学", reason: "旧附言", requesterSeatId: "player", requestedAt: new Date().toISOString(), audience: { kind: "room" } };
    const proposal = { type: "check.requested", audience: { kind: "room" }, payload: { requestId: "new", characterId: "card", characterName: "森川", skillName: "博学", reason: "新附言" } } as const;
    f.submitConfirmed.mockRejectedValueOnce(new Error("新申请被拒"));
    await expect(submitReplacingCheck(f.session, proposal, previous)).rejects.toThrow("新申请被拒");
    expect(f.submitConfirmed).toHaveBeenCalledTimes(1);
    for (const message of ["该检定申请已被 KP 批准，无法作为待批替换撤回", "check old was already closed"]) {
      f.submitConfirmed.mockResolvedValueOnce("new").mockRejectedValueOnce(new Error(message));
      await expect(submitReplacingCheck(f.session, proposal, previous)).resolves.toBeUndefined();
    }
    f.submitConfirmed.mockResolvedValueOnce("new").mockRejectedValueOnce(new Error("连接中断"));
    await expect(submitReplacingCheck(f.session, proposal, previous)).resolves.toBe("新申请已发出。上一项可能仍在等待裁定，请在「当前行动」中确认。");
  });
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
    act(() => vi.advanceTimersByTime(2050));
    expect(screen.getByLabelText("检定结果提示").querySelector('[data-exit="expired"]')).toBeTruthy();
    act(() => vi.advanceTimersByTime(350));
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
  it("requires manual confirm-to-roll, deduplicates while in-flight across rerenders and remounts, and never rolls for another player", async () => {
    const f = fixture(); const request = { requestId: "request", characterId: "card", characterName: "森川", skillName: "博学", suggestedDifficulty: "hard" as const, reason: "辨识文字", requesterSeatId: "player", requestedAt: new Date().toISOString(), audience: { kind: "room" as const } };
    const authorization = { requestId: request.requestId, skillName: "博学", target: 70, requiredDifficulty: "hard" as const, bonusDice: 0, penaltyDice: 0, note: "批准", requesterSeatId: "player", authorizedAt: new Date().toISOString() };
    const world: RoomWorldStateV2 = { ...f.world, checkRequests: new Map([[request.requestId, request]]), checkAuthorizations: new Map([[request.requestId, authorization]]) };
    let settle!: (id: string) => void; f.rollDiceConfirmed.mockImplementation(() => new Promise((resolve) => { settle = resolve; }));
    const ui = render(<TableCheckPanel session={f.session} world={world} />);
    expect(f.rollDiceConfirmed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认本人掷骰" }));
    await waitFor(() => expect(f.rollDiceConfirmed).toHaveBeenCalledOnce());
    expect((screen.getByRole("button", { name: "正在掷骰…" }) as HTMLButtonElement).disabled).toBe(true);
    ui.rerender(<TableCheckPanel session={f.session} world={{ ...world }} />); ui.unmount();
    render(<TableCheckPanel session={f.session} world={world} />); expect(f.rollDiceConfirmed).toHaveBeenCalledOnce();
    expect((screen.getByRole("button", { name: "正在掷骰…" }) as HTMLButtonElement).disabled).toBe(true);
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
    const button = screen.getByRole("button", { name: "确认本人掷骰" });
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
  it("waits for manual confirm and authority before returning to chat on a single-target table check", async () => {
    const f = fixture(); const action = { kind: "checkTable.create" as const, id: "single", skill: "博学", reason: "我读出文字", participants: [{ seatId: "player", characterId: "card", characterName: "森川", target: 70, difficulty: "hard" as const, bonusDice: 0, penaltyDice: 0 }] };
    const state = applyCheckTableAction(f.world.tableChecks, action, { seatId: "keeper", role: "host", occurredAt: new Date().toISOString(), world: f.world });
    let settle!: (id: string) => void; f.rollDiceConfirmed.mockImplementation(() => new Promise((resolve) => { settle = resolve; })); const returned = vi.fn();
    render(<TableCheckPanel session={f.session} world={{ ...f.world, tableChecks: state }} onReturnToChat={returned} />);
    expect(f.rollDiceConfirmed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认掷骰并回到聊天" }));
    await waitFor(() => expect(f.rollDiceConfirmed).toHaveBeenCalledOnce()); expect(returned).not.toHaveBeenCalled();
    await act(async () => { settle("done"); }); expect(returned).toHaveBeenCalledWith("single");
  });
  it("shows result text for ordinary dice with animation disabled and fades out after two seconds", async () => {
    vi.useFakeTimers(); localStorage.setItem("coc-room.check-animation", "off"); const f = fixture();
    const ui = render(<TableCheckOverlay world={f.world} views={[]} />);
    const views = [{ view: "full", event: { type: "dice.result", eventId: "public-dice", occurredAt: new Date().toISOString(), sender: { seatId: "player", displayName: "森川" }, payload: { reason: "查看脚印", result: { kind: "standard", total: 4 } } } }] as unknown as RoomEventViewV2[];
    ui.rerender(<TableCheckOverlay world={f.world} views={views} />);
    expect(screen.getByLabelText("检定结果提示").textContent).toContain("查看脚印"); expect(screen.queryByText("⚄")).toBeNull();
    act(() => vi.advanceTimersByTime(2050));
    expect(screen.getByLabelText("检定结果提示").querySelector('[data-exit="expired"]')).toBeTruthy();
    act(() => vi.advanceTimersByTime(350));
    expect(screen.queryByLabelText("检定结果提示")).toBeNull();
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
  it("evicts oldest notice smoothly when exceeding five active result notices and ignores redacted results", () => {
    vi.useFakeTimers();
    localStorage.setItem("coc-room.check-animation", "off");
    const f = fixture(); const ui = render(<TableCheckOverlay world={f.world} views={[]} />);
    const views = Array.from({ length: 6 }, (_, index) => ({ view: "full", event: { type: "dice.result", eventId: `result${index}`, occurredAt: new Date().toISOString(), sender: { seatId: "player", displayName: "森川" }, payload: { reason: `第${index}条`, result: { kind: "standard", total: 4 } } } })) as unknown as RoomEventViewV2[];
    ui.rerender(<TableCheckOverlay world={f.world} views={[...views, { view: "redacted" } as RoomEventViewV2]} />);
    expect(screen.getByLabelText("检定结果提示").querySelector('[data-exit="evicted"]')?.textContent).toContain("第0条");
    expect(screen.getByLabelText("检定结果提示").querySelectorAll("p:not([data-exit])").length).toBe(5);
    act(() => vi.advanceTimersByTime(350));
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
    act(() => vi.advanceTimersByTime(2050));
    expect(screen.getByLabelText("检定结果提示").querySelectorAll('[data-exit="expired"]').length).toBe(2);
    act(() => vi.advanceTimersByTime(350));
    expect(screen.queryByLabelText("检定结果提示")).toBeNull(); expect(vi.getTimerCount()).toBe(0);
  });
});
