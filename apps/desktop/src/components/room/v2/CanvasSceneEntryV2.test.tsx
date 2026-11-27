// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, type BoardItemV1, type BoardV1, type ModulePackageV1, type RoomEntityV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { CanvasSceneEntryV2, canvasSceneTargetV2, enterCanvasSceneV2 } from "./CanvasSceneEntryV2";
import { pendingModuleSceneEntriesV2, placeModuleSceneOnBoardV2 } from "./investigation-workspace-helpers";

afterEach(cleanup);

function fixture(kind: "scene" | "location" = "location") {
  const world = createRoomWorldStateV2("canvas-entry");
  const entity: RoomEntityV2 = { schemaVersion: 2, entityId: "site-instance-a", revision: 1, kind, name: "地点A", description: "公开门厅", artifactIds: [], audience: { kind: "room" }, data: {}, extensions: {} };
  const item: BoardItemV1 = { schemaVersion: 1, itemId: "site-token-a", reference: { kind: "entity", entityId: entity.entityId }, label: entity.name, position: { x: 200, y: 200 }, size: { width: 300, height: 200 }, rotationDegrees: 0, scale: 1, zIndex: 0, locked: true, audience: { kind: "room" }, extensions: {} };
  const board: BoardV1 = { schemaVersion: 1, boardId: "map-a", revision: 1, kind: "map", name: "地图", description: "", audience: { kind: "room" }, logicalSize: { width: 1000, height: 1000 }, archived: false, items: [item], edges: [], extensions: {} };
  (world.entities as Map<string, RoomEntityV2>).set(entity.entityId, entity);
  (world.boards as Map<string, BoardV1>).set(board.boardId, board);
  const submitConfirmed = vi.fn(async (proposal) => {
    if (proposal.type === "scene.focused") Object.assign(world, { activeSceneEntityId: proposal.payload.sceneEntityId });
    if (proposal.type === "entity.upserted") (world.entities as Map<string, RoomEntityV2>).set(proposal.payload.entity.entityId, proposal.payload.entity);
    if (proposal.type === "board.item.upserted") board.items.push(proposal.payload.item);
    return "confirmed";
  });
  const session = { isHost: true, get world() { return world; }, submitConfirmed } as unknown as RoomSessionV2;
  return { world, board, item, entity, session, submitConfirmed };
}

describe("canvas scene entry", () => {
  it("confirms an already revealed location once and broadcasts one durable announcement", async () => {
    const f = fixture();
    render(<CanvasSceneEntryV2 {...f} />);
    fireEvent.click(screen.getByRole("button", { name: "进入调查：地点A" }));
    expect(f.submitConfirmed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认进入：地点A" }));
    await waitFor(() => expect(f.submitConfirmed).toHaveBeenCalledOnce());
    expect(f.submitConfirmed).toHaveBeenCalledWith({ type: "scene.focused", audience: { kind: "room" }, payload: { sceneEntityId: f.entity.entityId, announcement: "地点A调查" } });
    await enterCanvasSceneV2(f.session, f.board.boardId, f.item.itemId);
    expect(f.submitConfirmed).toHaveBeenCalledOnce();
    expect(screen.getByRole("status").textContent).toContain("当前调查场景");
  });

  it("does not expose entry controls to players and rejects forged player entry", async () => {
    const f = fixture();
    const session = { ...f.session, isHost: false } as RoomSessionV2;
    render(<CanvasSceneEntryV2 {...f} session={session} />);
    expect(screen.queryByRole("button")).toBeNull();
    await expect(enterCanvasSceneV2(session, f.board.boardId, f.item.itemId)).rejects.toThrow("只有 KP");
    expect(f.submitConfirmed).not.toHaveBeenCalled();
  });

  it("rejects private, hidden, stale, archived and non-site targets", async () => {
    const f = fixture();
    f.entity.audience = { kind: "host" };
    expect(canvasSceneTargetV2(f.world, f.board, f.item)).toBeUndefined();
    f.entity.audience = { kind: "room" };
    f.board.fogMask = { schemaVersion: 1, maskId: "fog", revision: 1, mode: "cover-all", audience: { kind: "room" }, revealedRegions: [], extensions: {} };
    await expect(enterCanvasSceneV2(f.session, f.board.boardId, f.item.itemId)).rejects.toThrow("迷雾");
    f.board.fogMask.revealedRegions.push({ regionId: "revealed", points: [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 300 }, { x: 100, y: 300 }] });
    expect(canvasSceneTargetV2(f.world, f.board, f.item)?.entityId).toBe(f.entity.entityId);
    expect(canvasSceneTargetV2(f.world, f.board, { ...f.item, itemId: "deleted" })).toBeUndefined();
    f.entity.kind = "npc";
    expect(canvasSceneTargetV2(f.world, f.board, f.item)).toBeUndefined();
    f.entity.kind = "location";
    f.board.archived = true;
    expect(canvasSceneTargetV2(f.world, f.board, f.item)).toBeUndefined();
    expect(f.submitConfirmed).not.toHaveBeenCalled();
  });

  it("creates independent scene instances for repeated drops without publishing parent secrets", async () => {
    const f = fixture("scene");
    f.board.items = [];
    const scene = { id: "template-a", name: "地点A", description: "秘密正文", synopsis: "隐藏摘要", keeperNotes: "秘密动机", playerDescription: "公开开场", locationIds: [], npcIds: [], clueIds: ["hidden-clue"], handoutIds: [], suggestedCheckIds: ["hidden-check"], sourceRefs: [] };
    const module = { moduleId: "module-a", revision: 1, scenes: [scene] } as unknown as ModulePackageV1;
    await placeModuleSceneOnBoardV2(f.session, module, scene, f.board.boardId, { x: 200, y: 200 });
    await placeModuleSceneOnBoardV2(f.session, module, scene, f.board.boardId, { x: 600, y: 200 });
    const instances = f.board.items.map(({ reference }) => reference.kind === "entity" ? f.world.entities.get(reference.entityId)! : undefined);
    expect(instances).toHaveLength(2);
    expect(instances[0]!.entityId).not.toBe(instances[1]!.entityId);
    expect(instances[0]!.data.sourceRef).toEqual(instances[1]!.data.sourceRef);
    expect(instances[0]!.data.sourceRef).toMatchObject({ id: scene.id, moduleId: module.moduleId, revision: 1 });
    expect(JSON.stringify(f.submitConfirmed.mock.calls)).not.toMatch(/秘密|hidden-clue|hidden-check|隐藏摘要/);
    // Same template identity does not suppress a distinct instance entry.
    const character: RoomEntityV2 = { ...f.entity, entityId: "investigator", kind: "character" };
    (f.world.entities as Map<string, RoomEntityV2>).set(character.entityId, character);
    f.board.items.push({ ...f.item, itemId: "character-token", reference: { kind: "entity", entityId: character.entityId }, position: { x: 600, y: 200 } });
    Object.assign(f.world, { activeSceneEntityId: instances[0]!.entityId });
    expect(pendingModuleSceneEntriesV2(f.world, module, f.board).map(({ entry }) => entry.scene.entityId)).toEqual([instances[1]!.entityId]);
  });
});
