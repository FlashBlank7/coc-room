import { describe, expect, it } from "vitest";
import { chargenPreviewCapabilitySchema, roomSlice1CapabilitySchema } from "../src/schemas/relay.js";
import { slice1CompatibilityReasonV2, type RoomEventProposalV2 } from "../src/schemas/room-v2.js";

const connectionId = "e046968e-1b9e-41c9-8ef5-27c2537d8d50";

describe("Slice 1 capability boundaries", () => {
  it("distinguishes retired preview-v1, dice-only preview-v2 and event format support", () => {
    expect(chargenPreviewCapabilitySchema.parse({ version: 1, connectionId }).version).toBe(1);
    expect(chargenPreviewCapabilitySchema.parse({ version: 2, connectionId }).version).toBe(2);
    expect(chargenPreviewCapabilitySchema.safeParse({ version: 3, connectionId }).success).toBe(false);
    expect(roomSlice1CapabilitySchema.parse({ version: 1, connectionId })).toEqual({ version: 1, connectionId });
    expect(roomSlice1CapabilitySchema.safeParse({ version: 2, connectionId }).success).toBe(false);
    expect(roomSlice1CapabilitySchema.safeParse({ version: 1, connectionId, preview: true }).success).toBe(false);
  });

  it.each<RoomEventProposalV2>([
    { type: "module.unmounted", audience: { kind: "room" }, payload: {} },
    { type: "table.seat.removed", audience: { kind: "room" }, payload: { tableSeatId: "chair" } },
    { type: "table.member.joined", audience: { kind: "room" }, payload: { seatId: "seat", displayName: "Player", gameRole: "unassigned", preferredTableSeatId: "chair" } },
    { type: "table.member.joined", audience: { kind: "room" }, payload: { seatId: "seat", displayName: "Player", gameRole: "unassigned", createNewSeat: false } },
    { type: "room.settings.updated", audience: { kind: "room" }, payload: {
      defaultVisibility: "public", characterBriefing: { text: "", recommendedSkills: [], allowFullSetRerolls: 0 },
    } },
  ])("requires event format support for $type with $payload", proposal => {
    expect(slice1CompatibilityReasonV2(proposal)).toBeTruthy();
  });

  it("keeps original events usable by older peers", () => {
    expect(slice1CompatibilityReasonV2({ type: "table.member.joined", audience: { kind: "room" }, payload: { seatId: "seat", displayName: "Player", gameRole: "unassigned" } })).toBeUndefined();
    expect(slice1CompatibilityReasonV2({ type: "room.settings.updated", audience: { kind: "room" }, payload: {
      defaultVisibility: "public", characterBriefing: { text: "", recommendedSkills: [], allowAttributeRerolls: 0 },
    } })).toBeUndefined();
  });
});
