import { describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, type BoardV1, type RoomEventProposalV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { miniModule } from "../../../test/scenarios/mini-investigation";
import { handleModuleSceneDropV2, moduleSceneSourceId, presentModuleSceneV2 } from "./investigation-workspace-helpers";
import { activeStageSource, directorChecks, directorIndex, pinFirst, whisperRecipients } from "./human-keeper/sandbox-decks";
import { indexModuleLocationReferences, moduleLocationReferenceId } from "./TableActivities.helpers";

function setup() {
  const pkg = structuredClone(miniModule);
  pkg.locations.push({ id: "hall", name: "大厅", description: "暗道通往后台", aliases: [], sourceRefs: [] });
  const board: BoardV1 = { schemaVersion: 1, boardId: "map", revision: 1, kind: "map", name: "地图", description: "",
    audience: { kind: "host" }, logicalSize: { width: 600, height: 500 }, archived: false, items: [], edges: [], extensions: {} };
  const world: RoomWorldStateV2 = { ...createRoomWorldStateV2("room"), boards: new Map([[board.boardId, board]]) };
  const submitConfirmed = vi.fn(async (_event: RoomEventProposalV2) => "ok");
  const session = { world, isHost: true, submitConfirmed } as unknown as RoomSessionV2;
  const payload = { kind: "module-scene", moduleId: pkg.moduleId, revision: pkg.revision, sourceKind: "location", sceneId: "hall" };
  const drop = (edits = {}) => handleModuleSceneDropV2(session, pkg, board.boardId, JSON.stringify({ ...payload, ...edits }), { x: 900, y: 200 });
  return { pkg, board, world, session, submitConfirmed, drop };
}

describe("地图、舞台与牌堆", () => {
  it.each([["", "大厅"], ["现场入口", "现场入口"]])("places a named marker %s without replacing the location profile", async (label, expected) => {
    const { drop, submitConfirmed, pkg } = setup();
    await drop({ label });
    expect(submitConfirmed).toHaveBeenCalledTimes(2);
    const create = submitConfirmed.mock.calls[0]![0];
    if (create.type !== "entity.upserted") throw new Error("缺少地点标记");
    expect(create.payload.entity).toMatchObject({ kind: "scene", name: expected, description: "", audience: { kind: "host" } });
    expect(moduleSceneSourceId(create.payload.entity, pkg)).toBe("hall");
    expect(submitConfirmed.mock.calls[1]![0]).toMatchObject({ type: "board.item.upserted",
      audience: { kind: "host" }, payload: { item: { label: expected, position: { x: 600, y: 200 } } } });
    expect(JSON.stringify(submitConfirmed.mock.calls)).not.toContain("暗道");
  });

  it("strips legacy keeper subtitles from an unlabeled scene drop", async () => {
    const { pkg, submitConfirmed, drop } = setup();
    const scene = pkg.scenes[0]!;
    scene.name = "调查 · 凶手真名";
    await drop({ sourceKind: undefined, sceneId: scene.id });
    expect(submitConfirmed.mock.calls[0]![0]).toMatchObject({ payload: { entity: { name: "调查" } } });
    expect(JSON.stringify(submitConfirmed.mock.calls)).not.toContain("凶手真名");
  });

  it("rejects stale or malformed drops and empty public openings before sending anything", async () => {
    const { session, submitConfirmed, pkg, drop } = setup();
    for (const change of [{ revision: 2 }, { sourceKind: "npc" }, { moduleId: "elsewhere" }, { label: 3 }, { label: "甲".repeat(241) }]) {
      await expect(drop(change)).rejects.toThrow();
    }
    await expect(presentModuleSceneV2(session, pkg, pkg.scenes[0]!, "  ")).rejects.toThrow();
    expect(submitConfirmed).not.toHaveBeenCalled();
  });

  it("matches opaque locations by revision and favors direct links without mutating or excluding other cards", async () => {
    const { world, pkg } = setup();
    const site = { locationId: "table-hall", name: "大厅", text: "", position: { x: 1, y: 1 },
      sourceLocationId: await moduleLocationReferenceId(pkg, "hall"), sourceModuleId: pkg.moduleId, sourceRevision: pkg.revision };
    const focused = { ...world, activeSceneEntityId: site.locationId, tableActivities: {
      ...world.tableActivities, locations: { [site.locationId]: site },
    } };
    const ids = await indexModuleLocationReferences(pkg);
    expect(activeStageSource(focused, pkg, ids)).toBe("hall");
    expect(activeStageSource(focused, { ...pkg, revision: 2 }, ids)).toBe("hall");
    pkg.scenes[0]!.locationIds = ["hall"];
    pkg.suggestedChecks = [{ id: "aid", skill: "急救", difficulty: "hard", purpose: "", onSuccess: "", onFailure: "", sourceRefs: [] }];
    pkg.relations = [{ id: "link", fromEntityId: "aid", toEntityId: "letter", kind: "reveals", description: "", sourceRefs: [] }];
    pkg.handouts.push({ id: "letter", title: "信", name: "信", description: "", content: "纸片", sourceRefs: [] });
    const index = directorIndex(pkg);
    const rows = [{ id: "other" }, pkg.clues[0]!, pkg.handouts[0]!];
    const result = pinFirst(rows, index.local("hall"), index.matching("First Aid"));
    expect(result.map(row => row.id)).toEqual(["letter", pkg.clues[0]!.id, "other"]);
    expect(rows[0]!.id).toBe("other");
  });

  it("keeps seat IDs distinct from chair IDs and excludes empty, unassigned and keeper seats", () => {
    const { world } = setup();
    const seats = [
      { tableSeatId: "a", occupantSeatId: "member-a", gameRole: "investigator" },
      { tableSeatId: "b", gameRole: "investigator" },
      { tableSeatId: "c", occupantSeatId: "kp", gameRole: "keeper" },
      { tableSeatId: "d", occupantSeatId: "visitor", gameRole: "unassigned" },
    ] as const;
    const tableSeats = new Map(seats.map(row => [row.tableSeatId, { ...row, keeperSeatId: "kp", name: row.tableSeatId }]));
    expect(whisperRecipients({ ...world, sharedTable: true, tableSeats }).map(row => row.seatId)).toEqual(["member-a"]);
  });

  it("associates a multiplayer result with each actual roller, excluding skipped players", () => {
    const { world } = setup();
    const check = { id: "multi", skill: "侦查", reason: "", createdAt: "2026-12-12T12:00:00Z", phase: "complete" as const,
      participants: ["a", "b"].map(id => ({ seatId: id, characterId: "card-" + id, characterName: id,
        target: 55, difficulty: "regular" as const, bonusDice: 0, penaltyDice: 0 })),
      rolls: ["a", "b"].map(id => ({ seatId: id, success: true, eventId: id, total: 30, outcome: "成功", skipped: id === "b" })),
      effects: [], readySeatIds: [], choices: {}, order: [] };
    expect(directorChecks({ ...world, tableChecks: { ...world.tableChecks, checks: new Map([[check.id, check]]) } }))
      .toMatchObject([{ status: "成功", name: "a", skill: "侦查", characterId: "card-a" }]);
  });
});
