import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { HostEventSequencerV2, createRoomCommandV2, deriveRoomWorldStateFromViewsV2, projectRoomEventV2, projectRoomViewsForSeatV2, type RoomArtifactV2, type RoomEventProposalV2, type SeatV2 } from "../src";

const host: SeatV2 = { seatId: "human-host", role: "host", displayName: "Host", extensions: {} };
const human: SeatV2 = { seatId: "remote-human", role: "player", gameRole: "keeper", displayName: "KP", extensions: {} };
const ai: SeatV2 = { seatId: "ai:keeper", role: "player", gameRole: "keeper", displayName: "AI", extensions: {} };
function fixture(shared: boolean) {
  const log = new HostEventSequencerV2("human-workbench", { createEventId: randomUUID });
  const commit = (sender: SeatV2, proposal: RoomEventProposalV2) => log.commitCommand(createRoomCommandV2(log.roomId, sender, proposal, randomUUID()), sender).event;
  if (shared) {
    commit(host, { type: "table.opened", audience: { kind: "room" }, payload: {} });
    commit(host, { type: "table.member.joined", audience: { kind: "room" }, payload: { seatId: host.seatId, displayName: host.displayName, gameRole: "unassigned" } });
    commit(host, { type: "table.member.joined", audience: { kind: "room" }, payload: { seatId: human.seatId, displayName: human.displayName, gameRole: "unassigned" } });
    commit({ ...human, gameRole: "unassigned" }, { type: "table.member.updated", audience: { kind: "room" }, payload: { seatId: human.seatId, gameRole: "keeper" } });
    commit(host, { type: "table.member.updated", audience: { kind: "room" }, payload: { seatId: host.seatId, gameRole: "keeper" } });
    commit(host, { type: "table.seat.updated", audience: { kind: "room" }, payload: { tableSeatId: "keeper", name: "AI KP" } });
    commit(host, { type: "table.seat.ai.assigned", audience: { kind: "room" }, payload: { tableSeatId: "keeper", gameRole: "keeper", displayName: "AI KP" } });
  }
  const note: RoomArtifactV2 = { schemaVersion: 2, artifactId: "a-note", revision: 1, kind: "note", title: "A_TITLE_SENTINEL", description: "A_DESCRIPTION_SENTINEL", body: "A_BODY_SENTINEL", attachments: [], audience: { kind: "host" }, locked: false, archived: false, extensions: { "coc-room.scene-judgment": { version: 1 } } };
  return { log, commit, note };
}
describe("human Keeper workbench persistence boundary", () => {
  for (const shared of [false, true]) it(`replays private notes only for human keepers (${shared ? "shared" : "single-player"}) and retains ordinary private notes for AI`, () => {
    const { log, commit, note } = fixture(shared);
    const event = commit(shared ? human : host, { type: "artifact.upserted", audience: note.audience, payload: { artifact: note } });
    commit(shared ? human : host, { type: "artifact.upserted", audience: note.audience, payload: { artifact: { ...note, artifactId: "ordinary", title: "ordinary", description: "ordinary", body: "ORDINARY_PRIVATE_SENTINEL", extensions: {} } } });
    expect(projectRoomEventV2(event, shared ? human : host).view).toBe("full");
    expect(projectRoomEventV2(event, { ...host, gameRole: "investigator" }).view).toBe("redacted");
    expect(projectRoomEventV2(event, ai).view).toBe("redacted");
    expect(projectRoomEventV2(event, { ...human, controller: "ai" }).view).toBe("redacted");
    const restored = new HostEventSequencerV2(log.roomId, { initialEvents: JSON.parse(JSON.stringify(log.eventsAfter(0))) });
    const aiViews = restored.viewsAfter(ai, 0);
    expect(JSON.stringify(aiViews)).not.toContain("A_BODY_SENTINEL");
    expect(JSON.stringify(aiViews)).not.toContain("A_TITLE_SENTINEL");
    expect(JSON.stringify(aiViews)).not.toContain("A_DESCRIPTION_SENTINEL");
    expect(JSON.stringify(aiViews)).toContain("ORDINARY_PRIVATE_SENTINEL");
    expect(deriveRoomWorldStateFromViewsV2(aiViews).artifacts.has(note.artifactId)).toBe(false);
    const humanViews = restored.viewsAfter(shared ? human : host, 0);
    expect(JSON.stringify(projectRoomViewsForSeatV2(humanViews, ai))).not.toContain("A_BODY_SENTINEL");
    expect(JSON.stringify(projectRoomViewsForSeatV2(humanViews, shared ? human : host))).toContain("A_BODY_SENTINEL");
  });
  it("rejects known-ID AI edits, marker removal, publication and investigator tampering", () => {
    const { commit, note } = fixture(true);
    commit(human, { type: "artifact.upserted", audience: note.audience, payload: { artifact: note } });
    const update = { type: "artifact.upserted", audience: note.audience, payload: { artifact: { ...note, revision: 2, body: "overwrite" } } } as const;
    expect(() => commit(ai, update)).toThrow(/human Keeper/);
    expect(() => commit(ai, { ...update, payload: { artifact: { ...update.payload.artifact, archived: true } } })).toThrow(/human Keeper/);
    expect(() => commit(human, { ...update, payload: { artifact: { ...update.payload.artifact, extensions: {} } } })).toThrow(/retain/);
    expect(() => commit(human, { type: "audience.expanded", audience: { kind: "room" }, payload: { target: { kind: "artifact", artifactId: note.artifactId }, audience: { kind: "room" } } })).toThrow();
    commit(host, { type: "table.member.updated", audience: { kind: "room" }, payload: { seatId: host.seatId, gameRole: "investigator" } });
    expect(() => commit({ ...host, gameRole: "investigator" }, update)).toThrow(/human Keeper/);
    expect(commit(human, { ...update, payload: { artifact: { ...update.payload.artifact, archived: true } } }).type).toBe("artifact.upserted");
  });
});
