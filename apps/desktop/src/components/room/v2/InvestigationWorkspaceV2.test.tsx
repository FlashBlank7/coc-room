// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  asModulePackageV1View, modulePackageV2Schema, isEntityOnStageV2,
  createRoomWorldStateV2, HostEventSequencerV2, createRoomCommandV2, type RoomEventProposalV2, type SeatV2, type TableSeatV2,
  type AssetDescriptorV1,
  type BoardV1,
  type Coc7Character,
  type ModulePackageV1,
  type RoomArtifactV2,
  type RoomEntityV2,
} from "@coc-room/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { BOARD_EXTERNAL_DROP_MIME } from "./board-constants";
import {
  attachEntityPresentationV2,
  CheckNegotiationV2,
  KeeperModuleWorkbenchV2,
  PublicClueBoardV2,
} from "./InvestigationWorkspaceV2";
import { detectSceneEntriesV2 } from "./investigation-workspace-helpers";

afterEach(cleanup);

describe("immersive V2 investigation workspace", () => {
  it.each(["other-module", "other-revision", "same-source"])("matches board scene placement by complete module identity: %s", (identity) => {
    const world = createRoomWorldStateV2(`room-source-identity-${identity}`);
    const modulePackage = moduleFixture();
    const scene = entity("canvas-scene", "scene", "同名场景", { sourceRef: {
      moduleId: identity === "other-module" ? "another-module" : modulePackage.moduleId,
      revision: identity === "other-revision" ? modulePackage.revision + 1 : modulePackage.revision,
      kind: "scene", id: modulePackage.scenes[0]!.id,
    } });
    (world.entities as Map<string, RoomEntityV2>).set(scene.entityId, scene);
    const board = mapBoard();
    board.items = [item("canvas-scene-item", scene.entityId, { x: 800, y: 450 }, { width: 420, height: 260 }, true)];
    const session = { isHost: true, world, localSeat: { seatId: "host", role: "host" }, submitConfirmed: vi.fn() } as unknown as RoomSessionV2;
    render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} board={board} session={session} />);
    const button = screen.getByRole("button", { name: `模组场景：${modulePackage.scenes[0]!.name}` });
    expect(button.textContent).toContain(identity === "same-source" ? "已放到地图" : "拖到地图");
    expect(screen.getByLabelText("舞台公开名称").getAttribute("value")).toBe(identity === "same-source" ? scene.name : modulePackage.scenes[0]!.name);
  });

  it("lets KP write a missing NPC introduction on the spot, recover it after navigation, and publish only that text", async () => {
    const world = createRoomWorldStateV2("room-inline-npc-draft");
    const modulePackage = moduleFixture();
    const npc = modulePackage.npcs[0]!;
    npc.playerDescription = undefined;
    const active = entity("scene-inline-npc", "scene", "后台唱片室", { sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-source" } });
    (world.entities as Map<string, RoomEntityV2>).set(active.entityId, active);
    (world as { activeSceneEntityId?: string }).activeSceneEntityId = active.entityId;
    const submitConfirmed = vi.fn().mockResolvedValue("confirmed");
    const session = { isHost: true, world, localSeat: { seatId: "seat-host", role: "host" }, submitConfirmed } as unknown as RoomSessionV2;
    const view = render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: /人物牌堆/ }));
    const label = `玩家可见介绍：${npc.name}`;
    const input = screen.getByLabelText(label) as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    expect(input.value).toBe("");
    expect(input.value).not.toContain(npc.motivation);
    fireEvent.change(input, { target: { value: "她抱着一把三味线，抬头望向你们。" } });
    expect(submitConfirmed).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "让 TA 登场" }).hasAttribute("disabled")).toBe(false);
    // Wait for the actual local repository write, then navigate away and back.
    const { getRepository } = await import("../../../data/repository");
    const repository = await getRepository();
    const key = `room-publication:${JSON.stringify([world.roomId, modulePackage.moduleId, modulePackage.revision])}`;
    await waitFor(async () => expect(await repository.getSetting(key)).toContain("三味线"));
    view.unmount();
    render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: /人物牌堆/ }));
    await waitFor(() => expect((screen.getByLabelText(label) as HTMLTextAreaElement).value).toBe("她抱着一把三味线，抬头望向你们。"));
    session.publishPublicEntityProfile = submitConfirmed;
    session.setNpcStagePresence = vi.fn().mockResolvedValue("sent");
    fireEvent.click(screen.getByRole("button", { name: "让 TA 登场" }));
    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledOnce());
    expect(submitConfirmed.mock.calls[0]![0].description).toBe("她抱着一把三味线，抬头望向你们。");
    expect(JSON.stringify(submitConfirmed.mock.calls)).not.toContain(npc.motivation);
    expect(JSON.stringify(submitConfirmed.mock.calls)).not.toContain(npc.description);
    expect(modulePackage.npcs[0]!.playerDescription).toBeUndefined();
  });

  it("detects a character token entering a scene zone without publishing hidden module text", () => {
    const world = createRoomWorldStateV2("room-immersive");
    const scene = entity("scene-room", "scene", "唱片室", { sourceRef: { id: "scene-source", kind: "scene" } });
    const character = entity("entity-reporter", "character", "林默", { characterId: "character-reporter", ownerSeatId: "seat-player" });
    (world.entities as Map<string, RoomEntityV2>).set(scene.entityId, scene);
    (world.entities as Map<string, RoomEntityV2>).set(character.entityId, character);
    const board = mapBoard();
    board.items = [
      item("item-scene", scene.entityId, { x: 800, y: 450 }, { width: 420, height: 260 }, true),
      item("item-character", character.entityId, { x: 800, y: 450 }, { width: 130, height: 130 }, false),
    ];

    const entries = detectSceneEntriesV2(world, board);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.characters[0]?.entity.name).toBe("林默");
    expect(JSON.stringify(entries)).not.toContain("keeperNotes");
  });

  it("lets the player execute exactly the parameters authorized by KP", async () => {
    const world = createRoomWorldStateV2("room-check");
    const character = investigator();
    (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
    (world.checkRequests as Map<string, never>).set("check-spot", {
      requestId: "check-spot",
      characterId: character.id,
      characterName: character.name,
      skillName: "侦查",
      proposedTarget: 60,
      reason: "检查唱片机夹层",
      requesterSeatId: "seat-player",
      requestedAt: "2026-08-29T00:00:00.000Z",
    } as never);
    (world.checkAuthorizations as Map<string, never>).set("check-spot", {
      requestId: "check-spot",
      target: 60,
      requiredDifficulty: "hard",
      bonusDice: 1,
      penaltyDice: 0,
      note: "可以",
      requesterSeatId: "seat-player",
      authorizedAt: "2026-08-29T00:00:01.000Z",
    } as never);
    const rollDice = vi.fn().mockResolvedValue("command-roll");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, rollDice, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);
    expect(screen.getByRole("heading", { name: "KP 已允许你掷骰" })).toBeTruthy();

    // The player must see the full terms of the ruling — the risk note and
    // the bonus/penalty dice — before deciding to roll, not after the result.
    const readyCard = screen.getByLabelText("KP 已允许的检定");
    expect(readyCard.textContent).toContain("KP 已允许：侦查 60 · 困难 · 1 个奖励骰");
    expect(readyCard.textContent).toContain("KP 补充：可以");

    fireEvent.click(screen.getByRole("button", { name: "掷骰：侦查（60）" }));

    await waitFor(() => expect(rollDice).toHaveBeenCalledWith({
      expression: "1d100",
      reason: "侦查：检查唱片机夹层",
      bonusDice: 1,
      penaltyDice: 0,
      target: 60,
      requiredDifficulty: "hard",
      checkRequestId: "check-spot",
    }));
  });

  it("keeps the roll locked through the relay round-trip and ignores a second click", async () => {
    const world = regularReadyCheckWorld();
    let settleRoll: ((commandId: string) => void) | undefined;
    const rollDice = vi.fn().mockImplementation(() => new Promise<string>((resolve) => { settleRoll = resolve; }));
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, rollDice, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    const view = render(<CheckNegotiationV2 world={world} session={session} />);
    const rollButton = screen.getByRole("button", { name: "掷骰：侦查（60）" });
    fireEvent.click(rollButton);
    // A frantic double-click during the same tick must not send a second
    // command — the host would reject it as an "already rolled" conflict.
    fireEvent.click(rollButton);
    expect(rollDice).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "正在掷骰…" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "放弃这次检定" }).hasAttribute("disabled")).toBe(true);

    // For a player, rollDice resolves when the command reaches the transport,
    // not when the dice.result lands. The button must stay locked after that.
    settleRoll?.("command-roll");
    await waitFor(() => expect(screen.getByRole("button", { name: "正在掷骰…" }).hasAttribute("disabled")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "正在掷骰…" }));
    expect(rollDice).toHaveBeenCalledTimes(1);

    // Once the relayed dice.result resolves the authorization, the card leaves
    // the ready list entirely.
    const resolvedWorld = regularReadyCheckWorld({ resolvedByEventId: "event-roll", resolvedSuccess: true });
    view.rerender(<CheckNegotiationV2 world={resolvedWorld} session={session} />);
    expect(screen.queryByRole("button", { name: "正在掷骰…" })).toBeNull();
    expect(screen.queryByLabelText("KP 已允许的检定")).toBeNull();
  });

  it("re-enables the roll and shows the reason when the submit itself fails", async () => {
    const world = regularReadyCheckWorld();
    const rollDice = vi.fn().mockRejectedValue(new Error("房主当前离线，房间已暂停"));
    const onError = vi.fn();
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, rollDice, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} onError={onError} />);
    fireEvent.click(screen.getByRole("button", { name: "掷骰：侦查（60）" }));

    await waitFor(() => expect(onError).toHaveBeenCalledWith("房主当前离线，房间已暂停"));
    expect(screen.getByRole("button", { name: "掷骰：侦查（60）" }).hasAttribute("disabled")).toBe(false);
  });

  it("lets the player walk away from an authorized regular check before rolling", async () => {
    const world = regularReadyCheckWorld();
    const submitConfirmed = vi.fn().mockResolvedValue("check-abandoned");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, rollDice: vi.fn(), submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: "放弃这次检定" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith({
      type: "check.closed",
      audience: { kind: "room" },
      payload: {
        requestId: "check-spot",
        outcome: "cancelled",
        note: "调查员放弃了这次检定。",
      },
    }));
  });

  it("lets KP withdraw a mistaken ruling that is still waiting for the roll", async () => {
    const world = regularReadyCheckWorld();
    const submitConfirmed = vi.fn().mockResolvedValue("ruling-withdrawn");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);
    const waitingRow = screen.getByLabelText("等待掷骰：林默");
    expect(waitingRow.textContent).toContain("林默 · 侦查 60 · 困难 · 1 个奖励骰");
    fireEvent.click(within(waitingRow).getByRole("button", { name: "撤回裁定" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith({
      type: "check.closed",
      audience: { kind: "room" },
      payload: {
        requestId: "check-spot",
        outcome: "cancelled",
        note: "KP 撤回了这次裁定；请重新提交行动，再由 KP 重新裁定。",
      },
    }));
  });

  it("does not show the waiting-for-roll ruling list once the dice have landed", () => {
    const world = regularReadyCheckWorld({ resolvedByEventId: "event-roll", resolvedSuccess: true });
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);

    expect(screen.queryByLabelText("等待掷骰：林默")).toBeNull();
    expect(screen.queryByRole("button", { name: "撤回裁定" })).toBeNull();
  });

  it("translates a raw host-side reducer race into an understandable reason", async () => {
    const world = createRoomWorldStateV2("room-host-reducer-error");
    const character = investigator();
    (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
    (world.checkRequests as Map<string, never>).set("check-obvious", {
      requestId: "check-obvious",
      characterId: character.id,
      characterName: character.name,
      skillName: "侦查",
      proposedTarget: 60,
      reason: "查看桌面上没有遮挡的信件",
      requesterSeatId: "seat-player",
      requestedAt: "2026-08-29T00:00:00.000Z",
      audience: { kind: "room" },
    } as never);
    // The host commits to its local reducer, so a race (the investigator just
    // withdrew) rejects with a raw English error rather than a classified one.
    const submitConfirmed = vi.fn().mockRejectedValue(new Error("check check-obvious was closed"));
    const onError = vi.fn();
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} onError={onError} />);
    fireEvent.change(screen.getByLabelText("直接结果：林默"), { target: { value: "信件就在桌面上。" } });
    fireEvent.click(screen.getByRole("button", { name: "无需掷骰，直接给出结果" }));

    await waitFor(() => expect(onError).toHaveBeenCalledWith("这项行动刚刚被撤回或已经结束，不需要再处理它。"));
  });

  it("falls back to showing an unknown host-side failure instead of hiding it", async () => {
    const world = createRoomWorldStateV2("room-host-unknown-error");
    const character = investigator();
    (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
    (world.checkRequests as Map<string, never>).set("check-odd", {
      requestId: "check-odd",
      characterId: character.id,
      characterName: character.name,
      skillName: "侦查",
      proposedTarget: 60,
      reason: "翻查抽屉",
      requesterSeatId: "seat-player",
      requestedAt: "2026-08-29T00:00:00.000Z",
      audience: { kind: "room" },
    } as never);
    const submitConfirmed = vi.fn().mockRejectedValue(new Error("sequencer storage exploded"));
    const onError = vi.fn();
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} onError={onError} />);
    fireEvent.change(screen.getByLabelText("直接结果：林默"), { target: { value: "抽屉里只有旧报纸。" } });
    fireEvent.click(screen.getByRole("button", { name: "无需掷骰，直接给出结果" }));

    await waitFor(() => expect(onError).toHaveBeenCalledWith("刚才的操作没有完成：sequencer storage exploded"));
  });

  it("allows another ordinary action without requiring a separate narration record", () => {
    const world = pushCheckWorld("successful");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    const view = render(<CheckNegotiationV2 world={world} session={session} waitingForKeeperOutcome />);

    expect(screen.getByRole("heading", { name: "检定已完成，可以继续行动" })).toBeTruthy();
    expect(screen.getByText(/结果明确后可以继续行动/)).toBeTruthy();
    expect(screen.getByLabelText("你想怎么做")).toBeTruthy();

    view.rerender(<CheckNegotiationV2 world={world} session={session} waitingForKeeperOutcome={false} />);
    expect(screen.getByRole("heading", { name: "你想怎么做？" })).toBeTruthy();
    expect(screen.getByLabelText("你想怎么做")).toBeTruthy();
  });

  it("asks KP about an intended action using the value on the character sheet", async () => {
    const world = createRoomWorldStateV2("room-check-request");
    const character = investigator();
    (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
    const submitConfirmed = vi.fn().mockResolvedValue("check-request");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);
    expect(screen.queryByLabelText("检定建议目标")).toBeNull();
    fireEvent.change(screen.getByLabelText("行动目标"), { target: { value: "确认唱片机是否被动过" } });
    fireEvent.change(screen.getByLabelText("你想怎么做"), { target: { value: "贴近唱片机检查拆卸痕迹" } });
    fireEvent.change(screen.getByLabelText("使用技能或属性"), { target: { value: "skill:skill-spot" } });
    expect(screen.getByRole("heading", { name: "你想怎么做？" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "请 KP 裁定" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledTimes(1));
    expect(submitConfirmed.mock.calls[0]?.[0]).toMatchObject({
      type: "check.requested",
      audience: { kind: "room" },
      payload: {
        characterId: character.id,
        characterName: character.name,
        skillName: "侦查",
        proposedTarget: 60,
        reason: "贴近唱片机检查拆卸痕迹",
        goal: "确认唱片机是否被动过",
        approach: "贴近唱片机检查拆卸痕迹",
        suggestedSkillName: "侦查",
      },
    });
  });

  it("lets KP correct the target and set difficulty, risk note, and a penalty die", async () => {
    const world = createRoomWorldStateV2("room-check-ruling");
    const character = investigator();
    (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
    (world.checkRequests as Map<string, never>).set("check-ruling", {
      requestId: "check-ruling",
      characterId: character.id,
      characterName: character.name,
      skillName: "侦查",
      proposedTarget: 60,
      reason: "在暴雨里辨认远处的人影",
      requesterSeatId: "seat-player",
      requestedAt: "2026-08-29T00:00:00.000Z",
      audience: { kind: "room" },
    } as never);
    const submitConfirmed = vi.fn().mockResolvedValue("check-authorization");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: "需要检定" }));
    fireEvent.change(screen.getByLabelText("检定目标：林默"), { target: { value: "55" } });
    fireEvent.change(screen.getByLabelText("奖惩骰：林默"), { target: { value: "-1" } });
    fireEvent.change(screen.getByLabelText("KP 裁定说明：林默"), { target: { value: "雨势会遮挡视线" } });
    fireEvent.click(screen.getByRole("button", { name: "需要困难检定" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith({
      type: "check.authorized",
      audience: { kind: "room" },
      payload: {
        requestId: "check-ruling",
        skillName: "侦查",
        target: 55,
        requiredDifficulty: "hard",
        bonusDice: 0,
        penaltyDice: 1,
        note: "雨势会遮挡视线",
      },
    }));
  });

  it("lets KP close an action as narrative progress without creating a fake roll", async () => {
    const world = createRoomWorldStateV2("room-check-no-roll");
    const character = investigator();
    (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
    (world.checkRequests as Map<string, never>).set("check-obvious", {
      requestId: "check-obvious",
      characterId: character.id,
      characterName: character.name,
      skillName: "侦查",
      proposedTarget: 60,
      reason: "查看桌面上没有遮挡的信件",
      requesterSeatId: "seat-player",
      requestedAt: "2026-08-29T00:00:00.000Z",
      audience: { kind: "room" },
    } as never);
    const submitConfirmed = vi.fn().mockResolvedValue("check-closed");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);
    fireEvent.change(screen.getByLabelText("直接结果：林默"), { target: { value: "信件就在桌面上，林默直接读到了署名和约见时间。" } });
    fireEvent.click(screen.getByRole("button", { name: "无需掷骰，直接给出结果" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith({
      type: "check.closed",
      audience: { kind: "room" },
      payload: {
        requestId: "check-obvious",
        outcome: "no-roll",
        note: "信件就在桌面上，林默直接读到了署名和约见时间。",
      },
    }));
  });

  it("lets a player withdraw only their own pending action", async () => {
    const world = createRoomWorldStateV2("room-check-cancel");
    const character = investigator();
    (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
    (world.checkRequests as Map<string, never>).set("check-withdraw", {
      requestId: "check-withdraw",
      characterId: character.id,
      characterName: character.name,
      skillName: "侦查",
      proposedTarget: 60,
      reason: "冒险撬开地下室的门",
      requesterSeatId: "seat-player",
      requestedAt: "2026-08-29T00:00:00.000Z",
      audience: { kind: "room" },
    } as never);
    const submitConfirmed = vi.fn().mockResolvedValue("check-cancelled");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);
    expect(screen.getByRole("heading", { name: "行动已交给 KP" })).toBeTruthy();
    expect(screen.queryByLabelText("你想怎么做")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "撤回这个行动" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith({
      type: "check.closed",
      audience: { kind: "room" },
      payload: {
        requestId: "check-withdraw",
        outcome: "cancelled",
        note: "调查员撤回了行动申请。",
      },
    }));
  });

  it("offers one pushed check after the player's first failed roll and submits the new method", async () => {
    const world = pushCheckWorld("failed");
    const submitConfirmed = vi.fn().mockResolvedValue("push-requested");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);

    expect(screen.getByRole("heading", { name: "第一次检定失败了" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("强推的新做法"), { target: { value: "不再撬锁；我拆下铰链销，从门背面拨锁。" } });
    fireEvent.click(screen.getByRole("button", { name: "换一种做法申请强推" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledTimes(1));
    expect(submitConfirmed.mock.calls[0]?.[0]).toMatchObject({
      type: "check.requested",
      audience: { kind: "room" },
      payload: {
        characterId: "character-reporter",
        characterName: "林默",
        skillName: "侦查",
        proposedTarget: 60,
        reason: "不再撬锁；我拆下铰链销，从门背面拨锁。",
        pushOfRequestId: "check-original",
      },
    });
  });

  it.each([
    { mode: "successful" as const, label: "the first roll succeeded" },
    { mode: "unfinished" as const, label: "the first roll is not finished" },
    { mode: "pending-push" as const, label: "a pushed method is already waiting for KP" },
    { mode: "failed-push" as const, label: "the pushed roll has already failed" },
    { mode: "closed-original" as const, label: "the original request has a terminal closure" },
  ])("does not offer another push when $label", ({ mode }) => {
    const world = pushCheckWorld(mode);
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);

    expect(screen.queryByLabelText("强推的新做法")).toBeNull();
    expect(screen.queryByRole("button", { name: "换一种做法申请强推" })).toBeNull();
  });

  it("allows a different pushed method when KP rejected the previous proposal before authorization", () => {
    const world = pushCheckWorld("declined-push");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);

    expect(screen.getByLabelText("强推的新做法")).toBeTruthy();
    expect(screen.getByRole("button", { name: "换一种做法申请强推" })).toBeTruthy();
  });

  it("requires KP to state the severe failure consequence before authorizing a pushed check", async () => {
    const world = pushCheckWorld("pending-push");
    const submitConfirmed = vi.fn().mockResolvedValue("push-authorized");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);

    expect(screen.getByLabelText("强推申请：林默")).toBeTruthy();
    const allowPush = screen.getByRole("button", { name: "允许强推（常规）" });
    expect(allowPush.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("强推失败代价：林默"), { target: { value: "撬棍会折断，巨响惊醒地下沉睡的东西。" } });
    expect(allowPush.hasAttribute("disabled")).toBe(false);
    fireEvent.click(allowPush);

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith({
      type: "check.authorized",
      audience: { kind: "room" },
      payload: {
        requestId: "check-push",
        skillName: "侦查",
        target: 60,
        requiredDifficulty: "regular",
        bonusDice: 0,
        penaltyDice: 0,
        note: "KP 已说明强推再次失败的代价。",
        failureConsequence: "撬棍会折断，巨响惊醒地下沉睡的东西。",
      },
    }));
  });

  it("shows the authorized failure consequence before the player can accept and roll the push", async () => {
    const world = pushCheckWorld("authorized-push");
    const rollDice = vi.fn().mockResolvedValue("push-roll");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, rollDice, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);

    const decision = screen.getByLabelText("决定是否进行强推");
    expect(decision.textContent).toContain("撬棍会折断，巨响惊醒地下沉睡的东西");
    expect(screen.queryByRole("button", { name: "掷骰：侦查（60）" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "接受代价并强推" }));

    await waitFor(() => expect(rollDice).toHaveBeenCalledWith({
      expression: "1d100",
      reason: "强推 侦查：拆下铰链销，从门背面拨锁",
      bonusDice: 0,
      penaltyDice: 0,
      target: 60,
      requiredDifficulty: "regular",
      checkRequestId: "check-push",
    }));
  });

  it("lets the player decline an authorized push after reading the consequence", async () => {
    const world = pushCheckWorld("authorized-push");
    const submitConfirmed = vi.fn().mockResolvedValue("push-declined");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, rollDice: vi.fn(), submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: "不强推" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith({
      type: "check.closed",
      audience: { kind: "room" },
      payload: {
        requestId: "check-push",
        outcome: "cancelled",
        note: "调查员知晓再次失败的代价后，决定不进行强推。",
      },
    }));
  });

  it("does not leave a closed authorized push in the player's ready actions", () => {
    const world = pushCheckWorld("authorized-push-closed");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, rollDice: vi.fn(), submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<CheckNegotiationV2 world={world} session={session} />);

    expect(screen.queryByLabelText("决定是否进行强推")).toBeNull();
    expect(screen.queryByRole("button", { name: "接受代价并强推" })).toBeNull();
    expect(screen.queryByLabelText("强推的新做法")).toBeNull();
  });

  it("scrubs historical public clue cards without modifying the room artifact", () => {
    const world = createRoomWorldStateV2("room-historical-clue");
    const clue = { ...clueArtifact(), title: "ask v2_npc_001", body: "find v2_location_007<!-- coc-room-pdf-page -->" };
    (world.artifacts as Map<string, RoomArtifactV2>).set(clue.artifactId, clue);
    render(<PublicClueBoardV2 world={world} readOnly />);
    expect(screen.getByText("ask 相关对象")).toBeTruthy();
    expect(screen.getByText("find 相关对象")).toBeTruthy();
    expect(world.artifacts.get(clue.artifactId)?.body).toContain("v2_location_007");
  });

  it("records a non-exclusive personal focus marker for a shared clue", async () => {
    const world = createRoomWorldStateV2("room-clue");
    const character = investigator();
    const clue = clueArtifact();
    (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
    (world.artifacts as Map<string, RoomArtifactV2>).set(clue.artifactId, clue);
    const submitConfirmed = vi.fn().mockResolvedValue("claim-command");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<PublicClueBoardV2 world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: "加入我的重点" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith({
      type: "clue.claimed",
      audience: { kind: "room" },
      payload: { artifactId: clue.artifactId, characterId: character.id, characterName: character.name },
    }));
    expect(screen.getByText("倒放的曲序")).toBeTruthy();
  });

  it("removes the selected investigator's own focus marker without editing the shared clue", async () => {
    const world = createRoomWorldStateV2("room-unclaim-clue");
    const character = investigator();
    const clue = clueArtifact();
    (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
    (world.artifacts as Map<string, RoomArtifactV2>).set(clue.artifactId, clue);
    (world.clueClaims as Map<string, never[]>).set(clue.artifactId, [{
      artifactId: clue.artifactId,
      characterId: character.id,
      characterName: character.name,
      seatId: "seat-player",
      displayName: "玩家",
      claimedAt: "2026-08-29T00:00:00.000Z",
    } as never]);
    const submitConfirmed = vi.fn().mockResolvedValue("unclaim-command");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<PublicClueBoardV2 world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: "我的重点" }));
    fireEvent.click(screen.getByRole("button", { name: "移出我的重点" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledWith({
      type: "clue.unclaimed",
      audience: { kind: "room" },
      payload: { artifactId: clue.artifactId, characterId: character.id, characterName: character.name },
    }));
    expect(screen.getByText("倒放的曲序")).toBeTruthy();
  });

  it("renders an attachment-only public clue as a usable image", async () => {
    const world = createRoomWorldStateV2("room-image-only-clue");
    const image: AssetDescriptorV1 = {
      schemaVersion: 1,
      assetId: `sha256:${"c".repeat(64)}`,
      mediaType: "image/webp",
      byteLength: 4_096,
      width: 1200,
      height: 800,
    };
    const clue: RoomArtifactV2 = {
      ...clueArtifact(),
      artifactId: "clue-photograph",
      title: "码头旧照片",
      body: "",
      attachments: [image],
    };
    (world.artifacts as Map<string, RoomArtifactV2>).set(clue.artifactId, clue);
    const resolveAsset = vi.fn().mockResolvedValue("blob:projected-clue-image");

    render(<PublicClueBoardV2 world={world} readOnly resolveAsset={resolveAsset} />);

    const preview = await screen.findByRole("img", { name: "码头旧照片，图片附件 1" });
    expect(preview.getAttribute("src")).toBe("blob:projected-clue-image");
    expect(screen.getByRole("link", { name: "下载图片" }).getAttribute("download")).toBe("码头旧照片-1.webp");
    expect(resolveAsset).toHaveBeenCalledOnce();
    expect(resolveAsset).toHaveBeenCalledWith(image);
  });

  it("keeps the shared case file readable and explains personal focus when no character is present", () => {
    const world = createRoomWorldStateV2("room-clue-without-character");
    const clue = clueArtifact();
    (world.artifacts as Map<string, RoomArtifactV2>).set(clue.artifactId, clue);
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<PublicClueBoardV2 world={world} session={session} />);

    expect(screen.getByRole("button", { name: "全部线索" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("倒放的曲序")).toBeTruthy();
    expect(screen.getByText(/你仍然可以阅读共同案卷/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "我的重点" }));
    expect(screen.getByText("还不能整理我的重点。")).toBeTruthy();
    expect(screen.getByText(/先点自己的座位，选择或创建调查员/)).toBeTruthy();
    expect(screen.queryByText("倒放的曲序")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "查看全部线索" }));
    expect(screen.getByText("倒放的曲序")).toBeTruthy();
  });

  it("switches personal focus with the selected locally owned investigator", () => {
    const world = createRoomWorldStateV2("room-multiple-character-clues");
    const firstCharacter = investigator();
    const secondCharacter: Coc7Character = { ...investigator(), id: "character-professor", name: "许文彬", occupation: "大学教授" };
    const firstClue = clueArtifact();
    const secondClue: RoomArtifactV2 = { ...clueArtifact(), artifactId: "clue-burned-letter", title: "烧焦的信纸", body: "信纸边缘残留着蓝色蜡痕。" };
    (world.latestCharacters as Map<string, Coc7Character>).set(firstCharacter.id, firstCharacter);
    (world.latestCharacters as Map<string, Coc7Character>).set(secondCharacter.id, secondCharacter);
    (world.artifacts as Map<string, RoomArtifactV2>).set(firstClue.artifactId, firstClue);
    (world.artifacts as Map<string, RoomArtifactV2>).set(secondClue.artifactId, secondClue);
    (world.clueClaims as Map<string, never[]>).set(firstClue.artifactId, [{
      artifactId: firstClue.artifactId,
      characterId: firstCharacter.id,
      characterName: firstCharacter.name,
      seatId: "seat-player",
      displayName: "玩家",
      claimedAt: "2026-08-29T00:00:00.000Z",
    } as never]);
    (world.clueClaims as Map<string, never[]>).set(secondClue.artifactId, [{
      artifactId: secondClue.artifactId,
      characterId: secondCharacter.id,
      characterName: secondCharacter.name,
      seatId: "seat-player",
      displayName: "玩家",
      claimedAt: "2026-08-29T00:00:01.000Z",
    } as never]);
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<PublicClueBoardV2 world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: "我的重点" }));

    expect(screen.getByText("倒放的曲序")).toBeTruthy();
    expect(screen.queryByText("烧焦的信纸")).toBeNull();

    fireEvent.change(screen.getByLabelText("整理哪位调查员的重点"), { target: { value: secondCharacter.id } });
    expect(screen.queryByText("倒放的曲序")).toBeNull();
    expect(screen.getByText("烧焦的信纸")).toBeTruthy();
  });

  it("puts only a narrow scene reference on the drag clipboard", () => {
    const world = createRoomWorldStateV2("room-module-drag");
    const board = mapBoard();
    const modulePackage = moduleFixture();
    const setData = vi.fn();
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} board={board} session={session} />);
    fireEvent.dragStart(screen.getByRole("button", { name: "模组场景：后台唱片室" }), {
      dataTransfer: { setData, effectAllowed: "none" },
    });

    expect(setData).toHaveBeenCalledWith(BOARD_EXTERNAL_DROP_MIME, JSON.stringify({
      kind: "module-scene",
      moduleId: modulePackage.moduleId,
      revision: modulePackage.revision,
      sceneId: "scene-source",
    }));
    const serialized = setData.mock.calls[0]?.[1] as string;
    expect(serialized).not.toContain("KP 秘密");
    expect(serialized).not.toContain("keeperNotes");
  });

  it("keeps a scene marker within a secret board audience", async () => {
    const world = createRoomWorldStateV2("room-secret-scene");
    const board = { ...mapBoard(), audience: { kind: "host" as const } };
    (world.boards as Map<string, BoardV1>).set(board.boardId, board);
    const submitConfirmed = vi.fn().mockResolvedValue("confirmed");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<KeeperModuleWorkbenchV2 modulePackage={moduleFixture()} world={world} board={board} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: "放到地图中央" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledTimes(2));
    const serialized = JSON.stringify(submitConfirmed.mock.calls);
    expect(submitConfirmed.mock.calls[0]?.[0]).toMatchObject({
      type: "entity.upserted",
      audience: { kind: "host" },
      payload: { entity: { audience: { kind: "host" }, description: "" } },
    });
    expect(submitConfirmed.mock.calls[1]?.[0]).toMatchObject({
      type: "board.item.upserted",
      audience: { kind: "host" },
      payload: { item: { audience: { kind: "host" } } },
    });
    expect(serialized).not.toContain("KP 秘密");
    expect(serialized).not.toContain("keeperNotes");
  });

  it("keeps alternative story beats and endings available without a prescribed order", () => {
    const base = twoSceneModuleFixture();
    const modulePackage: ModulePackageV1 = {
      ...base,
      keeperGuide: {
        schemaVersion: 1,
        truth: "剧院的曲目是召唤仪式。",
        hook: "从后台唱片室开场。",
        clueTrail: [
          {
            sceneId: "scene-source",
            title: "唱片室的异样",
            goal: "让玩家拿到倒放曲序",
            leadIn: "委托直接引到这里。",
            keyClues: [{ clueId: "clue-source", summary: "曲目从终幕向序曲倒放", pointsTo: "地下档案室" }],
            ifStuck: "让演员失手掉落节目单。",
          },
          {
            sceneId: "scene-archive",
            title: "档案室的暗门",
            goal: "发现暗门",
            leadIn: "顺着曲序找到档案室。",
            keyClues: [],
            ifStuck: "",
          },
        ],
        timeline: [],
        endings: [{ title: "落幕", condition: "", outcome: "" }],
        pacing: "",
      },
    };
    const world = createRoomWorldStateV2("room-guide-strip");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} session={session} />);

    fireEvent.click(screen.getByRole("button", { name: /剧情与检定备忘/ }));
    expect(screen.getByText("唱片室的异样")).toBeTruthy();
    expect(screen.getByText("让玩家拿到倒放曲序")).toBeTruthy();
    expect(screen.getByText("让演员失手掉落节目单。")).toBeTruthy();
    expect(screen.getByText("档案室的暗门")).toBeTruthy();
    expect(screen.getByText(/可能的结局 · 落幕/)).toBeTruthy();
    expect(session.submitConfirmed).not.toHaveBeenCalled();
  });

  it("humanizes every legacy guide step field and scene name while keeping the saved package intact", () => {
    const modulePackage = twoSceneModuleFixture();
    const scene = modulePackage.scenes[0]!;
    scene.name = "<!-- coc-room-pdf-page:2 -->[VISIBLE_TEXT]唱片室[/VISIBLE_TEXT]";
    const rawCondition = JSON.stringify({ kind: "at_location", locationId: modulePackage.locations[0]!.id });
    modulePackage.keeperGuide = { schemaVersion: 1, truth: "", hook: "", pacing: "", timeline: [], endings: [], clueTrail: [{
      sceneId: scene.id, title: `[VISIBLE_TEXT]${scene.id} 的调查[/VISIBLE_TEXT]`, goal: rawCondition,
      leadIn: `<!-- coc-room-pdf-vision:2 -->进入 ${scene.id}`, ifStuck: "核对 v2_missing_1234",
      keyClues: [{ summary: "[VISIBLE_TEXT]检查唱针[/VISIBLE_TEXT]", pointsTo: "v2_missing_5678" }],
    }] };
    const world = createRoomWorldStateV2("room-guide-humanizer");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;
    render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: /剧情与检定备忘/ }));
    const guide = screen.getByLabelText("沙盒导演台");
    expect(guide.textContent).toContain("唱片室 的调查");
    expect(guide.textContent).toContain("位于");
    expect(guide.textContent).toContain("进入 唱片室");
    expect(guide.textContent).not.toMatch(/v2_missing|coc-room-pdf|VISIBLE_TEXT|"kind"/u);
    expect(modulePackage.keeperGuide.clueTrail[0]!.goal).toBe(rawCondition);
    expect(scene.name).toContain("VISIBLE_TEXT");
  });

  it("requires KP to write the player-facing opening before presenting a scene", () => {
    const world = createRoomWorldStateV2("room-scene-opening-required");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<KeeperModuleWorkbenchV2 modulePackage={moduleFixture()} world={world} session={session} />);

    expect(screen.getByRole("button", { name: "切换并呈现新舞台" }).hasAttribute("disabled")).toBe(true);
    expect((screen.getByLabelText("玩家可见的开场描述") as HTMLTextAreaElement).value).toBe("");
  });

  it("restores the director workbench to the room's active module scene", () => {
    const world = createRoomWorldStateV2("room-restored-active-scene");
    const modulePackage = twoSceneModuleFixture();
    const activeScene = {
      ...entity("scene-archive-room", "scene", "地下档案室", {
        sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-archive" },
      }),
      description: "铁架之间积着厚厚的灰尘。",
    };
    (world.entities as Map<string, RoomEntityV2>).set(activeScene.entityId, activeScene);
    (world as { activeSceneEntityId?: string }).activeSceneEntityId = activeScene.entityId;
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} session={session} />);

    expect(screen.getByRole("button", { name: "模组场景：地下档案室" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "模组场景：地下档案室" }).textContent).toContain("当前");
    expect(screen.getByRole("button", { name: "模组场景：后台唱片室" }).getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByLabelText("玩家可见的开场描述") as HTMLTextAreaElement).value).toBe("铁架之间积着厚厚的灰尘。");
    expect(session.submitConfirmed).not.toHaveBeenCalled();
  });

  it("never renders the complete KP module package for a player caller", () => {
    const world = createRoomWorldStateV2("room-player-must-not-see-module");
    const session = { isHost: false, localSeat: { seatId: "seat-player", role: "player", displayName: "玩家" }, world, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<KeeperModuleWorkbenchV2 modulePackage={moduleFixture()} world={world} session={session} />);

    expect(screen.queryByLabelText("沙盒导演台")).toBeNull();
    expect(screen.queryByText("KP 知道门锁已被调包")).toBeNull();
    expect(screen.queryByText("KP 秘密动机")).toBeNull();
  });

  it("turns a map entry into one explicit KP action without revealing the next scene", () => {
    const world = createRoomWorldStateV2("room-map-entry-prompt");
    const modulePackage = twoSceneModuleFixture();
    const currentScene = {
      ...entity("scene-record-room", "scene", "后台唱片室", {
        sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-source" },
      }),
      description: "门后传来唱针摩擦声。",
    };
    const enteredScene = entity("scene-archive-zone", "scene", "地下档案室", {
      sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-archive" },
    });
    const character = entity("entity-reporter", "character", "林默", {
      characterId: "character-reporter",
      ownerSeatId: "seat-player",
    });
    (world.entities as Map<string, RoomEntityV2>).set(currentScene.entityId, currentScene);
    (world.entities as Map<string, RoomEntityV2>).set(enteredScene.entityId, enteredScene);
    (world.entities as Map<string, RoomEntityV2>).set(character.entityId, character);
    (world as { activeSceneEntityId?: string }).activeSceneEntityId = currentScene.entityId;
    const board = mapBoard();
    board.items = [
      item("item-archive-zone", enteredScene.entityId, { x: 800, y: 450 }, { width: 420, height: 260 }, true),
      item("item-reporter", character.entityId, { x: 800, y: 450 }, { width: 130, height: 130 }, false),
    ];
    const submitConfirmed = vi.fn();
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} board={board} session={session} />);

    expect(screen.getByLabelText("沙盒导演台").textContent).toContain("林默 的棋子移到了「地下档案室」");
    expect(screen.getByRole("button", { name: "模组场景：后台唱片室" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /棋子移到了「地下档案室」/ }));

    expect(screen.getByRole("button", { name: "模组场景：地下档案室" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("玩家可见的开场描述") as HTMLTextAreaElement).value).toBe("");
    expect(screen.getByRole("button", { name: "切换并呈现新舞台" }).hasAttribute("disabled")).toBe(true);
    expect(submitConfirmed).not.toHaveBeenCalled();
  });

  it("shows every simultaneous scene entry instead of silently choosing the first one", () => {
    const world = createRoomWorldStateV2("room-multiple-map-entry-prompts");
    const baseModule = twoSceneModuleFixture();
    const modulePackage: ModulePackageV1 = {
      ...baseModule,
      scenes: [
        ...baseModule.scenes,
        {
          ...baseModule.scenes[1]!,
          id: "scene-projection",
          name: "废弃放映室",
          locationIds: [],
          npcIds: [],
          clueIds: [],
        },
      ],
    };
    const currentScene = entity("scene-current-multi", "scene", "后台唱片室", {
      sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-source" },
    });
    const archiveScene = entity("scene-archive-multi", "scene", "地下档案室", {
      sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-archive" },
    });
    const projectionScene = entity("scene-projection-multi", "scene", "废弃放映室", {
      sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-projection" },
    });
    const reporter = entity("entity-reporter-multi", "character", "林默", { characterId: "character-reporter", ownerSeatId: "seat-player" });
    const doctor = entity("entity-doctor-multi", "character", "周医生", { characterId: "character-doctor", ownerSeatId: "seat-doctor" });
    for (const roomEntity of [currentScene, archiveScene, projectionScene, reporter, doctor]) {
      (world.entities as Map<string, RoomEntityV2>).set(roomEntity.entityId, roomEntity);
    }
    (world as { activeSceneEntityId?: string }).activeSceneEntityId = currentScene.entityId;
    const board = mapBoard();
    board.items = [
      item("item-archive-zone-multi", archiveScene.entityId, { x: 500, y: 350 }, { width: 360, height: 240 }, true),
      item("item-projection-zone-multi", projectionScene.entityId, { x: 1120, y: 600 }, { width: 360, height: 240 }, true),
      item("item-reporter-multi", reporter.entityId, { x: 500, y: 350 }, { width: 120, height: 120 }, false),
      item("item-doctor-multi", doctor.entityId, { x: 1120, y: 600 }, { width: 120, height: 120 }, false),
    ];
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed: vi.fn(), isAuthenticated: true } as unknown as RoomSessionV2;

    render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} board={board} session={session} />);

    const prompt = screen.getByLabelText("沙盒导演台");
    expect(prompt.textContent).toContain("林默 的棋子移到了「地下档案室」");
    expect(prompt.textContent).toContain("周医生 的棋子移到了「废弃放映室」");
    expect(within(prompt).getByRole("button", { name: /棋子移到了「地下档案室」/ })).toBeTruthy();
    fireEvent.click(within(prompt).getByRole("button", { name: /棋子移到了「废弃放映室」/ }));
    expect(screen.getByRole("button", { name: "模组场景：废弃放映室" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("presents only KP's explicit public opening and focuses it without requiring a board", async () => {
    const world = createRoomWorldStateV2("room-scene-opening");
    const submitConfirmed = vi.fn().mockResolvedValue("confirmed");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;
    session.focusStage = RoomSessionV2.prototype.focusStage;
    const publicOpening = "雨水敲打剧院后门，门缝里传来断续的唱针摩擦声。";

    render(<KeeperModuleWorkbenchV2 modulePackage={moduleFixture()} world={world} session={session} />);
    await waitFor(() => expect(screen.getByLabelText("玩家可见的开场描述").hasAttribute("disabled")).toBe(false));
    fireEvent.change(screen.getByLabelText("玩家可见的开场描述"), { target: { value: publicOpening } });
    fireEvent.click(screen.getByRole("button", { name: "切换并呈现新舞台" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledOnce());
    const focused = submitConfirmed.mock.calls[0]![0];
    expect(focused).toMatchObject({
      type: "scene.focused",
      audience: { kind: "room" },
      payload: { sceneEntityId: focused.payload.sceneEntity.entityId, expectedStageRevision: world.stageRevision,
        stageContents: { keepNpcIds: [], keepLocationIds: [] },
        sceneEntity: { kind: "scene", name: "后台唱片室", description: publicOpening, audience: { kind: "room" } } },
    });
    const serialized = JSON.stringify(submitConfirmed.mock.calls);
    expect(serialized).not.toContain("KP 秘密");
    expect(serialized).not.toContain("keeperNotes");
    expect(serialized).not.toContain("KP 才能知道的线索含义");
  });

  it("uses the adopted disclosure's conditions and flags later manual edits", async () => {
    const world = createRoomWorldStateV2("room-discovery-variants");
    const modulePackage = moduleFixture();
    const clue = modulePackage.clues[0]!;
    const note = { title: "发现条件", text: "仅供 KP 核对", kind: "advice" as const, sources: [] };
    const gated = { clueId: clue.id, text: "检定后才知道的食物产地。", when: { ...note, title: "辨认食物", text: "注意到食物并通过知识检定后透露。" } };
    const free = { clueId: clue.id, text: "侍女告诉你她来自长野。", when: { ...note, title: "直接询问", text: "询问侍女即可，无需检定。" } };
    modulePackage.keeperGuide = { schemaVersion: 1, truth: "", hook: "", clueTrail: [], timeline: [], endings: [], pacing: "", preparation: {
      truth: note, hook: note, essentials: [note], playerBriefing: note, cast: [], scenes: [], timeline: [], endings: [], publicClues: [gated, free],
    } };
    clue.revealText = free.text;
    const active = entity("scene-discovery-variants", "scene", "后台唱片室", { sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-source" } });
    (world.entities as Map<string, RoomEntityV2>).set(active.entityId, active);
    (world as { activeSceneEntityId?: string }).activeSceneEntityId = active.entityId;
    const submitConfirmed = vi.fn().mockResolvedValue("confirmed");
    const session = { isHost: true, world, localSeat: { seatId: "seat-host", role: "host" }, submitConfirmed } as unknown as RoomSessionV2;
    session.deliverClueV2 = submitConfirmed;
    const view = render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: /线索与纸条/ }));
    click(clue.name);
    const conditions = screen.getAllByLabelText(`发现条件：${clue.name}`);
    expect(conditions).toHaveLength(1);
    for (const element of conditions) {
      expect(element.textContent).toContain(free.when.text);
      expect(element.textContent).not.toContain(gated.when.text);
    }
    fireEvent.click(screen.getByRole("button", { name: "直接公开给全桌" }));
    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledOnce());
    expect(submitConfirmed.mock.calls[0]![0].content).toBe(free.text);
    expect(JSON.stringify(submitConfirmed.mock.calls)).not.toContain(free.when.text);
    expect(JSON.stringify(submitConfirmed.mock.calls)).not.toContain(gated.text);

    const edited = { ...modulePackage, clues: [{ ...clue, revealText: "KP 手工合并的公开正文。" }, ...modulePackage.clues.slice(1)] };
    view.rerender(<KeeperModuleWorkbenchV2 modulePackage={edited} world={world} session={session} />);
    for (const element of screen.getAllByLabelText(`发现条件：${clue.name}`)) {
      expect(element.textContent).toContain("当前公开正文与草稿不同");
      expect(element.textContent).toContain(gated.when.text);
      expect(element.textContent).toContain(free.when.text);
      expect(element.textContent).toContain(gated.text);
      expect(element.textContent).toContain(free.text);
    }
  });

  it("places NPC representations only after publication and can create more than one visual token", async () => {
    const world = createRoomWorldStateV2("room-explicit-npc-representation");
    const modulePackage = moduleFixture();
    const board = mapBoard();
    const presentedScene = { ...entity("scene-presented-placement", "scene", "后台唱片室", { sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "scene", id: "scene-source" } }), description: "门后传来唱针摩擦声。" };
    const roomNpc = {
      ...entity("npc-presented-placement", "npc", "沉默的演员", {
        sourceRef: { moduleId: modulePackage.moduleId, revision: modulePackage.revision, kind: "npc", id: "npc-source" },
        presentedInSceneEntityIds: [presentedScene.entityId],
      }),
      description: "一个浑身湿透、神情紧张的年轻演员。",
    };
    const existingRepresentation = item("npc-token-existing", roomNpc.entityId, { x: 600, y: 420 }, { width: 120, height: 120 }, false);
    board.items = [existingRepresentation];
    for (const roomEntity of [presentedScene, roomNpc]) (world.entities as Map<string, RoomEntityV2>).set(roomEntity.entityId, roomEntity);
    (world.boards as Map<string, BoardV1>).set(board.boardId, board);
    (world as { activeSceneEntityId?: string }).activeSceneEntityId = presentedScene.entityId;
    const submitConfirmed = vi.fn().mockResolvedValue("confirmed");
    const session = { isHost: true, localSeat: { seatId: "seat-host", role: "host", displayName: "KP" }, world, submitConfirmed, isAuthenticated: true } as unknown as RoomSessionV2;

    render(<KeeperModuleWorkbenchV2 modulePackage={modulePackage} world={world} board={board} session={session} />);
    fireEvent.click(screen.getByRole("button", { name: /人物牌堆/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "再放一枚棋子" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "再放一枚棋子" }));

    await waitFor(() => expect(submitConfirmed).toHaveBeenCalledTimes(1));
    expect(submitConfirmed.mock.calls[0]?.[0]).toMatchObject({
      type: "board.item.upserted",
      payload: {
        boardId: board.boardId,
        item: { reference: { kind: "entity", entityId: roomNpc.entityId } },
      },
    });
    expect(submitConfirmed.mock.calls[0]?.[0].payload.item.itemId).not.toBe(existingRepresentation.itemId);
  });
});

