import {
  extractModuleV2Blueprint, readChargenExtension, writeChargenExtension,
  type Coc7Character, type ModulePackageV1, type RoomCommandV2, type RoomEventProposalV2, type RoomEventV2,
  type RoomWorldStateV2, type SettlementCausalOpV1, type SettlementRecordV1,
} from "@coc-room/protocol";
import { findCthulhuMythos } from "../lib/character-derivation";
import { replaySettlementOps } from "../lib/rules/session-growth-settlement";

export interface RewardRule { id: string; start: number; end: number; text: string; clause: string; outcomeContext: string; requiresOutcomeEvidence: boolean }
export interface OutcomeEvidence { sourceQuote: string; factEventId: string; factQuote: string }
export interface RewardReceipt { ruleId: string; roomId: string; characterId: string; rollEventId: string; before: number; after: number; amount: number }
export interface ManualRewardNotice { ruleId: string; roomId: string; characterId: string; expression: string; status: "notified" }
export type KeeperDicePayload = Extract<RoomCommandV2, { type: "dice.roll" }>["payload"];
export interface KeeperRewardWrite { ruleId: string; characterId: string; rollCommandId: string; expression: string }
const ledgerKey = "cocRoom.keeperSanityRewards.v1";
const manualNoticeKey = "cocRoom.keeperManualRewardNotice.v1";
const rewardWord = /獎勵(?!骰)|奖励(?!骰)|reward|(?:SAN|理智|心智).{0,30}(?:恢復|恢复|回復|回复|增加|獲得|获得|recover|gain)|(?:恢復|恢复|回復|回复|recover|gain).{0,30}(?:SAN|理智|心智)/iu;
const conditionalLanguage = /如果|若|只要|只有|(?:當|当)[^。\n]{0,100}(?:時|时)|由[於于]|因[為为]|因此|因而|\b(?:if|when|because|after|provided|unless|due to|as a result)\b/iu;
function opaqueId(value: string): string {
  let first = 2166136261; let second = 5381;
  for (const char of value) { first = Math.imul(first ^ char.charCodeAt(0), 16777619); second = Math.imul(second, 33) ^ char.charCodeAt(0); }
  return `${(first >>> 0).toString(16)}${(second >>> 0).toString(16)}`;
}

type SettlementWorld = Pick<RoomWorldStateV2, "roomId" | "sessionId">;

export function sessionSettlementId(sessionId: string): string {
  return `settlement-${opaqueId(sessionId)}`;
}

export function settlementSanityCap(character: Coc7Character): number {
  return Math.max(0, Math.min(character.derived.maxSanity, 99 - findCthulhuMythos(character.skills)));
}

function settlementForSession(character: Coc7Character, world: SettlementWorld) {
  const sessionId = world.sessionId ?? world.roomId;
  if (!sessionId) return undefined;
  const history = readChargenExtension(character)?.settlementHistory ?? [];
  return history.find(record => record.id === sessionSettlementId(sessionId))
    ?? [...history].reverse().find(record => record.sessionId === sessionId);
}

function keeperRewardOperationId(ruleId: string): string {
  return `keeper-san-${opaqueId(ruleId)}`;
}

function activeSanRewards(record?: SettlementRecordV1) {
  return record?.operations.filter(operation => operation.kind === "san_reward" && !operation.reverted) ?? [];
}

export function endOfSessionSanAlreadyAwarded(character: Coc7Character, world: SettlementWorld): boolean {
  if (activeSanRewards(settlementForSession(character, world)).length > 0) return true;
  // Older receipts belong to the room. Modern receipts also have a session in the causal history.
  const linked = new Set(readChargenExtension(character)?.settlementHistory?.flatMap(record =>
    activeSanRewards(record).map(operation => operation.opId)));
  return keeperRewardReceipts(character).some(receipt => receipt.roomId === world.roomId
    && !linked.has(keeperRewardOperationId(receipt.ruleId)));
}

