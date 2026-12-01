import { z } from "zod";
import { resolveCheck, type CheckDifficulty, type DiceRollResult } from "./dice.js";
import type { RoomWorldStateV2 } from "./room-world-v2.js";
import type { Coc7Character, Coc7Skill } from "./schemas/character.js";
import { entityIdSchema } from "./schemas/common.js";
import { readChargenExtension, sessionSkillSuccessKey, SKILL_SUCCESS_DEGREE_RANK, skillSuccessDegreeSchema, writeChargenExtension, type SessionSkillSuccessV1 } from "./schemas/character-chargen-ext.js";

const id = z.string().min(1).max(160);
const participantSchema = z.object({ seatId: id, characterId: id, characterName: id,
  skillId: entityIdSchema.optional(), weaponInstanceId: entityIdSchema.optional(),
  target: z.number().int().min(1).max(100), difficulty: z.enum(["regular", "hard", "extreme"]),
  bonusDice: z.number().int().min(0).max(2), penaltyDice: z.number().int().min(0).max(2),
}).strict();
const effectSchema = z.object({ id, label: z.string().min(1).max(160), text: z.string().max(1000),
  enabled: z.boolean(), durationSeconds: z.number().min(0).max(5),
}).strict();
export const checkTableActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("checkTable.configure"), queueLimit: z.number().int().min(1).max(100), autonomousChecks: z.boolean(), effects: z.array(effectSchema).max(5), bubbleDurationSeconds: z.number().int().min(5).max(60).optional() }).strict(),
  // Historical create events omit orderSelection and retain the ready stage.
  z.object({ kind: z.literal("checkTable.create"), id, skill: z.string().trim().min(1).max(160), reason: z.string().max(1000), participants: z.array(participantSchema).min(1).max(7), orderSelection: z.literal("direct").optional() }).strict(),
  z.object({ kind: z.literal("checkTable.ready"), id }).strict(),
  z.object({ kind: z.literal("checkTable.choose"), id, position: z.number().int().min(1).max(7) }).strict(),
  // The host records independent permutations for collisions and overflow;
  // historical events may omit the overflow permutation.
  z.object({ kind: z.literal("checkTable.advance"), id, lottery: z.array(id).max(7), overflowLottery: z.array(id).max(7).optional() }).strict(),
  z.object({ kind: z.literal("checkTable.cancel"), id }).strict(),
  z.object({ kind: z.literal("checkTable.skip"), id, note: z.string().trim().min(1).max(1000) }).strict(),
]);
export type CheckTableAction = z.infer<typeof checkTableActionSchema>;
export type TableCheckParticipant = z.infer<typeof participantSchema>;
export type TableCheckEffect = z.infer<typeof effectSchema>;
export const characterCheckEffectSchema = z.object({
  characterId: entityIdSchema,
  skillId: entityIdSchema,
  skillName: z.string().min(1).max(120),
  sessionId: entityIdSchema,
  highestDegree: skillSuccessDegreeSchema.optional(),
  weaponAttack: z.object({
    instanceId: entityIdSchema,
    ammoAfter: z.number().int().nonnegative().nullable(),
    malfunctioned: z.boolean(),
  }).strict().optional(),
}).strict().refine(effect => effect.highestDegree !== undefined || effect.weaponAttack !== undefined, "empty check effect");
export type CharacterCheckEffect = z.infer<typeof characterCheckEffectSchema>;

interface SkillBinding {
  characterId: string;
  skillName: string;
  skillId?: string;
  weaponInstanceId?: string;
}

function matchesSkillQuery(skill: Coc7Skill, query: string): boolean {
  const normalize = (label: string) => label.normalize("NFKC").trim().replace(/\s*([()])\s*/gu, "$1");
  const normalized = normalize(query);
  return skill.id === query || normalize(skill.name) === normalized
    || (skill.specialization !== undefined && normalize(`${skill.name} (${skill.specialization})`) === normalized);
}

/** Matching by display name is only safe when a legacy check has one possible skill. */
function boundSkill(character: Coc7Character, binding: SkillBinding): Coc7Skill | undefined {
  const matches = character.skills.filter(skill => matchesSkillQuery(skill, binding.skillName));
  if (binding.skillId) {
    const skill = matches.find(item => item.id === binding.skillId);
    if (!skill) throw new Error("检定技能编号与角色技能不符");
    return skill;
  }
  return matches.length === 1 ? matches[0] : undefined;
}

