import {
  DEFAULT_TABLE_LOCATION, isHumanKeeperWorkbenchArtifactV2, publishedTableClue, tableActionLabel,
  type RoomArtifactV2, type RoomEntityV2, type RoomEventV2, type RoomWorldStateV2, type SeatV2,
} from "@coc-room/protocol";

type Visibility = "public" | "local" | "private-to-this-seat";
type Known<T> = { value: T; visibility: Visibility; observedEventId?: string; observedSequence?: number };
export interface PerceivedMessage { speaker: string; seatId: string; role: SeatV2["gameRole"]; isSelf: boolean; visibility: Visibility; text: string }

function recentMessages(messages: PerceivedMessage[]): PerceivedMessage[] {
  let budget = 24_000;
  const recent: PerceivedMessage[] = [];
  for (const message of messages.slice(-24).reverse()) {
    if (budget === 0) break;
    const text = message.text.slice(0, budget);
    recent.push({ ...message, text });
    budget -= text.length;
  }
  return recent.reverse();
}

/** Consume only events from the ordinary seat projection. An observed version
 * stays as it was until this actor witnesses an update or receives the card. */
export function tableInvestigatorKnowledge(world: RoomWorldStateV2, events: readonly RoomEventV2[], actor: SeatV2, includeArtifactEvidence = false) {
  const assigned = [...world.tableSeats.values()].find(seat => seat.occupantSeatId === actor.seatId);
  const assignment = assigned?.aiAssignmentId;
  const firstSequence = assignment ? events.find(event => event.eventId === assignment)?.sequence ?? Infinity : 0;
  const local = world.tableStory.witnessesByEvent;
  const location = world.tableStory.viewpoint.locationsBySeat.get(actor.seatId) ?? DEFAULT_TABLE_LOCATION;
  const entities = new Map<string, Known<RoomEntityV2>>();
  const artifacts = new Map<string, Known<RoomArtifactV2>>();
  // Holds the event-time revision for an explicitly handed-over card, including
  // cards originally seen only by another group. Nothing here is serialized.
  const revisions = new Map<string, RoomArtifactV2>();
  const entityRevisions = new Map<string, RoomEntityV2>();
  const eventsById = new Map<string, RoomEventV2>();
  const facts: string[] = [];
  const messages: PerceivedMessage[] = [];
  let focused: string | undefined;
  for (const recorded of events) {
    eventsById.set(recorded.eventId, recorded);
    // An explicit reveal grants its referenced revision at reveal time.
    // The original event's audience continues to govern its earlier position.
    const target = recorded.type === "audience.expanded" ? recorded.payload.target : undefined;
    const event = target?.kind === "event" ? eventsById.get(target.eventId) : recorded;
    if (!event) continue;
    const action = event.type === "table.action" ? event.payload.action : undefined;
    const card = event.type === "artifact.upserted" ? event.payload.artifact
      : action?.kind === "story.clue.publish" ? publishedTableClue(action) : undefined;
    if (event === recorded && card && !isHumanKeeperWorkbenchArtifactV2(card)) revisions.set(card.artifactId, card);
    if (recorded.type === "entity.upserted") entityRevisions.set(recorded.payload.entity.entityId, recorded.payload.entity);
    if (recorded.sequence < firstSequence) continue;
    if (event.type === "chat.message" && event.sender.seatId !== actor.seatId
      && world.tableStory.departureSpeakers.get(event.eventId)?.includes(event.sender.seatId)) continue;
    if (action?.kind === "story.viewpoint") {
      if (assigned && action.tableSeatIds.includes(assigned.tableSeatId)) focused = undefined;
      continue;
    }
    if (action?.kind === "activity.entry.start" && assigned && world.tableActivities.entries[action.activityId]?.participants.some(p => p.tableSeatId === assigned.tableSeatId)) focused = undefined;
    const witnesses = local.get(recorded.eventId);
    if (witnesses && !witnesses.includes(actor.seatId)) continue;
    if (recorded.audience.kind === "host" || (recorded.audience.kind === "seats" && !recorded.audience.seatIds.includes(actor.seatId))) continue;
    const visibility: Visibility = recorded.audience.kind !== "room" ? "private-to-this-seat" : witnesses ? "local" : "public";
    if (target?.kind === "entity") {
      const shared = entityRevisions.get(target.entityId);
      if (shared) entities.set(target.entityId, { value: shared, visibility });
    }
    if (target?.kind === "artifact") {
      const shared = revisions.get(target.artifactId);
      if (shared) artifacts.set(target.artifactId, { value: shared, visibility, observedEventId: recorded.eventId, observedSequence: recorded.sequence });
    }
    if (event.type === "entity.upserted") entities.set(event.payload.entity.entityId, { value: event.payload.entity, visibility });
    if (card && !isHumanKeeperWorkbenchArtifactV2(card)) artifacts.set(card.artifactId, { value: card, visibility, observedEventId: recorded.eventId, observedSequence: recorded.sequence });
    if (action?.kind === "story.clue.give" && assigned?.characterId && action.characterIds.includes(assigned.characterId)) {
      const given = revisions.get(action.artifactId);
      if (given) artifacts.set(given.artifactId, { value: given, visibility, observedEventId: recorded.eventId, observedSequence: recorded.sequence });
    }
    if (event.type === "scene.focused" && entities.has(event.payload.sceneEntityId)) focused = event.payload.sceneEntityId;
    const fact = event.type === "scene.focused" ? entities.get(event.payload.sceneEntityId)?.value.name : world.tableStory.facts.get(event.eventId);
    if (fact) facts.push(fact.slice(0, 400));
    let text: string | undefined;
    if (event.type === "chat.message") text = event.payload.message;
    if (event.type === "check.outcome.described") text = event.payload.text;
    if (event.type === "dice.result") text = JSON.stringify({ reason: event.payload.reason, result: event.payload.result });
    if (action?.kind === "story.incident" || action?.kind === "activity.investigation.reveal") text = action.text;
    if (action?.kind === "story.ending") text = action.title + " · " + action.text;
    if (action?.kind === "story.clue.publish") text = action.title;
    if (action && text === undefined && !action.kind.startsWith("activity.canvas.")) text = tableActionLabel(action);
    if (text) messages.push({ speaker: event.sender.displayName, seatId: event.sender.seatId, role: event.sender.gameRole,
      isSelf: event.sender.seatId === actor.seatId, visibility, text: event.type === "chat.message" && event.perceivedAt ? text : text.slice(0, 800) });
  }
  const scene = focused ? entities.get(focused) : undefined;
  return {
    location,
    scene: scene ? { name: scene.value.name, description: scene.value.description.slice(0, 4000), visibility: scene.visibility } : undefined,
    knownEntities: [...entities.values()].slice(-24).map(({ value, visibility }) => ({ name: value.name, kind: value.kind, description: value.description.slice(0, 500), visibility })),
    knownArtifacts: [...artifacts.values()].filter(({ value }) => !value.archived).slice(-20).map(({ value, visibility }) => ({ title: value.title,
      description: value.description.slice(0, 200), body: value.body.slice(0, 700), visibility })),
    ...(includeArtifactEvidence ? { artifactEvidence: [...artifacts.values()].filter(({ value }) => !value.archived).map(({ value, visibility, observedEventId, observedSequence }) => ({
      artifactId: value.artifactId, revision: value.revision, title: value.title, description: value.description, body: value.body,
      visibility, observedEventId, observedSequence,
    })) } : {}),
    knownFacts: facts.slice(-16),
    messages: recentMessages(messages),
  };
}