export function moduleEndingSanRewardFormula(module: ModulePackageV1 | undefined, endingTitle: string | undefined): string | undefined {
  if (!module || !endingTitle) return undefined;
  const endings = extractModuleV2Blueprint(module)?.endings.filter(ending => ending.title.trim() === endingTitle.trim());
  return endings?.length === 1 ? endings[0]?.sanRewardFormula?.trim() || undefined : undefined;
}

/** Keep SAN changes made by the AI/KP in the same ordered replay as skill mastery. */
export function appendSettlementSanChange(
  character: Coc7Character,
  world: SettlementWorld,
  operation: SettlementCausalOpV1,
  createIfMissing = false,
): Coc7Character {
  const extension = readChargenExtension(character);
  const sessionId = world.sessionId ?? world.roomId;
  const existing = settlementForSession(character, world);
  if (!extension || !sessionId || (!existing && !createIfMissing)) return character;
  const record: SettlementRecordV1 = existing ?? {
    id: sessionSettlementId(sessionId), sessionId, settledAt: new Date().toISOString(),
    baseline: { sanity: character.derived.sanity, skills: Object.fromEntries(character.skills.map(skill => [skill.id, skill.value])) },
    operations: [],
  };
  if (record.operations.some(item => item.opId === operation.opId)) return character;
  const operations = [...record.operations];
  const last = replaySettlementOps(record.baseline, operations);
  if (last.sanity !== character.derived.sanity) {
    operations.push({ opId: crypto.randomUUID(), kind: "san_set", setValue: character.derived.sanity, maxCap: 99 });
  }
  operations.push(operation);
  const sanity = replaySettlementOps(record.baseline, operations).sanity;
  return writeChargenExtension({ ...character, derived: { ...character.derived, sanity } }, previous => ({
    ...previous,
    settlementHistory: existing
      ? previous.settlementHistory?.map(item => item.id === existing.id ? { ...record, operations } : item)
      : [...(previous.settlementHistory ?? []), { ...record, operations }],
  }));
}

/** Candidate source windows, never an eligibility verdict. Exact saved-source offsets.
 * Paragraph boundaries preserve conditional clauses instead of treating a dice
 * expression or a lexical hit as a complete reward rule. */