export function validateCharacterCheckBinding(character: Coc7Character, binding: SkillBinding) {
  const skill = boundSkill(character, binding);
  if (!binding.weaponInstanceId) return { skill };
  const weapon = readChargenExtension(character)?.weapons?.find(item => item.instanceId === binding.weaponInstanceId);
  if (!weapon || !skill || (weapon.snapshot.skillId ?? weapon.snapshot.skillKey) !== skill.id) {
    throw new Error("武器实例必须绑定本次授权的角色技能");
  }
  if (weapon.snapshot.ammo === 0) throw new Error("武器弹药已耗尽，请先装弹");
  return { skill, weapon };
}

export function bindingForCharacterRoll(world: RoomWorldStateV2, roll: { tableCheckId?: string; checkRequestId?: string }): SkillBinding | undefined {
  if (roll.tableCheckId) {
    const check = world.tableChecks.checks.get(roll.tableCheckId);
    const participant = check && currentTableCheckParticipant(check);
    if (participant && check) return { ...participant, skillName: check.skill };
  }
  if (roll.checkRequestId) {
    const request = world.checkRequests.get(roll.checkRequestId);
    const authorization = world.checkAuthorizations.get(roll.checkRequestId);
    if (request && authorization) return { ...authorization, characterId: request.characterId };
  }
}

function growthEligible(skill: Coc7Skill): boolean {
  const excluded = /^(luck|san|sanity|credit|creditrating|cthulhumythos|幸运|理智值?|信用(?:评级)?|克苏鲁神话(?:学)?)$/u;
  return ![skill.name, skill.id].some(label =>
    excluded.test(label.normalize("NFKC").toLowerCase().replace(/^skill[-_:]/, "").replace(/[\s_:-]+/gu, "")));
}

function ledgerKey(records: Record<string, SessionSkillSuccessV1> | undefined, sessionId: string, skillId: string): string {
  // Imported cards may use other record keys. Keep their original row on upgrade.
  return Object.entries(records ?? {}).find(([, row]) => row.sessionId === sessionId && row.skillId === skillId)?.[0]
    ?? sessionSkillSuccessKey(sessionId, skillId);
}

export function resolveCharacterCheckEffect(world: RoomWorldStateV2, roll: { tableCheckId?: string; checkRequestId?: string }, result: DiceRollResult): CharacterCheckEffect | undefined {
  if (result.kind !== "percentile" || !result.check) return;
  const { success, outcome } = result.check;
  const achieved = success === true && outcome !== "failure" && outcome !== "fumble" ? outcome : undefined;
  const binding = bindingForCharacterRoll(world, roll);
  if (!binding || (!achieved && !binding.weaponInstanceId)) return;
  const character = world.latestCharacters.get(binding.characterId);
  if (!character) return;
  const { skill, weapon } = validateCharacterCheckBinding(character, binding);
  if (!skill) return;
  const sessionId = world.sessionId ?? world.roomId!;
  const extension = readChargenExtension(character);
  const records = extension?.sessionSkillSuccesses;
  const previous = records?.[ledgerKey(records, sessionId, skill.id)];
  const improved = achieved && extension && growthEligible(skill)
    && (!previous || SKILL_SUCCESS_DEGREE_RANK[achieved] > SKILL_SUCCESS_DEGREE_RANK[previous.highestDegree]);
  if (!improved && !weapon) return;
  return {
    characterId: character.id, skillId: skill.id, skillName: skill.name, sessionId,
    ...(improved ? { highestDegree: achieved } : {}),
    ...(weapon ? { weaponAttack: {
      instanceId: weapon.instanceId, ammoAfter: weapon.snapshot.ammo === null ? null : weapon.snapshot.ammo - 1,
      malfunctioned: weapon.snapshot.malfunction !== null && result.total >= weapon.snapshot.malfunction,
    } } : {}),
  };
}

