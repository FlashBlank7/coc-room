import {
  DEFAULT_TABLE_LOCATION,
  isKeeperV2,
  parseDiceExpression,
  isHumanKeeperWorkbenchArtifactV2,
  reduceRoomWorldStateV2,
  type Coc7Character,
  type ModulePackageV1,
  type RoomEntityV2,
  type RoomEventProposalV2,
  type RoomEventV2,
  type RoomWorldStateV2,
} from "@coc-room/protocol";
import type { LocalRepository } from "../data/repository";
import { newModuleClueArtifactId } from "../lib/module-clue-id";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import {
  soloKeeperTurnOutputSchema,
  type SoloKeeperTrigger,
  type SoloKeeperOperation,
  type SoloKeeperTurnOutput,
  type SoloKeeperTurnRequest,
} from "./solo-keeper-contract";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import { buildKeeperSceneContext } from "./keeper-scene-context";
import { selectNpcRollAuthorizations } from "./keeper-npc-opposition";
import { keeperRewardRules, keeperRewardReceipts, keeperManualRewardNotices, manualRewardNoticeProposal, rewardCardProposal, rewardRollReason, validateRewardEvidence, validateRewardOutcome, validateRewardConditionQuote, type KeeperDicePayload, type KeeperRewardWrite } from "./keeper-settlement";

