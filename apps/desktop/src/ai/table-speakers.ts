import { DEFAULT_TABLE_LOCATION, type RoomEventV2, type RoomWorldStateV2, type TableSeatV2 } from "@coc-room/protocol";

/** Select who gets a conversational turn. Rolls are processed independently for every seat. */
export function tableSpeakers(world: RoomWorldStateV2, events: readonly RoomEventV2[], since: number, triggerId: string): Set<string> {
  const seats = [...world.tableSeats.values()].filter(seat =>
    seat.occupantKind === "ai" && seat.gameRole === "investigator" && seat.occupantSeatId && seat.characterId);
  const placeOf = (seatId: string) => world.tableStory.viewpoint.locationsBySeat.get(seatId) ?? DEFAULT_TABLE_LOCATION;
  const groups = new Map<string, TableSeatV2[]>();
  for (const seat of seats) {
    const place = placeOf(seat.occupantSeatId!);
    groups.set(place, [...(groups.get(place) ?? []), seat]);
  }
  const recent = events.filter(event => event.sequence > since || event.eventId === triggerId);
  const staff = new Set([...world.tableSeats.values()].filter(s => s.occupantKind === "human").map(s => s.occupantSeatId));
  const waiting = new Set([...world.checkAuthorizations.values()]
    .filter(auth => staff.has(auth.requesterSeatId) && !auth.resolvedByEventId && !world.checkClosures.has(auth.requestId))
    .map(auth => placeOf(auth.requesterSeatId)));
  const chosen = new Set<string>();
  const lastSpoke = new Map<string, number>();
  for (const event of events) {
    if (event.type === "chat.message" && event.sequence <= since && event.audience.kind === "room") {
      lastSpoke.set(event.sender.seatId, event.sequence);
    }
  }
  for (const [place, group] of groups) {
    const available: TableSeatV2[] = [], addressed: TableSeatV2[] = [];
    for (const seat of group) {
      const id = seat.occupantSeatId!;
      const witnessed = recent.filter(event => {
        if (event.audience.kind !== "room") return false;
        if (world.tableStory.departureSpeakers.get(event.eventId)?.includes(event.sender.seatId) && event.sender.seatId !== id) return false;
        const witnesses = world.tableStory.witnessesByEvent.get(event.eventId);
        return !witnesses || witnesses.includes(id);
      });
      const text = witnessed.flatMap(event => {
        if (event.type === "chat.message") return [event.payload.message];
        if (event.type === "check.outcome.described") return [event.payload.text];
        if (event.type === "table.action" && (event.payload.action.kind === "story.incident" || event.payload.action.kind === "activity.investigation.reveal")) return [event.payload.action.text];
        return [];
      }).join("\n");
      const names = [seat.name, world.latestCharacters.get(seat.characterId!)?.name].filter((name): name is string => !!name);
      // Respond to group discussions and dangers even if nobody explicitly named this investigator.
      if (names.some(name => text.includes(name)) || /各自|每人|每位|各位|你们都|你們都|大家.{0,10}(?:觉得|覺得|决定|決定|意见|意見)|战斗|戰鬥|攻击|攻擊|闪避|閃避|反击|反擊|initiative|each of you|everyone's opinion/i.test(text)) {
        addressed.push(seat);
      }
      if (witnessed.length || triggerId === "start" || !recent.length) available.push(seat);
    }
    if (addressed.length) {
      for (const seat of addressed) chosen.add(seat.tableSeatId);
    } else if (waiting.has(place)) {
      continue;
    } else if (triggerId === "start") {
      for (const seat of available) chosen.add(seat.tableSeatId);
    } else {
      available.sort((a, b) => (lastSpoke.get(a.occupantSeatId!) ?? 0) - (lastSpoke.get(b.occupantSeatId!) ?? 0)
        || a.tableSeatId.localeCompare(b.tableSeatId));
      if (available[0]) chosen.add(available[0].tableSeatId);
    }
  }
  return chosen;
}
