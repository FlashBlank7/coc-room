import { describe, expect, it, vi } from "vitest";
import { createRoomWorldStateV2, roomEventV2Schema, type ModulePackageV1, type RoomEntityV2, type RoomEventProposalV2, type RoomEventViewV2 } from "@coc-room/protocol";
import { miniHostSeat, miniModule } from "../../../test/scenarios/mini-investigation";
import { findModuleEntityV2, moduleSceneSourceId, presentModuleSceneV2 } from "./investigation-workspace-helpers";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { indexModuleLocationReferences, moduleLocationReferenceId, resolvePublishedModuleLocationId, suggestConnectedCanvasLocationIds } from "./TableActivities.helpers";
import { activeStageSource, directorChecks } from "./human-keeper/sandbox-decks";
import { resolveModuleEntitySourceIdV2 } from "./module-source-continuity";

const pkg: ModulePackageV1 = { ...structuredClone(miniModule), revision: 2,
  locations: [{ id: "hall", name: "Main Hall", description: "", aliases: [], sourceRefs: [] }],
  npcs: [{ id: "clerk", name: "Old Clerk", role: "", motivation: "", traits: [], description: "", sourceRefs: [] }],
};
function entity(kind: "scene" | "location" | "npc", id: string, name: string): RoomEntityV2 {
  return { schemaVersion: 2, entityId: "room-" + id, revision: 1, kind, name, description: "已公开介绍", artifactIds: [],
    audience: { kind: "room" }, data: { sourceRef: { moduleId: pkg.moduleId, revision: 1, kind, id } }, extensions: {} };
}
function view(sequence: number, proposal: RoomEventProposalV2): RoomEventViewV2 {
  return { view: "full", event: roomEventV2Schema.parse({ protocolVersion: 2, roomId: "room", eventId: crypto.randomUUID(),
    sequence, occurredAt: "2026-12-12T00:00:00.000Z", sender: miniHostSeat, ...proposal }) };
}

describe("module revision continuity", () => {
  it("keeps stable scene, location and NPC identity and rejects other modules or future revisions", () => {
    const scene = entity("scene", pkg.scenes[0]!.id, "公开场景名");
    const location = entity("location", "hall", "公开地点别名");
    const npc = entity("npc", "clerk", "陌生人");
    const world = { ...createRoomWorldStateV2(), activeSceneEntityId: scene.entityId,
      entities: new Map([scene, location, npc].map(row => [row.entityId, row])) };
    expect(moduleSceneSourceId(scene, pkg)).toBe(pkg.scenes[0]!.id);
    expect(activeStageSource(world, pkg, new Map())).toBe(pkg.scenes[0]!.id);
    expect(findModuleEntityV2(world, pkg, "hall", "location", { kind: "room" })).toBe(location);
    expect(findModuleEntityV2(world, pkg, "clerk", "npc", { kind: "room" })).toBe(npc);
    expect(resolveModuleEntitySourceIdV2(npc, { ...pkg, moduleId: "other" })).toBeUndefined();
    npc.data.sourceRef = { moduleId: pkg.moduleId, revision: 3, kind: "npc", id: "clerk" };
    expect(resolveModuleEntitySourceIdV2(npc, pkg)).toBeUndefined();
  });

  it("recovers changed parser IDs only by a unique normalized name, including scene markers", () => {
    const location = entity("location", "old-hall", " Ｍａｉｎ   Ｈａｌｌ ");
    expect(resolveModuleEntitySourceIdV2(location, pkg)).toBe("hall");
    const marker = { ...location, kind: "scene" as const, data: { ...location.data, roomRole: "scene-instance" } };
    expect(moduleSceneSourceId(marker, pkg)).toBe("hall");
    expect(resolveModuleEntitySourceIdV2(location, { ...pkg, locations: [...pkg.locations, { ...pkg.locations[0]!, id: "hall-copy" }] })).toBeUndefined();
    expect(resolveModuleEntitySourceIdV2({ ...location, name: "无关地点" }, pkg)).toBeUndefined();
  });

  it("refreshes recovered scene source identity before a public-name edit can break future matching", async () => {
    const scene = entity("scene", "old-scene-id", pkg.scenes[0]!.name);
    const world = { ...createRoomWorldStateV2(), activeSceneEntityId: scene.entityId, entities: new Map([[scene.entityId, scene]]) };
    const submitConfirmed = vi.fn(async (_proposal: RoomEventProposalV2) => "confirmed");
    const session = { isHost: true, world, submitConfirmed } as unknown as RoomSessionV2;
    await presentModuleSceneV2(session, pkg, { ...pkg.scenes[0]!, name: "手写舞台名" }, "手写开场");
    const proposal = submitConfirmed.mock.calls[0]![0];
    if (proposal.type !== "entity.upserted") throw new Error("缺少场景更新");
    expect(proposal.payload.entity.entityId).toBe(scene.entityId);
    expect(proposal.payload.entity.name).toBe("手写舞台名");
    expect(moduleSceneSourceId(proposal.payload.entity, pkg)).toBe(pkg.scenes[0]!.id);
  });

  it("recovers old opaque canvas refs by stable ID despite public aliases, or by unique name after ID churn", async () => {
    const old = { ...pkg, revision: 1 };
    const site = { locationId: "published", name: "公开别名", text: "已公开内容", position: { x: 1, y: 1 },
      sourceLocationId: await moduleLocationReferenceId(old, "hall"), sourceModuleId: pkg.moduleId, sourceRevision: 1 };
    const ids = await indexModuleLocationReferences(pkg, [site]);
    expect(resolvePublishedModuleLocationId(pkg, site, ids)).toBe("hall");
    expect(resolvePublishedModuleLocationId(pkg, { ...site, sourceLocationId: "old-parser-id", name: " MAIN  HALL " }, ids)).toBe("hall");
    expect(resolvePublishedModuleLocationId(pkg, { ...site, sourceModuleId: "other" }, ids)).toBeUndefined();
    expect(resolvePublishedModuleLocationId(pkg, { ...site, sourceRevision: 3 }, ids)).toBeUndefined();
    const connected = { ...pkg, locations: [...pkg.locations, { ...pkg.locations[0]!, id: "entry", name: "Entry" }],
      relations: [{ id: "edge", fromEntityId: "entry", toEntityId: "hall", kind: "connected", description: "", sourceRefs: [] }] };
    expect(suggestConnectedCanvasLocationIds(connected, "entry", [site], ids, { x: 0, y: 0 })).toEqual(["published"]);
  });
});

