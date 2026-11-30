import type { RoomEventV2, RoomWorldStateV2 } from "@coc-room/protocol";

export function unansweredPrivateQuestions(world: RoomWorldStateV2, events: readonly RoomEventV2[], after: number) {
  const answered = new Set(events.flatMap(event => event.hearingBasis ? [event.hearingBasis.eventId] : []));
  return events.filter(event => {
    if (event.type !== "chat.message" || event.sequence <= after || answered.has(event.eventId)) return false;
    const grant = world.tableStory.hearingAuthorizations.get(event.eventId);
    return event.sender.gameRole === "investigator" && !event.payload.persona
      && grant?.speakerSeatId === event.sender.seatId && grant.quote === event.payload.message.trim()
      && /[?？]|请问|請問|我想问|我想問|想知道|想打听|想打聽|I'd like to ask/iu.test(grant.quote);
  });
}

/** A distinct public Keeper request must not quote the already answered whisper.
 * Its own real room events remain available for planner validation and replay. */
export function publicFollowupEvents(events: readonly RoomEventV2[], privateQuestions: ReadonlySet<string>) {
  return events.filter(event => !privateQuestions.has(event.eventId)
    && (!event.hearingBasis || !privateQuestions.has(event.hearingBasis.eventId)));
}

