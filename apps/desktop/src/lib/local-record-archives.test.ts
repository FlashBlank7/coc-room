import { describe, expect, it } from "vitest";
import { roomEventV2Schema, type RoomEventViewV2 } from "@coc-room/protocol";
import { MemoryRepository, type RoomRecord } from "../data/repository";
import { archiveLocalRecord, listLocalRecordArchives, readLocalRecordArchive } from "./local-record-archives";

const room: RoomRecord = { id: "archive-room", name: "离线调查", localRole: "player", localPeerId: "peer", localSeatId: "seat-player", hostPeerId: "host", inviteToken: "CREDENTIAL_MUST_NOT_EXPORT", relayUrl: "wss://secret.invalid", lastSeq: 3, createdAt: "2026-11-28T00:00:00Z", updatedAt: "2026-11-28T00:00:00Z", protocolVersion: 2 };
function message(sequence: number, text: string, audience: unknown): RoomEventViewV2 {
  return { view: "full", event: roomEventV2Schema.parse({ protocolVersion: 2, roomId: room.id, eventId: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`, sequence, occurredAt: room.createdAt, sender: { seatId: "seat-host", role: "host", displayName: "KP", extensions: {} }, audience, type: "chat.message", payload: { message: text, format: "plain" } }) };
}
describe("local record snapshots", () => {
  it("freezes only one seat's visible content and reopens independently of the room", async () => {
    const repo = new MemoryRepository();
    const views = [message(1, "公开记录", { kind: "room" }), message(2, "KEEPER_SECRET", { kind: "host" }), message(3, "OTHER_SEAT_SECRET", { kind: "seats", seatIds: ["other-seat"] })];
    const summary = await archiveLocalRecord({ room, views, seat: { seatId: "seat-player", role: "player", displayName: "林默" } }, repo);
    views.length = 0;
    await repo.deleteRoom(room.id);
    expect(await listLocalRecordArchives(repo)).toEqual([summary]);
    const archive = await readLocalRecordArchive(summary.id, repo);
    expect(archive.eventCount).toBe(1);
    expect(archive.html).toContain("公开记录");
    expect(archive.markdown).toContain("公开记录");
    expect(JSON.stringify(archive)).not.toMatch(/KEEPER_SECRET|OTHER_SEAT_SECRET|CREDENTIAL_MUST_NOT_EXPORT|secret.invalid/);
    expect(archive.seatName).toBe("林默");
  });
  it("does not list an archive whose artifact write failed", async () => {
    const repo = new MemoryRepository();
    repo.setSetting = async () => { throw new Error("disk full"); };
    await expect(archiveLocalRecord({ room, views: [], seat: { seatId: "seat-player", role: "player", displayName: "玩家" } }, repo)).rejects.toThrow("disk full");
    expect(await listLocalRecordArchives(repo)).toEqual([]);
  });
  it("serializes concurrent archive index updates", async () => {
    const repo = new MemoryRepository();
    const options = { room, views: [], seat: { seatId: "seat-player", role: "player" as const, displayName: "玩家" } };
    const results = await Promise.all([archiveLocalRecord(options, repo), archiveLocalRecord(options, repo)]);
    expect(new Set((await listLocalRecordArchives(repo)).map(item => item.id))).toEqual(new Set(results.map(item => item.id)));
  });
  it.each([
    ["host", "investigator", false],
    ["player", "keeper", true],
  ] as const)("keeps shared-table gameplay permissions for transport role %s and game role %s", async (role, gameRole, canSeeSecret) => {
    const repo = new MemoryRepository();
    const first = message(1, "public", { kind: "room" });
    if (first.view !== "full") throw Error("fixture");
    const opened: RoomEventViewV2 = { view: "full", event: roomEventV2Schema.parse({ ...first.event, type: "table.opened", payload: {} }) };
    const member: RoomEventViewV2 = { view: "full", event: roomEventV2Schema.parse({ ...first.event, sequence: 2, eventId: "00000000-0000-4000-8000-000000000002", type: "table.member.joined", payload: { seatId: "seat-player", displayName: "成员", gameRole: "unassigned" } }) };
    const updated: RoomEventViewV2 = { view: "full", event: roomEventV2Schema.parse({ ...first.event, sequence: 3, eventId: "00000000-0000-4000-8000-000000000003", sender: { ...first.event.sender, seatId: "seat-player", role }, type: "table.member.updated", payload: { seatId: "seat-player", gameRole } }) };
    const secret = message(4, "守秘人独占内容", { kind: "host" });
    const summary = await archiveLocalRecord({ room, views: [opened, member, updated, secret], seat: { seatId: "seat-player", role, displayName: "成员" } }, repo);
    expect((await readLocalRecordArchive(summary.id, repo)).markdown.includes("守秘人独占内容")).toBe(canSeeSecret);
  });
});
