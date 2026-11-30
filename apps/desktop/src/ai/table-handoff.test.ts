import { describe, expect, it } from "vitest";
import { createRoomWorldStateV2, roomEventV2Schema, type RoomEventV2 } from "@coc-room/protocol";
import { miniInvestigator, miniHostSeat } from "../test/scenarios/mini-investigation";
import { acceptInvestigatorSleep, directlyAddresses, evaluateInvestigatorWait, validateKeeperNext, type WaitingSeat } from "./table-handoff";

function fixture() {
  const base = createRoomWorldStateV2();
  const world = { ...base, lastSequence: 1, tableSeats: new Map(base.tableSeats), latestCharacters: new Map(base.latestCharacters),
    checkAuthorizations: new Map(base.checkAuthorizations), checkRequests: new Map(base.checkRequests),
    tableStory: { ...base.tableStory, witnessesByEvent: new Map(base.tableStory.witnessesByEvent),
      viewpoint: { ...base.tableStory.viewpoint, locationsBySeat: new Map(base.tableStory.viewpoint.locationsBySeat) } } };
  world.tableSeats.set("doctor", { tableSeatId: "doctor", name: "医生", occupantKind: "ai", occupantSeatId: "ai:doctor", gameRole: "investigator", characterId: miniInvestigator.id, keeperSeatId: "kp" });
  world.tableSeats.set("human", { tableSeatId: "human", name: "周文", occupantKind: "human", occupantSeatId: "human", gameRole: "investigator", keeperSeatId: "kp" });
  world.latestCharacters.set(miniInvestigator.id, { ...miniInvestigator, name: "林医生" });
  const event = (sequence: number, message: string, changes: Partial<RoomEventV2> = {}): RoomEventV2 => roomEventV2Schema.parse({ protocolVersion: 2, roomId: "room", eventId: crypto.randomUUID(), sequence,
    occurredAt: new Date().toISOString(), sender: { ...miniHostSeat, gameRole: "keeper" }, audience: { kind: "room" }, type: "chat.message", payload: { message, format: "plain" }, ...changes });
  const basis = event(1, "老人让你们守住门口，周文正在提问。");
  world.lastSequence = 1;
  const wait = acceptInvestigatorSleep({ plan: "留在老人旁边，等周文问完", basis: { eventId: basis.eventId, quote: "老人让你们守住门口" } }, world, [basis], "ai:doctor", "assignment")!;
  const evaluate = (events: RoomEventV2[], saved: WaitingSeat = wait) => evaluateInvestigatorWait(saved, world, events, "doctor", "assignment");
  return { world, event, basis, wait, evaluate };
}
describe("voluntary bounded Keeper handoff", () => {
  it("does not equate a name mention with an address, and validates one actual target", () => {
    const f = fixture();
    expect(directlyAddresses("周文提到林医生的检查。", ["林医生"])).toBe(false);
    expect(directlyAddresses("林医生，你看见什么？", ["林医生"])).toBe(true);
    expect(directlyAddresses("请林医生帮忙看一下伤口。", ["林医生"])).toBe(true);
    const next = { kind: "seat" as const, tableSeatId: "human", quote: "周文，你准备怎么做？" };
    expect(validateKeeperNext(next, { narration: next.quote, operations: [] }, f.world, [])).toEqual(next);
    expect(validateKeeperNext({ ...next, tableSeatId: "missing" }, { narration: next.quote, operations: [] }, f.world, [])).toBeUndefined();
    expect(validateKeeperNext({ ...next, quote: "周文提到医生。" }, { narration: "周文提到医生。", operations: [] }, f.world, [])).toBeUndefined();
    expect(validateKeeperNext(next, { narration: "未说过的问题。", operations: [] }, f.world, [])).toBeUndefined();
    expect(validateKeeperNext({ kind: "action", eventId: f.basis.eventId }, { narration: "继续", operations: [] }, f.world, [f.basis])).toBeUndefined();
  });
  it("keeps undeclared doctors/reporters awake even while a human owes dice (old r1/r3)", () => {
    const f = fixture();
    f.world.checkAuthorizations.set("human-roll", { requestId: "human-roll", requesterSeatId: "human", target: 60, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, note: "待真人骰", authorizedBySeatId: "kp" } as never);
    for (const message of ["医生检查呼吸。", "记者找电话。", "我问访客。", "我查伤口。"]) {
      expect(evaluateInvestigatorWait(undefined, f.world, [f.event(2, message)], "doctor", "assignment")).toEqual({ reason: "awake" });
    }
  });
  it("skips a voluntary standing plan when the host only asks 周文 (#140), without treating the mention as a question", () => {
    const f = fixture(), asked = f.event(2, "周文，你刚才准备问老人什么？");
    f.world.lastSequence = 2;
    const result = evaluateInvestigatorWait(f.wait, f.world, [f.basis, asked], "doctor", "assignment", { next: { kind: "seat", tableSeatId: "human", quote: "周文，你刚才准备问老人什么？" }, eventIds: [asked.eventId], afterSequence: 1 });
    expect(result.reason).toBe("waiting"); expect(result.wait?.plan).toBe(f.wait.plan);
    expect(f.evaluate([f.basis, f.event(2, "周文提到林医生刚才的站位。")]).reason).toBe("waiting");
  });
  it("requires exact seat-visible evidence for self-only sleep", () => {
    const f = fixture();
    expect(f.wait).toMatchObject({ beats: 0, assignmentId: "assignment" });
    const sleep = { plan: "等答复", basis: { eventId: f.basis.eventId, quote: "不存在的引文" } };
    expect(acceptInvestigatorSleep(sleep, f.world, [f.basis], "ai:doctor", "assignment")).toBeUndefined();
    sleep.basis.quote = "老人让你们守住门口";
    f.world.tableStory.witnessesByEvent.set(f.basis.eventId, ["human"]);
    expect(acceptInvestigatorSleep(sleep, f.world, [f.basis], "ai:doctor", "assignment")).toBeUndefined();
  });
  it("wakes for witnessed danger, direct requests, own outcomes, location and task changes", () => {
    const f = fixture();
    expect(f.evaluate([f.event(2, "有人扑向你们，准备攻击！")]).reason).toBe("danger");
    expect(f.evaluate([f.event(2, "林医生，请检查呼吸。")]).reason).toBe("addressed");
    expect(f.evaluate([f.event(2, "各位，请准备撤离。")]).reason).toBe("addressed");
    expect(f.evaluate([f.event(2, "原来的分工取消，先处理眼前的事。")]).reason).toBe("task");
    f.world.checkRequests.set("own", { characterId: miniInvestigator.id } as never);
    expect(f.evaluate([f.event(2, "", { type: "check.outcome.described", payload: { requestId: "own", text: "伤口并无变化。" } } as Partial<RoomEventV2>)]).reason).toBe("result");
    expect(f.evaluate([f.event(2, "", { type: "table.action", payload: { action: { kind: "activity.day.set", day: 2 } } } as Partial<RoomEventV2>)]).reason).toBe("task");
    f.world.tableStory.viewpoint.locationsBySeat.set("ai:doctor", "走廊");
    expect(f.evaluate([]).reason).toBe("location");
  });
  it("never wakes or spends fairness beats for hidden remote danger/address/result", () => {
    const f = fixture(), remote = f.event(2, "林医生，请闪避攻击！");
    f.world.lastSequence = 5;
    f.world.tableStory.witnessesByEvent.set(remote.eventId, ["human"]);
    const privateEvent = f.event(3, "林医生，请回答！", { audience: { kind: "seats", seatIds: ["human"] } });
    const result = f.evaluate([f.basis, remote, privateEvent]);
    expect(result.reason).toBe("waiting"); expect(result.wait?.beats).toBe(0);
    expect(evaluateInvestigatorWait(f.wait, f.world, [remote], "doctor", "assignment", { next: { kind: "seat", tableSeatId: "doctor", quote: "林医生，请闪避攻击！" }, eventIds: [remote.eventId], afterSequence: 1 }).reason).toBe("waiting");
  });
  it("continues one original real action without choosing anyone else's answer", () => {
    const f = fixture();
    const original = f.event(1, "我想问清伤口。", { sender: { ...miniHostSeat, seatId: "ai:doctor", gameRole: "investigator" } });
    const response = f.event(2, "你已经看过表面，需要进一步检查。"), next = { kind: "action" as const, eventId: original.eventId };
    expect(validateKeeperNext(next, { narration: "继续当前行动", operations: [] }, f.world, [original])).toEqual(next);
    expect(evaluateInvestigatorWait(f.wait, f.world, [original, response], "doctor", "assignment", { next, eventIds: [response.eventId], afterSequence: 1 }).reason).toBe("task");
  });
  it("forces reconsideration after at most three meaningful visible beats, including save/restore", () => {
    const f = fixture();
    const events = [f.event(2, "钟响了一次。"), f.event(3, "老人喝了一口水。")];
    f.world.lastSequence = 3;
    const first = f.evaluate(events); expect(first.wait?.beats).toBe(1);
    const restored = JSON.parse(JSON.stringify(first.wait)) as WaitingSeat;
    f.world.lastSequence = 4;
    const second = f.evaluate([...events, f.event(4, "老人看向窗外。")], restored);
    f.world.lastSequence = 5;
    const third = f.event(5, "窗外传来脚步声。"), final = f.evaluate([third], second.wait);
    expect(final.reason).toBe("fairness"); expect(final.wait).toBeUndefined();
    expect(evaluateInvestigatorWait(restored, f.world, [], "doctor", "new-assignment").reason).toBe("assignment");
  });
});
