import { DEFAULT_TABLE_LOCATION, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import { z } from "zod";

/** These are scheduling hints, never room actions or permission to roll. */
export const keeperNextSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("seat"), tableSeatId: z.string().min(1).max(120), quote: z.string().trim().min(1).max(1_000) }).strict(),
  z.object({ kind: z.literal("action"), eventId: z.string().uuid() }).strict(),
]);
export type KeeperNext = z.infer<typeof keeperNextSchema>;
export const investigatorSleepSchema = z.object({ plan: z.string().trim().min(1).max(1_000),
  basis: z.object({ eventId: z.string().uuid(), quote: z.string().trim().min(1).max(1_000) }).strict() }).strict();
export type InvestigatorSleep = z.infer<typeof investigatorSleepSchema>;
export interface InvestigatorAction { message: string; sleep?: InvestigatorSleep }
export interface WaitingSeat extends InvestigatorSleep { assignmentId: string; location: string; lastSequence: number; beats: number }
export interface CommittedHandoff { next: KeeperNext; eventIds: string[]; afterSequence: number }
export const tableLocation = (world: RoomWorldStateV2, seatId: string): string => world.tableStory.viewpoint.locationsBySeat.get(seatId) ?? DEFAULT_TABLE_LOCATION;

export function handoffEventText(event: RoomEventV2): string {
  if (event.type === "chat.message") return event.payload.message;
  if (event.type === "check.outcome.described") return event.payload.text;
  if (event.type === "check.requested") return event.payload.reason;
  if (event.type === "table.action" && "text" in event.payload.action) return String(event.payload.action.text);
  return "";
}
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A mentioned name is not an address. Require a vocative and question/request. */
export function directlyAddresses(text: string, names: readonly string[]): boolean {
  return names.filter(Boolean).some(name => {
    const escaped = escape(name);
    return new RegExp(`(?:^|[。！？!?\\n])\\s*${escaped}[，,:：]\\s*(?:[^。！？!?\\n]{0,140}[？?]|(?:请|請|你|妳|能否|麻烦|麻煩|帮|幫|说说|說說|回答|please|can you)[^。！？!?\\n]*)`, "iu").test(text)
      || new RegExp(`(?:^|[。！？!?\\n])\\s*(?:请|請|麻烦|麻煩)\\s*${escaped}[^。！？!?\\n]{1,140}`, "u").test(text);
  });
}
function namesFor(world: RoomWorldStateV2, tableSeatId: string): string[] {
  const seat = world.tableSeats.get(tableSeatId);
  return seat ? [seat.name, seat.characterId ? world.latestCharacters.get(seat.characterId)?.name ?? "" : ""] : [];
}
export function validateKeeperNext(next: KeeperNext | null | undefined, output: { narration: string; operations: readonly unknown[] }, world: RoomWorldStateV2, events: readonly RoomEventV2[]): KeeperNext | undefined {
  if (!next) return undefined;
  if (next.kind === "action") {
    const event = events.find(e => e.eventId === next.eventId);
    return event && event.sender.gameRole === "investigator" && ["chat.message", "dice.result", "check.requested"].includes(event.type) ? next : undefined;
  }
  const seat = world.tableSeats.get(next.tableSeatId);
  if (!seat || seat.occupantKind === "empty" || seat.gameRole !== "investigator" || !seat.occupantSeatId) return undefined;
  const texts = [output.narration, ...output.operations.flatMap(op => op && typeof op === "object" && "text" in op && typeof op.text === "string" ? [op.text] : [])];
  return texts.some(text => text.includes(next.quote)) && directlyAddresses(next.quote, namesFor(world, next.tableSeatId)) ? next : undefined;
}
/** Must receive this seat's projection. Also honor event-time witnesses and departure speech. */
export function witnessedEvents(world: RoomWorldStateV2, events: readonly RoomEventV2[], seatId: string): RoomEventV2[] {
  const assignment = [...world.tableSeats.values()].find(seat => seat.occupantSeatId === seatId)?.aiAssignmentId;
  const firstSequence = assignment ? events.find(event => event.eventId === assignment)?.sequence ?? Infinity : 0;
  return events.filter(event => event.sequence >= firstSequence && event.audience.kind !== "host" && (event.audience.kind !== "seats" || event.audience.seatIds.includes(seatId))
    && (!world.tableStory.witnessesByEvent.has(event.eventId) || world.tableStory.witnessesByEvent.get(event.eventId)!.includes(seatId))
    && !(event.sender.seatId !== seatId && world.tableStory.departureSpeakers.get(event.eventId)?.includes(event.sender.seatId)));
}
export function acceptInvestigatorSleep(sleep: InvestigatorSleep | undefined, world: RoomWorldStateV2, events: readonly RoomEventV2[], seatId: string, assignmentId: string | undefined): WaitingSeat | undefined {
  if (!sleep || !assignmentId) return undefined;
  const parsed = investigatorSleepSchema.safeParse(sleep);
  if (!parsed.success) return undefined;
  sleep = parsed.data;
  const visible = witnessedEvents(world, events, seatId);
  const event = visible.find(e => e.eventId === sleep.basis.eventId);
  if (!event || !handoffEventText(event).includes(sleep.basis.quote)) return undefined;
  return { ...sleep, assignmentId, location: tableLocation(world, seatId), lastSequence: world.lastSequence, beats: 0 };
}
export interface WaitEvaluation { wait?: WaitingSeat; reason: "awake" | "waiting" | "assignment" | "location" | "addressed" | "danger" | "result" | "task" | "fairness" }
/** No classifier call or scheduling loop. A scheduled checkpoint with meaningful
 * witnessed progress is one beat, even if that bounded round has many messages.
 * Three such beats force ordinary reconsideration; hidden events consume none. */