function mapBoard(): BoardV1 {
  return { schemaVersion: 1, boardId: "board-map", revision: 1, kind: "map", name: "剧院地图", description: "", audience: { kind: "room" }, logicalSize: { width: 1_600, height: 900 }, archived: false, items: [], edges: [], extensions: {} };
}

function entity(entityId: string, kind: RoomEntityV2["kind"], name: string, data: Record<string, unknown>): RoomEntityV2 {
  return { schemaVersion: 2, entityId, revision: 1, kind, name, description: "", artifactIds: [], audience: { kind: "room" }, data, extensions: {} };
}

function item(itemId: string, entityId: string, position: { x: number; y: number }, size: { width: number; height: number }, locked: boolean) {
  return { schemaVersion: 1 as const, itemId, reference: { kind: "entity" as const, entityId }, label: itemId, position, size, rotationDegrees: 0, scale: 1, zIndex: 0, locked, audience: { kind: "room" as const }, extensions: {} };
}

function investigator(): Coc7Character {
  return {
    schemaVersion: 1, id: "character-reporter", ownerPeerId: "seat-player", name: "林默", playerName: "玩家", occupation: "调查记者", age: 29, residence: "东京", birthplace: "横滨",
    characteristics: { str: 45, con: 55, siz: 50, dex: 60, app: 55, int: 70, pow: 60, edu: 65, luck: 50 },
    derived: { hitPoints: 10, maxHitPoints: 10, magicPoints: 12, maxMagicPoints: 12, sanity: 60, maxSanity: 99, movementRate: 8, build: 0, damageBonus: "0" },
    skills: [{ id: "skill-spot", name: "侦查", baseValue: 25, value: 60, checked: false }], inventory: [],
    status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false },
    background: { personalDescription: "", ideologyAndBeliefs: "", significantPeople: "", meaningfulLocations: "", treasuredPossessions: "", traits: "", injuriesAndScars: "", phobiasAndManias: "", arcaneTomesSpellsAndArtifacts: "", encountersWithStrangeEntities: "" }, notes: "", updatedAt: "2026-08-29T00:00:00.000Z", extensions: {},
  };
}

