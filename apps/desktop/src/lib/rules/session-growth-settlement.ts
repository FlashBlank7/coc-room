import {
  coc7CharacterSchema, coc7SkillSchema, readChargenExtension, rollDice, settlementCausalOpV1Schema,
  settlementRecordV1Schema, writeChargenExtension,
  type Coc7Character, type Coc7Skill, type RandomIntSource, type SettlementCausalOpV1,
  type SettlementRecordV1, type TableSeatV2,
} from "@coc-room/protocol";

type Baseline = SettlementRecordV1["baseline"];
type Operation = SettlementCausalOpV1;
const baselineSchema = settlementRecordV1Schema.innerType().shape.baseline;

export function rollSkillGrowthCheck(skill: Coc7Skill, rng?: RandomIntSource, previouslyMastered = false) {
  coc7SkillSchema.parse(skill);
  const excluded = /^(luck|san|sanity|credit|creditrating|cthulhumythos|幸运|理智值?|信用(?:评级)?|克苏鲁神话(?:学)?)$/u;
  if ([skill.name, skill.id].some(label => excluded.test(label.normalize("NFKC").toLowerCase()
    .replace(/^skill[-_:]/u, "").replace(/[\s_:-]+/gu, "")))) throw new Error("这项数值不参与技能成长检定");
  const d100 = rollDice("1d100", { rng }).total;
  const success = d100 > skill.value || d100 >= 96;
  const growthRoll = success ? rollDice("1d10", { rng }).total : 0;
  const afterValue = Math.min(100, skill.value + growthRoll);
  const crossedMastery = !previouslyMastered && skill.value < 90 && afterValue >= 90;
  const masterySanReward = crossedMastery ? rollDice("2d6", { rng }).total : 0;
  return { skillId: skill.id, beforeValue: skill.value, d100, success, growthRoll, afterValue, crossedMastery, masterySanReward };
}

/** Use the authority's SAN cap at award time. Store the rolled gain even when the cap absorbs it. */
export function appendSkillGrowthCheck(
  record: SettlementRecordV1, skill: Coc7Skill, maxSanity: number, rng?: RandomIntSource,
  history: readonly SettlementRecordV1[] = [],
): SettlementRecordV1 {
  settlementRecordV1Schema.parse(record);
  const current = evaluateLog(record.baseline, record.operations);
  if (current.skills[skill.id] !== skill.value) throw new Error("技能值已变化，请刷新后再清算");
  if (record.operations.some(op => !op.reverted && op.kind === "skill_growth" && op.skillId === skill.id)) {
    throw new Error("该技能已有本次成长检定");
  }
  if (!Number.isInteger(maxSanity) || maxSanity < 0 || maxSanity > 99) throw new Error("无效的理智上限");
  const previouslyMastered = current.mastered.has(skill.id)
    || history.some(previous => evaluateLog(previous.baseline, previous.operations).mastered.has(skill.id));
  const result = rollSkillGrowthCheck(skill, rng, previouslyMastered);
  const growth: Operation = { opId: crypto.randomUUID(), kind: "skill_growth", skillId: skill.id,
    beforeValue: skill.value, roll: result.d100, delta: result.growthRoll };
  const operations = [...record.operations, growth];
  if (result.crossedMastery) operations.push({
    opId: crypto.randomUUID(), kind: "mastery_san_reward", dependsOnOpId: growth.opId, skillId: skill.id,
    beforeValue: current.sanity, delta: result.masterySanReward, roll: result.masterySanReward, maxCap: maxSanity,
  });
  return settlementRecordV1Schema.parse({ ...record, operations });
}

function validateLog(baseline: Baseline, operations: readonly Operation[]) {
  baselineSchema.parse(baseline);
  const entries = new Map<string, Operation>();
  const rewarded = new Set<string>();
  if (operations.length > 2000) throw new Error("结算记录超出上限");
  for (const op of operations) {
    settlementCausalOpV1Schema.parse(op);
    if (entries.has(op.opId)) throw new Error("结算操作 ID 重复");
    const parent = op.dependsOnOpId === undefined ? undefined : entries.get(op.dependsOnOpId);
    if (op.dependsOnOpId && !parent) throw new Error("依赖操作必须先于当前操作");
    if (op.skillId && !Object.hasOwn(baseline.skills, op.skillId)) throw new Error("结算基线缺少技能");
    const isSet = op.kind === "san_set" || op.kind === "skill_set";
    if (isSet ? op.delta !== undefined : op.setValue !== undefined) throw new Error("结算操作不能同时指定增量和设定值");
    if (op.kind === "skill_growth" && (op.delta! < 0 || op.delta! > 10)) throw new Error("成长点数必须在 0–10 之间");
    if (op.kind === "mastery_san_reward" && (op.delta! < 2 || op.delta! > 12)) throw new Error("精通奖励必须为 2D6 的点数");
    if (op.kind === "san_reward" && op.delta! < 0) throw new Error("理智奖励不能为负");
    if (op.kind === "mastery_san_reward") {
      if (parent?.kind !== "skill_growth" || (op.skillId && parent.skillId !== op.skillId) || rewarded.has(parent.opId)) {
        throw new Error("精通奖励需要唯一且对应的技能成长记录");
      }
      rewarded.add(parent.opId);
    }
    entries.set(op.opId, op);
  }
}

