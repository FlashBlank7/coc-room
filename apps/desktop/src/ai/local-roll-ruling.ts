import { DEFAULT_TABLE_LOCATION, isKeeperV2, resolveCheck, type ModulePackageV1, type RoomEventV2, type RoomWorldStateV2, type SeatV2 } from "@coc-room/protocol";
import type { SoloKeeperTrigger, SoloKeeperTurnOutput } from "./solo-keeper-contract";

type Formula = { expression: string; maximum: number; constant?: number };
type Rule = { success: Formula; failure: Formula; quote: string; start: number; end: number };
export type LocalRollRuling = { kind: "local"; output: SoloKeeperTurnOutput; diceEventId: string; sourceStart: number; sourceEnd: number }
  | { kind: "model"; reason: string };
export interface LocalRollRulingInput {
  trigger: SoloKeeperTrigger; world: RoomWorldStateV2; events: readonly RoomEventV2[];
  module: ModulePackageV1; sourceText?: string; keeper: SeatV2;
}
const sanity = /^(?:san|sanity|理智|心智)$/iu;
// These are mechanic categories, never scenario entities or a particular plot.
const complex = /疯狂|瘋狂|临时性|臨時性|不定性|永久性|晕眩|暈眩|眩晕|昏迷|对抗|對抗|战斗|戰鬥|攻击|攻擊|伤害|傷害|每[回轮輪]|复苏|復甦|复活|復活|离开|離開|离场|離場|撤退|撤离|撤離|逃跑|逃离|逃離|跨出|走[出进進]|出[门門]|下[楼樓]|追击|追擊|(?:临时|臨時|永久).{0,3}(?:效果|状态|狀態)|\b(?:combat|opposed|insanity|flee|leave|reviv\w*)\b/iu;
const formulaToken = "(?:\\d{1,2}|1[dD]\\d{1,2})";
const pair = new RegExp(`^(?:SAN|理智|心智)(?:检定|檢定)(?:[:：])?(?:成功(?:时|時)?(?:损失|損失|失去)?(${formulaToken})(?:点|點)?(?:SAN|理智|心智)?[,，;；](?:失败|失敗)(?:时|時)?(?:损失|損失|失去)?(${formulaToken})(?:点|點)?(?:SAN|理智|心智)?|[（(]?(${formulaToken})[/／](${formulaToken})(?:(?:点|點)?(?:SAN|理智|心智))?(?:损失|損失)?[）)]?)$`, "iu");
function parseFormula(value: string): Formula | undefined {
  const expression = value.toLowerCase();
  if (/^\d{1,2}$/u.test(expression)) return { expression, maximum: Number(expression), constant: Number(expression) };
  const dice = /^1d([2-9]|[1-9]\d)$/u.exec(expression);
  return dice ? { expression, maximum: Number(dice[1]) } : undefined;
}
function exactRule(source: string, authorizedNote: string): Rule | undefined {
  const candidates: Rule[] = [];
  // Only a complete standalone mechanical line is recognized. No extraction
  // from a player's reason, guessed scene, adjacent number, or module title.
  for (const match of source.matchAll(/[^\r\n]+/gu)) {
    const quote = match[0].trim();
    const normalized = quote.normalize("NFKC").replace(/\s/gu, "").replace(/[。.!！]$/u, "");
    const parsed = pair.exec(normalized);
    if (!parsed || !authorizedNote.includes(quote)) continue;
    // The authorization may contain a neutral wrapper, never a second goal,
    // discovery, pending narrative, or extra consequence that we would drop.
    const remainder = authorizedNote.replace(quote, "").replace(/本次|依据|依據|按照|原文|规则|規則|执行|執行|进行|進行|按|「|」|『|』|“|”|[。.!！\s]/gu, "");
    if (remainder) continue;
    const start = match.index! + match[0].indexOf(quote), end = start + quote.length;
    // A nearby explicit compound/conditional mechanic defeats the pure rule.
    if (complex.test(source.slice(Math.max(0, start - 200), Math.min(source.length, end + 200)))) continue;
    const adjacent = source.slice(Math.max(0, start - 200), start) + source.slice(end, Math.min(source.length, end + 200));
    if (/成功|失败|失敗|额外|額外|随后|隨後|此外|同时|同時|然后|然後|仍[须須]|还[须須]|還須|必[须須]|需要|接[着著]|否[则則]/u.test(adjacent)) continue;
    const success = parseFormula(parsed[1] ?? parsed[3]!), failure = parseFormula(parsed[2] ?? parsed[4]!);
    if (success && failure) candidates.push({ success, failure, quote, start, end });
  }
  // Duplicate identical printings are harmless; conflicting applicable lines
  // require a Keeper, even when their current branch happens to be equal.
  const unique = new Map(candidates.map(rule => [`${rule.success.expression}/${rule.failure.expression}`, rule]));
  return unique.size === 1 ? [...unique.values()][0] : undefined;
}
function publicText(event: RoomEventV2): string {
  if (event.audience.kind !== "room") return "";
  if (event.type === "chat.message") return event.payload.message;
  if (event.type === "table.action" && event.payload.action.kind === "story.incident") return event.payload.action.text;
  return "";
}
/** Deliberately narrow, opt-in mechanical SAN handling. Missing proof always
 * routes to the normal Keeper. It never rolls a loss die or writes a card. */
