import {
  isKeeperV2,
  reduceRoomWorldStateV2,
  type Coc7Character,
  type ModulePackageV1,
  type RoomEntityV2,
  type RoomEventProposalV2,
  type RoomEventV2,
  type RoomWorldStateV2,
} from "@coc-room/protocol";
import type { LocalRepository } from "../data/repository";
import { moduleClueArtifactId } from "../lib/module-clue-id";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import {
  soloKeeperTurnOutputSchema,
  type SoloKeeperTrigger,
  type SoloKeeperTurnOutput,
  type SoloKeeperTurnRequest,
} from "./solo-keeper-contract";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";

type Repository = Pick<LocalRepository, "getSetting" | "setSetting" | "listAuthorityEventsV2">;
interface PlannedAction { commandId: ReturnType<Crypto["randomUUID"]>; proposal: RoomEventProposalV2 }
interface TurnRecord {
  trigger: SoloKeeperTrigger;
  requestId: string;
  phase: "pending" | "applying" | "done" | "cancelled" | "error";
  baseline?: number;
  actions?: PlannedAction[];
  error?: string;
  correction?: string;
}
interface Journal { version: 1; moduleId: string; revision: number; paused: boolean; finished?: boolean; watermark: number; turns: TurnRecord[] }
export interface SoloKeeperSnapshot {
  status: "idle" | "thinking" | "applying" | "paused" | "error" | "completed";
  pendingCount: number;
  completedCount: number;
  error?: string;
}
export interface SoloKeeperEngineOptions {
  host: RoomSessionV2;
  repository: Repository;
  module: ModulePackageV1;
  /** Optional text already saved with this exact package revision; never a path or reparsing prerequisite. */
  sourceText?: string;
  provider: "codex" | "deepseek";
  model: string;
  runTurn?: (request: SoloKeeperTurnRequest, signal: AbortSignal) => Promise<SoloKeeperTurnOutput>;
}

