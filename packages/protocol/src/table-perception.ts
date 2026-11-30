import type { RoomWorldStateV2 } from "./room-world-v2.js";
import { isKeeperV2, type RoomEventV2 } from "./schemas/room-v2.js";
import { DEFAULT_TABLE_LOCATION, type StoryState } from "./table-story.js";
import { recordHearingAuthorizationV2 } from "./table-hearing.js";

/** Room visibility remains independent of in-character witnesses. Build this index
 * from the same ordered events on the authority and on a projected replica. */
export function recordTablePerception(world: RoomWorldStateV2, previous: RoomWorldStateV2, event: RoomEventV2): StoryState {
  let story = recordHearingAuthorizationV2(world.tableStory, world, event);
  if (event.type === "table.seat.released") {
    const oldSeat = previous.tableSeats.get(event.payload.tableSeatId)?.occupantSeatId;
    if (oldSeat && story.viewpoint.locationsBySeat.has(oldSeat)) {
      const locationsBySeat = new Map(story.viewpoint.locationsBySeat);
      locationsBySeat.delete(oldSeat);
      story = { ...story, viewpoint: { ...story.viewpoint, locationsBySeat } };
    }
  }
  if (event.type === "table.action" && event.payload.action.kind === "activity.entry.start") {
    const entry = world.tableActivities.entries[event.payload.action.activityId]!;
    const locationsBySeat = new Map(story.viewpoint.locationsBySeat);
    const entered = new Set<string>();
    for (const participant of entry.participants) {
      const seatId = world.tableSeats.get(participant.tableSeatId)?.occupantSeatId;
      const location = world.tableActivities.locations[entry.choices[participant.tableSeatId]!]!;
      // Distinct map nodes may share a display name.
      const place = location.name + "（" + location.locationId + "）";
      if (seatId) { locationsBySeat.set(seatId, place); entered.add(place); }
    }
    story = { ...story, viewpoint: { location: entered.size === 1 ? [...entered][0]! : story.viewpoint.location, locationsBySeat } };
  }
  if (event.audience.kind !== "room" && event.heardBy === undefined) return story;
  const action = event.type === "table.action" ? event.payload.action : undefined;
  const seats = [...world.tableSeats.values()].filter(seat => seat.gameRole === "investigator" && seat.occupantSeatId);
  const placeOf = (seatId: string) => story.viewpoint.locationsBySeat.get(seatId) ?? DEFAULT_TABLE_LOCATION;
  const at = (place: string) => seats.filter(seat => placeOf(seat.occupantSeatId!) === place).map(seat => seat.occupantSeatId!);
  let witnesses: readonly string[] | undefined;
  if (action?.kind === "story.clue.give" || (action?.kind === "story.clue.publish" && action.characterIds.length)) {
    const recipients = new Set(action.characterIds);
    witnesses = seats.filter(seat => seat.characterId && recipients.has(seat.characterId)).map(seat => seat.occupantSeatId!);
  } else if (action?.kind === "activity.investigation.reveal") {
    witnesses = world.tableActivities.investigations[action.activityId]?.participants.flatMap(p => {
      const id = world.tableSeats.get(p.tableSeatId)?.occupantSeatId;
      return id ? [id] : [];
    }) ?? [];
  } else if (event.perceivedAt !== undefined) {
    witnesses = at(event.perceivedAt);
  } else if (story.viewpoint.locationsBySeat.size || story.viewpoint.location !== DEFAULT_TABLE_LOCATION) {
    if (event.type !== "chat.message" && event.type !== "dice.result" && event.type !== "check.outcome.described"
      && event.type !== "entity.upserted" && event.type !== "artifact.upserted" && event.type !== "scene.focused" && event.type !== "audience.expanded" && !action) return story;
    const locations = new Set(seats.map(seat => placeOf(seat.occupantSeatId!)));
    if (locations.size > 1 && isKeeperV2(event.sender) && [...world.tableSeats.values()].some(seat => seat.occupantSeatId === event.sender.seatId && seat.occupantKind === "ai")) {
      // Unsegmented model narration can contain a cross-cut. Only explicitly
      // scoped KP observations/operations are delivered to an AI during a split.
      witnesses = [];
    } else if (event.type === "check.outcome.described") {
      const owner = world.checkRequests.get(event.payload.requestId)?.requesterSeatId;
      witnesses = owner ? at(placeOf(owner)) : [];
    } else if (!isKeeperV2(event.sender)) {
      witnesses = at(placeOf(event.sender.seatId));
    } else {
      witnesses = at(story.viewpoint.location);
    }
  }
  if (event.heardBy) {
    const designated = new Set(event.heardBy);
    const present = new Set(at(event.perceivedAt!));
    const limited = seats.filter(seat => designated.has(seat.tableSeatId) && present.has(seat.occupantSeatId!)).map(seat => seat.occupantSeatId!);
    witnesses = witnesses === undefined ? limited : witnesses.filter(id => limited.includes(id));
  }
  if (witnesses === undefined) return story;
  return { ...story, witnessesByEvent: new Map(story.witnessesByEvent).set(event.eventId, witnesses) };
}
