import { DEFAULT_TABLE_LOCATION, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import type { SoloKeeperTurnOutput } from "./solo-keeper-contract";

type Move = Extract<SoloKeeperTurnOutput["operations"][number], { kind: "viewpoint" }>;
type Statement = Extract<RoomEventV2, { type: "chat.message" }>;

const arrival = /(?:留在|守在|站在|走到|退到|回到|回|待在|守着|停在)([\p{Script=Han}\d]{1,16}?(?:门口|门外|门前|门内|楼外|楼下|楼上|走廊|街边|街口|房间|屋里|室内|门边|台边|布边|桌边|门厅|大厅))(?=[，。；、！?？\s]|等|守|继续|不|准备|观察|查看|$)/gu;
const ambiguous = /如果|假如|要是|也许|打算|想去|我想|我会|计划|准备|可能|要不要|是否|没[去到有]|尚未|还没|不去|不再|不进|别去|希望|让[你他她]|叫[你他她]|建议|邀请|听说/u;
const otherMotion = /(?:离开|走向|前往|动身|转去|进屋|出门|退回|走进|进入|返回|打算去|我去)/u;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Reconcile a split that the Keeper has *already narrated*. New movement
 * requests, including conditional ones, must still be adjudicated. */
export function confirmedPositions(world: RoomWorldStateV2, events: readonly RoomEventV2[]): Move[] {
  const seats = [...world.tableSeats.values()].filter(s=>s.gameRole==="investigator" && s.occupantSeatId && s.characterId);
  if (seats.length < 2 || seats.some(s=>(world.tableStory.viewpoint.locationsBySeat.get(s.occupantSeatId!) ?? DEFAULT_TABLE_LOCATION) !== DEFAULT_TABLE_LOCATION)) return [];
  const speech=events.filter((e): e is Statement=>e.type==="chat.message" && e.audience.kind==="room" && !e.payload.persona && !e.hearingBasis);
  const keepers=speech.filter(e=>e.sender.gameRole==="keeper");
  const moves: Move[]=[];
  let stageHeadings=0;
  for (const seat of seats) {
    const name=world.latestCharacters.get(seat.characterId!)?.name;
    if (!name) return [];
    let position: {event: Statement; place:string; quote:string} | undefined;
    for (const e of speech.filter(e=>e.sender.seatId===seat.occupantSeatId)) {
      if (seat.aiAssignmentId && e.sender.extensions.tableAiAssignmentId!==seat.aiAssignmentId) { position=undefined; continue; }
      for (const sentence of e.payload.message.split(/[。；;！!?？\n]/u)) {
        if (!/我/u.test(sentence)) continue;
        if (/(?:如果|假如|要是|等.+再).{0,45}[，,].{0,25}(?:回|走|留|去|进|退|站)/u.test(sentence)) { position=undefined; continue; }
        const clauses=sentence.split(/[，,]/u);
        for (const clause of clauses) {
          if (ambiguous.test(clause)) {
            // An unresolved new route makes an older confirmation stale.
            if (otherMotion.test(clause) || /(?:如果|假如|准备|我想).{0,20}(?:回|走|留|去|进|退|站)/u.test(clause)) position=undefined;
            continue;
          }
          if (/[「“『”」"』他她你您]/u.test(clause)) continue;
          const targets=Array.from(clause.matchAll(arrival));
          if (otherMotion.test(clause) && !targets.length) position=undefined;
          if (targets.length!==1) continue;
          const place=targets[0]![1]!;
          // A repeated assertion does not invalidate the original accepted one.
          if (position?.place!==place) position={event:e,place,quote:clause.trim()};
        }
      }
    }
    if (!position) return [];
    const place=escape(position.place), who=escape(name);
    const heading=new RegExp("^(?:在)?"+place+"[，,：:]\\s*"+who,"u");
    const confirmation=new RegExp(who+"(?:已经|仍旧|依旧|依然|仍然|还|仍|正)?(?:留在|站在|守在|回到|退到|走到|就在|在)"+place,"u");
    const lines=keepers.filter(e=>e.sequence>position!.event.sequence).flatMap(e=>e.payload.message.split(/[。！?？\n]/u))
      .map(line=>line.trim()).filter(line=>!ambiguous.test(line.split(/[，,]/u).slice(0,2).join("，")) && !/^[「“『"]/u.test(line));
    if (lines.some(line=>heading.test(line))) stageHeadings++;
    else if (!lines.some(line=>confirmation.test(line))) return [];
    moves.push({kind:"viewpoint", location:position.place, tableSeatIds:[seat.tableSeatId],
      basis:[{tableSeatId:seat.tableSeatId,eventId:position.event.eventId,quote:position.quote}]});
  }
  // Only bridge an actual multi-location scene, not a collection of furniture
  // labels generated from players' descriptions of sitting at the same table.
  return stageHeadings>=2 && new Set(moves.map(m=>m.location)).size>=2 ? moves : [];
}
