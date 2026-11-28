import { describe, expect, it } from "vitest";
import { createRoomWorldStateV2, type RoomArtifactV2, type RoomEventV2 } from "@coc-room/protocol";
import { miniHostSeat, miniInvestigator, miniModule, miniPlayerSeat, miniRoomRecord } from "../../../../test/scenarios/mini-investigation";
import { MemoryRepository } from "../../../../data/repository";
import { archiveLocalRecord, readLocalRecordArchive } from "../../../../lib/local-record-archives";
import { buildKeeperSceneReconstruction } from "./keeper-scene-reconstruction";
import { createSceneJudgmentArtifact } from "./keeper-scene-judgment";
import { buildSoloKeeperTurnRequest } from "../../../../ai/solo-keeper-engine";
import { buildTableInvestigatorContext } from "../../../../ai/table-investigator-provider";

describe("human scene evidence helpers", () => {
  it("persists and reads archives with A judgments for a human keeper and redacted content for an AI keeper", async () => {
    const repository = new MemoryRepository();
    const room = miniRoomRecord("host");
    const artifact = createSceneJudgmentArtifact({ version: 1, moduleId: miniModule.moduleId, revision: miniModule.revision, sourceId: miniModule.scenes[0]!.id, subject: "A_SUBJECT_SENTINEL", status: "uncertain", basisEventIds: [] }, "A_BODY_SENTINEL");
    const event = { protocolVersion: 2, roomId: room.id, eventId: crypto.randomUUID(), sequence: 1, sender: miniHostSeat, occurredAt: "2026-11-28T00:00:00Z", audience: { kind: "host" }, type: "artifact.upserted", payload: { artifact } } as RoomEventV2;
    const human = await archiveLocalRecord({ room, views: [{ view: "full", event }], seat: miniHostSeat }, repository);
    const ai = await archiveLocalRecord({ room, views: [{ view: "full", event }], seat: { ...miniHostSeat, seatId: "ai:keeper" } }, repository);
    const humanStored = await readLocalRecordArchive(human.id, repository);
    const aiStored = await readLocalRecordArchive(ai.id, repository);
    expect(humanStored.html).toContain("A_BODY_SENTINEL"); expect(humanStored.markdown.replaceAll("\\", "")).toContain("A_BODY_SENTINEL");
    expect(aiStored.html).not.toContain("A_BODY_SENTINEL"); expect(aiStored.markdown.replaceAll("\\", "")).not.toContain("A_BODY_SENTINEL");
    expect(aiStored.html).not.toContain("A_SUBJECT_SENTINEL"); expect(aiStored.markdown.replaceAll("\\", "")).not.toContain("A_SUBJECT_SENTINEL");
  });
  it("retains private manual conditions across persistence and scopes them by exact module revision and scene", () => {
    const world = createRoomWorldStateV2("workbench-test");
    const scene = miniModule.scenes[0]!;
    const note = createSceneJudgmentArtifact({ version: 1, moduleId: miniModule.moduleId, revision: miniModule.revision, sourceId: scene.id, subject: "幻境", status: "sustained", basisEventIds: ["confirmed", "missing"] }, "A_BODY_SENTINEL");
    (world.tableStory.facts as Map<string, string>).set("confirmed", "幻境仍未解除。");
    (world.artifacts as Map<string, RoomArtifactV2>).set(note.artifactId, JSON.parse(JSON.stringify(note)));
    const card = buildKeeperSceneReconstruction(miniModule, world, [], scene.id);
    expect(card.judgments).toContainEqual(expect.objectContaining({ subject: "幻境", status: "sustained", note: "A_BODY_SENTINEL", basisEventIds: ["confirmed"] }));
    expect(buildKeeperSceneReconstruction({ ...miniModule, revision: miniModule.revision + 1 }, world, [], scene.id).judgments).toEqual([]);
    expect(buildKeeperSceneReconstruction(miniModule, world, [], "another-scene").judgments).toEqual([]);
  });
  it("uses public keeper narration as evidence without promoting investigator wishes", () => {
    const world = { ...createRoomWorldStateV2("narration-test"), lastSequence: 2 };
    const events = [miniHostSeat, miniPlayerSeat].map((sender, index) => ({ protocolVersion: 2, roomId: world.roomId, eventId: `event-${index}`, sequence: index + 1, sender, occurredAt: "2026-11-28T00:00:00Z", audience: { kind: "room" }, type: "chat.message", payload: { format: "plain", message: `${miniModule.scenes[0]!.name}：${index ? "我猜解除" : "幻境尚未解除"}` } } as RoomEventV2));
    expect(buildKeeperSceneReconstruction(miniModule, world, events, miniModule.scenes[0]!.id).earlierKeeperNarration.map(event => event.text)).toEqual([events[0]!.type === "chat.message" ? events[0]!.payload.message : ""]);
  });
  it("omits every marked A note from both AI serializers while retaining ordinary private notes and public facts", () => {
    const world = createRoomWorldStateV2("request-test");
    const marked = createSceneJudgmentArtifact({ version: 1, moduleId: miniModule.moduleId, revision: miniModule.revision, sourceId: miniModule.scenes[0]!.id, subject: "A_SUBJECT_SENTINEL", status: "uncertain", basisEventIds: [] }, "A_BODY_SENTINEL");
    const artifacts = [marked, { ...marked, artifactId: "ordinary", title: "ordinary", body: "ORDINARY_PRIVATE_SENTINEL", extensions: {} }, { ...marked, artifactId: "malformed", body: "A_MALFORMED_SENTINEL", extensions: { "coc-room.scene-judgment": null } }];
    for (const artifact of artifacts) (world.artifacts as Map<string, RoomArtifactV2>).set(artifact.artifactId, artifact);
    (world.tableStory.facts as Map<string, string>).set("public", "PUBLIC_FACT_SENTINEL");
    const keeper = JSON.stringify(buildSoloKeeperTurnRequest({ module: miniModule, provider: "codex", model: "" }, "test", { id: "next", kind: "continue" }, world, []));
    const investigator = JSON.stringify(buildTableInvestigatorContext(world, [], miniPlayerSeat, miniInvestigator));
    for (const request of [keeper, investigator]) {
      expect(request).not.toContain("A_BODY_SENTINEL"); expect(request).not.toContain("A_SUBJECT_SENTINEL"); expect(request).not.toContain("A_MALFORMED_SENTINEL");
      expect(request).toContain("ORDINARY_PRIVATE_SENTINEL"); expect(request).toContain("PUBLIC_FACT_SENTINEL");
    }
    expect(JSON.parse(keeper).context).not.toHaveProperty("sceneReconstruction");
  });
});