export function evaluateInvestigatorWait(wait: WaitingSeat | undefined, world: RoomWorldStateV2, events: readonly RoomEventV2[], tableSeatId: string, assignmentId?: string, handoff?: CommittedHandoff): WaitEvaluation {
  if (!wait) return { reason: "awake" };
  const seat = world.tableSeats.get(tableSeatId), seatId = seat?.occupantSeatId;
  if (!seatId || assignmentId !== wait.assignmentId) return { reason: "assignment" };
  if (tableLocation(world, seatId) !== wait.location) return { reason: "location" };
  const recent = witnessedEvents(world, events, seatId).filter(e => e.sequence > wait.lastSequence
    && (e.sender.seatId !== seatId || e.type === "dice.result" || e.type === "check.outcome.described"));
  const visibleIds = new Set(recent.map(e => e.eventId));
  if (handoff && handoff.eventIds.some(id => visibleIds.has(id))) {
    const next = handoff.next;
    if (next.kind === "seat" && next.tableSeatId === tableSeatId) return { reason: "addressed" };
    if (next.kind === "action" && witnessedEvents(world, events, seatId).some(e => e.eventId === next.eventId && e.sender.seatId === seatId)) return { reason: "task" };
  }
  let meaningful = false;
  for (const event of recent) {
    const text = handoffEventText(event);
    if (/危险|危險|战斗|戰鬥|攻击|攻擊|闪避|閃避|反击|反擊|扑向|撲向|倒塌|着火|著火|开枪|開槍|danger|attack|combat/iu.test(text)) return { reason: "danger" };
    if (directlyAddresses(text, namesFor(world, tableSeatId)) || /(?:你们|你們|各位|大家|每人|每位|各自)[^。！？!?\n]{0,60}(?:[？?]|请|請|去|帮|幫|负责|負責|准备|準備|撤)/u.test(text)) return { reason: "addressed" };
    const requestId = "requestId" in event.payload ? event.payload.requestId : "checkRequestId" in event.payload ? event.payload.checkRequestId : undefined;
    if (typeof requestId === "string" && world.checkRequests.get(requestId)?.characterId === seat.characterId) return { reason: "result" };
    if (/(?:计划|計劃|任务|任務|安排|分工)[^。！？!?\n]{0,20}(?:取消|改变|改變|变更|變更|更换|更換|作废|作廢)|(?:改由|改让|改讓)[^。！？!?\n]{1,40}/u.test(text)) return { reason: "task" };
    if (event.type === "table.action" && ["activity.entry.start", "activity.location.move", "activity.investigation.start", "activity.day.set", "story.ending"].includes(event.payload.action.kind)) return { reason: "task" };
    if (["chat.message", "dice.result", "check.requested", "check.outcome.described", "scene.focused", "artifact.upserted", "entity.upserted"].includes(event.type)
      || event.type === "table.action" && ["story.incident", "activity.investigation.reveal", "story.clue.publish"].includes(event.payload.action.kind)) meaningful = true;
  }
  const beats = wait.beats + Number(meaningful);
  if (beats >= 3) return { reason: "fairness" };
  return { reason: "waiting", wait: { ...wait, beats, lastSequence: world.lastSequence } };
}