/** A regular (non-push) check the KP has authorized but nobody has rolled yet. */
function regularReadyCheckWorld(resolution?: { resolvedByEventId: string; resolvedSuccess: boolean }) {
  const world = createRoomWorldStateV2("room-regular-ready");
  const character = investigator();
  (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
  (world.checkRequests as Map<string, never>).set("check-spot", {
    requestId: "check-spot",
    characterId: character.id,
    characterName: character.name,
    skillName: "侦查",
    proposedTarget: 60,
    reason: "检查唱片机夹层",
    goal: "确认唱片机是否被动过",
    approach: "检查唱片机夹层",
    requesterSeatId: "seat-player",
    requestedAt: "2026-08-29T00:00:00.000Z",
    audience: { kind: "room" },
  } as never);
  (world.checkAuthorizations as Map<string, never>).set("check-spot", {
    requestId: "check-spot",
    skillName: "侦查",
    target: 60,
    requiredDifficulty: "hard",
    bonusDice: 1,
    penaltyDice: 0,
    note: "小心：失败会惊动楼下的人。",
    requesterSeatId: "seat-player",
    authorizedAt: "2026-08-29T00:00:01.000Z",
    ...(resolution ?? {}),
  } as never);
  return world;
}

type PushCheckWorldMode =
  | "failed"
  | "successful"
  | "unfinished"
  | "pending-push"
  | "failed-push"
  | "declined-push"
  | "authorized-push"
  | "authorized-push-closed"
  | "closed-original";

function pushCheckWorld(mode: PushCheckWorldMode) {
  const world = createRoomWorldStateV2(`room-push-${mode}`);
  const character = investigator();
  (world.latestCharacters as Map<string, Coc7Character>).set(character.id, character);
  (world.checkRequests as Map<string, never>).set("check-original", {
    requestId: "check-original",
    characterId: character.id,
    characterName: character.name,
    skillName: "侦查",
    proposedTarget: 60,
    reason: "用撬棍直接撬开地下室门锁",
    goal: "打开地下室门",
    approach: "用撬棍直接撬开地下室门锁",
    suggestedSkillName: "侦查",
    requesterSeatId: "seat-player",
    requestedAt: "2026-08-29T00:00:00.000Z",
    audience: { kind: "room" },
  } as never);
  (world.checkAuthorizations as Map<string, never>).set("check-original", {
    requestId: "check-original",
    skillName: "侦查",
    target: 60,
    requiredDifficulty: "regular",
    bonusDice: 0,
    penaltyDice: 0,
    note: "门锁已经锈死。",
    requesterSeatId: "seat-player",
    authorizedAt: "2026-08-29T00:00:01.000Z",
    ...(mode === "unfinished" ? {} : {
      resolvedByEventId: "event-original-roll",
      resolvedSuccess: mode === "successful",
    }),
  } as never);

  if (mode !== "unfinished") {
    (world.checkOutcomes as Map<string, never>).set("check-original", {
      requestId: "check-original",
      text: mode === "successful"
        ? "锁芯松开，门已经可以推开。"
        : "锁芯纹丝不动，门后却传来一声短促的摩擦声。",
      describedBySeatId: "seat-host",
      describedAt: "2026-08-29T00:00:02.000Z",
      audience: { kind: "room" },
    } as never);
  }

  if (mode === "closed-original") {
    (world.checkClosures as Map<string, never>).set("check-original", {
      requestId: "check-original",
      outcome: "cancelled",
      note: "这项检定已经结束。",
      closedBySeatId: "seat-player",
      closedByRole: "player",
      closedAt: "2026-08-29T00:00:03.000Z",
    } as never);
  }

  if (["pending-push", "failed-push", "declined-push", "authorized-push", "authorized-push-closed"].includes(mode)) {
    (world.checkRequests as Map<string, never>).set("check-push", {
      requestId: "check-push",
      characterId: character.id,
      characterName: character.name,
      skillName: "侦查",
      proposedTarget: 60,
      reason: "拆下铰链销，从门背面拨锁",
      goal: "打开地下室门",
      approach: "拆下铰链销，从门背面拨锁",
      suggestedSkillName: "侦查",
      pushOfRequestId: "check-original",
      requesterSeatId: "seat-player",
      requestedAt: "2026-08-29T00:00:04.000Z",
      audience: { kind: "room" },
    } as never);
  }

  if (["failed-push", "authorized-push", "authorized-push-closed"].includes(mode)) {
    (world.checkAuthorizations as Map<string, never>).set("check-push", {
      requestId: "check-push",
      skillName: "侦查",
      target: 60,
      requiredDifficulty: "regular",
      bonusDice: 0,
      penaltyDice: 0,
      note: "铰链也已经锈死。",
      failureConsequence: "撬棍会折断，巨响惊醒地下沉睡的东西。",
      requesterSeatId: "seat-player",
      authorizedAt: "2026-08-29T00:00:05.000Z",
      ...(mode === "failed-push" ? {
        resolvedByEventId: "event-push-roll",
        resolvedSuccess: false,
      } : {}),
    } as never);
  }

  if (mode === "declined-push") {
    (world.checkClosures as Map<string, never>).set("check-push", {
      requestId: "check-push",
      outcome: "declined",
      note: "这个做法当前不可行，请换一种方式。",
      closedBySeatId: "seat-host",
      closedByRole: "host",
      closedAt: "2026-08-29T00:00:05.000Z",
    } as never);
  }

  if (mode === "authorized-push-closed") {
    (world.checkClosures as Map<string, never>).set("check-push", {
      requestId: "check-push",
      outcome: "cancelled",
      note: "调查员决定不承担这个后果。",
      closedBySeatId: "seat-player",
      closedByRole: "player",
      closedAt: "2026-08-29T00:00:06.000Z",
    } as never);
  }

  return world;
}

function clueArtifact(): RoomArtifactV2 {
  return { schemaVersion: 2, artifactId: "clue-reversed-score", revision: 1, kind: "clue", title: "倒放的曲序", description: "", body: "从终幕向序曲倒放。", attachments: [], audience: { kind: "room" }, locked: true, archived: false, extensions: {} };
}

function moduleFixture(): ModulePackageV1 {
  return {
    schemaVersion: 1, moduleId: "module-terminal-opus", revision: 1,
    metadata: { title: "通往天国的终幕曲", authors: [], language: "zh-CN", summary: "", createdAt: "2026-08-29T00:00:00.000Z", updatedAt: "2026-08-29T00:00:00.000Z" }, overview: "", sourceDocuments: [], chapters: [],
    scenes: [{ id: "scene-source", name: "后台唱片室", description: "KP 秘密", synopsis: "KP 秘密", locationIds: ["location-source"], npcIds: ["npc-source"], clueIds: ["clue-source"], handoutIds: [], suggestedCheckIds: [], keeperNotes: "keeperNotes KP 秘密", sourceRefs: [] }],
    locations: [{ id: "location-source", name: "剧院后门", description: "KP 知道门锁已被调包", playerDescription: "锈蚀的铁门上挂着一道崭新的锁。", aliases: [], sourceRefs: [] }],
    npcs: [{ id: "npc-source", name: "沉默的演员", description: "演员试图掩盖自己的身份", playerDescription: "一个浑身湿透、神情紧张的年轻演员。", role: "目击者", motivation: "KP 秘密动机", traits: ["紧张"], sourceRefs: [] }],
    clues: [{ id: "clue-source", name: "倒放的曲序", description: "KP 才能知道的线索含义", revealText: "曲目必须从终幕向序曲倒放。", isCore: true, sourceRefs: [] }], handouts: [], suggestedChecks: [], keeperNotes: [], relations: [], extensions: {},
  };
}

function twoSceneModuleFixture(): ModulePackageV1 {
  const base = moduleFixture();
  return {
    ...base,
    scenes: [
      ...base.scenes,
      { id: "scene-archive", name: "地下档案室", description: "KP 知道这里有人来过", synopsis: "第二幕", locationIds: ["location-archive"], npcIds: ["npc-archivist"], clueIds: [], handoutIds: [], suggestedCheckIds: [], keeperNotes: "不要提前说出暗门", sourceRefs: [] },
    ],
    locations: [
      ...base.locations,
      { id: "location-archive", name: "积灰铁架", description: "暗门藏在第三排后方", playerDescription: "一排排铁架没入昏暗深处，地上的灰尘留着新鲜拖痕。", aliases: [], sourceRefs: [] },
    ],
    npcs: [
      ...base.npcs,
      { id: "npc-archivist", name: "守夜档案员", description: "他认出了闯入者", playerDescription: "老人攥着钥匙，目光不时飘向第三排铁架。", role: "守夜人", motivation: "保住工作", traits: ["惴惴不安"], sourceRefs: [] },
    ],
  };
}

function floatingClueModuleFixture(): ModulePackageV1 {
  const base = twoSceneModuleFixture();
  const floatingClue = {
    id: "clue-register",
    name: "失踪者登记簿",
    description: "KP 知道失踪者其实使用了假名。",
    revealText: "登记簿显示十七年前有三人在同一个雨夜失踪。",
    isCore: false,
    sourceRefs: [],
  };
  return {
    ...base,
    scenes: base.scenes.map((scene) => scene.id === "scene-archive"
      ? { ...scene, clueIds: [floatingClue.id] }
      : scene),
    clues: [...base.clues, floatingClue],
  };
}

// 只替换传输层。名片、登退场、纸条和每位玩家的视图都经过实际协议与房间会话。
function directorTable(pkg = floatingClueModuleFixture()) {
  const log = new HostEventSequencerV2(crypto.randomUUID());
  const keeper: SeatV2 = { seatId: "keeper", role: "host", displayName: "主持", extensions: {} };
  const alice: SeatV2 = { seatId: "member-a", role: "player", displayName: "小林", extensions: {} };
  const bob: SeatV2 = { seatId: "member-b", role: "player", displayName: "小周", extensions: {} };
  const commit = (proposal: RoomEventProposalV2, sender = keeper) =>
    log.commitCommand(createRoomCommandV2(log.roomId, sender, proposal), sender).event;
  const audience = { kind: "room" } as const;
  commit({ type: "table.opened", audience, payload: {} });
  for (const seat of [keeper, alice, bob]) {
    commit({ type: "table.member.joined", audience, payload: {
      seatId: seat.seatId, displayName: seat.displayName, gameRole: "unassigned",
    } });
    commit({ type: "table.member.updated", audience, payload: {
      seatId: seat.seatId, gameRole: seat === keeper ? "keeper" : "investigator",
    } }, seat);
  }
  commit({ type: "module.switched", audience, payload: { moduleId: pkg.moduleId, revision: pkg.revision, title: pkg.metadata.title } });
  const submitConfirmed = vi.fn(async (proposal: RoomEventProposalV2) => commit(proposal).eventId);
  const session: RoomSessionV2 = Object.create(RoomSessionV2.prototype, {
    world: { get: () => log.world }, localSeat: { value: { ...keeper, gameRole: "keeper" } },
    canKeep: { value: true }, isHost: { value: true }, submitConfirmed: { value: submitConfirmed },
  });
  const presence = vi.spyOn(session, "setNpcStagePresence");
  const publish = vi.spyOn(session, "publishPublicEntityProfile");
  const deliver = vi.spyOn(session, "deliverClueV2");
  const ui = () => <KeeperModuleWorkbenchV2 session={session} modulePackage={pkg} world={log.world} />;
  return { log, keeper, alice, bob, commit, session, presence, publish, deliver, pkg, ui, submitConfirmed };
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const valueOf = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
const ready = async (label: string) => waitFor(() => expect(screen.getByLabelText(label).hasAttribute("disabled")).toBe(false));

describe("沙盒导演台", () => {
  it("reattaches a cleared location after A → B → A without focusing the stage twice", async () => {
    const f = directorTable();
    const audience = { kind: "room" } as const;
    const stageA = entity("stage-a", "scene", "剧院后门", {});
    const stageB = entity("stage-b", "scene", "地下档案室", {});
    const location = entity("side-door", "location", "侧门", { presentedInSceneEntityIds: [stageB.entityId] });
    for (const row of [stageA, stageB, location]) {
      f.commit({ type: "entity.upserted", audience, payload: { entity: row } });
    }
    const emptyStage = { keepNpcIds: [], keepLocationIds: [] };
    await f.session.focusStage(stageA.entityId, emptyStage);
    await attachEntityPresentationV2(f.session, location, stageA.entityId);
    expect(isEntityOnStageV2(f.log.world, location.entityId)).toBe(true);

    await f.session.focusStage(stageB.entityId, emptyStage);
    await f.session.focusStage(stageA.entityId, emptyStage);
    const cleared = f.log.world.entities.get(location.entityId)!;
    expect(cleared.data.presentedInSceneEntityIds).toEqual([stageB.entityId, stageA.entityId]);
    expect(isEntityOnStageV2(f.log.world, location.entityId)).toBe(false);
    f.submitConfirmed.mockClear();

    await attachEntityPresentationV2(f.session, cleared, stageA.entityId);
    expect(isEntityOnStageV2(f.log.world, location.entityId)).toBe(true);
    expect(isEntityOnStageV2(f.log.world, location.entityId, stageB.entityId)).toBe(false);
    const restored = f.log.world.entities.get(location.entityId)!;
    expect(restored.data.presentedInSceneEntityIds).toEqual([stageB.entityId, stageA.entityId]);
    expect(f.submitConfirmed.mock.calls.every(([proposal]) => proposal.type === "entity.upserted")).toBe(true);
    expect(f.log.eventsAfter(0).filter(event => event.type === "scene.focused")).toHaveLength(3);
    const entryCount = f.submitConfirmed.mock.calls.length;
    expect(entryCount).toBe(2);
    expect(f.submitConfirmed.mock.calls[0]![0]).toMatchObject({ type: "entity.upserted", payload: { presentation: "profile" } });
    // 重复点击继续读取当前在场集合，不额外登场或再创建一张地点名片。
    await attachEntityPresentationV2(f.session, restored, stageA.entityId);
    expect(f.submitConfirmed).toHaveBeenCalledTimes(entryCount);
    expect([...f.log.world.entities.values()].filter(row => row.kind === "location")).toHaveLength(1);
  });

  it.each(["stage", "location"] as const)("stops location re-entry when the %s changes during marker refresh", async change => {
    const f = directorTable();
    const audience = { kind: "room" } as const;
    const stageA = entity("stage-a", "scene", "剧院后门", {});
    const stageB = entity("stage-b", "scene", "地下档案室", {});
    const location = entity("side-door", "location", "侧门", { presentedInSceneEntityIds: [stageA.entityId] });
    for (const row of [stageA, stageB, location]) {
      f.commit({ type: "entity.upserted", audience, payload: { entity: row } });
    }
    const stageContents = { keepNpcIds: [], keepLocationIds: [] };
    await f.session.focusStage(stageA.entityId, stageContents);
    f.submitConfirmed.mockClear();
    f.submitConfirmed.mockImplementationOnce(async proposal => {
      const eventId = f.commit(proposal).eventId;
      if (change === "stage") {
        f.commit({ type: "scene.focused", audience, payload: {
          sceneEntityId: stageB.entityId, stageContents, expectedStageRevision: f.log.world.stageRevision,
        } });
      } else {
        const latest = f.log.world.entities.get(location.entityId)!;
        f.commit({ type: "entity.upserted", audience, payload: { entity: {
          ...latest, revision: latest.revision + 1, description: "另一位 KP 修改了地点。",
          data: { ...latest.data, presentedInSceneEntityIds: [stageB.entityId] },
        } } });
      }
      return eventId;
    });
    await expect(attachEntityPresentationV2(f.session, location, stageA.entityId)).rejects.toThrow("已变更");
    expect(f.submitConfirmed).toHaveBeenCalledOnce();
    expect(isEntityOnStageV2(f.log.world, location.entityId, stageA.entityId)).toBe(false);
    if (change === "stage") expect(f.log.world.publicStageEntityId).toBe(stageB.entityId);
    else expect(f.log.world.entities.get(location.entityId)?.description).toBe("另一位 KP 修改了地点。");
  });

  it("SandboxDirectorDrawers submits one silent entry and carries only selected room entities at the captured revision", async () => {
    const f = directorTable();
    const first = await f.session.publishPublicEntityProfile({ kind: "location", sourceId: "location-source", name: "后门" });
    await f.session.focusStage(first);
    const view = render(f.ui());
    click(/人物牌堆/);
    await ready("公开名称：沉默的演员");
    fill("玩家可见介绍：沉默的演员", "");
    const silent = within(screen.getByLabelText("人物：沉默的演员")).getByRole("button", { name: "静默入场" });
    f.submitConfirmed.mockClear();
    f.publish.mockClear();
    fireEvent.click(silent);
    fireEvent.click(silent);
    await waitFor(() => expect(f.publish).toHaveBeenCalledOnce());
    expect(f.submitConfirmed).toHaveBeenCalledOnce();
    const entry = f.submitConfirmed.mock.calls[0]![0];
    if (entry.type !== "entity.upserted") throw new Error("missing NPC entry");
    expect(entry.payload).toMatchObject({ presentation: "silent", entity: { description: "" }, stagePresence: { inScene: true } });
    const npc = entry.payload.entity.entityId;
    const location: RoomEntityV2 = { ...entry.payload.entity, kind: "location", entityId: "extra-site",
      name: "路口", data: { presentedInSceneEntityIds: [first] } };
    f.commit({ type: "entity.upserted", audience: { kind: "room" }, payload: { entity: location } });
    view.rerender(f.ui());
    click(/舞台与换场/);
    click("模组场景：地下档案室");
    fill("玩家可见的开场描述", "雨停了。");
    click("切换并呈现新舞台");
    expect(screen.getByLabelText<HTMLInputElement>("地点 · 路口").checked).toBe(false);
    fireEvent.click(screen.getByLabelText("人物 · 沉默的演员"));
    await f.session.updateStageDescription("description", "远处传来脚步声。");
    view.rerender(f.ui());
    expect(screen.queryByText("确认切换")).toBeNull();
    expect(screen.getByText(/舞台已变更/)).toBeTruthy();
    click("切换并呈现新舞台");
    expect(screen.getByLabelText<HTMLInputElement>("人物 · 沉默的演员").checked).toBe(false);
    fireEvent.click(screen.getByLabelText("人物 · 沉默的演员"));
    const revision = f.log.world.stageRevision;
    click("确认切换");
    await waitFor(() => expect(f.log.world.activeSceneEntityId).not.toBe(first));
    expect(f.submitConfirmed.mock.calls.at(-1)?.[0]).toMatchObject({ type: "scene.focused", payload: {
      expectedStageRevision: revision, stageContents: { keepNpcIds: [npc], keepLocationIds: [] },
    } });
    view.rerender(f.ui());
    expect(screen.getByText("● 当前正处于此场景")).toBeTruthy();
    expect(screen.queryByText("切换并呈现新舞台")).toBeNull();
    const id = f.log.world.activeSceneEntityId!;
    for (const [button, mode] of [["更新场景描述", "description"], ["广播场景状态变化", "state_change"]] as const) {
      fill("玩家可见的开场描述", button + "。");
      click(button);
      await waitFor(() => expect(f.log.world.entities.get(id)?.description).toBe(button + "。"));
      expect(f.submitConfirmed.mock.calls.at(-1)?.[0]).toMatchObject({ type: "entity.upserted", payload: { updateMode: mode } });
      expect(f.session.isNpcOnStage(npc)).toBe(true);
      view.rerender(f.ui());
    }
  });

  it("SandboxDirectorDrawers ranks on-stage, local, previously seen and remaining actors in that order", async () => {
    const f = directorTable();
    const actor = f.pkg.npcs[0]!;
    f.pkg.npcs.unshift({ ...actor, name: "陌生的访客", id: "new-visitor" });
    f.pkg.npcs.push({ ...actor, name: "领班", id: "foreman" });
    const stage = await f.session.publishPublicEntityProfile({ kind: "location", sourceId: "location-source", name: "后门" });
    await f.session.focusStage(stage);
    const seen = await f.session.publishPublicEntityProfile({ kind: "npc", sourceId: "npc-archivist", name: "档案员", stagePresence: { inScene: true } });
    await f.session.setNpcStagePresence(seen, false);
    await f.session.publishPublicEntityProfile({ kind: "npc", sourceId: "foreman", name: "领班", stagePresence: { inScene: true } });
    render(f.ui());
    click(/人物牌堆/);
    const cards = within(screen.getByLabelText("人物牌堆")).getAllByRole("article");
    expect(cards.map(card => card.getAttribute("aria-label"))).toEqual(["人物：领班", "人物：沉默的演员", "人物：守夜档案员", "人物：陌生的访客"]);
    expect(cards[2]?.textContent).toContain("本团已登场过");
  });

  it("DirectorClues derives publication from public copies only, with local cards listed once", async () => {
    const f = directorTable();
    const stage = await f.session.publishPublicEntityProfile({ kind: "location", sourceId: "location-source", name: "后门" });
    await f.session.focusStage(stage);
    await f.session.deliverClueV2({ clueId: "clue-source", title: "曲序", content: "一首夜曲" });
    await f.session.deliverClueV2({ clueId: "clue-register", title: "登记簿", content: "仅私发", targetSeatIds: [f.alice.seatId] });
    const view = render(f.ui());
    click(/线索与纸条/);
    const groups = screen.getByLabelText("线索与纸条牌堆").querySelectorAll("details");
    expect(groups[0]?.textContent).toContain("倒放的曲序已公开");
    expect(groups[1]?.textContent).toContain("本团已公开 · 0");
    expect(groups[2]?.textContent).toContain("失踪者登记簿");
    await f.session.deliverClueV2({ clueId: "clue-register", title: "登记簿", content: "全桌可见" });
    view.rerender(f.ui());
    expect(groups[1]?.textContent).toContain("本团已公开 · 1");
    expect(groups[2]?.textContent).not.toContain("失踪者登记簿");
    click(/失踪者登记簿/);
    expect(valueOf("玩家可见草稿：失踪者登记簿")).toBe("全桌可见");
  });

  it("keeps same-ID clues and their holders separate when switching modules", async () => {
    const audience = { kind: "room" } as const;
    const clueId = "clue-door";
    const first = moduleFixture();
    first.clues.push({ ...first.clues[0]!, id: clueId, name: "旧门", revealText: "门后是剧院。" });
    const f = directorTable(first);
    const oldId = await f.session.deliverClueV2({ clueId, title: "旧门", content: "门后是剧院。" });
    const view = render(f.ui());
    click(/线索与纸条/);
    expect(screen.getByLabelText("线索与纸条牌堆").textContent).toContain("旧门已公开");
    const next = { ...first, moduleId: "another-module",
      clues: first.clues.map(row => row.id === clueId ? { ...row, name: "新门", revealText: "门后是花园。" } : row) };
    await f.session.switchModule({ moduleId: next.moduleId, revision: next.revision, title: "花园" });
    const character = { ...investigator(), ownerPeerId: f.alice.seatId };
    const other = { ...investigator(), ownerPeerId: f.bob.seatId, id: "other-investigator", name: "周明" };
    for (const [seat, sheet] of [[f.alice, character], [f.bob, other]] as const) {
      const tableSeatId = [...f.log.world.tableSeats.values()].find(row => row.occupantSeatId === seat.seatId)!.tableSeatId;
      f.commit({ type: "table.seat.character.assigned", audience, payload: { tableSeatId, character: sheet } }, seat);
    }
    const ui = () => <KeeperModuleWorkbenchV2 session={f.session} modulePackage={next} world={f.log.world} />;
    view.rerender(ui());
    click(/线索与纸条/);
    expect(screen.getByLabelText("线索与纸条牌堆").textContent).toContain("本团已公开 · 0");
    click("新门");
    expect(valueOf("玩家可见草稿：新门")).toBe("门后是花园。");
    fireEvent.click(screen.getByRole("checkbox", { name: character.name }));
    click("直接公开给全桌");
    await screen.findByText("已公开给全桌");
    view.rerender(ui());
    expect(await screen.findByText("已公开 · 补记获得者")).toBeTruthy();
    const { artifacts, tableStory } = f.log.world;
    expect(artifacts.get(oldId)?.extensions.sourceModuleId).toBe(f.pkg.moduleId);
    expect(tableStory.holders.has(oldId)).toBe(false);
    const card = [...artifacts.values()].find(row => row.artifactId !== oldId)!;
    expect(card.extensions).toMatchObject({ sourceModuleId: next.moduleId, sourceClueHash: card.artifactId });
    expect(JSON.stringify(card)).not.toContain(clueId);
    expect(tableStory.holders.get(card.artifactId)).toEqual(new Set([character.id]));
    fireEvent.click(screen.getByRole("checkbox", { name: other.name }));
    click("标记所选角色已获得");
    await screen.findByText("已记录获得者");
    expect(f.log.world.tableStory.holders.get(card.artifactId)).toEqual(new Set([character.id, other.id]));
    expect(f.log.world.tableStory.holders.has(oldId)).toBe(false);
  });

  it("DirectorClues separates drafts after navigating a long deck and switching drawers", async () => {
    const f = directorTable();
    for (let i = 0; i < 35; i++) f.pkg.clues.push({ ...f.pkg.clues[0]!, id: "extra-" + i, name: "车票" + i });
    render(f.ui());
    click(/线索与纸条/);
    click("车票34");
    const label = "玩家可见草稿：车票34";
    expect(screen.getByLabelText(label).compareDocumentPosition(screen.getByLabelText("线索与纸条牌堆")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fill(label, "公开票面");
    click(/私塞纸条/);
    fill(label, "背面秘密");
    click("车票33");
    click(/舞台与换场/);
    click(/线索与纸条/);
    fill("搜索全部模组线索", "车票34");
    click("车票34");
    expect(valueOf(label)).toBe("公开票面");
    click("直接公开给全桌");
    await screen.findByText("已公开给全桌");
    expect(JSON.stringify(f.log.viewsAfter(f.bob, 0))).not.toContain("背面秘密");
    expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({ content: "公开票面" }));
    click(/私塞纸条/);
    expect(valueOf(label)).toBe("背面秘密");
  });

  it("DirectorNotes consolidates legacy reminders, preserves distinct endings and renders local reference tables", () => {
    const f = directorTable();
    const event = "第二天中午车夫从旅馆出发。";
    f.pkg.keeperGuide = { schemaVersion: 1, truth: "", hook: "", pacing: "", clueTrail: [],
      timeline: [event, event, "年了，经常为了研究", "地点。医学成功的话莫蒂会在第二天中午醒来。但他也"].map(text => ({ when: text, event: text })),
      endings: [
        { title: "HE · 雪停", condition: "救出车夫", outcome: "大家平安回家" },
        { title: "he：雪停", condition: "救出车夫", outcome: "大家平安回家。" },
        { title: "HE · 雪停", condition: "找到书信", outcome: "得到回信" },
        { title: "ending-P1133", condition: "entered_migo_house_under_lure", outcome: "森林消失" },
      ] };
    f.pkg.keeperNotes = ["早晨将报纸交给调查员。", "傍晚车夫驾着马车离开。", "rule-P1096 colour_released 待核对条目 请对照原文确认剧情条件",
      "| 人物 | 情报 |\n|---|---|\n| 车夫 | 信件 |"].map((content, i) =>
      ({ id: "memo" + i, title: i === 3 ? "情报速查" : "开场带团备忘", content, relatedEntityIds: [], sourceRefs: [] }));
    render(f.ui());
    click(/剧情与检定备忘/);
    const headings = ["本幕关键检定与事件提醒", "模组时间线与带团备忘", "结局分支速查"];
    expect(headings.map(title => screen.getByText(title).closest("details")?.open)).toEqual([true, false, false]);
    const panel = screen.getByLabelText("沙盒导演台");
    expect(panel.textContent).not.toMatch(/开场带团备忘|entered_migo|colour_released|待核对条目|请对照原文|rule-P|ending-P|但他也|年了，|现场回顾/);
    expect(screen.getAllByText(event)).toHaveLength(1);
    expect(panel.querySelectorAll("table")).toHaveLength(1);
    expect(panel.textContent?.match(/大家平安回家/g)).toHaveLength(1);
    expect(panel.textContent).toContain("得到回信");
    expect(f.pkg.keeperNotes[0]?.title).toBe("开场带团备忘");
  });

  it("SandboxDirectorDrawers uses only safe V2 aliases, introductions and unrestricted dialogue", async () => {
    const base = moduleFixture();
    const anchors = [{ sourceId: "book", passageId: "page", utf16Start: 0, utf16End: 20 }];
    const pkg = asModulePackageV1View(modulePackageV2Schema.parse({
      schemaVersion: 2, moduleId: base.moduleId, revision: 1, metadata: base.metadata, overview: "",
      sourceDocuments: [{ id: "book", name: "模组.pdf", mediaType: "application/pdf",
        fileSha256: "a".repeat(64), normalizedTextSha256: "b".repeat(64), utf16Length: 20 }],
      passages: [{ ...anchors[0], headingPath: [], kind: "prose", extractionOrigin: "digital_text", layoutWarnings: [], sentinelTags: [] }],
      chapters: [], handouts: [], checks: [], clues: [], items: [], locationEdges: [],
      pregenCharacters: [], sentinelRules: [], endings: [], keeperNotes: [], extensions: {},
      diagnostics: { quarantinedItems: [], ambiguousAliases: [], warnings: [] },
      scenes: ["one", "two"].map(id => ({ ...base.scenes[0], id, clueIds: [], name: "遭遇 · 不可公开的姓名" })),
      locations: [{ id: "location-source", trueName: "隐秘祭坛", safePublicName: "门厅", aliases: [], keeperOverview: "主持人笔记",
        publicFirstImpression: "门边有一盏灯。", conditionalVariants: [], anchors }],
      npcs: [{ id: "npc-source", trueName: "不可公开的姓名", safePublicAlias: "陌生人", aliases: [],
        role: "目击者", coreTruthConstraint: "主持人秘密", roleplayHooks: [], anchors, mergeEvidencePassageIds: [],
        dialogueTopics: (["free", "never"] as const).map(disclosure => ({
          topic: "问路", disclosure, responseSummary: disclosure === "free" ? "往前走。" : "禁用台词",
          triggerKeywords: [], revealedClueIds: [],
        })) }],
    }));
    const f = directorTable(pkg);
    const view = render(f.ui());
    await ready("舞台公开名称");
    expect(valueOf("舞台公开名称")).toBe("遭遇");
    click("地点舞台：门厅");
    expect(valueOf("公开名称：门厅")).toBe("门厅");
    expect(valueOf("玩家可见介绍：门厅")).toBe("门边有一盏灯。");
    click("切换并呈现新舞台");
    await waitFor(() => expect(f.log.world.activeSceneEntityId).toBeTruthy());
    view.rerender(f.ui());
    click(/人物牌堆/);
    expect(valueOf("公开名称：陌生人")).toBe("陌生人");
    expect(valueOf("玩家可见介绍：陌生人")).toBe("");
    click("让 TA 登场");
    await waitFor(() => expect(f.publish).toHaveBeenCalledWith(expect.objectContaining({
      stagePresence: { inScene: true }, presentation: "banner",
    })));
    expect(f.presence).not.toHaveBeenCalled();
    view.rerender(f.ui());
    click("以 TA 身份发言");
    expect(valueOf("台词：陌生人")).toBe("往前走。");
    expect(screen.queryByText("禁用台词")).toBeNull();
    expect(JSON.stringify(f.log.viewsAfter(f.alice, 0))).not.toMatch(/不可公开的姓名|隐秘祭坛|主持人|禁用台词/);
  });

  it("SandboxDirectorDrawers uses public names across scenes, collapses notes and offers editable dialogue", async () => {
    const pkg = twoSceneModuleFixture();
    const npc = pkg.npcs[0]!;
    pkg.scenes[1]!.npcIds.push(npc.id);
    npc.role = "公寓管理人11岁的儿子\n公寓管理人11岁的儿子，与管理人同住。";
    npc.traits = ["公寓管理人11岁的儿子。", "台词：你在找谁？", "台词：就在楼上。"];
    const f = directorTable(pkg);
    await f.session.focusStage(await f.session.publishPublicEntityProfile({
      kind: "location", sourceId: "location-source", name: "后门", description: "",
    }));
    const view = render(f.ui());
    click(/人物牌堆/);
    const card = within(screen.getByLabelText("人物：" + npc.name));
    await ready("公开名称：" + npc.name);
    expect(valueOf("公开名称：" + npc.name)).toBe(npc.name);
    expect(valueOf("玩家可见介绍：" + npc.name)).toBe(npc.playerDescription);
    expect(card.getByText(/仅 KP 参考/).parentElement?.textContent?.match(/公寓管理人11岁的儿子/g)).toHaveLength(1);
    fireEvent.click(card.getByRole("button", { name: "让 TA 登场" }));
    await waitFor(() => expect(f.publish).toHaveBeenCalledWith(expect.objectContaining({
      stagePresence: { inScene: true }, presentation: "banner",
    })));
    expect(f.presence).not.toHaveBeenCalled();
    expect(f.publish).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "npc", sourceId: npc.id, name: npc.name, description: npc.playerDescription }));
    view.rerender(f.ui());
    fireEvent.click(card.getByRole("button", { name: "以 TA 身份发言" }));
    expect(valueOf("台词：" + npc.name)).toBe("你在找谁？");
    fireEvent.click(card.getByRole("button", { name: "就在楼上。" }));
    expect(valueOf("台词：" + npc.name)).toBe("就在楼上。");
    expect(JSON.stringify(f.log.viewsAfter(f.alice, 0))).not.toMatch(/秘密动机|就在楼上/);
  });

  it("strips a legacy spoiler subtitle and uses the edited title for both stage and announcement", async () => {
    const f = directorTable();
    f.pkg.scenes[0]!.name = "戰鬥 · 私密真名";
    render(f.ui());
    await ready("舞台公开名称");
    expect(valueOf("舞台公开名称")).toBe("戰鬥");
    fill("舞台公开名称", "雨夜");
    fill("玩家可见的开场描述", "忽然传来脚步声。");
    click("切换并呈现新舞台");
    await waitFor(() => expect(f.log.world.activeSceneEntityId).toBeTruthy());
    expect(f.log.world.entities.get(f.log.world.activeSceneEntityId!)?.name).toBe("雨夜");
    expect(f.submitConfirmed).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "scene.focused", payload: expect.objectContaining({ announcement: "🎬 雨夜" }),
    }), undefined);
    expect(JSON.stringify(f.log.viewsAfter(f.alice, 0))).not.toContain("私密真名");
  });

  it("publishes only the player copy in one click, bypassing unpublished drafts and empty cards", async () => {
    const world = regularReadyCheckWorld({ resolvedByEventId: "roll", resolvedSuccess: true });
    const pkg = floatingClueModuleFixture();
    for (const clue of pkg.clues) clue.description = "侦查 · 隐藏真相";
    pkg.clues[1]!.revealText = "";
    const deliverClueV2 = vi.fn().mockResolvedValue("delivered");
    const session = { world, isHost: true, localSeat: { seatId: "host", role: "host" }, deliverClueV2 } as unknown as RoomSessionV2;
    render(<KeeperModuleWorkbenchV2 session={session} world={world} modulePackage={pkg} />);
    const section = within(screen.getByLabelText("检定相关线索：林默"));
    expect(section.getAllByRole("button", { name: "改字公开" })).toHaveLength(2);
    click(/线索与纸条/);
    click("倒放的曲序");
    click(/私塞纸条/);
    fill("玩家可见草稿：倒放的曲序", "私发草稿");
    click(/舞台与换场/);
    click("直接公开");
    await screen.findByText("已公开给全桌");
    expect(deliverClueV2).toHaveBeenCalledOnce();
    expect(deliverClueV2).toHaveBeenCalledWith({
      kind: "clue", clueId: "clue-source", title: "倒放的曲序", content: pkg.clues[0]!.revealText,
    });
    expect(screen.queryByLabelText("玩家可见草稿：倒放的曲序")).toBeNull();
  });

  it("restores hand-written openings but never revives an old auto-filled keeper synopsis", async () => {
    const f = directorTable();
    const { getRepository } = await import("../../../data/repository");
    const { sceneOpeningDraftKey } = await import("../../../lib/scene-publications");
    const key = "room-publication:" + JSON.stringify([f.log.roomId, f.pkg.moduleId, f.pkg.revision]);
    await (await getRepository()).setSetting(key, JSON.stringify({
      [sceneOpeningDraftKey("scene-source")]: f.pkg.scenes[0]!.synopsis,
      [sceneOpeningDraftKey("scene-archive")]: "走廊里没有脚步声。",
    }));
    render(f.ui());
    await ready("玩家可见的开场描述");
    expect(valueOf("玩家可见的开场描述")).toBe("");
    click("模组场景：地下档案室");
    expect(valueOf("玩家可见的开场描述")).toBe("走廊里没有脚步声。");
    expect(f.submitConfirmed).not.toHaveBeenCalled();
  });

  it("restores a public map location by source and ignores a same-name marker from a different revision", async () => {
    const f = directorTable();
    const { moduleLocationReferenceId } = await import("./TableActivities.helpers");
    const sourceLocationId = await moduleLocationReferenceId(f.pkg, "location-source");
    for (const revision of [1, 2]) {
      f.commit({ type: "table.action", audience: { kind: "room" }, payload: { action: {
        kind: "activity.location.publish", locationId: "door-" + revision, position: { x: 30, y: 50 },
        name: "后门", text: revision === 1 ? "锁已经断了。" : "另一版的门。",
        sourceLocationId, sourceModuleId: f.pkg.moduleId, sourceRevision: revision,
      } } });
    }
    render(f.ui());
    click("地点舞台：剧院后门");
    await waitFor(() => expect(valueOf("玩家可见介绍：剧院后门")).toBe("锁已经断了。"));
    expect(valueOf("公开名称：剧院后门")).toBe("后门");
    expect(f.publish).not.toHaveBeenCalled();
  });

  it("keeps one public location and NPC profile through A → B → A and separate stage presence, even for a later NPC", async () => {
    const f = directorTable();
    f.pkg.npcs.reverse();
    const view = render(f.ui());
    expect(within(screen.getByLabelText("导演台抽屉")).getAllByRole("button")).toHaveLength(4);
    expect(document.body.textContent).not.toMatch(/当前现场重建|房间记录 #|事实定位|跨场景/);
    const changeStage = async (label: string, expected: string, edited?: string) => {
      view.rerender(f.ui());
      click(/舞台与换场/);
      click("地点舞台：" + label);
      const input = "玩家可见介绍：" + label;
      await ready(input);
      expect(valueOf(input)).toBe(expected);
      if (edited) fill(input, edited);
      click("切换并呈现新舞台");
      if (screen.queryByText("确认切换")) {
        expect(screen.getAllByRole<HTMLInputElement>("checkbox").every(box => !box.checked)).toBe(true);
        click("确认切换");
      }
      await waitFor(() => expect(f.log.world.entities.get(f.log.world.activeSceneEntityId!)?.name).toBe(label));
      view.rerender(f.ui());
    };
    await changeStage("剧院后门", f.pkg.locations[0]!.playerDescription!, "锁已经被打开，风从门缝灌进来。");
    const first = f.log.world.activeSceneEntityId!;
    click(/人物牌堆/);
    const cards = within(screen.getByLabelText("人物牌堆")).getAllByRole("article");
    expect(cards.map(card => card.getAttribute("aria-label"))).toEqual(["人物：沉默的演员", "人物：守夜档案员"]);
    expect(cards[0]!.textContent).toContain("📍 当前地点关联");
    expect(cards[1]!.textContent).not.toContain("当前地点关联");
    fill("搜索全部人物", "档案员");
    expect(screen.queryByLabelText("人物：沉默的演员")).toBeNull();
    fill("玩家可见介绍：守夜档案员", "袖口沾了墨的老人。");
    click("让 TA 登场");
    await waitFor(() => expect(f.publish).toHaveBeenCalledWith(expect.objectContaining({
      stagePresence: { inScene: true }, presentation: "banner",
    })));
    expect(f.presence).not.toHaveBeenCalled();
    const id = f.session.getPublicEntityProfile("npc", "npc-archivist")!.roomEntityId;
    expect(f.log.world.stageAppearanceHistory.get(first)?.has(id)).toBe(true);
    expect(f.log.world.currentStagePresence.get(first)?.has(id)).toBe(true);
    view.rerender(f.ui());
    click("暂时退场");
    await waitFor(() => expect(f.log.world.currentStagePresence.get(first)?.has(id)).toBe(false));
    expect(f.presence).toHaveBeenCalledWith(id, false, "silent", expect.anything());
    await changeStage("积灰铁架", f.pkg.locations[1]!.playerDescription!);
    click(/人物牌堆/);
    expect(valueOf("玩家可见介绍：守夜档案员")).toBe("袖口沾了墨的老人。");
    fireEvent.click(within(screen.getByLabelText("人物：守夜档案员")).getByRole("button", { name: "让 TA 登场" }));
    await waitFor(() => expect(f.session.isNpcOnStage(id)).toBe(true));
    await changeStage("剧院后门", "锁已经被打开，风从门缝灌进来。");
    expect(f.log.world.activeSceneEntityId).toBe(first);
    expect(f.session.isNpcOnStage(id)).toBe(false);
    click(/人物牌堆/);
    expect(valueOf("玩家可见介绍：守夜档案员")).toBe("袖口沾了墨的老人。");
    expect(f.publish.mock.calls.map(([row]) => row.sourceId)).toEqual(["npc-archivist"]);
    expect(JSON.stringify(f.log.viewsAfter(f.alice, 0))).not.toMatch(/暗门藏在第三排|保住工作|已被调包/);
    expect(f.log.eventsAfter(0).filter(event => event.type === "scene.focused").map(event => event.payload.announcement))
      .toEqual(["🎬 剧院后门", "🎬 积灰铁架", "🎬 剧院后门"]);
    fireEvent.click(within(screen.getByLabelText("人物：守夜档案员")).getByRole("button", { name: "以 TA 身份发言" }));
    fill("台词：守夜档案员", "还有人在吗？");
    click("以「守夜档案员」向全桌发言");
    await waitFor(() => expect(f.submitConfirmed).toHaveBeenLastCalledWith({ type: "chat.message", audience: { kind: "room" },
      payload: { persona: { name: "守夜档案员", entityId: id }, message: "还有人在吗？", format: "plain" } }));
  });

  it("lets KP split a later clue with no player text, send it privately, then release a different public copy", async () => {
    const f = directorTable();
    f.pkg.clues[1]!.revealText = "";
    f.pkg.clues.reverse();
    const stage = await f.session.publishPublicEntityProfile({ kind: "location", sourceId: "location-source", name: "后门", description: "铁门" });
    await f.session.focusStage(stage);
    render(f.ui());
    click(/线索与纸条/);
    const rows = within(screen.getByLabelText("线索与纸条牌堆")).getAllByRole("button");
    expect(rows.map(row => row.textContent)).toEqual(["倒放的曲序", "失踪者登记簿"]);
    expect(rows.map(row => row.closest("details")?.open)).toEqual([true, false]);
    fireEvent.click(rows[1]!);
    const card = within(screen.getByRole("article", { name: "失踪者登记簿" }));
    expect(card.getByText("仅守秘人")).toBeTruthy();
    expect(card.getByText(/假名/)).toBeTruthy();
    const label = "玩家可见草稿：失踪者登记簿";
    expect(valueOf(label)).toBe("");
    fireEvent.click(card.getByRole("button", { name: /私塞纸条/ }));
    fill(label, "只有第一行留着指纹。");
    fill("发送标题：失踪者登记簿", "第一页");
    expect(card.getByRole("button", { name: "仅发给所选调查员" }).hasAttribute("disabled")).toBe(true);
    expect(card.queryByRole("checkbox", { name: /主持/ })).toBeNull();
    fireEvent.click(card.getByRole("checkbox", { name: /小林/ }));
    fireEvent.click(card.getByRole("button", { name: "仅发给所选调查员" }));
    await waitFor(() => expect(f.deliver).toHaveBeenCalledWith({ clueId: "clue-register", kind: "clue",
      title: "第一页", content: "只有第一行留着指纹。", targetSeatIds: ["member-a"] }));
    await screen.findByText(/已私发给/);
    expect(valueOf(label)).toBe("");
    expect(valueOf("发送标题：失踪者登记簿")).toBe("失踪者登记簿");
    expect(card.getByRole("button", { name: "直接公开给全桌" }).hasAttribute("disabled")).toBe(true);
    fill(label, "纸上有两个签名。");
    fireEvent.click(card.getByRole("button", { name: "直接公开给全桌" }));
    await waitFor(() => expect(f.deliver).toHaveBeenLastCalledWith({ clueId: "clue-register", kind: "clue",
      title: "失踪者登记簿", content: "纸上有两个签名。", targetSeatIds: undefined }));
    await screen.findByText("已公开给全桌");
    const artifacts = [...f.log.world.artifacts.values()];
    expect(artifacts).toHaveLength(2);
    expect(artifacts[0]!.artifactId).not.toBe(artifacts[1]!.artifactId);
    expect(artifacts[0]!.targetSeatIds).toEqual(["member-a"]);
    expect(artifacts[1]!.targetSeatIds).toBeUndefined();
    for (const player of [f.keeper, f.alice, f.bob]) {
      const visible = JSON.stringify(f.log.viewsAfter(player, 0));
      expect(visible.includes("指纹")).toBe(player !== f.bob);
      expect(visible).toContain("纸上有两个签名。");
      expect(visible).not.toContain("假名");
    }
  });

  it("requires a fresh choice if a selected investigator changes cards or leaves before delivery", async () => {
    const f = directorTable();
    const view = render(f.ui());
    click(/线索与纸条/);
    click("+ 临时手写新纸条");
    const card = within(screen.getByLabelText("临时纸条"));
    fireEvent.click(card.getByRole("button", { name: /私塞纸条/ }));
    fill("玩家可见草稿：临时纸条", "信件夹层有字。");
    fireEvent.click(card.getByRole("checkbox", { name: /小林/ }));
    f.commit({ type: "table.member.updated", audience: { kind: "room" }, payload: {
      seatId: f.alice.seatId, gameRole: "keeper",
    } }, f.alice);
    view.rerender(f.ui());
    expect(card.getByRole("alert").textContent).toContain("重新选择");
    click("仅发给所选调查员");
    expect(f.deliver).not.toHaveBeenCalled();
    fireEvent.click(card.getByRole("checkbox", { name: /小周/ }));
    click("仅发给所选调查员");
    await screen.findByText(/已私发给/);
    expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({ targetSeatIds: [f.bob.seatId] }));
  });

  it("offers searchable handouts and a fresh multi-recipient note at the top, with no scene or active stage", async () => {
    const f = directorTable();
    f.pkg.scenes = [];
    f.pkg.handouts.push({ id: "page", title: "泛黄的纸", name: "手记", content: "周三放假", description: "真正日期", sourceRefs: [] });
    render(f.ui());
    click(/线索与纸条/);
    fill("搜索全部模组线索", "周三");
    expect(screen.queryByLabelText("失踪者登记簿")).toBeNull();
    click("泛黄的纸");
    expect(valueOf("玩家可见草稿：泛黄的纸")).toBe("周三放假");
    click("直接公开给全桌");
    await screen.findByText("已公开给全桌");
    expect(f.deliver).toHaveBeenCalledWith(expect.objectContaining({ kind: "handout", clueId: "page", content: "周三放假" }));
    click("+ 临时手写新纸条");
    fireEvent.click(within(screen.getByLabelText("临时纸条")).getByRole("button", { name: /私塞纸条/ }));
    fill("玩家可见草稿：临时纸条", "信已经寄出。");
    for (const name of [/小林/, /小周/]) fireEvent.click(screen.getByRole("checkbox", { name }));
    click("仅发给所选调查员");
    await waitFor(() => expect(f.deliver).toHaveBeenLastCalledWith(expect.objectContaining({
      targetSeatIds: ["member-a", "member-b"], content: "信已经寄出。", kind: "handout",
    })));
  });

  it.each([false, true])("pins the actual check's clues and preselects its investigator, completed=%s", async completed => {
    const world = regularReadyCheckWorld(completed ? { resolvedByEventId: "roll", resolvedSuccess: true } : undefined);
    if (!completed) (world.checkAuthorizations as Map<string, unknown>).clear();
    const pkg = floatingClueModuleFixture();
    pkg.suggestedChecks = [{ id: "check-a", skill: "侦查", difficulty: "hard", purpose: "检查纸面", onSuccess: "发现指纹", onFailure: "纸张破损", sourceRefs: [] }];
    pkg.relations = [{ id: "match", fromEntityId: "check-a", toEntityId: "clue-register", kind: "reveals", description: "", sourceRefs: [] }];
    (world.tableSeats as Map<string, TableSeatV2>).set("chair", { tableSeatId: "chair", name: "玩家", keeperSeatId: "host",
      characterId: "character-reporter", occupantSeatId: "seat-player", gameRole: "investigator" });
    const deliverClueV2 = vi.fn().mockResolvedValue("new");
    const session = { world, isHost: true, localSeat: { seatId: "host", role: "host" }, deliverClueV2 } as unknown as RoomSessionV2;
    const preset = vi.fn();
    const view = render(<KeeperModuleWorkbenchV2 session={session} world={world} modulePackage={pkg} onPrepareCheck={preset} />);
    const section = screen.getByLabelText("检定相关线索：林默");
    expect(section.textContent).toContain(completed ? "成功" : "待裁定");
    expect(section.textContent).toContain("失踪者登记簿");
    fireEvent.click(within(section).getByRole("button", { name: "编辑并塞给 TA" }));
    expect((screen.getByRole("checkbox", { name: /林默/ }) as HTMLInputElement).checked).toBe(true);
    fill("玩家可见草稿：失踪者登记簿", "你发现了一个指纹。");
    click("仅发给所选调查员");
    await screen.findByText(/已私发给/);
    expect(deliverClueV2).toHaveBeenCalledWith(expect.objectContaining({ targetSeatIds: ["seat-player"], content: "你发现了一个指纹。" }));
    click(/剧情与检定备忘/);
    click("发起此检定");
    expect(preset).toHaveBeenCalledWith({ skill: "侦查", difficulty: "hard" });
    view.unmount();
    render(<CheckNegotiationV2 session={session} world={world} modulePackage={pkg} />);
    expect(screen.getByLabelText("检定相关线索：林默").textContent).toContain("失踪者登记簿");
  });

  it("loads the selected revision for the in-room action dialog only for the human KP", async () => {
    const pkg = moduleFixture();
    pkg.clues[0]!.description = "侦查可见";
    const world = { ...regularReadyCheckWorld(), activeModule: { moduleId: pkg.moduleId, revision: pkg.revision, title: pkg.metadata.title } };
    const getKeeperModule = vi.fn().mockResolvedValue({ package: pkg });
    const host = { world, isHost: true, canKeep: false, localSeat: { seatId: "host", role: "host", gameRole: "investigator" }, getKeeperModule } as unknown as RoomSessionV2;
    const keeper = { world, isHost: false, canKeep: true, localSeat: { seatId: "human", role: "player", gameRole: "keeper" }, getKeeperModule } as unknown as RoomSessionV2;
    const view = render(<CheckNegotiationV2 session={host} world={world} />);
    expect(getKeeperModule).not.toHaveBeenCalled();
    view.rerender(<CheckNegotiationV2 session={keeper} world={world} />);
    const waiting = screen.getByLabelText("等待掷骰：林默");
    expect((await within(waiting).findByLabelText("检定相关线索：林默")).textContent).toContain("倒放的曲序");
    expect(getKeeperModule).toHaveBeenCalledOnce();
    view.rerender(<CheckNegotiationV2 session={host} world={world} />);
    expect(screen.queryByLabelText("检定相关线索：林默")).toBeNull();
  });

  it("uses the verified source callback on all four drawers and sanitizes the actual delivery", async () => {
    const pkg = moduleFixture();
    const ref = { sourceId: "book", start: 2, end: 5 };
    pkg.locations[0]!.sourceRefs = pkg.npcs[0]!.sourceRefs = pkg.clues[0]!.sourceRefs = [ref];
    pkg.clues[0]!.revealText = "寻找 location-source 和 v2_note_999<!-- coc-room-pdf-page -->";
    pkg.keeperNotes.push({ id: "v2_note_999", title: "私密身份", content: "", relatedEntityIds: [], sourceRefs: [] });
    pkg.suggestedChecks.push({ id: "check-a", skill: "急救", difficulty: "regular", purpose: "清理伤处", onSuccess: "", onFailure: "", sourceRefs: [ref] });
    const f = directorTable(pkg);
    const jump = vi.fn();
    render(<KeeperModuleWorkbenchV2 session={f.session} world={f.log.world} modulePackage={pkg} sourceTextBySourceId={new Map([["book", "😀雨敲门"]])} onJumpToSource={jump} />);
    click("地点舞台：剧院后门");
    for (const tab of [/舞台与换场/, /人物牌堆/, /剧情与检定备忘/, /线索与纸条/]) {
      click(tab);
      if (tab.test("线索与纸条")) click("倒放的曲序");
      click(/在原文中定位/);
      expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ ...ref, excerpt: "雨敲门" }));
    }
    expect(valueOf("玩家可见草稿：倒放的曲序")).toBe("寻找 剧院后门 和 相关对象");
    click("直接公开给全桌");
    await screen.findByText("已公开给全桌");
    expect(JSON.stringify(f.deliver.mock.calls)).not.toMatch(/v2_|coc-room-pdf|私密身份|线索含义/);
  });
});
