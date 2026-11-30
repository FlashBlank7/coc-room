import { describe, expect, it } from "vitest";
import { HostEventSequencerV2, createRoomCommandV2 } from "../src/event-log-v2.js";
import { recordStoryFact } from "../src/table-story.js";
import type { RoomEventProposalV2, SeatV2 } from "../src/schemas/room-v2.js";
import type { TableAction } from "../src/table-action.js";

const host: SeatV2 = { seatId: "host", peerId: "host", role: "host", displayName: "KP", extensions: {} };
function table() {
  const roomId = "story-location-focus";
  const sequencer = new HostEventSequencerV2(roomId);
  let command = 0;
  const commit = (proposal: RoomEventProposalV2) => sequencer.commitCommand(createRoomCommandV2(
    roomId, host, proposal, `50000000-0000-4000-8000-${String(++command).padStart(12, "0")}`,
  ), host).event;
  const act = (action: TableAction) => commit({ type: "table.action", audience: { kind: "room" }, payload: { action } });
  const publish = (text: string) => act({ kind: "activity.location.publish", locationId: "library", name: "图书馆", text, position: { x: 0, y: 0 } });
  const focus = () => commit({ type: "scene.focused", audience: { kind: "room" }, payload: { sceneEntityId: "library" } });
  return { sequencer, commit, act, publish, focus };
}

describe("story facts from authoritative scene focus", () => {
  it("records the focused activity location name and summary under its focus event and anchors an ending to it", () => {
    const t = table(); t.publish("众人发现地板下的密道。");
    const before = t.sequencer.world;
    const focused = t.focus();
    expect(t.sequencer.world.activeSceneEntityId).toBe("library");
    expect(t.sequencer.world.entities.has("library")).toBe(false);
    expect(t.sequencer.world.tableStory.facts.get(focused.eventId)).toBe("图书馆：众人发现地板下的密道。");
    expect(before.tableStory.facts.has(focused.eventId)).toBe(false);
    const ending = { kind: "story.ending", causeEventId: focused.eventId, title: "沿密道脱险", text: "众人从密道离开。" } as const;
    expect(() => t.act({ ...ending, causeEventId: "50000000-0000-4000-8000-999999999999" })).toThrow("已实际发生");
    t.act(ending);
    expect(t.sequencer.world.tableStory.endings.get(focused.eventId)).toBe("沿密道脱险");
    const replay = new HostEventSequencerV2("story-location-focus", { initialEvents: t.sequencer.eventsAfter(0) });
    expect(replay.world.tableStory.facts).toEqual(t.sequencer.world.tableStory.facts);
    expect(replay.world.tableStory.endings).toEqual(t.sequencer.world.tableStory.endings);
  });

  it("keeps an empty-summary focus useful and preserves the fact after later location edits", () => {
    const t = table(); t.publish(""); const focused = t.focus();
    expect(t.sequencer.world.tableStory.facts.get(focused.eventId)).toBe("图书馆");
    t.publish("新的现场描述");
    expect(t.sequencer.world.tableStory.facts.get(focused.eventId)).toBe("图书馆");
  });

  it("requires a published location even when the ID is an inherited property name", () => {
    const t = table();
    expect(() => t.commit({ type: "scene.focused", audience: { kind: "room" }, payload: { sceneEntityId: "constructor" } })).toThrow("does not exist");
    expect(t.sequencer.lastSequence).toBe(0);
  });

  it("preserves legacy entity focus facts and excludes private focus from public facts", () => {
    const t = table();
    t.commit({ type: "entity.upserted", audience: { kind: "room" }, payload: { entity: {
      schemaVersion: 2, entityId: "legacy-scene", revision: 1, kind: "scene", name: "旧阅览室", description: "旧场景说明",
      artifactIds: [], audience: { kind: "room" }, data: {}, extensions: {},
    } } });
    const focused = t.commit({ type: "scene.focused", audience: { kind: "room" }, payload: { sceneEntityId: "legacy-scene" } });
    expect(t.sequencer.world.tableStory.facts.get(focused.eventId)).toBe("旧阅览室");
    const state = t.sequencer.world.tableStory;
    expect(recordStoryFact(state, { ...focused, audience: { kind: "host" }, eventId: "50000000-0000-4000-8000-999999999998" }, t.sequencer.world)).toBe(state);
  });
});