type Repository = Pick<LocalRepository, "getSetting" | "setSetting" | "listAuthorityEventsV2">;
interface PlannedAction { commandId: ReturnType<Crypto["randomUUID"]>; proposal: RoomEventProposalV2; roll?: KeeperDicePayload; rewardWrite?: KeeperRewardWrite }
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
            turn.actions = await planSoloKeeperActions(output, this.options.module, this.currentWorld(), this.options.host.localSeat, { sourceText: this.options.sourceText, events });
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
        if (action.roll) await this.options.host.rollDiceConfirmed(action.roll, { kind: "room" }, action.commandId);
        else {
          const proposal = action.rewardWrite ? rewardCardProposal(action.rewardWrite, this.currentWorld(), events) : action.proposal;
          validateProposal(this.currentWorld(), proposal, this.options.host.localSeat, action.commandId);
          await this.options.host.submitConfirmed(proposal, action.commandId);
        }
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
  const selected = buildKeeperSceneContext(options.module, options.sourceText, world, events, trigger);
  return {
    requestId, provider: options.provider, model: options.model,
    context: {
      // Extension namespaces can contain attachment storage records, inline images,
      // and local import metadata. None of those are scenario evidence.
      module: selected.module,
      sourceCoverage: selected.retrieval.evidence.length ? "original-excerpt" : "structured-only",
      retrieval: selected.retrieval,
      world: {
        ...(world.tableStory.hearingAuthorizations.size ? { hearingAuthorizations: [...world.tableStory.hearingAuthorizations.values()].map(({ eventId, quote, speakerSeatId, tableSeatIds }) => ({ eventId, quote, speakerSeatId, tableSeatIds })) } : {}),
        viewpoint: { location: world.tableStory.viewpoint.location,
          locationsBySeat: Object.fromEntries(world.tableStory.viewpoint.locationsBySeat) },
        settlement: { rules: keeperRewardRules(options.module, options.sourceText), receipts: [...world.latestCharacters.values()].flatMap(keeperRewardReceipts).filter(receipt => receipt.roomId === world.roomId), ...(keeperManualRewardNotices(world).length ? { manualNotices: keeperManualRewardNotices(world) } : {}) },
        lastSequence: world.lastSequence,
        ...(world.activeModule ? { activeModule: world.activeModule } : {}),
        ...(world.activeSceneEntityId ? { activeSceneEntityId: world.activeSceneEntityId } : {}),
        entities: [...world.entities.values()].map(entity => ({
          entityId: entity.entityId, revision: entity.revision, kind: entity.kind, name: entity.name,
          description: entity.description, audience: entity.audience, artifactIds: entity.artifactIds,
          data: { sourceRef: entity.data.sourceRef, soloModuleSceneId: entity.data.soloModuleSceneId, soloModuleNpcId: entity.data.soloModuleNpcId },
        })),
        artifacts: [...world.artifacts.values()].filter(artifact => !isHumanKeeperWorkbenchArtifactV2(artifact)).map(artifact => ({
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
      trigger, recentPublicEvents: selected.recentPublicEvents,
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

/** A cited departure sentence cannot borrow an unrelated sentence's intent. */
function movementStatement(message: string, quote: string, location: string): string {
  const destination = message.indexOf(quote) + quote.indexOf(location);
  let start = destination;
  let end = destination + location.length;
  const boundary = /[。！？!?；;\n]/u;
  while (start > 0 && !boundary.test(message[start - 1]!)) start--;
  while (end < message.length && !boundary.test(message[end]!)) end++;
  return message.slice(start, end);
}

/** Movement cites an already recorded action, so placing it before only local
 * observations changes no game adjudication. Never cross checks or other
 * operations that could establish a dependency, or collapse a multi-stop trip. */
function keeperOperationOrder(operations: readonly SoloKeeperOperation[]): SoloKeeperOperation[] {
  const moved = new Set<string>();
  let contentStarted = false;
  let mechanicsStarted = false;
  let normalize = false;
  for (const op of operations) {
    if (op.kind === "viewpoint" && op.tableSeatIds.length === 0) {
      // Camera-only choices retain their position, including after game
      // operations. A later movement must not be hoisted across that choice.
      mechanicsStarted = true;
      continue;
    }
    if (op.kind === "viewpoint") {
      for (const seatId of op.tableSeatIds) {
        if (moved.has(seatId)) throw new Error("同一回合不能为同一调查员安排多次移动；请按实际行动逐回合推进");
        moved.add(seatId);
      }
      if (contentStarted) {
        if (mechanicsStarted) throw new Error("地点变更不能跨越检定、线索或其他裁定；请先记录本轮已获授权的地点变更，再发布各地观察");
        normalize = true;
      }
    } else {
      contentStarted = true;
      if (op.kind !== "observe") mechanicsStarted = true;
    }
  }
  return normalize ? [...operations.filter(op => op.kind === "viewpoint" && op.tableSeatIds.length > 0), ...operations.filter(op => op.kind !== "viewpoint" || op.tableSeatIds.length === 0)] : [...operations];
}

/** Preflight the whole output against a simulated current world before publishing any part. */
export async function planSoloKeeperActions(
  candidate: SoloKeeperTurnOutput,
  module: ModulePackageV1,
  initialWorld: RoomWorldStateV2,
  sender: HostSeat,
  evidence: { sourceText?: string; events?: readonly RoomEventV2[] } = {},
): Promise<PlannedAction[]> {
  const output = soloKeeperTurnOutputSchema.parse(candidate);
  const operations = keeperOperationOrder(output.operations);
  if (!isKeeperV2(sender)) throw new Error("只有 KP 能主持游戏");
  assertSoloKeeperModuleIdentity(module, initialWorld);
  let world = initialWorld;
  const actions: PlannedAction[] = [];
  const adjudicationId = crypto.randomUUID();
  let perceivedAt: string | undefined;
  let hearingScope: Pick<RoomEventProposalV2, "heardBy" | "hearingBasis"> | undefined;
  const add = (proposal: RoomEventProposalV2) => {
    proposal = { ...proposal, adjudicationId };
    if (perceivedAt) proposal = { ...proposal, perceivedAt };
    if (hearingScope) {
      const grant = world.tableStory.hearingAuthorizations.get(hearingScope.hearingBasis!.eventId);
      proposal = { ...proposal, ...hearingScope, ...(grant && grant.audience.kind !== "room" ? { audience: grant.audience } : {}) };
    }
    const commandId = crypto.randomUUID();
    world = validateProposal(world, proposal, sender, commandId);
    actions.push({ commandId, proposal });
  };
  const room = { kind: "room" } as const;
  const rewardRules = keeperRewardRules(module, evidence.sourceText);
  const rewardPairs = new Set<string>();
  const npcRollPairs = new Set<string>();
  const spoken = new Set<string>();
  const say = (message: string, persona?: { name: string; entityId: string }) => {
    const key = `${perceivedAt ?? "unscoped"}:${JSON.stringify(hearingScope?.heardBy ?? [])}:${persona?.entityId ?? "keeper"}:${message}`;
    if (spoken.has(key)) return;
    spoken.add(key);
    add({ type: "chat.message", audience: room, payload: { message, format: "plain", ...(persona ? { persona } : {}) } });
  };
  const notifyManualReward = (rule: ReturnType<typeof keeperRewardRules>[number], character: Coc7Character, expression: string) => {
    if (keeperRewardReceipts(character).some(receipt => receipt.roomId === world.roomId && receipt.ruleId === rule.id)) {
      say(`${character.name}：这项奖励已有真实掷骰和角色卡回执，本轮不再领取。`);
      return;
    }
    if (keeperManualRewardNotices(world).some(notice => notice.ruleId === rule.id && notice.characterId === character.id)) return;
    // Emit one exact recipient-specific reminder plus a private durable notice.
    // No dice action, placeholder card write, or paid receipt is created.
    say(`${character.name}：这项奖励已确认适用，原文奖励为「${rule.clause.trim()}」。请你自己掷 ${expression}，把实际结果加到当前理智 ${character.derived.sanity}（不超过上限 ${character.derived.maxSanity}），再更新当前房间角色卡。本桌这里只记已提醒，尚未自动掷骰或加点。`);
    add(manualRewardNoticeProposal(rule, character, world, expression));
  };
  let narrated = false;
  for (let index = 0; index < operations.length; index++) {
    let op = operations[index]!;
    // One local response is one chat card. Do not merge across another place
    // or a mechanical operation: their order determines what is perceived.
    if (op.kind === "observe") {
      const paragraphs = [op.text];
      let length = op.text.length;
      while (operations[index + 1]?.kind === "observe") {
        const next = operations[index + 1]!;
        if (next.kind !== "observe" || next.location !== op.location || next.perceivedAt !== op.perceivedAt ||
          JSON.stringify(next.heardBy) !== JSON.stringify(op.heardBy) ||
          JSON.stringify(next.hearingBasis) !== JSON.stringify(op.hearingBasis) || length + 2 + next.text.length > 20_000) break;
        index++;
        if (paragraphs.at(-1) === next.text) continue;
        paragraphs.push(next.text);
        length += 2 + next.text.length;
      }
      op = { ...op, text: paragraphs.join("\n\n") };
    }
    if (op.kind !== "viewpoint") {
      if (!narrated && output.narration) say(output.narration);
      narrated = true;
    }
    perceivedAt = "perceivedAt" in op ? op.perceivedAt : undefined;
    hearingScope = "heardBy" in op && op.heardBy ? { heardBy: op.heardBy, hearingBasis: op.hearingBasis } : undefined;
    if (hearingScope && !perceivedAt && op.kind !== "observe") perceivedAt = world.tableStory.viewpoint.location;
    switch (op.kind) {
      case "npcRoll": {
        if (npcRollPairs.has(op.authorizationId)) throw new Error("同一回合不能重复行使同一NPC对抗权限");
        npcRollPairs.add(op.authorizationId);
        const receipt = world.tableStory.npcRollReceipts.get(op.authorizationId);
        if (receipt) { say(`这一次NPC${receipt.skill}对抗已有真实骰${receipt.roll}，沿用原结果，不重投。`); break; }
        const grant = selectNpcRollAuthorizations(initialWorld, module, evidence.events ?? [], evidence.sourceText).find(g => g.authorizationId === op.authorizationId);
        if (!grant) throw new Error("NPC对抗权限不在当前原文与真实事件生成的菜单中");
        if (!world.tableStory.npcRollAuthorizations.has(grant.authorizationId)) add({ type: "table.action", audience: room, payload: { action: { kind: "story.npcRoll.authorize", ...grant } } });
        const defender = grant.attack && world.checkRequests.get(grant.requestIds[0]!)?.characterName;
        const reason = defender ? `${grant.attack!.opponentName}对${defender}的近战攻击（${grant.skill}）` : `NPC ${grant.npcName}：${grant.skill}对抗`;
        actions.push({ commandId: crypto.randomUUID(), proposal: { type: "chat.message", audience: room, payload: { message: "结算正式NPC对抗骰", format: "plain" } },
          roll: { expression: "1d100", reason, target: grant.target, requiredDifficulty: "regular", bonusDice: 0, penaltyDice: 0, npcAuthorizationId: grant.authorizationId } });
        break;
      }
      case "viewpoint": {
        if (op.tableSeatIds.length === 0) {
          const occupiedLocations = [...world.tableSeats.values()].filter(seat => seat.gameRole === "investigator" && seat.occupantSeatId)
            .map(seat => world.tableStory.viewpoint.locationsBySeat.get(seat.occupantSeatId!) ?? DEFAULT_TABLE_LOCATION);
          if (!occupiedLocations.includes(op.location)) throw new Error("纯切镜头只能选择当前已入座调查员实际所在的地点，不能新造地点或移动任何人");
          if (world.tableStory.viewpoint.location !== op.location) add({ type: "table.action", audience: room,
            payload: { action: { kind: "story.viewpoint", location: op.location, tableSeatIds: [] } } });
          break;
        }
        if (new Set(op.tableSeatIds).size !== op.tableSeatIds.length) throw new Error("地点变更不能重复列出席位");
        const basisEventIds = new Set<string>();
        for (const tableSeatId of op.tableSeatIds) {
          const seat = world.tableSeats.get(tableSeatId);
          if (!seat || seat.gameRole !== "investigator" || !seat.occupantSeatId) throw new Error("只能更新本桌已入座调查员的地点");
          if ((world.tableStory.viewpoint.locationsBySeat.get(seat.occupantSeatId) ?? DEFAULT_TABLE_LOCATION) === op.location) continue;
          const basis = op.basis.filter(item => item.tableSeatId === tableSeatId);
          if (basis.length !== 1) throw new Error("每位移动调查员都需要自己已声明或已确立的移动证据");
          const source = evidence.events?.find(event => event.eventId === basis[0]!.eventId);
          const quote = basis[0]!.quote;
          const lastMove = evidence.events?.filter(event => event.type === "table.action" && event.payload.action.kind === "story.viewpoint" && event.payload.action.tableSeatIds.includes(tableSeatId)).at(-1);
          if (!source || source.audience.kind !== "room" || source.sequence > initialWorld.lastSequence || source.sequence <= (lastMove?.sequence ?? 0)
            || !quote.includes(op.location)) throw new Error("地点变更必须引用本桌当前移动之后的真实事件原句与目标地点");
          const ownSpeech = source.type === "chat.message" && source.sender.seatId === seat.occupantSeatId && !source.payload.persona
            && source.payload.message.includes(quote) && (!seat.aiAssignmentId || source.sender.extensions.tableAiAssignmentId === seat.aiAssignmentId);
          const established = source.type === "table.action" && source.payload.action.kind === "story.incident" && isKeeperV2(source.sender)
            && initialWorld.tableStory.facts.has(source.eventId) && source.payload.action.text.includes(quote)
            && [seat.name, world.latestCharacters.get(seat.characterId ?? "")?.name].some(name => name && quote.includes(name));
          if (!ownSpeech && !established) throw new Error("不能代替其他调查员决定移动；需该席位本人的原话或已确立事实");
          // Inspect the complete original movement sentence: clipping "去邻居家"
          // out of "我不去邻居家" must not turn a refusal into authority. A later
          // sentence asking someone to testify does not undo one's own arrival.
          if (ownSpeech && source.type === "chat.message" && /(?:不去|不进|不离开|别去|不要去|还没|尚未|如果|假如|要不要|是否|想让|让你|让他|让她|叫你|叫他|叫她|建议|提议|邀请|等.+再)/u.test(movementStatement(source.payload.message, quote, op.location))) throw new Error("提议、条件或否定不能当作调查员已声明移动");
          if (ownSpeech) basisEventIds.add(source.eventId);
        }
        add({ type: "table.action", audience: room, payload: { action: { kind: "story.viewpoint", location: op.location, tableSeatIds: op.tableSeatIds,
          ...(basisEventIds.size ? { basisEventIds: [...basisEventIds] } : {}) } } });
        break;
      }
      case "observe":
        perceivedAt = op.location;
        say(op.text);
        break;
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
          if (!request || request.characterId !== character.id) throw new Error("待裁定检定与当前角色不匹配");
        } else {
          if ([...world.checkRequests.values()].some(request => request.characterId === character.id && !world.checkClosures.has(request.requestId) && !world.checkAuthorizations.get(request.requestId)?.resolvedByEventId)) {
            throw new Error("调查员已有待处理检定，请先裁定或等待实际掷骰");
          }
          add({ type: "check.requested", audience: room, payload: { requestId, characterId: character.id, characterName: character.name, skillName: op.skill, proposedTarget: target, reason: op.reason } });
        }
        add({ type: "check.authorized", audience: world.checkRequests.get(requestId)?.audience ?? room, payload: { requestId, skillName: op.skill, target, requiredDifficulty: op.difficulty,
          bonusDice: op.bonusDice ?? 0, penaltyDice: op.penaltyDice ?? 0, note: op.reason,
          ...(op.failureConsequence ? { failureConsequence: op.failureConsequence } : {}),
        } });
        break;
      }
      case "closeCheck":
        add({ type: "check.closed", audience: world.checkRequests.get(op.requestId)?.audience ?? room, payload: { requestId: op.requestId, outcome: op.outcome, note: op.text } });
        break;
      case "checkOutcome": {
        if (!world.checkAuthorizations.get(op.requestId)?.resolvedByEventId) throw new Error("必须等待调查员实际掷骰后才能结算");
        if (world.checkOutcomes.has(op.requestId)) throw new Error("该检定已经结算");
        add({ type: "check.outcome.described", audience: world.checkRequests.get(op.requestId)?.audience ?? room, payload: { requestId: op.requestId, text: op.text } });
        break;
      }
      case "revealClue": {
        const clue = module.clues.find(clue => clue.id === op.clueId);
        if (!clue) throw new Error("KP 引用了不存在的模组线索");
        if (op.basis === "check" && (!op.requestId || world.checkAuthorizations.get(op.requestId)?.resolvedSuccess !== true)) throw new Error("检定线索需要实际成功的骰子结果");
        if (op.basis === "automatic" && op.requestId) throw new Error("自动发现不能伪装成检定结果");
        const artifactId = await newModuleClueArtifactId(module, clue.id, world.artifacts);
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
      case "sanityReward": {
        if (op.delivery !== "manual" && output.operations.some(item => item.kind === "ending")) throw new Error("先真实掷奖励骰并写卡，下一回合读回后再发布结局");
        const rule = rewardRules.find(rule => rule.id === op.ruleId);
        validateRewardEvidence(rule, op.quote, op.basisEventIds, initialWorld);
        validateRewardOutcome(rule, op.outcomeEvidence, initialWorld);
        parseDiceExpression(op.expression);
        const character = world.latestCharacters.get(op.characterId);
        if (!character) throw new Error("奖励角色不在当前房间");
        if (!/(?:SAN|理智|心智)/iu.test(rule.clause) || !rule.clause.replace(/\s+/gu, "").toLowerCase().includes(op.expression.toLowerCase())
          || !op.quote.replace(/\s+/gu, "").toLowerCase().includes(op.expression.toLowerCase())) throw new Error("SAN奖励骰式必须在这项候选条款及所引用的原句中出现，其他奖励请交真人KP裁定");
        const pair = `${op.ruleId}:${character.id}`;
        if (op.delivery === "manual") {
          if (!rewardPairs.has(pair)) notifyManualReward(rule, character, op.expression);
          rewardPairs.add(pair);
          break;
        }
        if (keeperManualRewardNotices(world).some(notice => notice.ruleId === rule.id && notice.characterId === character.id)) throw new Error("该人已收到本项手动领取提示；未核实人工骰和卡片前不能再叠加自动奖励");
        if (rewardPairs.has(pair) || keeperRewardReceipts(character).some(receipt => receipt.roomId === world.roomId && receipt.ruleId === rule.id)) throw new Error("该角色的这项奖励已结算，不能重复");
        rewardPairs.add(pair);
        const auditAudience = { kind: "host" } as const;
        add({ type: "artifact.upserted", audience: auditAudience, payload: { artifact: { schemaVersion: 2, artifactId: crypto.randomUUID(), revision: 1,
          kind: "note", title: "SAN奖励资格核对（KP）", description: "奖励前提与本桌达成证据，供真人KP复查。", body: JSON.stringify(op, null, 2),
          attachments: [], audience: auditAudience, locked: true, archived: false, extensions: {} } } });
        const reason = rewardRollReason(rule, character.id);
        const existingRoll = evidence.events?.find(event => event.type === "dice.result" && event.payload.reason === reason);
        const rollCommandId = existingRoll?.causedByCommandId ?? crypto.randomUUID();
        if (existingRoll && !existingRoll.causedByCommandId) throw new Error("奖励骰缺少可恢复的命令标识，请真人KP核对");
        // Placeholder proposals retain the journal's existing shape. These are
        // never published: the roll uses a real command and the card is built
        // from the actual resulting event immediately before its commit.
        if (!existingRoll) actions.push({ commandId: rollCommandId as ReturnType<Crypto["randomUUID"]>,
          proposal: { type: "chat.message", audience: room, payload: { message: "结算SAN奖励", format: "plain" } }, roll: { expression: op.expression, reason, bonusDice: 0, penaltyDice: 0 } });
        actions.push({ commandId: crypto.randomUUID(), proposal: { type: "character.updated", audience: room, payload: { character } },
          rewardWrite: { ruleId: rule.id, characterId: character.id, rollCommandId, expression: op.expression } });
        break;
      }
      case "ending": {
        for (const rule of rewardRules) for (const character of initialWorld.latestCharacters.values()) {
          const reviews = op.rewardReview?.filter(review => review.ruleId === rule.id && review.characterId === character.id) ?? [];
          if (reviews.length !== 1) throw new Error("正式结局前必须逐一核对 settlement.rules 对每位调查员的奖励资格，通过 ending.rewardReview 引用原句和本桌事实；不确定可明确留待真人KP裁定");
          const review = reviews[0]!;
          validateRewardEvidence(rule, review.quote, review.basisEventIds, initialWorld);
          if (review.status !== "eligible" && rule.requiresOutcomeEvidence) validateRewardConditionQuote(rule, review.outcomeConditionQuote);
          if (review.status === "eligible" && review.delivery === "manual") {
            if (rule.requiresOutcomeEvidence) validateRewardConditionQuote(rule, review.outcomeConditionQuote);
            const expression = rule.clause.match(/\d{1,2}[dD]\d{1,3}/u)?.[0];
            if (!expression) throw new Error("手动SAN奖励仍须有原文支持的准确骰式");
            parseDiceExpression(expression);
            notifyManualReward(rule, character, expression);
          } else if (review.status === "eligible" && !keeperRewardReceipts(character).some(receipt => receipt.roomId === initialWorld.roomId && receipt.ruleId === rule.id)) throw new Error("适用的SAN奖励尚未掷骰写卡；先用 sanityReward，下一回合读回真实角色卡再结束");
          if (review.status === "unknown") say(`${character.name}：有一项奖励资格尚未确认，保留给真人KP核对，本次未发放。`);
        }
        if (rewardRules.length) {
          const audience = { kind: "host" } as const;
          add({ type: "artifact.upserted", audience, payload: { artifact: { schemaVersion: 2, artifactId: crypto.randomUUID(), revision: 1,
            kind: "note", title: "结局奖励核对（KP）", description: "原文条件、本桌依据与未决资格供真人KP回查。",
            body: JSON.stringify({ moduleId: module.moduleId, revision: module.revision, causeEventId: op.causeEventId, decisions: op.rewardReview }, null, 2),
            attachments: [], audience, locked: true, archived: false, extensions: {} } } });
        }
        add({ type: "table.action", audience: room, payload: { action: { kind: "story.ending", causeEventId: op.causeEventId, title: op.title, text: op.text } } });
        break;
      }
    }
  }
  if (!narrated && output.narration) { perceivedAt = undefined; say(output.narration); }
  return actions;
}
