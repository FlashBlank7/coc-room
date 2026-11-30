import {isKeeperV2,type RoomEventV2} from './schemas/room-v2.js';
import type {RoomWorldStateV2} from './room-world-v2.js';

/** Local observations may become private story facts just as private chat,
 * scenes and checks already can. This never permits private endings, movement,
 * administrative actions, or Investigator-authored Keeper facts. */
export function isScopedKeeperIncidentV2(world:RoomWorldStateV2,event:RoomEventV2):boolean{
 if(event.type!=='table.action'||event.payload.action.kind!=='story.incident'||event.audience.kind!=='seats'||!isKeeperV2(event.sender))return false;
 const recipients=event.audience.seatIds;
 if(!recipients.length||new Set(recipients).size!==recipients.length)return false;
 return recipients.every(id=>[...world.tableSeats.values()].some(s=>s.occupantSeatId===id&&s.gameRole==='investigator'));
}