/** The journal is private to the host. Only validated V2 proposals cross into play. */
export class SoloKeeperEngine {
  private journal?: Journal;
  private abort?: AbortController;
  private disposed = false;
  private busy = false;
  private status: SoloKeeperSnapshot["status"] = "idle";
  private error?: string;
  private queue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly settingKey: string;
  private readonly runTurn: NonNullable<SoloKeeperEngineOptions["runTurn"]>;
  constructor(private readonly options: SoloKeeperEngineOptions) {
    if (!options.host.isHost) throw new Error("单人 KP 引擎必须运行在主持席位");
    this.settingKey = `soloKeeper.v1.${options.host.room.id}`;
    this.runTurn = options.runTurn ?? draftSoloKeeperTurn;
  }
  get snapshot(): SoloKeeperSnapshot {
    const turns = this.journal?.turns ?? [];
    return {
      status: this.journal?.finished ? "completed" : this.journal?.paused ? "paused" : this.status,
      pendingCount: turns.filter(turn => turn.phase === "pending" || turn.phase === "applying" || turn.phase === "error").length,
      completedCount: turns.filter(turn => turn.phase === "done").length,
      ...(this.error ? { error: this.error } : {}),
    };
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  private notify(): void { for (const listener of this.listeners) listener(); }
  private currentWorld(): RoomWorldStateV2 {
    const world = this.options.host.world;
    return world.roomId ? world : { ...world, roomId: this.options.host.room.id };
  }
  private save(): Promise<void> { return this.options.repository.setSetting(this.settingKey, JSON.stringify(this.journal)); }
  private serialize(action: () => Promise<void>): Promise<void> {
    const next = this.queue.then(action);
    this.queue = next.catch(() => undefined);
    return next;
  }
  async start(): Promise<void> {
    await this.serialize(async () => {
      if (this.journal || this.disposed) return;
      const stored = await this.options.repository.getSetting(this.settingKey);
      if (stored) {
        const value = JSON.parse(stored) as Journal;
        if (value.version !== 1 || !Array.isArray(value.turns)
          || value.moduleId !== this.options.module.moduleId || value.revision !== this.options.module.revision) {
          throw new Error("单人进度与当前模组版本不匹配，不能自动继续");
        }
        this.journal = value;
      } else {
        this.journal = {
          version: 1, moduleId: this.options.module.moduleId, revision: this.options.module.revision,
          paused: false, watermark: this.options.host.world.lastSequence,
          turns: [{ trigger: { id: "start", kind: "start" }, requestId: crypto.randomUUID(), phase: "pending" }],
        };
      }
      this.error = this.journal.turns.find(turn => turn.phase === "error")?.error;
      if (this.error) this.status = "error";
      await this.scan();
      await this.save();
      this.notify();
    });
    this.kick();
  }
  /** Observe only real investigator activity. Host/model output can never trigger itself. */
  async observe(): Promise<void> {
    await this.serialize(async () => { if (this.journal && !this.disposed) { await this.scan(); await this.save(); this.notify(); } });
    this.kick();
  }
  private async scan(): Promise<void> {
    const journal = this.journal!;
    const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
    for (const event of events) {
      if (event.sequence <= journal.watermark) continue;
      journal.watermark = Math.max(journal.watermark, event.sequence);
      if (journal.finished || event.sender.role !== "player" || event.audience.kind !== "room"
        || !["chat.message", "check.requested", "dice.result"].includes(event.type)) continue;
      if (journal.turns.some(turn => turn.trigger.id === event.eventId)) continue;
      journal.turns.push({ trigger: { id: event.eventId, kind: "event", eventId: event.eventId }, requestId: crypto.randomUUID(), phase: "pending" });
    }
  }
  async continue(): Promise<void> {
    await this.serialize(async () => {
      if (!this.journal || this.disposed) return;
      const failed = this.journal.turns.find(turn => turn.phase === "error");
      if (failed) {
        failed.phase = failed.actions ? "applying" : "pending";
        failed.correction = failed.error?.slice(0, 2_000);
        if (!failed.actions) failed.requestId = crypto.randomUUID();
        delete failed.error;
      } else if (!this.journal.turns.some(turn => turn.phase === "pending" || turn.phase === "applying")) {
        this.journal.turns.push({ trigger: { id: crypto.randomUUID(), kind: "continue" }, requestId: crypto.randomUUID(), phase: "pending" });
      }
      this.error = undefined;
      this.status = "idle";
      this.journal.paused = false;
      this.journal.finished = false;
      await this.save(); this.notify();
    });
    this.kick();
  }
  async pause(): Promise<void> {
    // Abort immediately; the next provider or commit boundary observes this before publishing.
    if (this.journal) this.journal.paused = true;
    this.abort?.abort(new Error("单人 KP 已暂停"));
    await this.serialize(async () => { if (this.journal) await this.save(); this.notify(); });
  }
  async resume(): Promise<void> {
    await this.serialize(async () => {
      if (!this.journal || this.disposed) return;
      this.journal.paused = false;
      await this.scan(); await this.save(); this.notify();
    });
    this.kick();
  }
  async cancel(): Promise<void> {
    if (this.journal) this.journal.paused = true;
    this.abort?.abort(new Error("本次 KP 回合已取消"));
    await this.serialize(async () => {
      if (!this.journal) return;
      for (const turn of this.journal.turns) {
        if (["pending", "applying", "error"].includes(turn.phase)) turn.phase = "cancelled";
      }
      this.error = undefined; this.status = "idle";
      await this.save(); this.notify();
    });
  }
  dispose(): void { this.disposed = true; this.abort?.abort(); this.listeners.clear(); }
  private kick(): void {
    if (this.busy || this.disposed || !this.journal || this.journal.paused || this.journal.finished || this.status === "error") return;
    const turn = this.journal.turns.find(item => item.phase === "pending" || item.phase === "applying");
    if (!turn) { this.status = "idle"; this.notify(); return; }
    this.busy = true;
    void this.execute(turn).catch(cause => {
      // Persistence can itself fail while recording a provider/commit error.
      // Surface that failure instead of leaving an unhandled async rejection.
      this.status = "error";
      this.error = cause instanceof Error ? cause.message : String(cause);
      this.notify();
    }).finally(() => { this.busy = false; this.kick(); });
  }
  private async execute(turn: TurnRecord): Promise<void> {
    const abort = new AbortController();
    this.abort = abort;
    try {
      if (!turn.actions) {
        this.status = "thinking"; this.notify();
        const world = this.currentWorld();
        turn.baseline = world.lastSequence;
        const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
        const request = buildSoloKeeperTurnRequest(this.options, turn.requestId, turn.trigger, world, events);
        if (turn.correction) request.context.correction = { reason: turn.correction };
        // Persist the trigger and request identity before starting provider work.
        await this.serialize(() => this.save());
        // One focused repair gives the model the actual rejected field/reference,
        // not a generic request to try again. No room action commits before success.
        for (let attempt = 0; attempt < 2; attempt++) {
          let output: SoloKeeperTurnOutput | undefined;
          const raw = await this.runTurn(request, abort.signal);
          try {
            output = soloKeeperTurnOutputSchema.parse(raw);
            if (abort.signal.aborted || this.disposed || this.journal!.paused) return;
            if (this.options.host.world.lastSequence !== turn.baseline) throw new Error("调查状态已经变化；请继续以当前现场重新裁定");
            validateSoloKeeperOpening(output, this.options.module, turn.trigger);
            turn.actions = await planSoloKeeperActions(output, this.options.module, this.currentWorld(), this.options.host.localSeat);
            break;
          } catch (cause) {
            if (abort.signal.aborted || this.disposed || this.journal!.paused) return;
            if (attempt > 0 || this.options.host.world.lastSequence !== turn.baseline) throw cause;
            const reason = (cause instanceof Error ? cause.message : String(cause)).slice(0, 2_000);
            turn.correction = reason;
            turn.requestId = crypto.randomUUID();
            request.requestId = turn.requestId;
            request.context.correction = { reason, ...(output ? { previousOutput: output } : {}) };
            await this.serialize(() => this.save());
          }
        }
        if (!turn.actions) throw new Error("KP 没有返回可执行裁定");
        turn.phase = "applying";
        await this.serialize(() => this.save());
      }
      this.status = "applying"; this.notify();
      for (const action of turn.actions) {
        if (abort.signal.aborted || this.disposed || this.journal!.paused || turn.phase === "cancelled") return;
        const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
        if (events.some(event => event.causedByCommandId === action.commandId)) continue;
        const plannedIds = new Set<string>(turn.actions.map(item => item.commandId));
        if (events.some(event => event.sequence > turn.baseline! && !plannedIds.has(event.causedByCommandId ?? ""))) {
          throw new Error("现场已出现新行动，未执行的旧裁定已停止；请取消后继续");
        }
        validateProposal(this.currentWorld(), action.proposal, this.options.host.localSeat, action.commandId);
        await this.options.host.submitConfirmed(action.proposal, action.commandId);
        // A crash between commit and journal write is recovered by causedByCommandId above.
        await this.serialize(() => this.save());
      }
      turn.phase = "done";
      if (turn.actions.some(action => action.proposal.type === "table.action" && action.proposal.payload.action.kind === "story.ending")) {
        this.journal!.finished = true;
        for (const queued of this.journal!.turns) if (queued !== turn && queued.phase === "pending") queued.phase = "cancelled";
      }
      this.status = "idle"; this.error = undefined;
      await this.serialize(async () => { await this.scan(); await this.save(); });
    } catch (cause) {
      if (!abort.signal.aborted && !this.disposed && turn.phase !== "cancelled") {
        turn.phase = "error";
        turn.error = cause instanceof Error ? cause.message : String(cause);
        // A stale provider result has no actions, so explicit Continue can generate from current state.
        this.error = turn.error; this.status = "error";
        await this.serialize(() => this.save());
      }
    } finally {
      if (this.abort === abort) this.abort = undefined;
      if (abort.signal.aborted && this.status !== "error") this.status = "idle";
      this.notify();
    }
  }
}

export function buildSoloKeeperTurnRequest(
  options: Pick<SoloKeeperEngineOptions, "module" | "provider" | "model" | "sourceText">,
  requestId: string,
  trigger: SoloKeeperTrigger,
  world: RoomWorldStateV2,
  events: readonly RoomEventV2[],
): SoloKeeperTurnRequest {
  assertSoloKeeperModuleIdentity(options.module, world);
  // Only public events enter the transcript. Private module/world stays in this dedicated KP boundary.
  const publicEvents = events.filter(event => event.audience.kind === "room" && (
    ["chat.message", "dice.result", "check.requested", "check.authorized", "check.closed", "check.outcome.described", "scene.focused"].includes(event.type)
    || event.type === "table.action" && !event.payload.action.kind.startsWith("activity.canvas.")
  )).map(event => ({ ...event, sender: { ...event.sender, extensions: {} } }));
  let budget = 100_000;
  const recent: RoomEventV2[] = [];
  for (const event of publicEvents.slice(-120).reverse()) {
    const size = JSON.stringify(event).length;
    if (size > budget) { if (recent.length) break; continue; }
    recent.push(event); budget -= size;
  }
  // Preserve the actual trigger even when it fell outside the recent suffix.
  const source = trigger.eventId && publicEvents.find(event => event.eventId === trigger.eventId);
  if (source && !recent.some(event => event.eventId === source.eventId)) recent.push(source);
  const original = options.sourceText?.trim();
  const originalSourceText = original?.slice(0, 120_000);
  return {
    requestId, provider: options.provider, model: options.model,
    context: {
      // Extension namespaces can contain attachment storage records, inline images,
      // and local import metadata. None of those are scenario evidence.
      module: { ...options.module, extensions: {} },
      sourceCoverage: !original ? "structured-only" : original.length > 120_000 ? "original-excerpt" : "full-original",
      ...(originalSourceText ? { originalSourceText } : {}),
      world: {
        lastSequence: world.lastSequence,
        ...(world.activeModule ? { activeModule: world.activeModule } : {}),
        ...(world.activeSceneEntityId ? { activeSceneEntityId: world.activeSceneEntityId } : {}),
        entities: [...world.entities.values()].map(entity => ({
          entityId: entity.entityId, revision: entity.revision, kind: entity.kind, name: entity.name,
          description: entity.description, audience: entity.audience, artifactIds: entity.artifactIds,
          data: { sourceRef: entity.data.sourceRef, soloModuleSceneId: entity.data.soloModuleSceneId, soloModuleNpcId: entity.data.soloModuleNpcId },
        })),
        artifacts: [...world.artifacts.values()].map(artifact => ({
          artifactId: artifact.artifactId, revision: artifact.revision, kind: artifact.kind, title: artifact.title,
          description: artifact.description, body: artifact.body, audience: artifact.audience,
          archived: artifact.archived, locked: artifact.locked,
        })),
        // Portable characters may contain a previous campaign's hooks, places,
        // private notes and full scene history in arbitrary prose. Mechanics and
        // identity travel with the sheet; backstory enters this scene via chat.
        investigators: [...world.latestCharacters.values()].map(character => ({
          id: character.id, name: character.name, ownerPeerId: character.ownerPeerId,
          occupation: character.occupation, characteristics: { ...character.characteristics },
          derived: { ...character.derived }, status: { ...character.status },
          skills: character.skills.map(skill => ({ id: skill.id, name: skill.name, value: skill.value })),
          allowedChecks: soloKeeperAllowedChecks(character),
        })), tableSeats: [...world.tableSeats.values()],
        checkRequests: [...world.checkRequests.values()], checkAuthorizations: [...world.checkAuthorizations.values()],
        checkClosures: [...world.checkClosures.values()], checkOutcomes: [...world.checkOutcomes.values()],
        facts: [...world.tableStory.facts].map(([eventId, text]) => ({ eventId, text })),
        endings: [...world.tableStory.endings].map(([causeEventId, title]) => ({ causeEventId, title })),
        tableActivities: { ...world.tableActivities, strokes: {} },
      },
      trigger, recentPublicEvents: recent.sort((a, b) => a.sequence - b.sequence),
    },
  };
}

type HostSeat = RoomSessionV2["localSeat"];
function assertSoloKeeperModuleIdentity(module: ModulePackageV1, world: RoomWorldStateV2): void {
  if (world.activeModule && (world.activeModule.moduleId !== module.moduleId || world.activeModule.revision !== module.revision)) {
    throw new Error("当前房间模组已变化，主持上下文必须使用该房间的准确模组版本");
  }
}
export function validateSoloKeeperOpening(output: SoloKeeperTurnOutput, module: ModulePackageV1, trigger: SoloKeeperTrigger): void {
  if (trigger.kind !== "start" || module.scenes.length === 0 && module.locations.length === 0) return;
  const sourceIds = new Set([...module.scenes, ...module.locations].map(source => source.id));
  if (!output.operations.some(operation => operation.kind === "showScene" && sourceIds.has(operation.sceneId))) {
    throw new Error(`开场必须使用当前模组已有的场景或地点，通过 showScene 引用其真实 ID；候选：${[...sourceIds].slice(0, 12).join("、")}`);
  }
}
function validateProposal(world: RoomWorldStateV2, proposal: RoomEventProposalV2, sender: HostSeat, commandId: string): RoomWorldStateV2 {
  return reduceRoomWorldStateV2(world, {
    ...proposal, protocolVersion: 2, roomId: world.roomId!, eventId: commandId,
    causedByCommandId: commandId, sender, sequence: world.lastSequence + 1, occurredAt: new Date().toISOString(),
  } as RoomEventV2);
}
function normalizeCheckSkill(skill: string): string {
  const traditional: Record<string, string> = { 偵: "侦", 體: "体", 質: "质", 靈: "灵", 知: "知", 識: "识", 運: "运", 圖: "图", 書: "书", 館: "馆", 聽: "听", 學: "学", 醫: "医", 說: "说", 話: "话", 術: "术", 駕: "驾", 駛: "驶", 潛: "潜", 行: "行", 鬥: "斗", 閃: "闪", 避: "避", 檢: "检", 損: "损", 傷: "伤", 電: "电", 腦: "脑", 機: "机", 維: "维", 修: "修", 騙: "骗", 語: "语", 懼: "惧", 動: "动", 植: "植", 會: "会", 計: "计", 經: "经", 濟: "济", 慫: "怂", 嚇: "吓", 蹤: "踪", 縱: "纵", 貓: "猫", 裝: "装", 毆: "殴", 槍: "枪", 彈: "弹", 蘇: "苏", 魯: "鲁", 歷: "历", 鎖: "锁", 讀: "读", 騎: "骑", 導: "导", 喬: "乔", 悅: "悦", 評: "评", 級: "级", 爆: "爆", 破: "破" };
  return [...skill.trim().toLowerCase()].map(char => traditional[char] ?? char).join("").replace(/\s+/gu, "").replace(/检定$/u, "");
}
const characteristicNames: Record<string, keyof Coc7Character["characteristics"]> = { 力量: "str", 体质: "con", 体型: "siz", 敏捷: "dex", 外貌: "app", 智力: "int", 灵感: "int", 意志: "pow", 教育: "edu", 知识: "edu", 幸运: "luck" };
export function soloKeeperSkillTarget(character: Coc7Character, skill: string): number | undefined {
  const normalized = normalizeCheckSkill(skill);
  const matching = character.skills.filter(entry => normalizeCheckSkill(entry.name) === normalized || entry.id === skill);
  const values = new Set(matching.map(entry => entry.value));
  if (values.size > 1) return undefined;
  const target = ["san", "sanity", "理智", "心智"].includes(normalized)
    ? character.derived.sanity
    : matching[0]?.value ?? character.characteristics[(characteristicNames[normalized] ?? normalized) as keyof Coc7Character["characteristics"]];
  return typeof target === "number" && Number.isInteger(target) && target >= 1 && target <= 100 ? target : undefined;
}
export function soloKeeperAllowedChecks(character: Coc7Character): { skill: string; target: number }[] {
  const tokens = [...character.skills.map(skill => skill.name), ...Object.keys(characteristicNames), "SAN"];
  return [...new Set(tokens)].flatMap(skill => {
    const target = soloKeeperSkillTarget(character, skill);
    return target === undefined ? [] : [{ skill, target }];
  });
}

/** Preflight the whole output against a simulated current world before publishing any part. */
export async function planSoloKeeperActions(
  candidate: SoloKeeperTurnOutput,
  module: ModulePackageV1,
  initialWorld: RoomWorldStateV2,
  sender: HostSeat,
): Promise<PlannedAction[]> {
  const output = soloKeeperTurnOutputSchema.parse(candidate);
  if (!isKeeperV2(sender)) throw new Error("只有 KP 能主持游戏");
  assertSoloKeeperModuleIdentity(module, initialWorld);
  let world = initialWorld;
  const actions: PlannedAction[] = [];
  const add = (proposal: RoomEventProposalV2) => {
    const commandId = crypto.randomUUID();
    world = validateProposal(world, proposal, sender, commandId);
    actions.push({ commandId, proposal });
  };
  const room = { kind: "room" } as const;
  const spoken = new Set<string>();
  const say = (message: string, persona?: { name: string; entityId: string }) => {
    const key = `${persona?.entityId ?? "keeper"}:${message}`;
    if (spoken.has(key)) return;
    spoken.add(key);
    add({ type: "chat.message", audience: room, payload: { message, format: "plain", ...(persona ? { persona } : {}) } });
  };
  if (output.narration) say(output.narration);
  for (const op of output.operations) {
    switch (op.kind) {
      case "npc": {
        const entity = world.entities.get(op.npcId);
        const npc = module.npcs.find(npc => npc.id === op.npcId);
        if ((!entity || entity.kind !== "npc" || entity.audience.kind !== "room") && !npc) throw new Error("KP 引用了不存在或尚未公开的人物");
        // The public card contains only this spoken encounter, never the private embedded NPC card.
        let entityId = entity?.kind === "npc" && entity.audience.kind === "room" ? entity.entityId : undefined;
        let publicName = entityId ? entity!.name : op.name ?? "来访者";
        if (!entityId) {
          const existing = [...world.entities.values()].find(item => item.kind === "npc" && item.audience.kind === "room" && item.data.soloModuleNpcId === npc!.id);
          entityId = existing?.entityId ?? crypto.randomUUID();
          if (existing) publicName = existing.name;
          if (!existing) add({ type: "entity.upserted", audience: room, payload: { entity: {
            schemaVersion: 2, entityId, revision: 1, kind: "npc", name: publicName, description: "", artifactIds: [], audience: room,
            data: { soloModuleNpcId: npc!.id }, extensions: {},
          } } });
        }
        say(op.text, { name: publicName, entityId });
        break;
      }
      case "check": {
        const character = world.latestCharacters.get(op.characterId);
        if (!character) throw new Error("检定角色不在当前房间");
        const target = soloKeeperSkillTarget(character, op.skill);
        if (!target) throw new Error(`角色卡没有可用的${op.skill}数值，KP 不能编造检定值`);
        const requestId = op.requestId ?? crypto.randomUUID();
        if (op.requestId) {
          const request = world.checkRequests.get(requestId);
          if (!request || request.characterId !== character.id || request.audience.kind !== "room") throw new Error("待裁定检定与当前角色不匹配");
        } else {
          if ([...world.checkRequests.values()].some(request => request.characterId === character.id && !world.checkClosures.has(request.requestId) && !world.checkAuthorizations.get(request.requestId)?.resolvedByEventId)) {
            throw new Error("调查员已有待处理检定，请先裁定或等待实际掷骰");
          }
          add({ type: "check.requested", audience: room, payload: { requestId, characterId: character.id, characterName: character.name, skillName: op.skill, proposedTarget: target, reason: op.reason } });
        }
        add({ type: "check.authorized", audience: room, payload: { requestId, skillName: op.skill, target, requiredDifficulty: op.difficulty,
          bonusDice: op.bonusDice ?? 0, penaltyDice: op.penaltyDice ?? 0, note: op.reason,
          ...(op.failureConsequence ? { failureConsequence: op.failureConsequence } : {}),
        } });
        break;
      }
      case "closeCheck":
        add({ type: "check.closed", audience: room, payload: { requestId: op.requestId, outcome: op.outcome, note: op.text } });
        break;
      case "checkOutcome": {
        if (!world.checkAuthorizations.get(op.requestId)?.resolvedByEventId) throw new Error("必须等待调查员实际掷骰后才能结算");
        if (world.checkOutcomes.has(op.requestId)) throw new Error("该检定已经结算");
        add({ type: "check.outcome.described", audience: room, payload: { requestId: op.requestId, text: op.text } });
        break;
      }
      case "revealClue": {
        const clue = module.clues.find(clue => clue.id === op.clueId);
        if (!clue) throw new Error("KP 引用了不存在的模组线索");
        if (op.basis === "check" && (!op.requestId || world.checkAuthorizations.get(op.requestId)?.resolvedSuccess !== true)) throw new Error("检定线索需要实际成功的骰子结果");
        if (op.basis === "automatic" && op.requestId) throw new Error("自动发现不能伪装成检定结果");
        const artifactId = await moduleClueArtifactId(module, clue.id);
        const previous = world.artifacts.get(artifactId) ?? [...world.artifacts.values()].find(item => {
          const ref = item.extensions.sourceRef as { moduleId?: string; revision?: number; id?: string; kind?: string } | undefined;
          return item.kind === "clue" && ref?.moduleId === module.moduleId && ref.revision === module.revision && ref.id === clue.id;
        });
        if (previous) throw new Error("该线索已经存在，请沿用已公开的卡片");
        add({ type: "artifact.upserted", audience: room, payload: { artifact: {
          // Parsed clue titles can themselves identify the culprit or ritual.
          schemaVersion: 2, artifactId, revision: 1, kind: "clue", title: op.title ?? "调查线索",
          description: "", body: op.text, attachments: [], audience: room, locked: true, archived: false,
          extensions: { sourceRef: { moduleId: module.moduleId, revision: module.revision, kind: "clue", id: clue.id } },
        } } });
        break;
      }
      case "showScene": {
        const current = world.entities.get(op.sceneId);
        const source = module.scenes.find(scene => scene.id === op.sceneId) ?? module.locations.find(location => location.id === op.sceneId);
        if (current && (current.kind === "location" || current.kind === "scene") && current.audience.kind === "room") {
          if (world.activeSceneEntityId !== current.entityId) add({ type: "scene.focused", audience: room, payload: { sceneEntityId: current.entityId } });
          say(op.text);
          break;
        }
        if (!source) throw new Error("KP 引用了不存在或未公开的场景");
        const existing = [...world.entities.values()].find(item => (item.kind === "scene" || item.kind === "location") && item.audience.kind === "room" && item.data.soloModuleSceneId === source.id);
        // Module scene names are outline headings and are not guaranteed public copy.
        const entity: RoomEntityV2 = existing ?? { schemaVersion: 2, entityId: crypto.randomUUID(), revision: 1, kind: "scene", name: op.title ?? "当前场景", description: op.text, artifactIds: [], audience: room, data: { soloModuleSceneId: source.id }, extensions: {} };
        if (!existing) add({ type: "entity.upserted", audience: room, payload: { entity } });
        if (world.activeSceneEntityId !== entity.entityId) add({ type: "scene.focused", audience: room, payload: { sceneEntityId: entity.entityId } });
        if (existing) say(op.text);
        break;
      }
      case "fact":
        if ([...world.tableStory.facts.values()].includes(op.text)) throw new Error("该剧情事实已经记录");
        add({ type: "table.action", audience: room, payload: { action: { kind: "story.incident", text: op.text } } });
        break;
      case "ending":
        add({ type: "table.action", audience: room, payload: { action: { kind: "story.ending", causeEventId: op.causeEventId, title: op.title, text: op.text } } });
        break;
    }
  }
  return actions;
}