export function applyCharacterCheckEffect(character: Coc7Character, effect: CharacterCheckEffect, eventId: string, recordedAt: string): Coc7Character {
  const { highestDegree, weaponAttack, sessionId, skillId, skillName } = effect;
  return { ...writeChargenExtension(character, extension => ({
    ...extension,
    ...(weaponAttack ? { weapons: extension.weapons?.map(weapon => weapon.instanceId === weaponAttack.instanceId
      ? { ...weapon, snapshot: { ...weapon.snapshot, ammo: weaponAttack.ammoAfter } } : weapon) } : {}),
    ...(highestDegree ? { sessionSkillSuccesses: {
      ...extension.sessionSkillSuccesses,
      [ledgerKey(extension.sessionSkillSuccesses, sessionId, skillId)]: { sessionId, skillId, skillName, highestDegree, eventId, recordedAt },
    } } : {}),
  })), updatedAt: recordedAt };
}
export interface TableCheckRoll { readonly seatId: string; readonly eventId: string; readonly total: number; readonly success: boolean; readonly outcome: string; readonly skipped?: boolean; readonly characterEffect?: CharacterCheckEffect }
export interface TableCheck {
  readonly id: string; readonly skill: string; readonly reason: string; readonly createdAt: string;
  readonly participants: readonly TableCheckParticipant[]; readonly readySeatIds: readonly string[];
  readonly choices: Readonly<Record<string, number>>; readonly order: readonly string[];
  readonly phase: "queued" | "ready" | "choosing" | "rolling" | "complete" | "cancelled";
  readonly deadline?: string; readonly rolls: readonly TableCheckRoll[];
  readonly effects: readonly TableCheckEffect[];
  /** Preserves activation rules for unmarked historical create events. */
  readonly legacyReady?: true;
}
export interface CheckTableState {
  /** Newest first. Evicted requests remain actionable in their original chat card. */
  readonly inbox: readonly string[];
  readonly queueLimit: number; readonly autonomousChecks: boolean; readonly effects: readonly TableCheckEffect[];
  readonly bubbleDurationSeconds: number;
  readonly checks: ReadonlyMap<string, TableCheck>;
}
export interface CheckTableContext { seatId: string; role: "host" | "player"; occurredAt: string; world: RoomWorldStateV2; legacyReady?: boolean; projected?: boolean; replay?: boolean }
export function createCheckTableState(): CheckTableState {
  return { inbox: [], queueLimit: 10, autonomousChecks: false, bubbleDurationSeconds: 15, effects: [{ id: "default", label: "骰子落定", text: "", enabled: true, durationSeconds: 2 }], checks: new Map() };
}
export function tableCheckTarget(world: RoomWorldStateV2, characterId: string, skill: string, skillId?: string): number | undefined {
  const character = world.latestCharacters.get(characterId);
  if (!character) return;
  if (skillId) return character.skills.find(entry => entry.id === skillId && matchesSkillQuery(entry, skill))?.value;
  const matches = character.skills.filter(entry => matchesSkillQuery(entry, skill));
  // Same-name specializations require a stable ID or qualified name. Never use
  // the first row's target while a different specialization receives the roll.
  if (matches.length) return matches.length === 1 ? matches[0]!.value : undefined;
  const attrs: Record<string, string> = { 力量: "str", 体质: "con", 体型: "siz", 敏捷: "dex", 外貌: "app", 智力: "int", 灵感: "int", 意志: "pow", 教育: "edu", 知识: "edu", 幸运: "luck" };
  return character.characteristics[(attrs[skill] ?? skill.toLowerCase()) as keyof typeof character.characteristics];
}
export function applyCheckTableAction(state: CheckTableState, candidate: CheckTableAction, context: CheckTableContext): CheckTableState {
  const action = checkTableActionSchema.parse(candidate);
  const now = Date.parse(context.occurredAt);
  if (!Number.isFinite(now)) throw new Error("检定事件时间无效");
  const checks = new Map(state.checks);
  if (action.kind === "checkTable.configure") {
    host(context);
    if (activeCount(state) > action.queueLimit) throw new Error("队列上限不能低于当前待完成检定数");
    if (new Set(action.effects.map((effect) => effect.id)).size !== action.effects.length) throw new Error("演出编号不能重复");
    return { ...state, inbox: state.inbox.slice(0, action.queueLimit), queueLimit: action.queueLimit, autonomousChecks: action.autonomousChecks, effects: action.effects, bubbleDurationSeconds: action.bubbleDurationSeconds ?? state.bubbleDurationSeconds };
  }
  if (action.kind === "checkTable.create") {
    if (checks.has(action.id)) throw new Error("检定编号已存在");
    if (activeCount(state) >= state.queueLimit) throw new Error("检定队列已满");
    if (new Set(action.participants.map((entry) => entry.seatId)).size !== action.participants.length
      || new Set(action.participants.map((entry) => entry.characterId)).size !== action.participants.length) throw new Error("每人每次检定只能使用一名调查员");
    for (const entry of action.participants) {
      const character = context.world.latestCharacters.get(entry.characterId);
      const seat = [...context.world.tableSeats.values()].find((item) => item.characterId === entry.characterId);
      if (context.world.sharedTable && (!seat?.occupantSeatId || seat.gameRole !== "investigator")) throw new Error("检定只能选择已入座的调查员");
      const owner = seat ? seat.occupantSeatId ?? seat.keeperSeatId : character?.ownerPeerId;
      if (!character || owner !== entry.seatId || character.name !== entry.characterName) throw new Error("检定调查员与座位不匹配");
      if (!context.projected && (entry.skillId || entry.weaponInstanceId)) validateCharacterCheckBinding(character, { ...entry, skillName: action.skill });
      if (entry.bonusDice && entry.penaltyDice) throw new Error("奖励骰与惩罚骰不能同时使用");
      const target = tableCheckTarget(context.world, entry.characterId, action.skill, entry.skillId)
        ?? (context.replay && !entry.skillId && !entry.weaponInstanceId ? character.skills.find(skill => skill.name === action.skill)?.value : undefined);
      if (context.role !== "host" && (!state.autonomousChecks || action.participants.length !== 1 || entry.seatId !== context.seatId
        || entry.target !== target || entry.bonusDice || entry.penaltyDice)) throw new Error("玩家自主检定未开放，或检定参数不符合角色卡");
    }
    const check: TableCheck = { ...action, createdAt: context.occurredAt, readySeatIds: [], choices: {}, order: [], phase: "queued", rolls: [], effects: state.effects.map((effect) => ({ ...effect })), ...(context.legacyReady ? { legacyReady: true as const } : {}) };
    checks.set(check.id, check);
    return startNext({ ...state, checks }, context.occurredAt);
  }
  const check = checks.get(action.id);
  if (!check) throw new Error("检定不存在");
  const participant = check.participants.find((entry) => entry.seatId === context.seatId);
  let next: TableCheck = check;
  switch (action.kind) {
    case "checkTable.ready":
      if (check.phase !== "ready" || !participant || now >= Date.parse(check.deadline!)) throw new Error("不能替别人就绪，或就绪时间已结束");
      if (check.readySeatIds.includes(context.seatId)) throw new Error("已经就绪");
      next = { ...check, readySeatIds: [...check.readySeatIds, context.seatId] }; break;
    case "checkTable.choose":
      if (check.phase !== "choosing" || !participant || !check.readySeatIds.includes(context.seatId) || now >= Date.parse(check.deadline!)) throw new Error("当前不能选择检定顺序");
      if (action.position > check.readySeatIds.length) throw new Error("顺序位置不存在");
      if (Object.hasOwn(check.choices, context.seatId)) throw new Error("已经选择顺序");
      next = { ...check, choices: { ...check.choices, [context.seatId]: action.position } }; break;
    case "checkTable.advance": {
      host(context);
      if (action.overflowLottery !== undefined) validateSeatPermutation(action.overflowLottery, check.readySeatIds, "补位");
      if (check.phase === "ready") {
        if (now < Date.parse(check.deadline!) && check.readySeatIds.length !== check.participants.length) throw new Error("仍在等待调查员就绪");
        next = check.readySeatIds.length !== check.participants.length ? { ...check, phase: "cancelled", deadline: undefined }
          : check.readySeatIds.length === 1 ? { ...check, phase: "rolling", order: check.readySeatIds, deadline: undefined }
          : { ...check, phase: "choosing", deadline: after(context.occurredAt, Math.min(60, check.readySeatIds.length * 10)) };
      } else if (check.phase === "choosing") {
        if (now < Date.parse(check.deadline!) && Object.keys(check.choices).length !== check.readySeatIds.length) throw new Error("仍在等待选择顺序");
        validateSeatPermutation(action.lottery, check.readySeatIds, "顺序");
        const positions: (string | undefined)[] = Array.from({ length: check.readySeatIds.length });
        // Each collision has one equally likely winner. An independent shuffle
        // assigns the remaining seats, avoiding correlation with that winner.
        for (const seatId of action.lottery) {
          const chosen = Object.hasOwn(check.choices, seatId) ? check.choices[seatId] : undefined;
          if (chosen && !positions[chosen - 1]) positions[chosen - 1] = seatId;
        }
        // Historical events used one shuffle for both steps; retain their order.
        const remaining = (action.overflowLottery ?? action.lottery).filter((seatId) => !positions.includes(seatId));
        next = { ...check, phase: "rolling", order: positions.map((seatId) => seatId ?? remaining.shift()!), deadline: undefined };
      } else throw new Error("检定阶段已经改变");
      break;
    }
    case "checkTable.cancel":
      host(context); if (isFinished(check)) throw new Error("检定已经结束");
      next = { ...check, phase: "cancelled", deadline: undefined }; break;
    case "checkTable.skip": {
      host(context); const current = currentTableCheckParticipant(check);
      if (!current) throw new Error("当前没有等待掷骰的调查员");
      next = appendRoll(check, { seatId: current.seatId, eventId: `skip:${context.occurredAt}`, total: 0, success: false, outcome: action.note, skipped: true }); break;
    }
  }
  checks.set(check.id, next);
  return startNext({ ...state, checks }, context.occurredAt);
}
export function currentTableCheckParticipant(check: TableCheck): TableCheckParticipant | undefined {
  if (check.phase !== "rolling") return;
  return check.participants.find((entry) => entry.seatId === check.order[check.rolls.length]);
}
interface TableCheckDicePayload { expression: string; target?: number; requiredDifficulty?: CheckDifficulty; bonusDice: number; penaltyDice: number; checkRequestId?: string }
export function validateTableCheckRoll(state: CheckTableState, id: string, seatId: string, payload: TableCheckDicePayload): TableCheckParticipant {
  const check = state.checks.get(id);
  const current = check && currentTableCheckParticipant(check);
  if (!current || current.seatId !== seatId) throw new Error("只能由当前调查员本人掷骰");
  if (payload.checkRequestId || payload.expression.replace(/\s+/g, "").toLowerCase() !== "1d100" || payload.target !== current.target
    || payload.requiredDifficulty !== current.difficulty || payload.bonusDice !== current.bonusDice || payload.penaltyDice !== current.penaltyDice) throw new Error("骰子参数必须符合本次检定的个人设置");
  return current;
}
/** Call only from the authoritative dice.result reducer, never table.action. */
export function applyTableCheckDiceResult(state: CheckTableState, id: string, seatId: string, result: DiceRollResult, eventId: string, occurredAt: string, characterEffect?: CharacterCheckEffect): CheckTableState {
  if (result.kind !== "percentile" || !result.check) throw new Error("检定必须使用百分骰");
  const current = validateTableCheckRoll(state, id, seatId, { expression: "1d100", target: result.check.target, requiredDifficulty: result.check.requiredDifficulty, bonusDice: result.bonusDice, penaltyDice: result.penaltyDice });
  const resolved = resolveCheck(result.total, current.target, { requiredDifficulty: current.difficulty });
  if (resolved.success !== result.check.success || resolved.outcome !== result.check.outcome) throw new Error("检定结果与骰值不匹配");
  const check = state.checks.get(id)!;
  const checks = new Map(state.checks);
  checks.set(id, appendRoll(check, { seatId, eventId, total: result.total, success: resolved.success, outcome: resolved.outcome, ...(characterEffect ? { characterEffect } : {}) }));
  return startNext({ ...state, checks }, occurredAt);
}
function appendRoll(check: TableCheck, roll: TableCheckRoll): TableCheck {
  const rolls = [...check.rolls, roll];
  return { ...check, rolls, phase: rolls.length === check.order.length ? "complete" : "rolling" };
}
function startNext(state: CheckTableState, occurredAt: string): CheckTableState {
  if ([...state.checks.values()].some((check) => !isFinished(check) && check.phase !== "queued")) return state;
  const next = [...state.checks.values()].find((check) => check.phase === "queued");
  if (!next) return state;
  const checks = new Map(state.checks);
  checks.set(next.id, next.participants.length === 1
    ? { ...next, phase: "rolling", order: [next.participants[0]!.seatId], readySeatIds: [next.participants[0]!.seatId] }
    : next.legacyReady
      ? { ...next, phase: "ready", deadline: after(occurredAt, 15) }
      : { ...next, phase: "choosing", readySeatIds: next.participants.map((participant) => participant.seatId), deadline: after(occurredAt, Math.min(60, next.participants.length * 10)) });
  return { ...state, checks };
}
function activeCount(state: CheckTableState) { return [...state.checks.values()].filter((check) => !isFinished(check)).length; }
function isFinished(check: TableCheck) { return check.phase === "complete" || check.phase === "cancelled"; }
function after(time: string, seconds: number) { return new Date(Date.parse(time) + seconds * 1000).toISOString(); }
function validateSeatPermutation(permutation: readonly string[], readySeatIds: readonly string[], kind: "顺序" | "补位"): void {
  if (permutation.length !== readySeatIds.length || new Set(permutation).size !== permutation.length || permutation.some((seatId) => !readySeatIds.includes(seatId))) {
    throw new Error(`${kind}抽签必须包含所有已就绪调查员，且每人一次`);
  }
}
function host(context: CheckTableContext) { if (context.role !== "host") throw new Error("只有 KP 可以执行此操作"); }
