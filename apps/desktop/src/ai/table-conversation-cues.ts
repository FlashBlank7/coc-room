import type { RoomEventV2, RoomWorldStateV2, TableSeatV2 } from "@coc-room/protocol";
import { directlyAddresses, handoffEventText, tableLocation, witnessedEvents } from "./table-handoff";
import { canGatherTableDeclarations } from "./table-declarations";
import { tableSpeakers } from "./table-speakers";

const collective = /各自|每[人位]|你们(?:都|要|准备|怎么|打算)|你們(?:都|要|準備|怎麼|打算)|大家(?:都|要|觉得|准备|怎么)|each of you|everyone/iu;
const immediate = /战斗|戰鬥|攻击|攻擊|反击|反擊|紧急|緊急|闪避|閃避|撤离|撤離|危险|危險|扑向|撲向|坍塌|combat|attack|danger/iu;
const roleNames = (world: RoomWorldStateV2, seat: TableSeatV2) =>
  [seat.name, world.latestCharacters.get(seat.characterId ?? "")?.name ?? ""].filter(Boolean);
const clauses = (text: string) => text.replace(/[“「『]/gu, "\n").split(/(?<=[。！？!?；;])|\n+/u);
const asked = (text: string, names: string[]) => clauses(text).some(part => directlyAddresses(part.trim(), names));

/** A conditional question inside a delegated task is not itself a GM ruling.
 * The original message, event witnesses, pending-roll and crisis guards stay
 * in force. The temporary text is used solely to decide who speaks first. */
export function gatherDirectedDeclarations(world: RoomWorldStateV2, event: RoomEventV2, events: readonly RoomEventV2[]): boolean {
  if (canGatherTableDeclarations(world, event, events)) return true;
  if (event.type !== "chat.message" || immediate.test(event.payload.message)) return false;
  const here = tableLocation(world, event.sender.seatId);
  const companions = [...world.tableSeats.values()].filter(s => s.gameRole === "investigator" && s.occupantKind === "ai"
    && s.occupantSeatId && tableLocation(world, s.occupantSeatId) === here
    && witnessedEvents(world, events, s.occupantSeatId).some(e => e.eventId === event.eventId));
  let delegated = false;
  const other = clauses(event.payload.message).filter(part => {
    if (!companions.some(s => directlyAddresses(part.trim(), roleNames(world, s)))) return true;
    if (/私下|单独|單獨|低声|低聲|撤离|撤離|离开|離開|检定|檢定|掷骰|擲骰|主持|\bkp\b/iu.test(part)) return true;
    delegated = true;
    return false;
  });
  return delegated && canGatherTableDeclarations(world, { ...event, payload: { ...event.payload, message: other.join(" ") } }, events);
}

/** When the Keeper has explicitly handed an ordinary question to someone,
 * other co-located seats can wait for their answer. Their own rolls, private
 * scenes, interventions and newly acquired evidence keep independent turns. */
export function focusedSpeakers(world: RoomWorldStateV2, events: readonly RoomEventV2[], since: number, triggerId: string): Set<string> {
  const chosen = tableSpeakers(world, events, since, triggerId);
  const seats = [...world.tableSeats.values()].filter(s => s.gameRole === "investigator" && s.occupantSeatId);
  for (const seat of seats.filter(s => s.occupantKind === "ai" && chosen.has(s.tableSeatId))) {
    const observed = witnessedEvents(world, events, seat.occupantSeatId!).filter(e => e.sequence > since || e.eventId === triggerId);
    const local = seats.filter(s => tableLocation(world, s.occupantSeatId!) === tableLocation(world, seat.occupantSeatId!));
    const kp = observed.filter(e => e.type === "chat.message" && e.sender.gameRole === "keeper");
    const question = kp.at(-1);
    if (!question || question.sequence <= since) continue;
    const text = handoffEventText(question);
    if (observed.some(e => ["artifact.upserted", "scene.focused", "entity.upserted"].includes(e.type)
      || immediate.test(handoffEventText(e)) || collective.test(handoffEventText(e)))) continue;
    if (observed.some(e => e.type === "chat.message" && asked(e.payload.message, roleNames(world, seat)))) continue;
    const named = local.filter(s => asked(text, roleNames(world, s)));
    if (named.length === 1 && named[0]!.tableSeatId !== seat.tableSeatId) chosen.delete(seat.tableSeatId);
  }
  return chosen;
}
