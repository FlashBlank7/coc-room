import { isKeeperV2, resolveCheck, type ModulePackageV1, type RoomEventProposalV2, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import { directlyAddresses, witnessedEvents } from "./table-handoff";
import { requestedSanityDie, sanityLossEvidence } from "./table-sanity-dice";
import { appendSettlementSanChange } from "./keeper-settlement";

const fold = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
const san = /^(?:san|sanity|理智|心智)$/iu;
const unsettled = /如果|假如|暂不|暫不|暂缓|暫緩|先别|先別|尚未|未结算|未結算|待掷|待擲|缺失|取消|撤回|作废|作廢|不要扣|不再扣|不必扣|不用扣/u;
const fixedLoss = (text: string) => {
  const amounts = [...fold(text).matchAll(/(?:损失|損失|失去|扣除|扣去)(\d+)(?![\dd])(?:点|點)?(?:san|理智|心智)/gu)].map(m => Number(m[1]));
  return amounts.length === 1 && !unsettled.test(fold(text)) ? amounts[0] : undefined;
};
const identityFor = (requestId: string, eventId: string) => `${requestId};${eventId}`;
type CharacterWrite = Extract<RoomEventProposalV2, { type: "character.updated" }>;
export interface SanitySettlement {
  proposal: CharacterWrite;
  identity: string;
  basisEventIds: string[];
  before: number;
  after: number;
  amount: number;
}

/** Only arithmetic already settled by the Keeper. It never supplies a missing
 * roll, retroactively repairs an older check, or adjudicates insanity. The
 * caller must submit this with submitAsAiSeat and recompute after every write. */
export function requestedSanitySettlement(authority: RoomWorldStateV2, module: ModulePackageV1, source: string,
  world: RoomWorldStateV2, projected: readonly RoomEventV2[], seatId: string, allowSettledMajorLoss = false): SanitySettlement | undefined {
  if (!authority.sharedTable || authority.roomId !== world.roomId || authority.lastSequence !== world.lastSequence
    || authority.activeModule?.moduleId !== module.moduleId || authority.activeModule.revision !== module.revision) return;
  const seat = [...world.tableSeats.values()].find(s => s.occupantSeatId === seatId);
  const card = seat?.characterId && world.latestCharacters.get(seat.characterId);
  if (!card || seat?.occupantKind !== "ai" || seat.gameRole !== "investigator" || card.ownerPeerId !== seatId
    || JSON.stringify(card) !== JSON.stringify(authority.latestCharacters.get(card.id))
    || card.status.temporaryInsanity || card.status.indefiniteInsanity) return;
  const events = witnessedEvents(world, projected, seatId);
  const latest = events.filter(e => e.type === "check.requested" && e.payload.characterId === card.id && san.test(e.payload.skillName)).at(-1);
  if (!latest || latest.type !== "check.requested") return;
  const id = latest.payload.requestId, request = world.checkRequests.get(id), auth = world.checkAuthorizations.get(id);
  if (!request || !auth || request.requesterSeatId !== seatId || auth.requesterSeatId !== seatId || request.pushOfRequestId
    || world.checkClosures.has(id) || !san.test(auth.skillName) || auth.target !== card.derived.sanity
    || auth.requiredDifficulty !== "regular" || auth.bonusDice || auth.penaltyDice
    || JSON.stringify(auth) !== JSON.stringify(authority.checkAuthorizations.get(id))) return;
  const grant = events.find(e => e.type === "check.authorized" && e.payload.requestId === id);
  const percentile = events.find(e => e.type === "dice.result" && e.eventId === auth.resolvedByEventId);
  const outcome = events.find(e => e.type === "check.outcome.described" && e.payload.requestId === id);
  const trustedOutcome = authority.checkOutcomes.get(id);
  if (!grant || grant.type !== "check.authorized" || !isKeeperV2(grant.sender) || grant.payload.note !== auth.note
    || grant.payload.target !== auth.target || grant.sequence <= latest.sequence
    || !percentile || percentile.type !== "dice.result" || percentile.sequence <= grant.sequence
    || percentile.sender.seatId !== seatId || percentile.sender.gameRole !== "investigator" || percentile.sender.extensions.tableAiAssignmentId !== seat.aiAssignmentId
    || percentile.payload.checkRequestId !== id || percentile.payload.tableCheckId
    || !outcome || outcome.type !== "check.outcome.described" || !isKeeperV2(outcome.sender)
    || outcome.sequence <= percentile.sequence || outcome.payload.text !== trustedOutcome?.text
    || outcome.sender.seatId !== trustedOutcome.describedBySeatId) return;
  const result = percentile.payload.result;
  if (result.kind !== "percentile" || !result.check || result.bonusDice || result.penaltyDice) return;
  const expected = resolveCheck(result.total, auth.target, { requiredDifficulty: "regular" });
  if (expected.outcome === "fumble" || result.check.requiredDifficulty !== "regular" || result.check.outcome !== expected.outcome || result.check.success !== expected.success
    || result.check.target !== auth.target || auth.resolvedSuccess !== expected.success) return;
  const since = events.filter(e => e.sequence > latest.sequence);
  // Any intervening own edit (even an unrelated one) invalidates the baseline.
  if (since.some(e => e.type === "character.updated" && e.payload.character.id === card.id
    || e.type === "table.seat.character.assigned" && e.payload.tableSeatId === seat.tableSeatId
    || e.type === "module.switched" || e.type === "scene.focused"
    || e.type === "table.action" && ["activity.day.set", "story.ending"].includes(e.payload.action.kind))) return;
  const identity = identityFor(id, percentile.eventId);
  const previous = card.extensions.cocRoomSanitySettlements;
  if (previous !== undefined && !Array.isArray(previous)) return;
  const receipts: unknown[] = previous ?? [];
  if (receipts.some(r => r && typeof r === "object" && "identity" in r && r.identity === identity)) return;
  let amount: number | undefined, lossDie: Extract<RoomEventV2, { type: "dice.result" }> | undefined;
  let ruling: RoomEventV2 = outcome;
  const pair = sanityLossEvidence(module, source, auth.note, auth.failureConsequence);
  if (expected.success) {
    amount = fixedLoss(outcome.payload.text);
    if (pair && String(amount) !== pair.success) return;
  } else {
    // An unmarked old free die has an ambiguous purpose. Never infer ownership
    // from its number or a character name in prose.
    let expression = pair?.failure;
    if (!expression && allowSettledMajorLoss) {
      // Replay the same evidence a seat needed to roll a truncated rule.
      // A later duration die or a player's assertion cannot supply its formula.
      const marked = since.filter(e => e.type === "dice.result" && e.sender.seatId === seatId
        && e.payload.reason?.includes(`[${identity}]`));
      if (marked.length !== 1 || marked[0]?.type !== "dice.result") return;
      const actual = marked[0];
      const originalRequest = requestedSanityDie(authority, module, source, world,
        events.filter(e => e.sequence < actual.sequence), seatId);
      if (!originalRequest || originalRequest.reason !== actual.payload.reason) return;
      expression = originalRequest.expression;
    }
    if (!expression || !/^1d\d+$/u.test(expression)) return;
    const dice = since.filter((e): e is Extract<RoomEventV2, { type: "dice.result" }> => e.type === "dice.result"
      && e.sequence > percentile.sequence && e.sender.seatId === seatId && e.payload.result.kind === "standard"
      && fold(e.payload.result.expression) === expression);
    if (dice.length !== 1) return;
    lossDie = dice[0]!;
    const die = lossDie.payload.result;
    if (die.kind !== "standard" || lossDie.sender.extensions.tableAiAssignmentId !== seat.aiAssignmentId
      || !lossDie.payload.reason?.includes(`[${identity}]`) || lossDie.payload.checkRequestId || lossDie.payload.tableCheckId
      || die.count !== 1 || die.modifier !== 0 || die.sides !== Number(expression.slice(2))
      || die.rolls.length !== 1 || die.total !== die.rolls[0] || die.total < 1 || die.total > die.sides) return;
    amount = die.total;
    const after = card.derived.sanity - amount;
    // Require the Keeper to read back this real loss before saving the card.
    const confirmations = events.filter(e => e.sequence > lossDie!.sequence && e.type === "chat.message" && isKeeperV2(e.sender))
      .flatMap(e => e.type === "chat.message" ? e.payload.message.split(/[。！？!?\n]/u)
        .filter(text => directlyAddresses(text, [card.name]) && /san|理智|心智/iu.test(text)
          && /(?:请|請)[^。！？!?]{0,80}(?:改|扣|登记|登記|保存)/u.test(text)
          && !unsettled.test(fold(text))
          && new RegExp(`(?:从|從)${card.derived.sanity}(?:点|點)?(?:san|理智|心智)?(?:中)?(?:扣到|扣至|改为|改為|改成|记为|記為|登记为|登記為|保存为|保存為)${after}(?!\\d)`, "u").test(fold(text)))
        .map(() => e) : []);
    if (!confirmations.length) return;
    ruling = confirmations.at(-1)!;
  }
  if (amount === undefined || !Number.isInteger(amount) || amount <= 0 || amount >= card.derived.sanity) return;
  let majorOutcome: RoomEventV2 | undefined;
  if (amount >= 5) {
    if (!allowSettledMajorLoss || !lossDie) return;
    const anchor = lossDie.sequence;
    const specificLoss = new RegExp(`(?:损失|損失|失去)${amount}(?:点|點)?(?:san|理智|心智)`, "iu");
    majorOutcome = events.find(e => {
      if (e.sequence <= anchor || e.type !== "check.outcome.described" || !isKeeperV2(e.sender)
        || !specificLoss.test(fold(e.payload.text))) return false;
      const followup = authority.checkAuthorizations.get(e.payload.requestId);
      const applied = authority.checkOutcomes.get(e.payload.requestId);
      if (!followup?.resolvedByEventId || followup.requesterSeatId !== seatId || authority.checkRequests.get(e.payload.requestId)?.characterId !== card.id
        || !/^(?:int|智力)$/iu.test(followup.skillName) || applied?.text !== e.payload.text
        || applied.describedBySeatId !== e.sender.seatId) return false;
      return events.some(roll => roll.eventId === followup.resolvedByEventId && roll.type === "dice.result"
        && roll.sender.seatId === seatId && roll.payload.checkRequestId === followup.requestId
        && roll.sequence > anchor && roll.sequence < e.sequence);
    });
    if (!majorOutcome) return;
  }
  // A known amount below five can still cross the daily one-fifth boundary.
  // Bound every same-day completed SAN conservatively; missing prior amounts
  // and unknown failure formulas prevent automatic registration.
  const daySequence = events.filter(e => e.type === "table.action" && e.payload.action.kind === "activity.day.set").at(-1)?.sequence ?? 0;
  const cards = events.flatMap(e => e.type === "character.updated" && e.payload.character.id === card.id ? [{ sequence: e.sequence, card: e.payload.character }]
    : e.type === "table.seat.character.assigned" && e.payload.character?.id === card.id ? [{ sequence: e.sequence, card: e.payload.character }] : []);
  const dayCard = cards.filter(e => e.sequence <= daySequence).at(-1) ?? cards[0];
  if (!dayCard) return;
  let upperBound = 0;
  for (const r of world.checkRequests.values()) {
    if (r.characterId !== card.id || !san.test(r.skillName) || (r.requestedSequence ?? Infinity) <= daySequence) continue;
    const a = world.checkAuthorizations.get(r.requestId);
    if (!a?.resolvedByEventId) continue;
    const priorPair = sanityLossEvidence(module, source, a.note, a.failureConsequence);
    const fixed = fixedLoss(world.checkOutcomes.get(r.requestId)?.text ?? "");
    const value = r.requestId === id ? amount : a.resolvedSuccess ? fixed
      : priorPair && /^1d\d+$/u.test(priorPair.failure) ? Number(priorPair.failure.slice(2)) : fixed;
    if (value === undefined) return;
    upperBound += value;
  }
  if (upperBound >= Math.floor(dayCard.card.derived.sanity / 5)) return;
  const otherNames = [...world.latestCharacters.values()].filter(c => c.id !== card.id).map(c => c.name);
  if (events.some(e => e.sequence > ruling.sequence && isKeeperV2(e.sender) && e.type === "chat.message"
    && e.payload.message.split(/[。！？!?\n]/u).some(text => /取消|撤回|作废|作廢|暂不扣|暫不扣|不再扣/u.test(text)
      && /san|理智|心智/iu.test(text) && (directlyAddresses(text, [card.name]) || !otherNames.some(name => text.includes(name)))))) return;
  const before = card.derived.sanity, after = before - amount;
  const basisEventIds = [latest.eventId, grant.eventId, percentile.eventId, outcome.eventId,
    ...(lossDie ? [lossDie.eventId] : []), ...(majorOutcome ? [majorOutcome.eventId] : []), ruling.eventId];
  const updated = appendSettlementSanChange(card, authority, {
    opId: percentile.eventId, kind: "san_delta", beforeValue: before, delta: -amount, maxCap: 99,
  });
  return { identity, basisEventIds: [...new Set(basisEventIds)], before, after, amount,
    proposal: { type: "character.updated", audience: { kind: "room" }, payload: {
      expectedCharacterRevision: authority.characterRevisions.get(card.id) ?? 0,
      expectedSeatEpoch: authority.seatEpochs.get(seat.tableSeatId) ?? 0,
      character: { ...updated, derived: { ...updated.derived, sanity: after }, updatedAt: new Date().toISOString(),
        extensions: { ...updated.extensions, cocRoomSanitySettlements: [...receipts, { identity, amount, before, after, basisEventIds: [...new Set(basisEventIds)] }] } },
    } } };
}