export function localRollRuling(input: LocalRollRulingInput): LocalRollRuling {
  const model = (reason: string): LocalRollRuling => ({ kind: "model", reason });
  const { trigger, world, events, module, keeper, sourceText } = input;
  if (!world.sharedTable || !isKeeperV2(keeper) || world.activeModule?.moduleId !== module.moduleId || world.activeModule.revision !== module.revision) return model("room-or-module-identity");
  if (trigger.kind !== "event" || !trigger.eventId || trigger.id !== trigger.eventId) return model("not-a-new-event-trigger");
  const event = events.find(item => item.eventId === trigger.eventId);
  if (!event || event.type !== "dice.result") return model("trigger-is-not-dice");
  if (events.at(-1)?.eventId !== event.eventId || world.lastSequence !== event.sequence) return model("newer-room-activity");
  if (!sourceText || events[0]?.sequence !== 1 || events.some((item, index) => item.sequence !== index + 1 || item.roomId !== world.roomId)) return model("incomplete-authoritative-history");
  const requestId = event.payload.checkRequestId, result = event.payload.result;
  if (!requestId || event.payload.tableCheckId || event.audience.kind !== "room" || result.kind !== "percentile" || !result.check) return model("not-an-authorized-percentile-check");
  const request = world.checkRequests.get(requestId), auth = world.checkAuthorizations.get(requestId);
  if (!request || !auth || request.audience.kind !== "room" || !sanity.test(auth.skillName) || !sanity.test(request.skillName)
    || request.pushOfRequestId || auth.failureConsequence?.trim() || auth.requiredDifficulty !== "regular" || auth.bonusDice || auth.penaltyDice) return model("not-a-simple-san-check");
  if (world.checkOutcomes.has(requestId) || world.checkClosures.has(requestId)) return model("already-adjudicated");
  if (auth.resolvedByEventId !== event.eventId || auth.requesterSeatId !== event.sender.seatId || request.requesterSeatId !== event.sender.seatId) return model("roll-identity-mismatch");
  const character = world.latestCharacters.get(request.characterId);
  const seat = [...world.tableSeats.values()].find(item => item.characterId === request.characterId && item.occupantSeatId === event.sender.seatId && item.gameRole === "investigator");
  if (!character || !seat || character.ownerPeerId !== event.sender.seatId || character.name !== request.characterName || auth.target !== character.derived.sanity) return model("character-or-current-target-mismatch");
  if (event.sender.gameRole !== "investigator" || seat.occupantKind === "ai" && event.sender.extensions.tableAiAssignmentId !== seat.aiAssignmentId) return model("seat-assignment-mismatch");
  const expected = resolveCheck(result.total, auth.target, { requiredDifficulty: auth.requiredDifficulty });
  if (result.check.target !== auth.target || result.check.requiredDifficulty !== auth.requiredDifficulty || result.check.outcome !== expected.outcome
    || result.check.success !== expected.success || auth.resolvedSuccess !== expected.success || result.bonusDice !== auth.bonusDice || result.penaltyDice !== auth.penaltyDice) return model("roll-authorization-mismatch");
  if (["critical", "fumble"].includes(expected.outcome)) return model("exceptional-roll");
  const authorization = events.find(item => item.type === "check.authorized" && item.payload.requestId === requestId);
  if (!authorization || authorization.type !== "check.authorized" || !isKeeperV2(authorization.sender) || authorization.audience.kind !== "room"
    || authorization.payload.target !== auth.target || authorization.payload.note !== auth.note
    || authorization.sequence >= event.sequence || events.some(item => item.sequence > authorization.sequence && item.eventId !== event.eventId)) return model("activity-after-authorization");
  if (complex.test(auth.note) || events.filter(item => publicText(item)).slice(-8).some(item => complex.test(publicText(item)))) return model("complex-current-context");
  if ([...world.tableSeats.values()].some(item => item.gameRole === "investigator" && item.characterId
    && Object.values(world.latestCharacters.get(item.characterId)?.status ?? {}).some(Boolean))) return model("active-character-condition");
  if ([...world.tableChecks.checks.values()].some(item => !["complete", "cancelled"].includes(item.phase))
    || Object.values(world.tableActivities.investigations).some(item => item && (item.status === "active" || item.status === "preparing"))) return model("active-compound-check-or-activity");
  if ([...world.checkRequests.values()].some(item => item.requestId !== requestId && !world.checkClosures.has(item.requestId) && !world.checkOutcomes.has(item.requestId))) return model("other-pending-check");
  const rule = exactRule(sourceText, authorization.payload.note);
  if (!rule) return model("no-unique-exact-authorized-source-rule");
  const loss = expected.success ? rule.success : rule.failure;
  // Never shortcut temporary/permanent/indefinite insanity. In the absence of
  // a complete day-loss ledger, count all earlier exact SAN branches together
  // conservatively, using maximum possible actual-die losses.
  const initial = events.flatMap(item => item.type === "character.updated" ? [item.payload.character]
    : item.type === "table.seat.character.assigned" ? [item.payload.character] : []).find(item => item?.id === character.id);
  if (!initial) return model("unknown-initial-san");
  let previousSanity = initial.derived.sanity, documentedLoss = 0;
  for (const item of events) {
    const card = item.type === "character.updated" || item.type === "table.seat.character.assigned" ? item.payload.character : undefined;
    if (card?.id === character.id) {
      documentedLoss += Math.max(0, previousSanity - card.derived.sanity);
      previousSanity = card.derived.sanity;
    }
  }
  // Count actual card drops too. Double-counting an earlier check's bound is
  // conservative; ignoring a manual loss could miss the daily fifth threshold.
  let possibleLoss = loss.maximum + documentedLoss;
  for (const earlier of world.checkRequests.values()) {
    if (earlier.requestId === requestId || earlier.characterId !== character.id || !sanity.test(earlier.skillName) || world.checkClosures.has(earlier.requestId)) continue;
    const previous = world.checkAuthorizations.get(earlier.requestId);
    const previousRule = previous ? exactRule(sourceText, previous.note) : undefined;
    if (!previous || previous.resolvedSuccess === undefined || !previousRule) return model("unproven-previous-san-consequence");
    possibleLoss += (previous.resolvedSuccess ? previousRule.success : previousRule.failure).maximum;
  }
  if (loss.maximum >= 5 || character.derived.sanity - loss.maximum <= 0 || possibleLoss >= Math.floor(initial.derived.sanity / 5)) return model("possible-insanity-consequence");
  const location = world.tableStory.viewpoint.locationsBySeat.get(event.sender.seatId) ?? DEFAULT_TABLE_LOCATION;
  const prefix = `${character.name}：本次 SAN 检定实际投出 ${result.total}，目标值 ${auth.target}，${expected.success ? "成功" : "失败"}。`;
  const todo = loss.constant === 0 ? "这一分支不损失理智，不修改角色卡。"
    : loss.constant !== undefined ? `按已公开授权的规则，应损失 ${loss.constant} 点理智。请你本人把角色卡 SAN 从 ${character.derived.sanity} 登记为 ${character.derived.sanity - loss.constant}；这仍是待办，尚未写卡。`
      : `按已公开授权的规则，请你本人用房间真实骰掷 ${loss.expression}，再按实际损失更新当前 SAN ${character.derived.sanity}；尚未掷此损失骰或写卡，不代表已经完成。`;
  return { kind: "local", diceEventId: event.eventId, sourceStart: rule.start, sourceEnd: rule.end,
    output: { narration: "", operations: [{ kind: "checkOutcome", requestId, perceivedAt: location, text: prefix + todo }] } };
}
