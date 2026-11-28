import { describe, expect, it } from "vitest";
import { createRoomWorldStateV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../../../network/RoomSessionV2";
import { sessionCanUseHumanKeeperWorkbench } from "./table-authority-ui";

describe("human Keeper workbench capability", () => {
  it("accepts a legacy human host without session.world while using the caller's shared-table boundary", () => {
    const host = { isHost: true, localSeat: { seatId: "human", role: "host" } } as unknown as RoomSessionV2;
    expect(sessionCanUseHumanKeeperWorkbench(host, createRoomWorldStateV2("legacy"))).toBe(true);
    expect(sessionCanUseHumanKeeperWorkbench(host, { ...createRoomWorldStateV2("shared"), sharedTable: true })).toBe(false);
  });
  it("rejects explicit AI/investigator identities even without world metadata", () => {
    const session = (localSeat: unknown) => ({ isHost: true, canKeep: true, localSeat }) as unknown as RoomSessionV2;
    expect(sessionCanUseHumanKeeperWorkbench(session({ seatId: "ai:keeper", role: "host", gameRole: "keeper" }))).toBe(false);
    expect(sessionCanUseHumanKeeperWorkbench(session({ seatId: "human", role: "host", gameRole: "investigator" }))).toBe(false);
    expect(sessionCanUseHumanKeeperWorkbench(session({ seatId: "unknown-ai", role: "host", gameRole: "keeper", extensions: { tableAiAssignmentId: "assignment" } }))).toBe(false);
  });
});
