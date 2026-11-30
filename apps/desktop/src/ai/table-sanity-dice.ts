import { isKeeperV2, resolveCheck, type ModulePackageV1, type RoomEventV2, type RoomWorldStateV2 } from "@coc-room/protocol";
import { directlyAddresses, witnessedEvents } from "./table-handoff";

const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
const san = /^(?:san|sanity|理智|心智)$/iu;
const token = "(?:1d(?:[1-9]\\d|[2-9])|[0-9]{1,2})(?![\\dd])";
const sourcePair = new RegExp(`(?:san(?:ity)?|理智|心智)(?:检定|檢定)?[（(]?(?:损失|損失)?(${token})/(${token})|[（(](${token})/(${token})(?:san|理智|心智)(?:损失|損失)?[）)]`, "giu");
type Evidence = { success: string; failure: string; sourceQuote: string; sourceStart: number; sourceEnd: number };

/** Source selection is mechanical, not a guess about an encounter. Both the
 * parsed module and one exact source formula pair must agree with the Keeper's
 * explicit authorization. A generic "corpse" mention cannot pick a branch. */
export function sanityLossEvidence(module: ModulePackageV1, source: string, note: string, failureConsequence = ""): Evidence | undefined {
  const successes = [...fold(note).matchAll(new RegExp(`成功[^，。；;]{0,10}?(?:损失|損失|下降|失去)(${token})`, "giu"))].map(m => m[1]!);
  const failures = [...fold(note).matchAll(new RegExp(`(?:失败|失敗)[^，。；;]{0,10}?(?:损失|損失|另掷|另擲|掷|擲|扣除)(${token})`, "giu"))].map(m => m[1]!);
  if (failureConsequence) failures.push(...[...fold(failureConsequence).matchAll(new RegExp(`(?:损失|損失|另掷|另擲|掷|擲|扣除)(${token})`, "giu"))].map(m => m[1]!));
  if (new Set(successes).size !== 1 || new Set(failures).size !== 1) return;
  const success = successes[0]!, failure = failures[0]!;
  const matching = module.suggestedChecks.filter(c => san.test(c.skill) && c.difficulty === "regular"
    && new RegExp(`(?:损失|損失|下降|失去)${success}(?![\\dd])`, "iu").test(fold(c.onSuccess))
    && new RegExp(`(?:损失|損失|下降|失去)${failure}(?![\\dd])`, "iu").test(fold(c.onFailure)));
  if (matching.length !== 1) return;
  let normalized = "";
  const positions: number[] = [];
  for (let i = 0; i < source.length; i++) for (const char of source[i]!.normalize("NFKC").toLowerCase()) {
    if (!/\s/u.test(char)) { normalized += char; positions.push(i); }
  }
  const candidates = [...normalized.matchAll(sourcePair)].filter(m => (m[1] ?? m[3]) === success && (m[2] ?? m[4]) === failure);
  if (candidates.length !== 1) return;
  const match = candidates[0]!, sourceStart = positions[match.index!]!, sourceEnd = positions[match.index! + match[0].length - 1]! + 1;
  return { success, failure, sourceStart, sourceEnd, sourceQuote: source.slice(sourceStart, sourceEnd) };
}

const formulas = (text: string) => [...fold(text).matchAll(/\d+d\d+(?:[+-]\d+)?/gu)].map(m => m[0]);
const cancelled = /取消|撤回|作废|作廢|不必|不用|不要|不需|别掷|別擲|先别|先別|暂不|暫不/u;
const future = /如果|假如|若|等到|之后|之後|再说|再說|失败再|失敗再|失败后|失敗後/u;
const mechanic = /san|sanity|理智|心智/iu;
const asks = /(?:请|請|须|須|必须|必須|各自|分别|分別|现在补|現在補)[^。！？!?\n]{0,80}(?:掷|擲|投骰)/u;
const lossText = (text: string) => fold(text).replace(/(?:不必|不用|无需|無需)重[掷擲](?:san|理智|心智)(?:检定|檢定)/gu, "");
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// These words bind a correction to the latest completed SAN, rather than a
// generic request to roll a die or a forecast about another encounter.
const clarifiesFailedCheck = /(?:刚才|剛才|这次|這次)[^。！？!?\n]{0,60}(?:理智|心智|san)(?:检定|檢定)[^。！？!?\n]{0,12}(?:失败|失敗)|沿用(?:刚才|剛才|这次|這次)[^。！？!?\n]{0,12}(?:失败|失敗)[^。！？!?\n]{0,12}(?:理智|心智|san)(?:检定|檢定)/iu;

