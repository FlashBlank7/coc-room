import { isKeeperV2, parseDiceExpression, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import { witnessedEvents } from "./table-handoff";

const fold = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const dicePattern = /(?<![\w+-])\d+d\d+(?:[+-]\d+)?(?![\w+-])/gu;
const expressions = (text: string) => [...new Set([...fold(text).matchAll(dicePattern)].map(m => {
  try { return parseDiceExpression(m[0]).normalized; } catch { return m[0]; }
}))];
const condition = /如果|假如|倘若|等到|之后再|之後再|失败再|失敗再|先别|先別|暂不|暫不/u;
const withdrawn = /取消|撤回|作废|作廢|不要(?:再)?[掷擲投]|不用(?:再)?[掷擲投]|不必(?:再)?[掷擲投]|别[掷擲投]|別[掷擲投]|先别|先別|暂不|暫不|我不[掷擲投]|我拒绝|我拒絕/u;
const ask = /(?:请|請|须|須|必须|必須)[^。！？!?]{0,90}(?:掷|擲|投|roll)/iu;
const accepted = /^我(?:(?:申请|申請|同意|接受|现在|現在|来|來|要|决定|決定)[^。！？!?]{0,25})?(?:掷|擲|投|roll)/iu;
const already = /已经|已經|掷出|擲出|投出|骰点是|骰點是/u;
type Grant = { event: RoomEventV2; quote: string; expression: string; purpose: string };

// These are generic duplicate-request cues, not encounter/rule interpretation.
// A changed purpose never inherits a previous acceptance. Unclear repeated
// wording remains a refusal, rather than guessing a second mechanical action.
function purpose(quote: string, names: string[]) {
  let text = fold(quote).replace(dicePattern, "");
  for (const name of names) text = text.replaceAll(fold(name), "");
  return text.replace(/请|請|你|妳|本人|手动|手動|房间骰子|房間骰子|一次|这次|這次|实际|實際|点数|點數|结果|結果|报出|報出|告诉我|告訴我|确定|確定|决定|決定|记录|記錄|投骰|掷骰|擲骰|掷|擲|投|用来|用來|[,，:：；;「」“”\d]/gu, "");
}
const bigrams = (text: string) => new Set([...text.matchAll(/(?=([\p{L}]{2}))/gu)].map(m => m[1]!));
function samePurpose(a: Grant, b: Grant) {
  if (a.expression !== b.expression || !a.purpose || !b.purpose) return false;
  if (a.purpose === b.purpose) return true;
  // Keep a long literal subject/purpose phrase; generic words such as
  // "duration" or "damage" alone cannot transfer an earlier acceptance.
  return [...a.purpose.matchAll(/(?=([\p{L}]{6}))/gu)].some(m => b.purpose.includes(m[1]!));
}

/** Opt-in generic free dice: an actual witnessed Keeper request, followed by
 * this AI's explicit own acceptance. It only returns a standard room die. It
 * cannot grant a check, choose an action, update a card, or infer a rule. */
export function requestedAcceptedFreeDie(authority: RoomWorldStateV2, world: RoomWorldStateV2, projected: readonly RoomEventV2[], seatId: string) {
  if (!authority.sharedTable || authority.roomId !== world.roomId || authority.lastSequence !== world.lastSequence
    || authority.activeModule?.moduleId !== world.activeModule?.moduleId || authority.activeModule?.revision !== world.activeModule?.revision) return;
  const seat = [...world.tableSeats.values()].find(s => s.occupantSeatId === seatId);
  const card = seat?.characterId && world.latestCharacters.get(seat.characterId);
  const trusted = seat && authority.tableSeats.get(seat.tableSeatId);
  if (!card || seat?.occupantKind !== "ai" || seat.gameRole !== "investigator" || card.ownerPeerId !== seatId
    || trusted?.occupantSeatId !== seatId || trusted.aiAssignmentId !== seat.aiAssignmentId || trusted.gameRole !== seat.gameRole
    || authority.latestCharacters.get(card.id)?.ownerPeerId !== seatId) return;
  const events = witnessedEvents(world, projected, seatId);
  const names = [...world.latestCharacters.values()].map(c => c.name).filter(Boolean);
  const vocative = new RegExp(`^(${names.map(name => escape(fold(name))).join("|")})[，,:：]`, "u");
  const grants: Grant[] = [];
  const unclearRequests: number[] = [];
  for (const event of events) {
    if (event.type !== "chat.message" || !isKeeperV2(event.sender)) continue;
    for (const paragraph of event.payload.message.split(/\n\s*\n/u)) {
      let addressed: string | undefined;
      for (const sentence of paragraph.split(/[。！？!?\n]/u)) {
        const text = fold(sentence), person = text.match(vocative)?.[1];
        if (person) addressed = person;
        if (addressed !== fold(card.name) || !ask.test(text) || condition.test(text) || withdrawn.test(text)
          || /(?:说|說|表示|提到|写着|寫著)[^。！？!?]{0,25}(?:请|請)[^。！？!?]{0,25}(?:掷|擲|投)/u.test(text)
          || /(?:替|代替|代为|代為|帮|幫)[^。！？!?]{0,25}(?:掷|擲|投)/u.test(text)) continue;
        const formula = expressions(sentence);
        if (!formula.length) continue; // A card reminder mentioning "do not reroll" is not a new free-die request.
        if (formula.length !== 1) { unclearRequests.push(event.sequence); continue; }
        try { parseDiceExpression(formula[0]!); } catch { unclearRequests.push(event.sequence); continue; }
        const why = purpose(sentence, names);
        if (why.length < 2) { unclearRequests.push(event.sequence); continue; }
        grants.push({ event, quote: sentence.trim(), expression: formula[0]!, purpose: why });
      }
    }
  }
  const acceptances = events.flatMap(event => event.type === "chat.message" && event.sender.seatId === seatId
    && event.sender.gameRole === "investigator" && event.sender.extensions.tableAiAssignmentId === seat.aiAssignmentId
    ? event.payload.message.split(/[。！？!?\n…]/u).filter(text => accepted.test(fold(text)) && !condition.test(text) && !/不|没|沒|拒绝|拒絕/u.test(text)
      && !withdrawn.test(text) && !already.test(text) && expressions(text).length === 1).map(quote => ({ event, quote, expression: expressions(quote)[0]! })) : []);
  const acceptance = acceptances.at(-1);
  if (!acceptance) return;
  const prior = grants.filter(g => g.event.sequence < acceptance.event.sequence && g.expression === acceptance.expression);
  let grant = prior.at(-1);
  if (!grant) return;
  // Two different outstanding uses of the same expression cannot be resolved
  // by "I agree to roll 1D10" alone. Require a uniquely matching own purpose.
  const lastDie = events.filter(e => e.sequence < acceptance.event.sequence && e.type === "dice.result" && e.sender.seatId === seatId
    && e.payload.result.kind === "standard" && fold(e.payload.result.expression) === acceptance.expression).at(-1)?.sequence ?? 0;
  const pending = prior.filter(g => g.event.sequence > lastDie);
  if (pending.some(g => !samePurpose(g, grant!))) {
    const acceptedPurpose = bigrams(purpose(acceptance.quote, names));
    const matched = pending.filter(g => [...bigrams(g.purpose)].filter(word => acceptedPurpose.has(word)).length >= 2);
    const selected = matched.at(-1);
    if (!selected || matched.some(g => !samePurpose(g, selected))) return;
    grant = selected;
  }
  if (unclearRequests.some(sequence => sequence > grant.event.sequence)) return;
  // A newer instruction for a different purpose requires a new own acceptance.
  if (grants.some(g => g.event.sequence > acceptance.event.sequence && !samePurpose(g, grant))) return;
  const cluster = grants.filter(g => g.event.sequence <= grant.event.sequence && samePurpose(g, grant));
  const first = cluster[0] ?? grant;
  const since = events.filter(e => e.sequence > first.event.sequence);
  if (since.some(e => e.type === "dice.result" && e.sender.seatId === seatId && e.payload.result.kind === "standard"
      && fold(e.payload.result.expression) === grant.expression
    || e.type === "module.switched" || e.type === "scene.focused"
    || e.type === "table.seat.character.assigned" && e.payload.tableSeatId === seat.tableSeatId
    || e.type === "table.action" && ["activity.day.set", "story.ending"].includes(e.payload.action.kind))) return;
  // A cancellation after the accepted request dominates repeated reminders.
  if (since.some(e => e.type === "chat.message" && (e.sender.seatId === seatId || isKeeperV2(e.sender))
    && e.sequence > grant.event.sequence && e.payload.message.split(/[。！？!?\n]/u).some(text => withdrawn.test(fold(text))
      && (e.sender.seatId === seatId || !names.filter(name => name !== card.name).some(name => text.includes(name)))))) return;
  // Percentile checks stay on their formal authorization path.
  if (grant.expression === "1d100" && /检定|檢定|check/iu.test(grant.quote)) return;
  const identity = `${first.event.eventId};${acceptance.event.eventId}`;
  return { expression: grant.expression, bonusDice: 0, penaltyDice: 0,
    reason: `${card.name}接受主持自由骰[${identity}]；主持#${grant.event.sequence}「${grant.quote}」；本人#${acceptance.event.sequence}「${acceptance.quote.trim()}」`.slice(0, 500) };
}