/** beforeValue is a historical receipt. A replay always derives the next value from the active prefix. */
function evaluateLog(baseline: Baseline, operations: readonly Operation[]) {
  validateLog(baseline, operations);
  const state = { sanity: baseline.sanity, skills: { ...baseline.skills } };
  const active = new Set<string>();
  const masteryCrossings = new Set<string>();
  const mastered = new Set(Object.keys(baseline.skills).filter(id => baseline.skills[id]! >= 90));
  for (const op of operations) {
    if (op.reverted || (op.dependsOnOpId && !active.has(op.dependsOnOpId))) continue;
    if (op.kind === "mastery_san_reward" && !masteryCrossings.has(op.dependsOnOpId!)) continue;
    active.add(op.opId);
    const isSkill = op.kind === "skill_growth" || op.kind === "skill_set";
    const before = isSkill ? state.skills[op.skillId!]! : state.sanity;
    const next = op.kind === "skill_set" || op.kind === "san_set" ? op.setValue! : before + op.delta!;
    const after = Math.max(0, Math.min(op.maxCap ?? (isSkill ? 100 : 99), next));
    if (isSkill) {
      state.skills[op.skillId!] = after;
      if (after >= 90) {
        if (op.kind === "skill_growth" && !mastered.has(op.skillId!)) masteryCrossings.add(op.opId);
        mastered.add(op.skillId!);
      }
    } else state.sanity = after;
  }
  return { ...state, mastered };
}

export function replaySettlementOps(baseline: Baseline, operations: readonly Operation[]): Baseline {
  const { skills, sanity } = evaluateLog(baseline, operations);
  return { skills, sanity };
}

/** A directly edited SAN score is an independent assignment, never a derived delta. */
export function reconcileSettlementSanity(record: SettlementRecordV1, sanity: number, maxCap: number): SettlementRecordV1 {
  settlementRecordV1Schema.parse(record);
  if (!Number.isInteger(maxCap) || maxCap < 0 || maxCap > 99
    || !Number.isInteger(sanity) || sanity < 0 || sanity > maxCap) throw new Error("无效的理智值或理智上限");
  const current = replaySettlementOps(record.baseline, record.operations).sanity;
  if (current === sanity) return record;
  return settlementRecordV1Schema.parse({ ...record, operations: [...record.operations, {
    opId: crypto.randomUUID(), kind: "san_set", beforeValue: current, setValue: sanity, maxCap,
  }] });
}

function revertMatching(baseline: Baseline, ops: readonly Operation[], matches: (op: Operation) => boolean) {
  const removed = new Set<string>();
  const operations = ops.map(op => {
    if (!matches(op) && !(op.dependsOnOpId && removed.has(op.dependsOnOpId))) return { ...op };
    removed.add(op.opId);
    return { ...op, reverted: true };
  });
  return { operations, ...replaySettlementOps(baseline, operations) };
}

export function revertSettlementOp(baseline: Baseline, ops: readonly Operation[], targetOpId: string) {
  if (!ops.some(op => op.opId === targetOpId)) throw new Error("找不到要回退的结算操作");
  return revertMatching(baseline, ops, op => op.opId === targetOpId);
}

export function revertAllGrowthOps(baseline: Baseline, ops: readonly Operation[]) {
  return revertMatching(baseline, ops, op => op.kind === "skill_growth");
}

type PlaqueSeat = Pick<TableSeatV2, "tableSeatId" | "name" | "gameRole" | "occupantKind" | "characterId"> & {
  character?: Coc7Character;
};

export function buildSessionSettlementPlaque(roomTitle: string, moduleTitle: string, seats: readonly PlaqueSeat[]) {
  return { roomTitle, moduleTitle, seats: seats.filter(seat => seat.occupantKind !== "empty").map(seat => {
    const extension = seat.character && readChargenExtension(seat.character);
    const title = extension?.titles?.find(item => item.equipped);
    return { tableSeatId: seat.tableSeatId, name: seat.name, gameRole: seat.gameRole,
      characterId: seat.character?.id ?? seat.characterId, characterName: seat.character?.name,
      ...(extension?.retirement ? { retirementKind: extension.retirement.kind } : {}),
      ...(title ? { title: { label: title.label, sourceTitle: title.sourceTitle, sourceTier: title.sourceTier, grantKind: title.grantKind } } : {}),
    };
  }) };
}

/** Copy only public card data. Local wrappers, opaque extensions and session journals may contain private notes. */
export function sanitizeTeammateCommemorativeSnapshot(character: Coc7Character): Coc7Character {
  const extension = readChargenExtension(character);
  if (!extension) throw new Error("无法确认这张卡的退场状态，请保留原始记录。");
  const publicCard = coc7CharacterSchema.parse(coc7CharacterSchema.innerType().strip().parse({ ...character, extensions: {}, notes: "" }));
  return writeChargenExtension(publicCard, () => ({
    version: 1, titles: extension.titles, ...(extension.retirement ? {
      retirement: { kind: extension.retirement.kind, retiredAt: extension.retirement.retiredAt },
    } : {}), weapons: extension.weapons?.map(weapon => {
      const { notes: _notes, ...snapshot } = weapon.snapshot;
      return { ...weapon, snapshot };
    }),
  }));
}