/** Opt-in seat action only. Receives an actual seat projection; the authority
 * supplies source identity, never hidden narrative or a fabricated roll. Does
 * not write SAN, adjudicate insanity, or act for a human or another AI. */
export function requestedSanityDie(authority: RoomWorldStateV2, module: ModulePackageV1, source: string,
  world: RoomWorldStateV2, projected: readonly RoomEventV2[], seatId: string) {
  if (!authority.sharedTable || authority.roomId !== world.roomId || authority.lastSequence !== world.lastSequence
    || authority.activeModule?.moduleId !== module.moduleId || authority.activeModule.revision !== module.revision) return;
  const seat = [...world.tableSeats.values()].find(s => s.occupantSeatId === seatId);
  const character = seat?.characterId && world.latestCharacters.get(seat.characterId);
  if (!character || seat?.occupantKind !== "ai" || seat.gameRole !== "investigator" || character.ownerPeerId !== seatId) return;
  const events = witnessedEvents(world, projected, seatId);
  const requests = [...world.checkRequests.values()].filter(r => r.characterId === character.id && san.test(r.skillName));
  // Bind to the latest actual SAN request for this character. A later revival
  // check cannot reuse an older first-sight loss or an earlier Keeper request.
  const requestEvents = events.filter(e => e.type === "check.requested" && requests.some(r => r.requestId === e.payload.requestId));
  const latest = requestEvents.at(-1);
  if (!latest || latest.type !== "check.requested") return;
  const request = world.checkRequests.get(latest.payload.requestId)!, id = request.requestId;
  const auth = world.checkAuthorizations.get(id), trusted = authority.checkAuthorizations.get(id);
  if (!auth || !trusted || auth.requesterSeatId !== seatId || request.requesterSeatId !== seatId || request.pushOfRequestId
    || world.checkClosures.has(id) || !san.test(auth.skillName) || auth.target !== character.derived.sanity
    || auth.note !== trusted.note || auth.failureConsequence !== trusted.failureConsequence || auth.resolvedByEventId !== trusted.resolvedByEventId
    || auth.requiredDifficulty !== "regular" || auth.bonusDice || auth.penaltyDice) return;
  const grant = events.find(e => e.type === "check.authorized" && e.payload.requestId === id);
  const roll = events.find(e => e.type === "dice.result" && e.eventId === auth.resolvedByEventId);
  if (!grant || grant.type !== "check.authorized" || !isKeeperV2(grant.sender) || grant.payload.note !== auth.note
    || grant.payload.failureConsequence !== auth.failureConsequence || grant.payload.target !== auth.target
    || !roll || roll.type !== "dice.result" || roll.payload.checkRequestId !== id || roll.payload.tableCheckId
    || roll.sequence <= grant.sequence || grant.sequence <= latest.sequence || roll.sender.seatId !== seatId
    || roll.sender.gameRole !== "investigator" || roll.sender.extensions.tableAiAssignmentId !== seat.aiAssignmentId) return;
  const result = roll.payload.result;
  if (result.kind !== "percentile" || !result.check || result.bonusDice || result.penaltyDice) return;
  const expected = resolveCheck(result.total, auth.target, { requiredDifficulty: "regular" });
  if (expected.outcome === "fumble" || result.check.target !== auth.target || result.check.requiredDifficulty !== "regular"
    || result.check.outcome !== expected.outcome || result.check.success !== expected.success || auth.resolvedSuccess !== expected.success) return;
  const since = events.filter(e => e.sequence > roll.sequence);
  const otherNames = [...world.latestCharacters.values()].filter(c => c.id !== character.id).map(c => fold(c.name)).filter(Boolean);
  const name = fold(character.name);
  const statements = since.flatMap<{ event: RoomEventV2; text: string; context: string; bound: boolean }>(e => {
    if (!isKeeperV2(e.sender)) return [];
    if (e.type === "check.outcome.described" && e.payload.requestId === id) return [{ event: e, text: lossText(e.payload.text), context: lossText(e.payload.text), bound: true }];
    if (e.type !== "chat.message") return [];
    // A vocative governs its paragraph, including the following sentence.
    // Never carry it across paragraphs or across another character's name.
    return e.payload.message.split(/\n\s*\n/u).flatMap(paragraph => {
      const context = lossText(paragraph);
      const addressed = new RegExp(`^${escape(name)}[，,:：]`, "u").test(context)
        && !otherNames.some(other => context.includes(other));
      return paragraph.split(/[。！？!?\n]/u).flatMap(sentence => {
        if (!(addressed || fold(sentence).includes(name) && directlyAddresses(sentence, [character.name]))
          || future.test(lossText(paragraph.slice(0, paragraph.indexOf(sentence))))
          || /(?:替|代替|代为|代為|帮|幫)[^。！？!?]{0,20}(?:掷|擲|投骰)/u.test(sentence)) return [];
        return sentence.split(/[；;]/u).filter(text => mechanic.test(text) || formulas(text).length > 0)
          .map(text => ({ event: e, text: lossText(text), context, bound: false }));
      });
    });
  });
  let evidence = sanityLossEvidence(module, source, auth.note, auth.failureConsequence);
  // An originally truncated authorization can be completed by a witnessed
  // Keeper correction for this same failed check. The original success branch
  // is retained, and the complete pair still needs unique module/source proof.
  if (!evidence && !expected.success) {
    const corrections = statements.filter(s => (s.bound || clarifiesFailedCheck.test(s.context)) && asks.test(s.text)
      && !cancelled.test(s.text) && !future.test(s.text) && mechanic.test(s.text)
      && new Set(formulas(s.text)).size === 1);
    const correction = corrections.at(-1);
    if (correction) evidence = sanityLossEvidence(module, source, auth.note, `${auth.failureConsequence ?? ""}；失败损失${formulas(correction.text)[0]}`);
  }
  if (!evidence) return;
  const expression = expected.success ? evidence.success : evidence.failure;
  if (!/^1d(?:[2-9]|[1-9]\d)$/u.test(expression)) return; // Fixed losses do not need dice.
  // Even a legacy free die with a vague reason may have paid this loss. Do not
  // roll twice just because it lacks our new identity marker.
  if (since.some(e => e.type === "dice.result" && e.sender.seatId === seatId && fold(e.payload.result.expression) === expression
    || e.type === "module.switched" || e.type === "scene.focused"
    || e.type === "table.action" && ["story.ending", "activity.day.set"].includes(e.payload.action.kind))) return;
  // A cancellation anywhere after a valid ask takes precedence, including a
  // generic "cancel that roll" which omits the character's name.
  const directives = statements.filter(s => asks.test(s.text) || cancelled.test(s.text));
  const ask = directives.at(-1);
  if (!ask || cancelled.test(ask.text) || future.test(ask.text) || !mechanic.test(ask.text)
    || [...new Set(formulas(ask.text))].join(",") !== expression || !asks.test(ask.text)) return;
  if (since.some(e => e.sequence > ask.event.sequence && isKeeperV2(e.sender) && e.type === "chat.message"
    && cancelled.test(e.payload.message) && /掷|擲|投骰|损失|損失/u.test(e.payload.message))) return;
  return { expression, bonusDice: 0, penaltyDice: 0,
    reason: `${character.name}的SAN损失[${id};${roll.eventId}]（主持请求${ask.event.sequence}，仅投真实损失骰，角色卡待登记）` };
}