export function keeperRewardRules(module: ModulePackageV1, source = ""): RewardRule[] {
  const ranges = new Map<string, { start: number; end: number; clause: string; outcomeContext: string; requiresOutcomeEvidence: boolean }>();
  const paragraphs = [...source.matchAll(/\r?\n[\t ]*\r?\n/gu)];
  const pageMarkers = [...source.matchAll(/\[PDF physical page \d+\]/gu)];
  for (const match of source.matchAll(new RegExp(rewardWord.source, "giu"))) {
    const at = match.index!;
    const previousParagraph = paragraphs.filter(boundary => boundary.index! + boundary[0].length <= at).at(-1);
    const nextParagraph = paragraphs.find(boundary => boundary.index! >= at + match[0].length);
    const prefix = source.slice(0, at);
    const clauseStart = Math.max(Math.max(...["。", "；", ";", ".", "!", "?", "！", "？"].map(mark => prefix.lastIndexOf(mark))) + 1,
      previousParagraph ? previousParagraph.index! + previousParagraph[0].length : 0);
    const suffix = source.slice(at + match[0].length);
    const boundary = suffix.search(/[。；;.!?！？]/u);
    const clauseEnd = Math.min(boundary < 0 ? source.length : at + match[0].length + boundary + 1, nextParagraph?.index ?? source.length);
    const clause = source.slice(clauseStart, clauseEnd);
    if (!/(?:SAN|理智|心智)/iu.test(clause) || /獎勵(?:投)?骰|奖励(?:投)?骰|bonus\s+(?:dice|die|roll)/iu.test(clause)) continue;
    const start = Math.max(0, at - 800, previousParagraph ? previousParagraph.index! + previousParagraph[0].length : 0);
    const end = Math.min(source.length, at + match[0].length + 800, nextParagraph?.index ?? source.length);
    // Distinct reward clauses in one paragraph remain separately settleable;
    // repeated keywords within a clause do not award that clause twice.
    const previousIndex = previousParagraph ? paragraphs.indexOf(previousParagraph) : -1;
    const precedingBoundary = previousIndex > 0 ? paragraphs[previousIndex - 1] : undefined;
    const priorParagraphStart = previousParagraph ? precedingBoundary ? precedingBoundary.index! + precedingBoundary[0].length : 0 : start;
    const contextStart = Math.max(0, at - 800, Math.min(start, priorParagraphStart));
    const pageStart = pageMarkers.filter(marker => marker.index! < at).at(-1)?.index;
    // Award paragraphs often summarize a resolution explained earlier on the
    // page. Keep operational alternatives with that summary instead of forcing
    // a decision from a closing sentence in isolation. For plain text, retain
    // bounded preceding source rather than guessing a module-specific heading.
    const outcomeStart = Math.max(0, at - 4_000, pageStart ?? at - 2_400);
    ranges.set(`${clauseStart}:${clauseEnd}`, { start: contextStart, end, clause,
      outcomeContext: source.slice(outcomeStart, clauseStart), requiresOutcomeEvidence: conditionalLanguage.test(source.slice(contextStart, at)) });
  }
  return [...ranges].map(([key, { start, end, clause, outcomeContext, requiresOutcomeEvidence }]) => ({ id: `reward:${opaqueId(`${module.moduleId}@${module.revision}:${key}`)}`, start, end,
    text: source.slice(start, end), clause, outcomeContext, requiresOutcomeEvidence }));
}
export function keeperRewardReceipts(character: Coc7Character): RewardReceipt[] {
  const value = character.extensions[ledgerKey];
  return Array.isArray(value) ? value.filter((item): item is RewardReceipt => !!item && typeof item === "object"
    && typeof item.ruleId === "string" && typeof item.roomId === "string" && item.characterId === character.id
    && typeof item.rollEventId === "string" && Number.isInteger(item.before) && Number.isInteger(item.after) && Number.isInteger(item.amount)) : [];
}
/** A Keeper-owned private notice is authority for having notified a person,
 * never for having rolled, paid, or changed their card. Public chat claims are
 * deliberately excluded. The stable artifact makes reconnect/retry idempotent. */
