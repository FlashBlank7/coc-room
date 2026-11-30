import { isAudienceSubsetV2, isKeeperV2, type AudienceV2, type RoomEventV2 } from "./schemas/room-v2.js";
import type { RoomWorldStateV2 } from "./room-world-v2.js";
import { DEFAULT_TABLE_LOCATION, type StoryState } from "./table-story.js";

export interface HearingBasisV2 { eventId: string; quote: string }
export interface HearingAuthorizationV2 { eventId: string; quote: string; speakerSeatId: string; tableSeatIds: readonly string[]; audience: AudienceV2 }

/** A whisper changes who hears a line, never anyone's physical location. A
 * conditional offer to talk privately may authorize the reply at the doorway. */
export function explicitlyPrivateSpeechV2(message: string): boolean {
  return /(?:我|\bI\b)[^。！？;\n]{0,240}(?:私下|私聊|私語|私语|悄聲|悄声|低聲|低声|單獨|单独|\b(?:privately|whisper)\b)/iu.test(message)
    && !/(?:不|不用|不要|不必|並非|并非).{0,3}(?:私下|私聊|低聲|低声|悄聲|悄声)|(?:公開|公开|當眾|当众).{0,5}(?:說|说|告訴|告诉)|(?:轉告|转告|轉述|转述)|(?:告訴|告诉|向).{0,6}(?:大家|全桌|所有人|同伴)/u.test(message);
}

export function recordHearingAuthorizationV2(story: StoryState, world: RoomWorldStateV2, event: RoomEventV2): StoryState {
  if (event.type !== "chat.message" || event.payload.persona || event.sender.gameRole !== "investigator") return story;
  const speaker = [...world.tableSeats.values()].find(seat => seat.occupantSeatId === event.sender.seatId && seat.gameRole === "investigator");
  if (!speaker) return story;
  // A new own statement replaces the preceding consent. In particular a public
  // retelling cannot retain an earlier grant to hide its newly public words.
  const grants = new Map([...story.hearingAuthorizations].filter(([, grant]) => grant.speakerSeatId !== event.sender.seatId));
  const quote = event.payload.message.trim();
  if (quote.length <= 4_000 && (event.payload.whisperTo || (event.audience.kind === "room" && explicitlyPrivateSpeechV2(quote))
    || (event.audience.kind === "seats" && event.audience.seatIds.includes(event.sender.seatId)))) {
    const allowed = new Set(event.payload.whisperTo ?? [speaker.tableSeatId]);
    if (event.audience.kind === "seats") for (const seat of world.tableSeats.values()) {
      if (seat.gameRole === "investigator" && seat.occupantSeatId && event.audience.seatIds.includes(seat.occupantSeatId)) allowed.add(seat.tableSeatId);
    }
    grants.set(event.eventId, { eventId: event.eventId, quote, speakerSeatId: event.sender.seatId, tableSeatIds: [...allowed], audience: event.audience });
  }
  return { ...story, hearingAuthorizations: grants };
}

export function validateHearingScopeV2(world: RoomWorldStateV2, event: RoomEventV2): void {
  if (event.type === "chat.message" && event.payload.whisperTo) {
    const speaker = [...world.tableSeats.values()].find(seat => seat.occupantSeatId === event.sender.seatId && seat.gameRole === "investigator");
    const intended = event.payload.whisperTo;
    if (!speaker || event.payload.persona || !intended.includes(speaker.tableSeatId) || new Set(intended).size !== intended.length
      || intended.some(id => !world.tableSeats.get(id)?.occupantSeatId || world.tableSeats.get(id)?.gameRole !== "investigator") || event.payload.message.trim().length > 4_000) throw new Error("私语授权须由调查员本人指定包含自己的有效听者，不能代替他人授权");
  }
  if (event.heardBy === undefined && event.hearingBasis === undefined) return;
  if (!isKeeperV2(event.sender)) throw new Error("只有KP可以标明角色实际听者");
  const allowed = ["chat.message", "entity.upserted", "artifact.upserted", "scene.focused", "check.requested", "check.authorized", "check.closed", "check.outcome.described"];
  if (!allowed.includes(event.type) && !(event.type === "table.action" && event.payload.action.kind === "story.incident")) throw new Error("听者范围只能用于现场叙述、线索、事实与检定，不能隐藏房间管理、结局或分享操作");
  if (!event.heardBy?.length || !event.hearingBasis || !event.perceivedAt) throw new Error("指定听者须有非空名单、地点和真实私语依据");
  const grant = world.tableStory.hearingAuthorizations.get(event.hearingBasis.eventId);
  if (!grant || grant.quote !== event.hearingBasis.quote) throw new Error("私语必须引用当前有效的本人私语全文或定向聊天授权");
  if (!isAudienceSubsetV2(event.audience, grant.audience)) throw new Error("私密账号消息不得借角色听者设置扩大给其他观众");
  if (new Set(event.heardBy).size !== event.heardBy.length || event.heardBy.some(id => !grant.tableSeatIds.includes(id))) throw new Error("指定听者超出本人授权");
  const seats = event.heardBy.map(id => world.tableSeats.get(id));
  if (seats.some(seat => !seat?.occupantSeatId || seat.gameRole !== "investigator")) throw new Error("指定听者必须是当前入座调查员");
  if (!seats.some(seat => seat!.occupantSeatId === grant.speakerSeatId)) throw new Error("私语回复必须包含原提问者");
  if (!seats.some(seat => (world.tableStory.viewpoint.locationsBySeat.get(seat!.occupantSeatId!) ?? DEFAULT_TABLE_LOCATION) === event.perceivedAt)) throw new Error("指定听者与当时在场者交集为空；不能吞掉或改为公开");
}
