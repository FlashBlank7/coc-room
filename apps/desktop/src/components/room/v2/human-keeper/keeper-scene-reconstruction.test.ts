import { describe, expect, it } from "vitest";
import { createRoomCommandV2, createRoomWorldStateV2, deriveRoomWorldStateFromViewsV2, HostEventSequencerV2, type RoomArtifactV2, type RoomEventProposalV2, type RoomEventV2, type SeatV2 } from "@coc-room/protocol";
import { miniHostSeat, miniInvestigator, miniModule, miniPlayerSeat, miniRoomRecord } from "../../../../test/scenarios/mini-investigation";
import { MemoryRepository } from "../../../../data/repository";
import { archiveLocalRecord, readLocalRecordArchive } from "../../../../lib/local-record-archives";
import { buildKeeperSceneReconstruction } from "./keeper-scene-reconstruction";
import { createSceneJudgmentArtifact } from "./keeper-scene-judgment";
import { buildSoloKeeperTurnRequest } from "../../../../ai/solo-keeper-engine";
import { buildTableInvestigatorContext } from "../../../../ai/table-investigator-provider";

describe("human scene evidence helpers", () => {
  it("keeps the optional hosting reminder brief and readable without changing the selected scene", () => {
    const world = createRoomWorldStateV2("recap-reminder");
    const selected = buildKeeperSceneReconstruction(miniModule, world, [], miniModule.scenes[0]!.id);
    expect(selected.sourceId).toBe(miniModule.scenes[0]!.id);
    expect(selected.pendingJudgments).toHaveLength(1);
    expect(selected.pendingJudgments[0]).toContain("以已经发生的剧情为准");
    expect(selected.pendingJudgments.join(" ")).not.toMatch(/原本条目|位置标记|现场事实|入口|重置状态/);
    const unselected = buildKeeperSceneReconstruction(miniModule, world);
    expect(unselected.pendingJudgments[0]).toBe("当前场景还没有对应的模组地点。");
    expect(world.activeSceneEntityId).toBeUndefined();
  });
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
    const log = new HostEventSequencerV2("request-test");
    const commit = (proposal: RoomEventProposalV2) => log.commitCommand(createRoomCommandV2(log.roomId, miniHostSeat, proposal, crypto.randomUUID()), miniHostSeat);
    const room = { kind: "room" } as const;
    const investigatorSeat = (id: string): SeatV2 => ({ seatId: "ai:" + id, role: "player", gameRole: "investigator", displayName: id, extensions: {} });
    const investigatorCharacter = (actor: SeatV2) => ({ ...miniInvestigator, id: "character-" + actor.seatId, ownerPeerId: actor.seatId });
    const recipient = investigatorSeat("reporter"), teammate = investigatorSeat("doctor");
    const directed = { kind: "seats" as const, seatIds: [recipient.seatId] };
    commit({ type: "table.opened", audience: room, payload: {} });
    commit({ type: "table.member.joined", audience: room, payload: { seatId: miniHostSeat.seatId, displayName: "KP", gameRole: "unassigned" } });
    commit({ type: "table.member.updated", audience: room, payload: { seatId: miniHostSeat.seatId, gameRole: "keeper" } });
    for (const tableSeatId of ["reporter", "doctor"]) {
      commit({ type: "table.seat.updated", audience: room, payload: { tableSeatId, name: tableSeatId } });
      commit({ type: "table.seat.ai.assigned", audience: room, payload: { tableSeatId, gameRole: "investigator", displayName: tableSeatId } });
      commit({ type: "table.seat.character.assigned", audience: room, payload: { tableSeatId, character: investigatorCharacter(investigatorSeat(tableSeatId)) } });
    }
    const marked = createSceneJudgmentArtifact({ version: 1, moduleId: miniModule.moduleId, revision: miniModule.revision, sourceId: miniModule.scenes[0]!.id, subject: "A_SUBJECT_SENTINEL", status: "uncertain", basisEventIds: [] }, "A_BODY_SENTINEL");
    const ordinary = { ...marked, artifactId: "ordinary", title: "ordinary", description: "", body: "ORDINARY_PRIVATE_SENTINEL", audience: directed, extensions: {} };
    const hostNote = { ...ordinary, artifactId: "host-note", audience: marked.audience, body: "ORDINARY_KP_ONLY" };
    const malformed = { ...marked, artifactId: "malformed", body: "A_MALFORMED_SENTINEL", extensions: { "coc-room.scene-judgment": null } };
    for (const artifact of [marked, ordinary, hostNote, malformed]) commit({ type: "artifact.upserted", audience: artifact.audience, payload: { artifact } });
    commit({ type: "chat.message", audience: directed, payload: { format: "plain", message: "DIRECTED_WHISPER" } });
    commit({ type: "table.action", audience: room, payload: { action: { kind: "story.incident", text: "PUBLIC_FACT_SENTINEL" } } });
    const keeper = JSON.stringify(buildSoloKeeperTurnRequest({ module: miniModule, provider: "codex", model: "" }, "test", { id: "next", kind: "continue" }, log.world, log.eventsAfter(0)));
    const project = (actor: SeatV2) => {
      const views = log.viewsAfter(actor, 0);
      return buildTableInvestigatorContext(deriveRoomWorldStateFromViewsV2(views), views.flatMap(v => v.view === "full" ? [v.event] : []),
        actor, investigatorCharacter(actor));
    };
    const own = project(recipient), other = JSON.stringify(project(teammate));
    for (const request of [keeper, JSON.stringify(own), other]) {
      expect(request).not.toContain("A_BODY_SENTINEL"); expect(request).not.toContain("A_SUBJECT_SENTINEL"); expect(request).not.toContain("A_MALFORMED_SENTINEL");
      expect(request).toContain("PUBLIC_FACT_SENTINEL");
    }
    expect(keeper).toContain("ORDINARY_KP_ONLY"); expect(keeper).toContain("ORDINARY_PRIVATE_SENTINEL");
    expect(own.knownArtifacts).toContainEqual(expect.objectContaining({ body: "ORDINARY_PRIVATE_SENTINEL", visibility: "private-to-this-seat" }));
    expect(own.messages).toContainEqual(expect.objectContaining({ text: "DIRECTED_WHISPER", visibility: "private-to-this-seat" }));
    expect(JSON.stringify(own)).not.toContain("ORDINARY_KP_ONLY");
    expect(other).not.toMatch(/ORDINARY_PRIVATE_SENTINEL|ORDINARY_KP_ONLY|DIRECTED_WHISPER/);
    expect(JSON.parse(keeper).context).not.toHaveProperty("sceneReconstruction");
  });
});