describe("check clue mount boundary", () => {
  it("uses creation sequence across A to B to A, including equal timestamps and later old result updates", () => {
    const mount = (sequence: number, moduleId: string) => view(sequence, { type: "module.switched", audience: { kind: "room" },
      payload: { moduleId, revision: 2, title: moduleId } });
    const request = (sequence: number, requestId: string) => view(sequence, { type: "check.requested", audience: { kind: "room" },
      payload: { requestId, characterId: "card", characterName: "调查员", skillName: "侦查", reason: "观察" } });
    const participant = { seatId: "seat", characterId: "card", characterName: "调查员", target: 50, difficulty: "regular" as const, bonusDice: 0, penaltyDice: 0 };
    const table = (sequence: number, id: string) => view(sequence, { type: "table.action", audience: { kind: "room" },
      payload: { action: { kind: "checkTable.create", id, skill: "侦查", reason: "观察", participants: [participant] } } });
    const history = [mount(1, pkg.moduleId), request(2, "old-a"), table(3, "old-table"), mount(4, "B"),
      request(5, "old-b"), mount(6, pkg.moduleId), request(7, "current"), table(8, "current-table")];
    const world = { ...createRoomWorldStateV2(), activeModule: { moduleId: pkg.moduleId, revision: 2, title: "A" },
      checkRequests: new Map(["old-a", "old-b", "current"].map(requestId => [requestId, { requestId, characterId: "card", characterName: "调查员",
        skillName: "侦查", reason: "观察", requesterSeatId: "seat", requestedAt: "same-time", audience: { kind: "room" as const } }])),
      tableChecks: { ...createRoomWorldStateV2().tableChecks, checks: new Map(["old-table", "current-table"].map(id => [id,
        { id, createdAt: "same-time", skill: "侦查", reason: "观察", participants: [participant], phase: "complete" as const,
          rolls: [{ seatId: "seat", eventId: "roll", total: 20, success: true, outcome: "成功" }], effects: [], readySeatIds: [], choices: {}, order: [] }])) } };
    expect(directorChecks(world, history).map(row => row.id).sort()).toEqual([JSON.stringify(["current-table", "seat"]), "current"].sort());
    const upgrade = view(9, { type: "module.switched", audience: { kind: "room" }, payload: { moduleId: pkg.moduleId, revision: 3, title: "A" } });
    expect(directorChecks({ ...world, activeModule: { ...world.activeModule, revision: 3 } }, [...history, upgrade]).map(row => row.id).sort())
      .toEqual([JSON.stringify(["current-table", "seat"]), "current"].sort());
    expect(directorChecks(world, []).length).toBe(0);
    expect(directorChecks(world, [...history, view(9, { type: "module.unmounted", audience: { kind: "room" }, payload: {} }), mount(10, pkg.moduleId)]).length).toBe(0);
    expect(directorChecks(world, [...history, mount(9, "B")]).length).toBe(0);
  });
});
