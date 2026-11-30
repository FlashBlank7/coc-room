import type { ModulePackageV1, RoomEventV2, RoomWorldStateV2 } from "@coc-room/protocol";
import { witnessedEvents } from "./table-handoff";

type Roll = Extract<RoomEventV2, { type: "dice.result" }>;
const rank = { fumble: 0, failure: 1, regular: 2, hard: 3, extreme: 4, critical: 5 };
const stun = /晕眩|暈眩|眩晕|眩暈/u;
const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");

/** An already rolled, opposed check can impose a mandatory duration. Only the
 * Keeper's source selector sees the module. Bind to the validated NPC stat
 * block and its explicit failed-opposition clause; leave ambiguous cases open. */
export function sourceStunDuration(world: RoomWorldStateV2, module: ModulePackageV1, source: string) {
  const match = [...world.tableStory.npcRollReceipts.values()].sort((a, b) => b.sequence - a.sequence)[0];
  const grant = match && world.tableStory.npcRollAuthorizations.get(match.authorizationId);
  if (!grant || grant.skill !== "意志" || grant.moduleId !== module.moduleId || grant.revision !== module.revision
    || world.activeModule?.moduleId !== module.moduleId || world.activeModule.revision !== module.revision
    || source.slice(grant.sourceStart, grant.sourceEnd) !== grant.sourceQuote) return;
  const block = source.slice(grant.sourceEnd, grant.sourceEnd + 1800).split(/\r?\n/u);
  const otherHeadings = new Set(module.npcs.filter(npc => npc.id !== grant.npcId).map(npc => fold(npc.name)));
  const boundary = block.findIndex(line => otherHeadings.has(fold(line)) || /^\s*(?:STR|力量)\s*\d+/iu.test(line));
  const text = fold((boundary < 0 ? block : block.slice(0, boundary)).join(""));
  const clauses = [...text.matchAll(/(?:pow|意志)[对對]抗[^。；]{0,10}?(?:否[则則]|失[败敗])[^。；]{0,8}?(?:暈眩|晕眩|眩晕|眩暈)(?:持[续續])?(1d(?:3|4|6|8|10|12))回合/giu)];
  if (clauses.length !== 1) return;
  return { receipt: match, expression: clauses[0]![1]! };
}

type StunRule = NonNullable<ReturnType<typeof sourceStunDuration>>;
function lostOpposition(player: Roll, opponent: Roll) {
  const own = player.payload.result, other = opponent.payload.result;
  if (own.kind !== "percentile" || other.kind !== "percentile" || !own.check || !other.check || !other.check.success) return false;
  return rank[own.check.outcome] < rank[other.check.outcome]
    || own.check.outcome === other.check.outcome && own.check.target < other.check.target;
}

/** Seat-side half. Receive only a source-confirmed formula, and use this
 * seat's real visible room events. Never infer a roll from dialogue. */
export function requestedStunDie(rule: StunRule, world: RoomWorldStateV2, projected: readonly RoomEventV2[], seatId: string) {
  const seat = [...world.tableSeats.values()].find(s => s.occupantSeatId === seatId);
  const character = seat?.characterId && world.latestCharacters.get(seat.characterId);
  if (!character || seat?.occupantKind !== "ai" || seat.gameRole !== "investigator") return;
  const events = witnessedEvents(world, projected, seatId);
  const opponent = events.find((e): e is Roll => e.type === "dice.result" && e.eventId === rule.receipt.eventId);
  if (!opponent) return;
  const own = events.filter((e): e is Roll => e.type === "dice.result" && e.sender.seatId === seatId
    && !!e.payload.checkRequestId && rule.receipt.requestIds.includes(e.payload.checkRequestId));
  if (own.length !== 1 || !lostOpposition(own[0]!, opponent)) return;
  const since = events.filter(e => e.sequence > opponent.sequence);
  // A legacy manual die with this expression may have settled the effect even
  // if its reason was vague. Preserve that ambiguity instead of rolling twice.
  if (since.some(e => e.type === "dice.result" && e.sender.seatId === seatId && fold(e.payload.result.expression) === rule.expression
     || e.type === "scene.focused" || e.type === "module.switched" || e.type === "check.requested"
     || e.type === "table.action" && ["story.ending", "story.viewpoint", "activity.investigation.start"].includes(e.payload.action.kind))) return;
  const keeperMessages = since.filter((e): e is Extract<RoomEventV2, { type: "chat.message" }> =>
    e.type === "chat.message" && e.sender.seatId === opponent.sender.seatId && e.audience.kind === "room");
  // Only the latest Keeper message can ask. A later cancellation, a mere
  // forecast, or a condition for a future SAN die grants nothing.
  let ask = keeperMessages.at(-1);
  if (!ask) return;
  const reminder = ask.payload.message.split(/[。！？\n]/u).some(line => line.includes(character.name) && fold(line).includes(rule.expression)
    && /(?:没有|沒有|尚未|还没|還沒).{0,14}(?:记录|紀錄|記錄)/u.test(line)
    && /(?:确认|確認).{0,18}是否提交成功.{0,18}(?:若|如)未提交.{0,16}[补補][掷擲]/u.test(line));
  if (reminder) ask = keeperMessages.at(-2);
  if (!ask || /(?:取消|撤回|作废|作廢).{0,12}(?:请求|請求|掷|擲|晕眩|暈眩)|(?:请求|請求).{0,12}(?:取消|撤回|作废|作廢)/u.test(ask.payload.message)) return;
  const asksNow = ask.payload.message.split(/[。！!？?\n；;]/u).some(sentence => {
    const s = fold(sentence);
    return s.includes(fold(character.name)) && stun.test(s) && /(?:回合|持[续續])/u.test(s)
      && /(?:请|請|各自|分别|分別)/u.test(s) && /(?:掷|擲|投骰)/u.test(s)
      && !/(?:不用|不必|不要|不需|不该|不該|取消|假如|如果|若|等到|之后|之後|再说|再說)/u.test(s)
      && Array.from(s.matchAll(/\d+d\d+(?:[+-]\d+)?/gu), hit => hit[0]).join(",") === rule.expression;
  });
  if (!asksNow) return;
  return { expression: rule.expression, reason: character.name + "的晕眩持续回合（对抗骰 " + opponent.sequence + "，主持请求 " + ask.sequence + "）",
    bonusDice: 0, penaltyDice: 0 };
}
