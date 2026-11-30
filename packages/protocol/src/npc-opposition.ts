import { z } from "zod";
import type { RoomEventV2, SeatV2 } from "./schemas/room-v2.js";
// This schema is imported by room-v2 via table-story: keep runtime imports out
// of that cycle. The predicate is identical to the room schema's role rule.
const isKeeperV2 = (seat: SeatV2) => seat.gameRole === "keeper" || (seat.gameRole === undefined && seat.role === "host");
import type { RoomWorldStateV2 } from "./room-world-v2.js";
import type { CheckResolution } from "./dice.js";
const defenseSchema = z.enum(["fightBack", "maneuver", "dodge"]);
type Defense = z.infer<typeof defenseSchema>;
const attackSchema = z.object({
  declarationEventId: z.string().uuid(), choiceEventId: z.string().uuid(), defense: defenseSchema,
  opponentName: z.string().trim().min(2).max(160),
}).strict();
export const npcRollAuthorizationSchemaV2 = z.object({
  authorizationId: z.string().min(1).max(120), moduleId: z.string().min(1).max(300), revision: z.number().int().positive(),
  npcId: z.string().min(1).max(120), npcName: z.string().min(1).max(160), skill: z.string().min(1).max(80), target: z.number().int().min(1).max(100),
  opposedEventId: z.string().uuid(), requestIds: z.array(z.string().min(1).max(120)).min(1).max(8), basisEventId: z.string().uuid(),
  sourceQuote: z.string().min(1).max(500), sourceStart: z.number().int().nonnegative(), sourceEnd: z.number().int().positive(),
  attack: attackSchema.optional(),
}).strict();
export type NpcRollAuthorizationV2 = z.infer<typeof npcRollAuthorizationSchemaV2>;
export type RegisteredNpcRollAuthorizationV2 = NpcRollAuthorizationV2 & { authorizedSequence: number };
export interface NpcRollReceiptV2 { authorizationId: string; eventId: string; sequence: number; npcId: string; skill: string; target: number; requestIds: readonly string[]; roll: number; attack?: { defense: Defense; characterId: string; defenderRollEventId: string; hit: boolean } }
export interface NpcRollBasisV2 {
  eventId: string; sequence: number; text: string; adjudicationId?: string; senderSeatId: string;
  npcId?: string; defense?: Defense; defenderCheck?: CheckResolution;
}
const melee = /(?:[斗鬥][殴毆]|[战戰][斗鬥])/u;
const fold = (s: string) => s.normalize("NFKC").replace(/\s+/gu, "").replace(/[納對揮擊發動選擇閃戰鬥毆結輪]/gu,
  c => ({ 納:"纳", 對:"对", 揮:"挥", 擊:"击", 發:"发", 動:"动", 選:"选", 擇:"择", 閃:"闪", 戰:"战", 鬥:"斗", 毆:"殴", 結:"结", 輪:"轮" })[c]!);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const affirmative = (s: string) => !/如果|假如|若|能否|是否|还没|尚未|没有|取消|撤回|不要|不再|不追加|不发起|[?？]/u.test(s);