export function keeperManualRewardNotices(world: RoomWorldStateV2): ManualRewardNotice[] {
  return [...world.artifacts.values()].flatMap(artifact => {
    const value = artifact.extensions[manualNoticeKey] as Partial<ManualRewardNotice> | undefined;
    if (artifact.audience.kind !== "host" || !artifact.locked || !value || value.roomId !== world.roomId
      || typeof value.ruleId !== "string" || typeof value.characterId !== "string" || typeof value.expression !== "string" || value.status !== "notified") return [];
    return [value as ManualRewardNotice];
  });
}
export function manualRewardNoticeProposal(rule: RewardRule, character: Coc7Character, world: RoomWorldStateV2, expression: string): RoomEventProposalV2 {
  const notice: ManualRewardNotice = { ruleId: rule.id, roomId: world.roomId!, characterId: character.id, expression, status: "notified" };
  return { type: "artifact.upserted", audience: { kind: "host" }, payload: { artifact: { schemaVersion: 2,
    artifactId: `manual-reward-${opaqueId(JSON.stringify([world.roomId, rule.id, character.id]))}`, revision: 1,
    kind: "note", title: "手动奖励领取提醒（KP）", description: "这里只记录已向本人提示；不是奖励骰、角色卡变更或领取回执。",
    body: JSON.stringify({ ...notice, clause: rule.clause }), attachments: [], audience: { kind: "host" }, locked: true, archived: false,
    extensions: { [manualNoticeKey]: notice } } } };
}
export function rewardRollReason(rule: RewardRule, characterId: string): string {
  // Public dice reasons must not expose private source IDs/offsets.
  return `SAN奖励:${characterId}:${opaqueId(rule.id)}`;
}
export function validateRewardEvidence(rule: RewardRule | undefined, quote: string, basisEventIds: string[], world: RoomWorldStateV2): asserts rule is RewardRule {
  if (!rule || !quote.trim() || !rule.text.includes(quote)) throw new Error("奖励裁定必须引用本修订奖励候选中的准确原句");
  if (!basisEventIds.length || basisEventIds.some(id => !world.tableStory.facts.has(id))) throw new Error("奖励资格必须引用本桌已经记录的事实，意图或臆测不算完成条件");
}
export function validateRewardOutcome(rule: RewardRule, evidence: OutcomeEvidence | undefined, world: RoomWorldStateV2): void {
  if (!evidence) {
    if (rule.requiresOutcomeEvidence) throw new Error("这项奖励邻接结果前提：须用 outcomeEvidence 分别引用前提原句与本桌已达成该结果的事实原句；只引用奖励尾句或结束/生还不足。无法确认时不要发奖，可在结局保留unknown供真人KP核查");
    return;
  }
  validateRewardConditionQuote(rule, evidence.sourceQuote);
  const fact = world.tableStory.facts.get(evidence.factEventId);
  if (!fact || !fact.includes(evidence.factQuote)) throw new Error("outcomeEvidence须引用本桌已记录的事实原句，不能补写未达成的结果");
}
export function validateRewardConditionQuote(rule: RewardRule, quote: string | undefined): void {
  if (!quote || !(rule.outcomeContext.includes(quote) || rule.clause.includes(quote) && conditionalLanguage.test(quote))) {
    throw new Error("须引用完整结果上下文中的真实条件或结果分支，不能只截取奖励句或自行增加条件；对照 outcomeContext 中所有适用分支，已有足够分支成立时不得另加更严格门槛");
  }
}
export function rewardCardProposal(write: KeeperRewardWrite, world: RoomWorldStateV2, events: readonly RoomEventV2[]): RoomEventProposalV2 {
  const character = world.latestCharacters.get(write.characterId);
  if (!character) throw new Error("奖励角色已不在房间");
  if (keeperRewardReceipts(character).some(receipt => receipt.roomId === world.roomId && receipt.ruleId === write.ruleId)) throw new Error("该角色的这项奖励已经写卡，不能重复发放");
  if (activeSanRewards(settlementForSession(character, world)).some(operation => !operation.opId.startsWith("keeper-san-"))) {
    throw new Error("该角色的本局理智奖励已通过结团清算发放");
  }
  const roll = events.find(event => event.type === "dice.result" && event.causedByCommandId === write.rollCommandId);
  if (!roll || roll.type !== "dice.result" || roll.payload.result.kind !== "standard" || roll.payload.result.expression.toLowerCase() !== write.expression.toLowerCase()) throw new Error("奖励必须等待本次房间真实骰子，不能采用模型给出的点数");
  const amount = roll.payload.result.total;
  if (amount < 0) throw new Error("理智奖励必须为非负数");
  const before = character.derived.sanity;
  const maxCap = settlementSanityCap(character);
  const updated = appendSettlementSanChange(character, world, {
    opId: keeperRewardOperationId(write.ruleId), kind: "san_reward", beforeValue: before, delta: amount, maxCap,
  }, true);
  const after = Math.min(maxCap, before + amount);
  const receipt: RewardReceipt = { ruleId: write.ruleId, roomId: world.roomId!, characterId: character.id, rollEventId: roll.eventId, before, after, amount };
  const seat = [...world.tableSeats.values()].find(item => item.characterId === character.id);
  return { type: "character.updated", audience: { kind: "room" }, payload: {
    expectedCharacterRevision: world.characterRevisions.get(character.id) ?? 0,
    ...(seat ? { expectedSeatEpoch: world.seatEpochs.get(seat.tableSeatId) ?? 0 } : {}),
    character: { ...updated, derived: { ...updated.derived, sanity: after }, updatedAt: new Date().toISOString(),
      extensions: { ...updated.extensions, [ledgerKey]: [...keeperRewardReceipts(character), receipt] } },
  } };
}
