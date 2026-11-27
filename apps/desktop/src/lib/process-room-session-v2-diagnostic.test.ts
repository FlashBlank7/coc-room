import { createRoomCommandV2, HostEventSequencerV2, peerMessageSchema, type SeatV2 } from "@coc-room/protocol";
import { describe, expect, it } from "vitest";
import { paginateRoomEventViewsV2 } from "../network/RoomSessionV2";
import { historyArtifact } from "./process-room-session-v2-diagnostic";

describe("native V2 diagnostic history", () => {
  it("uses legal Unicode artifacts that produce a real schema-valid sync page close to 4 MiB", () => {
    const host: SeatV2 = { seatId: "native-host-123456", peerId: "native-host-peer-123456", role: "host", displayName: "Native Keeper", extensions: {} };
    const player: SeatV2 = { seatId: "native-player-123456", peerId: "native-player-peer-123456", role: "player", displayName: "Native Investigator", extensions: {} };
    const sequencer = new HostEventSequencerV2("native-diagnostic-room-123456");
    for (let index = 0; index < 50; index++) sequencer.commitCommand(createRoomCommandV2("native-diagnostic-room-123456", host, historyArtifact(index)), host);
    const pages = paginateRoomEventViewsV2(sequencer.viewsAfter(player, 0));
    const byteCounts = pages.map((views, pageIndex) => {
      const wire = peerMessageSchema.parse({ kind: "v2.sync.page", requestId: "00000000-0000-4000-8000-000000000001", pageIndex, pageCount: pages.length, views });
      return new TextEncoder().encode(JSON.stringify(wire)).byteLength;
    });
    expect(Math.max(...byteCounts)).toBeGreaterThan(3.8 * 1024 * 1024);
    expect(Math.max(...byteCounts)).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(pages.flat()).toHaveLength(50);
  });
});
