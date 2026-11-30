import { DEFAULT_TABLE_LOCATION, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";

/** A co-located companion may declare an intention before the Keeper resolves
 * the human and companion together. The companion never commits game outcomes. */
export function canGatherTableDeclarations(world: RoomWorldStateV2, event: RoomEventV2, recent: readonly RoomEventV2[]): boolean {
  if (event.type !== "chat.message" || event.sender.gameRole !== "investigator" || event.audience.kind !== "room") return false;
  const seats = [...world.tableSeats.values()];
  if (!seats.some(s => s.occupantKind === "human" && s.occupantSeatId === event.sender.seatId && s.gameRole === "investigator")) return false;
  const placeOf = (id: string) => world.tableStory.viewpoint.locationsBySeat.get(id) ?? DEFAULT_TABLE_LOCATION;
  const witnesses = world.tableStory.witnessesByEvent.get(event.eventId);
  if (!seats.some(s => s.gameRole === "investigator" && s.occupantKind === "ai" && s.occupantSeatId && s.characterId
    && placeOf(s.occupantSeatId) === placeOf(event.sender.seatId) && (!witnesses || witnesses.includes(s.occupantSeatId)))) return false;
  if ([...world.checkRequests.values()].some(r => !world.checkClosures.has(r.requestId) && !world.checkOutcomes.has(r.requestId))) return false;
  // An interrupted exit, confidential interview, direct question, new die or
  // immediate danger gets the Keeper first. These are conservative signals;
  // the room still validates every action when the Keeper actually responds.
  const askFirst = /[?？]|问|問|私下|单独|單獨|耳语|耳語|悄|低声|低聲|检定|檢定|掷骰|擲骰|主持|\bkp\b|离开|離開|跨|撤离|撤離|逃|离场|離場|结局|結局|结束|結束|尾声|尾聲|危险|危險|战斗|戰鬥|攻击|攻擊|反击|反擊|闪避|閃避|ask|whisper|roll|attack|dodge|danger|ending|escape|depart/iu;
  if (askFirst.test(event.payload.message)) return false;
  const prior = recent.filter(e => e.sequence < event.sequence && e.audience.kind === "room"
    && (!world.tableStory.witnessesByEvent.get(e.eventId) || world.tableStory.witnessesByEvent.get(e.eventId)!.includes(event.sender.seatId)));
  return !prior.slice(-5).some(e => e.type === "dice.result" || e.type === "check.authorized" || e.type === "check.outcome.described"
    || e.type === "chat.message" && e.sender.gameRole === "keeper" && /先攻|战斗轮|戰鬥輪|对抗|對抗|攻击|攻擊|眩晕|暈眩|紧急|緊急|initiative|combat|in danger/iu.test(e.payload.message));
}