const clauses = (s: string) => fold(s).match(/[^。！!；;\n?？]+[?？]?/gu) ?? [];
function defenseChoice(text: string): Defense | undefined {
  const choices = new Set<Defense>();
  for (const clause of clauses(text)) {
    if (!affirmative(clause)) continue;
    const match = /^我(?:明确)?(?:选择|选|决定|要|用)?(?:用|按)?(普通反击|斗殴反击|反击$|闪避|(?:推退|绊倒|推开|反击)?战技)/u.exec(clause);
    if (match && !/或者|还是|或是/u.test(clause)) choices.add(match[1] === "闪避" ? "dodge" : match[1]!.includes("战技") ? "maneuver" : "fightBack");
  }
  return choices.size === 1 ? [...choices][0] : undefined;
}
export function npcAttackDeclarationV2(text: string, characterName: string): boolean {
  const target = new RegExp(`(?:对|向|朝)${escape(fold(characterName))}(?:发起|发动|挥拳|挥出|出拳|进行|攻击)`, "u");
  return clauses(text).some(c => affirmative(c) && target.test(c) && /挥拳|出拳|近战攻击|近身攻击|斗殴攻击/u.test(c));
}
export function npcAttackSettlementV2(text: string, target?: number): boolean {
  const percent = target === undefined ? "(?:100|[1-9][0-9]?)%" : `${target}%(?:\\(${Math.floor(target / 2)}/${Math.floor(target / 5)}\\))?(?!\\()`;
  return clauses(text).some(c => affirmative(c) && /^(?:现在|继续)?结算/u.test(c) && /(?:本轮|这次|此次|已经|已发起|已发动|已挥出)/u.test(c)
    && /挥拳|出拳|近战攻击|近身攻击|斗殴攻击/u.test(c) && new RegExp(`(?:斗殴|战斗):?${percent}`, "u").test(c));
}
export function npcMeleeHitsV2(attacker: CheckResolution, defender: CheckResolution, defense: Defense) {
  const rank = { fumble: 0, failure: 1, regular: 2, hard: 3, extreme: 4, critical: 5 };
  return attacker.success && (rank[attacker.outcome] > rank[defender.outcome] || (attacker.outcome === defender.outcome && defense !== "dodge"));
}
export function npcRollBasisMatchesV2(text: string, skill: string, target: number): boolean {
  const aliases = skill === "意志" ? "(?:意志|POW)" : skill === "闪避" ? "(?:闪避|閃避|dodge)" : skill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return /(?:1\s*d\s*100|\bd100\b)/iu.test(text) && new RegExp(`${aliases}[^0-9]{0,12}${target}(?![0-9])`, "iu").test(text);
}
export function recordNpcRollBasisV2(world: RoomWorldStateV2, event: RoomEventV2): RoomWorldStateV2["tableStory"] {
  if (event.audience.kind !== "room" || event.heardBy) return world.tableStory;
  const basis: NpcRollBasisV2 = { eventId: event.eventId, sequence: event.sequence, text: "", adjudicationId: event.adjudicationId, senderSeatId: event.sender.seatId };
  const record = (key = event.eventId) => ({ ...world.tableStory, npcRollBasisEvents: new Map(world.tableStory.npcRollBasisEvents).set(key, basis) });
  if (event.type === "module.switched" || event.type === "scene.focused" || event.type === "table.action" && ["story.ending", "story.viewpoint"].includes(event.payload.action.kind)
    || event.type === "dice.result" && !event.payload.checkRequestId && !event.payload.npcAuthorizationId) return record("melee-interruption");
  if (event.type === "chat.message") {
    basis.text = event.payload.message;
    if (isKeeperV2(event.sender)) {
      const entity = event.payload.persona?.entityId && world.entities.get(event.payload.persona.entityId);
      if (entity && entity.kind === "npc" && entity.audience.kind === "room" && typeof entity.data.soloModuleNpcId === "string")
        basis.npcId = entity.data.soloModuleNpcId;
      if (!(basis.npcId && /挥拳|揮拳|出拳|近[战戰身]|[斗鬥][殴毆]攻[击擊]/u.test(basis.text)) && !/(?:1\s*d\s*100|\bd100\b)/iu.test(basis.text)) {
        if (/闪避|反击|战技/u.test(fold(basis.text)) && /还是|是否|选择|[?？]/u.test(fold(basis.text))) return record("melee-question");
        return world.tableStory;
      }
    } else {
      basis.defense = defenseChoice(basis.text);
      if (event.payload.persona) return world.tableStory;
      if (!basis.defense) {
        basis.text = "";
        return record("melee-last-speech:" + event.sender.seatId);
      }
    }
  } else if (event.type === "dice.result" && event.payload.checkRequestId && event.payload.result.kind === "percentile" && event.payload.result.check) {
    const request = world.checkRequests.get(event.payload.checkRequestId);
    if (!request || !/^(?:斗殴|战斗|闪避)$/u.test(fold(request.skillName))) return world.tableStory;
    basis.defenderCheck = event.payload.result.check;
  } else return world.tableStory;
  return record();
}
export function npcOppositionIdV2(npcId: string, skill: string, requestIds: readonly string[]): string {
  const value = JSON.stringify([npcId, skill, [...requestIds].sort()]); let a = 2166136261, b = 5381;
  for (const char of value) { a = Math.imul(a ^ char.charCodeAt(0), 16777619); b = Math.imul(b, 33) ^ char.charCodeAt(0); }
  return `npc-opposed:${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
}
function validateMeleeGrant(world: RoomWorldStateV2, grant: NpcRollAuthorizationV2, basis: NpcRollBasisV2) {
  const attack = grant.attack;
  const request = world.checkRequests.get(grant.requestIds[0]!);
  if (!attack || grant.skill !== "斗殴" || grant.requestIds.length !== 1 || !request?.adjudicationId || basis.npcId !== grant.npcId
    || !npcAttackSettlementV2(basis.text, grant.target) || grant.sourceEnd - grant.sourceStart !== grant.sourceQuote.length
    || !new RegExp(`^(?:斗殴|战斗):?${grant.target}%(?:\\(${Math.floor(grant.target / 2)}/${Math.floor(grant.target / 5)}\\))?$`, "u").test(fold(grant.sourceQuote)))
    throw new Error("近战授权需要同一 NPC 的角色发言、攻击技能原文和唯一应对请求");
  const records = world.tableStory.npcRollBasisEvents;
  const declaration = records.get(attack.declarationEventId), choice = records.get(attack.choiceEventId);
  const roll = records.get(world.checkAuthorizations.get(request.requestId)?.resolvedByEventId ?? "");
  const defender = request.characterName;
  if (!defender || !declaration || declaration.npcId !== grant.npcId || declaration.senderSeatId !== basis.senderSeatId
    || !npcAttackDeclarationV2(declaration.text, defender) || choice?.defense !== attack.defense || choice.senderSeatId !== request.requesterSeatId
    || !roll?.defenderCheck || roll.defenderCheck.requiredDifficulty !== "regular" || roll.senderSeatId !== choice.senderSeatId
    || !(declaration.sequence < choice.sequence && choice.sequence < (request.requestedSequence ?? 0) && choice.sequence < basis.sequence && basis.sequence < roll.sequence))
    throw new Error("近战授权须绑定实际攻击对象、其本人明确选择的应对及本轮真实骰");
  if ((records.get("melee-interruption")?.sequence ?? 0) > declaration.sequence || (records.get("melee-question")?.sequence ?? 0) > choice.sequence
    || (records.get("melee-last-speech:" + choice.senderSeatId)?.sequence ?? 0) > choice.sequence
    || [...records.values()].some(e => e.sequence > choice.sequence && e.defense && e.senderSeatId === choice.senderSeatId)
    || [...records.values()].some(e => e.npcId && e.sequence > declaration.sequence && npcAttackDeclarationV2(e.text, defender))
    || [...world.checkRequests.values()].some(r => r.requestId !== request.requestId && (r.requestedSequence ?? 0) > declaration.sequence))
    throw new Error("攻击或应对已被后续活动、提问或检定取代");
  if (![declaration.text, basis.text, request.reason].every(s => fold(s).includes(fold(attack.opponentName)))
    || !/(?:对抗|反击|闪避)/u.test(fold(request.reason)) || (attack.defense === "dodge" ? fold(request.skillName) !== "闪避" : !melee.test(request.skillName))
    || attack.defense === "fightBack" && /战技/u.test(fold(request.reason)))
    throw new Error("检定的对手或应对方式与已发起的近战不符");
  const previous = world.tableStory.npcRollAuthorizations.get(grant.authorizationId);
  if (roll.sequence !== (previous ? previous.authorizedSequence - 1 : world.lastSequence)
    || [...world.tableStory.npcRollAuthorizations.values()].some(g => g.authorizationId !== grant.authorizationId && g.attack?.declarationEventId === declaration.eventId))
    throw new Error("这一击已过期或已有对抗授权");
}
export function validateNpcRollGrantV2(world: RoomWorldStateV2, grant: NpcRollAuthorizationV2): void {
  if (world.activeModule?.moduleId !== grant.moduleId || world.activeModule.revision !== grant.revision) throw new Error("NPC对抗授权与当前模组修订不符");
  if (grant.authorizationId !== npcOppositionIdV2(grant.npcId, grant.skill, grant.requestIds) || new Set(grant.requestIds).size !== grant.requestIds.length) throw new Error("NPC对抗授权标识或请求组无效");
  if (!world.eventAudiences.has(grant.opposedEventId) || !world.eventAudiences.has(grant.basisEventId) || grant.sourceEnd <= grant.sourceStart || !grant.sourceQuote.includes(String(grant.target))) throw new Error("NPC对抗须绑定已发生事件及原文数值证据");
  const basis = world.tableStory.npcRollBasisEvents.get(grant.basisEventId);
  if (!basis) throw new Error("需要主持已公开的对抗依据");
  if (grant.attack || melee.test(grant.skill)) validateMeleeGrant(world, grant, basis);
  else if (!npcRollBasisMatchesV2(basis.text, grant.skill, grant.target)) throw new Error("NPC对抗必须有KP已公开请求的同技能目标与百分骰");
  if (!grant.requestIds.some(id => world.checkRequests.get(id)?.requestEventId === grant.opposedEventId)) throw new Error("NPC对抗事件不是这组真实申请的原事件");
  const requests = grant.requestIds.map(id => world.checkRequests.get(id));
  if (requests.some(r => !r || r.requestedBySeatId !== basis.senderSeatId)) throw new Error("NPC对抗必须来自同一主持实际发出的检定");
  const batches = new Set(requests.map(r => r!.adjudicationId));
  if (batches.size !== 1) throw new Error("不能把不同主持批次的检定绑为同一对抗");
  const batch = requests[0]!.adjudicationId;
  const firstSequence = Math.min(...requests.map(r => r!.requestedSequence ?? 0));
  const lastSequence = Math.max(...requests.map(r => r!.requestedSequence ?? 0));
  if (batch ? basis.adjudicationId !== batch : lastSequence - firstSequence !== 2 * (requests.length - 1)
    || (basis.sequence !== firstSequence - 1 && basis.sequence <= lastSequence)) throw new Error("NPC对抗须来自同一次主持判断；旧记录只接受一个连续申请授权批及其前后明确指令");
  for (const id of grant.requestIds) {
    if (!world.checkRequests.has(id) || !world.checkAuthorizations.get(id)?.resolvedByEventId || world.checkClosures.has(id)) throw new Error("NPC对抗必须绑定已交真实调查员骰的当前检定请求");
    if ([...world.tableStory.npcRollAuthorizations.values()].some(old => old.authorizationId !== grant.authorizationId && old.requestIds.includes(id))) throw new Error("同一真实检定不能借给另一NPC或另一场对抗重复投骰");
  }
}
export function validateNpcRollCommandV2(world: RoomWorldStateV2, sender: SeatV2, payload: { npcAuthorizationId?: string; expression: string; target?: number; requiredDifficulty?: string; bonusDice: number; penaltyDice: number; checkRequestId?: string; tableCheckId?: string }): void {
  if (!payload.npcAuthorizationId) return;
  if (!isKeeperV2(sender)) throw new Error("NPC对抗骰只能由当前KP通过权威房间投掷");
  const grant = world.tableStory.npcRollAuthorizations.get(payload.npcAuthorizationId);
  if (!grant) throw new Error("NPC对抗骰没有正式授权");
  validateNpcRollGrantV2(world, grant);
  if (world.tableStory.npcRollReceipts.has(grant.authorizationId)) throw new Error("这一次NPC对抗已有真实骰，不得重投");
  if (world.lastSequence !== grant.authorizedSequence) throw new Error("NPC对抗授权后已有其他实际事件介入，必须重新核对；不能借到后续场面");
  if (payload.expression.toLowerCase().replace(/\s/g, "") !== "1d100" || payload.target !== grant.target || payload.requiredDifficulty !== "regular" || payload.bonusDice || payload.penaltyDice || payload.checkRequestId || payload.tableCheckId) throw new Error("NPC骰与授权的技能、目标或请求组不符");
}
export function recordNpcRollReceiptV2(world: RoomWorldStateV2, event: Extract<RoomEventV2, { type: "dice.result" }>): RoomWorldStateV2["tableStory"] {
  const id = event.payload.npcAuthorizationId; if (!id) return world.tableStory;
  const result = event.payload.result;
  if (event.audience.kind !== "room" || result.kind !== "percentile" || !result.check) throw new Error("NPC对抗需要房间真实百分骰及完整绑定");
  // The reducer has already advanced the world sequence to this new event;
  // authorization is checked against the state immediately before the die.
  validateNpcRollCommandV2({ ...world, lastSequence: event.sequence - 1 }, event.sender, { npcAuthorizationId: id, expression: result.expression, target: result.check.target, requiredDifficulty: result.check.requiredDifficulty, bonusDice: result.bonusDice, penaltyDice: result.penaltyDice, checkRequestId: event.payload.checkRequestId, tableCheckId: event.payload.tableCheckId });
  const grant = world.tableStory.npcRollAuthorizations.get(id)!;
  const receipt: NpcRollReceiptV2 = { authorizationId: id, eventId: event.eventId, sequence: event.sequence, npcId: grant.npcId, skill: grant.skill, target: grant.target, requestIds: grant.requestIds, roll: result.total };
  if (grant.attack) {
    const request = world.checkRequests.get(grant.requestIds[0]!)!;
    const defenderRollEventId = world.checkAuthorizations.get(request.requestId)!.resolvedByEventId!;
    const defender = world.tableStory.npcRollBasisEvents.get(defenderRollEventId)!.defenderCheck!;
    receipt.attack = { defense: grant.attack.defense, characterId: request.characterId, defenderRollEventId, hit: npcMeleeHitsV2(result.check, defender, grant.attack.defense) };
  }
  return { ...world.tableStory, npcRollReceipts: new Map(world.tableStory.npcRollReceipts).set(id, receipt) };
}
