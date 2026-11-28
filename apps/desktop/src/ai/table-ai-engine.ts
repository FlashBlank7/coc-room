import type { ModulePackageV1, RoomCommandV2, RoomEventProposalV2, RoomWorldStateV2, SeatV2 } from "@coc-room/protocol";
import type { LocalRepository } from "../data/repository";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import { buildSoloKeeperTurnRequest, planSoloKeeperActions, validateSoloKeeperOpening } from "./solo-keeper-engine";
import { draftSoloKeeperTurn } from "./solo-keeper-provider";
import type { SoloKeeperTrigger, SoloKeeperTurnOutput, SoloKeeperTurnRequest } from "./solo-keeper-contract";
import { buildTableInvestigatorContext, draftTableInvestigatorAction, type TableInvestigatorRequest } from "./table-investigator-provider";
import { rewardCardProposal, type KeeperRewardWrite } from "./keeper-settlement";

type Repository = Pick<LocalRepository, "getSetting" | "setSetting" | "listAuthorityEventsV2">;
type DicePayload = Extract<RoomCommandV2, { type: "dice.roll" }>["payload"];
type Action = { commandId: ReturnType<Crypto["randomUUID"]> } & ({ kind: "event"; proposal: RoomEventProposalV2; rewardWrite?: KeeperRewardWrite } | { kind: "roll"; payload: DicePayload });
interface Turn { tableSeatId: string; assignmentId?: string; role: "keeper" | "investigator" | "roll"; trigger: SoloKeeperTrigger; phase: "pending" | "applying" | "done" | "error"; requestId: string; baseline?: number; actions?: Action[]; error?: string; afterSequence?: number }
interface Journal { version: 1; paused: boolean; watermark: number; turns: Turn[]; completed: boolean }
const activeRunners = new Set<string>();
const closingRunners = new Map<string, Promise<void>>();
export interface TableAiSnapshot { status: "idle" | "thinking" | "applying" | "paused" | "error" | "completed"; pendingCount: number; completedCount: number; activeSeatId?: string; error?: string }
export interface TableAiEngineOptions {
  host: RoomSessionV2; repository: Repository; module?: ModulePackageV1; sourceText?: string;
  provider: "codex" | "deepseek"; model: string;
  /** Shared-table AI investigators only. Codex always keeps the main model. */
  investigatorModel?: string | (() => string);
  runKeeper?: (request: SoloKeeperTurnRequest, signal: AbortSignal) => Promise<SoloKeeperTurnOutput>;
  runInvestigator?: (request: TableInvestigatorRequest, signal: AbortSignal) => Promise<string>;
}

/** One authority-owned runner for the ordinary shared table. A human trigger (or
 * explicit Continue) permits a bounded round; AI output never schedules itself.
 * Persisted command IDs make partial commits and real dice safe to resume. */
export class TableAiEngine {
  private journal?: Journal;
  private disposed = false;
  private busy = false;
  private abort?: AbortController;
  private activeSeatId?: string;
  private state: TableAiSnapshot["status"] = "idle";
  private error?: string;
  private writes: Promise<void> = Promise.resolve();
  private serial: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private releaseAuthority?: () => Promise<void>;
  private readonly settingKey: string;
  constructor(private readonly options: TableAiEngineOptions) {
    if (!options.host.isHost) throw new Error("共享桌 AI 必须由房间连接管理端运行");
    const module = options.module;
    this.settingKey = `tableAi.v1.${options.host.room.id}.${module ? `${module.moduleId}.${module.revision}` : "no-module"}`;
  }
  get snapshot(): TableAiSnapshot {
    const turns = this.journal?.turns ?? [];
    return { status: this.journal?.paused ? "paused" : this.journal?.completed ? "completed" : this.state,
      pendingCount: turns.filter(turn => turn.phase !== "done").length, completedCount: turns.filter(turn => turn.phase === "done").length,
      ...(this.activeSeatId ? { activeSeatId: this.activeSeatId } : {}), ...(this.error ? { error: this.error } : {}) };
  }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  private notify(): void { for (const listener of this.listeners) listener(); }
  private save(): Promise<void> {
    const value = JSON.stringify(this.journal);
    const next = this.writes.then(() => this.options.repository.setSetting(this.settingKey, value));
    this.writes = next.catch(() => undefined); return next;
  }
  private serialize(action: () => Promise<void>): Promise<void> {
    const next = this.serial.then(action); this.serial = next.catch(() => undefined); return next;
  }
  private world(): RoomWorldStateV2 { return this.options.host.authorityWorld; }
  private assertModule(): void {
    const active = this.world().activeModule, module = this.options.module;
    if (active && module && (active.moduleId !== module.moduleId || active.revision !== module.revision)) throw new Error("房间模组已变化，请重新载入该房间指定的模组修订后继续 AI");
  }
  async start(): Promise<void> {
    try { await this.serialize(async () => {
      if (this.journal || this.disposed) return;
      await this.acquireAuthority();
      if (this.disposed) { await this.releaseAuthority?.(); this.releaseAuthority = undefined; return; }
      if (!this.world().sharedTable) throw new Error("共享桌 AI 只能运行在普通多人房间");
      this.assertModule();
      const stored = await this.options.repository.getSetting(this.settingKey);
      if (stored) {
        const value = JSON.parse(stored) as Journal;
        if (value.version !== 1 || !Array.isArray(value.turns) || typeof value.paused !== "boolean" || !Number.isInteger(value.watermark)) throw new Error("共享桌 AI 进度记录无效，不能自动重放");
        this.journal = value;
      } else {
        this.journal = { version: 1, paused: false, watermark: this.world().lastSequence, turns: [], completed: false };
        this.schedule({ id: "start", kind: this.world().activeSceneEntityId ? "continue" : "start" });
      }
      this.error = this.journal.turns.find(turn => turn.phase === "error")?.error;
      if (this.error) this.state = "error";
      await this.scan(); await this.save(); this.notify();
    }); } catch (cause) { await this.releaseAuthority?.(); this.releaseAuthority = undefined; throw cause; }
    this.kick();
  }
  private async acquireAuthority(): Promise<void> {
    const id = this.options.host.room.id;
    await closingRunners.get(id);
    if (activeRunners.has(id)) throw new Error("这间房的 AI 已在另一个窗口运行，请先关闭那里的房间");
    activeRunners.add(id);
    let releaseLock: (() => void) | undefined;
    let lockRequest: Promise<unknown> | undefined;
    let releasing: Promise<void> | undefined;
    this.releaseAuthority = () => {
      releaseLock?.();
      // Returning from the held callback only requests release. Browsers may
      // acknowledge that release later by settling navigator.locks.request.
      releasing ??= (lockRequest ?? Promise.resolve()).then(() => { activeRunners.delete(id); }, () => { activeRunners.delete(id); });
      return releasing;
    };
    if (typeof window === "undefined") return;
    if (!navigator.locks) throw new Error("当前环境缺少房间 AI 的本机独占锁，请更新浏览器后重试");
    await new Promise<void>((resolve, reject) => {
      lockRequest = navigator.locks.request(`coc-room-table-ai:${id}`, { ifAvailable: true }, async lock => {
        if (!lock) { reject(new Error("这间房的 AI 已在另一个窗口运行，请先关闭那里的房间")); return; }
        await new Promise<void>(release => { releaseLock = release; if (this.disposed) release(); resolve(); });
      });
      void lockRequest.catch(reject);
    });
  }
  async observe(): Promise<void> {
    await this.serialize(async () => { if (!this.journal || this.disposed) return; await this.scan(); await this.save(); this.notify(); });
    this.kick();
  }
  private async scan(): Promise<void> {
    const journal = this.journal!;
    const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
    if (events.some(event => event.sequence > journal.watermark && event.type === "table.action" && event.payload.action.kind === "story.ending")) {
      journal.completed = true; this.abort?.abort();
      for (const turn of journal.turns) if (turn.phase !== "done") turn.phase = "done";
    }
    // Exclude persisted AI actor identities even if a seat was subsequently removed.
    const real = events.filter(event => event.sequence > journal.watermark && !event.sender.seatId.startsWith("ai:")
      && event.audience.kind === "room" && (["chat.message", "dice.result", "check.requested", "check.authorized", "check.closed", "check.outcome.described", "scene.focused"].includes(event.type)
        || event.type === "table.action" && (event.payload.action.kind.startsWith("story.") || ["activity.entry.start", "activity.location.move", "activity.investigation.start", "activity.investigation.reveal", "activity.day.set"].includes(event.payload.action.kind))));
    journal.watermark = Math.max(journal.watermark, ...events.map(event => event.sequence));
    const latest = real.at(-1);
    if (latest && !journal.completed) this.schedule({ id: latest.eventId, kind: "event", eventId: latest.eventId });
  }
  private schedule(trigger: SoloKeeperTrigger): void {
    const journal = this.journal!;
    if (journal.turns.some(turn => turn.trigger.id === trigger.id)) return;
    const seats = [...this.world().tableSeats.values()].filter(seat => seat.occupantKind === "ai" && this.options.host.getAiSeat(seat.tableSeatId)).sort((a, b) => a.tableSeatId.localeCompare(b.tableSeatId));
    const keepers = seats.filter(seat => seat.gameRole === "keeper" && this.options.module && this.world().activeModule);
    const investigators = seats.filter(seat => seat.gameRole === "investigator");
    // Only one designated AI KP answers a trigger even when several are seated.
    const keeper = keepers.length ? keepers[hash(trigger.id) % keepers.length] : undefined;
    const add = (tableSeatId: string, role: Turn["role"], afterSequence?: number) => journal.turns.push({ tableSeatId, role, trigger,
      assignmentId: this.options.host.getAiSeat(tableSeatId)?.extensions.tableAiAssignmentId as string | undefined,
      phase: "pending", requestId: crypto.randomUUID(), ...(afterSequence === undefined ? {} : { afterSequence }) });
    const baseline = this.world().lastSequence;
    if (keeper) add(keeper.tableSeatId, "keeper");
    for (const seat of investigators) add(seat.tableSeatId, "investigator");
    if (keeper && investigators.length) add(keeper.tableSeatId, "keeper", baseline);
    for (const seat of investigators) add(seat.tableSeatId, "roll");
    if (keeper && investigators.length) add(keeper.tableSeatId, "keeper", baseline);
  }
  async pause(): Promise<void> {
    if (this.journal) this.journal.paused = true;
    this.abort?.abort();
    await this.serialize(async () => { if (this.journal) await this.save(); this.notify(); });
  }
  async resume(): Promise<void> {
    await this.serialize(async () => { if (!this.journal || this.disposed) return; this.journal.paused = false; await this.scan(); await this.save(); this.notify(); });
    this.kick();
  }
  async continue(): Promise<void> {
    await this.serialize(async () => {
      if (!this.journal || this.disposed) return;
      this.assertModule();
      const failed = this.journal.turns.find(turn => turn.phase === "error");
      if (failed) {
        if (failed.actions) {
          const own = new Set(failed.actions.map(action => action.commandId as string));
          const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
          if (events.some(event => event.sequence > failed.baseline! && !own.has(event.causedByCommandId ?? ""))) delete failed.actions;
        }
        failed.phase = failed.actions ? "applying" : "pending";
        if (!failed.actions) failed.requestId = crypto.randomUUID();
        delete failed.error;
      }
      else if (!this.journal.turns.some(turn => turn.phase !== "done")) this.schedule({ id: crypto.randomUUID(), kind: "continue" });
      this.journal.paused = false; this.journal.completed = false; this.error = undefined; this.state = "idle";
      await this.save(); this.notify();
    });
    this.kick();
  }
  async cancel(): Promise<void> {
    if (this.journal) this.journal.paused = true;
    this.abort?.abort();
    await this.serialize(async () => {
      if (!this.journal) return;
      for (const turn of this.journal.turns) if (turn.phase !== "done") turn.phase = "done";
      this.state = "idle"; this.error = undefined;
      await this.save(); this.notify();
    });
  }
  dispose(): void {
    this.disposed = true; this.abort?.abort(); this.listeners.clear();
    const release = this.releaseAuthority; this.releaseAuthority = undefined;
    if (release) {
      const id = this.options.host.room.id;
      const closing = Promise.all([this.options.host.whenCommandsIdle(), this.writes, this.serial]).then(release, release);
      closingRunners.set(id, closing);
      void closing.then(() => { if (closingRunners.get(id) === closing) closingRunners.delete(id); });
    }
  }
  private kick(): void {
    if (this.busy || this.disposed || !this.journal || this.journal.paused || this.journal.completed || this.state === "error") return;
    const turn = this.journal.turns.find(item => item.phase === "pending" || item.phase === "applying");
    if (!turn) { this.state = "idle"; this.notify(); return; }
    this.busy = true;
    void this.execute(turn).catch(cause => { this.state = "error"; this.error = cause instanceof Error ? cause.message : String(cause); this.notify(); })
      .finally(() => { this.busy = false; this.activeSeatId = undefined; this.kick(); });
  }
  private async execute(turn: Turn): Promise<void> {
    const abort = new AbortController(); this.abort = abort;
    try {
      this.assertModule();
      const actor = this.options.host.getAiSeat(turn.tableSeatId);
      if (!actor || actor.extensions.tableAiAssignmentId !== turn.assignmentId) { turn.phase = "done"; await this.save(); return; }
      this.activeSeatId = actor.seatId;
      if (!turn.actions) {
        this.state = "thinking"; this.notify();
        turn.baseline = this.world().lastSequence; await this.save();
        turn.actions = await this.plan(turn, actor, abort.signal);
        if (abort.signal.aborted || this.disposed || this.journal!.paused) { delete turn.actions; return; }
        if (this.options.host.getAiSeat(turn.tableSeatId)?.extensions.tableAiAssignmentId !== turn.assignmentId) { delete turn.actions; turn.phase = "done"; await this.save(); return; }
        if (this.world().lastSequence !== turn.baseline) { delete turn.actions; throw new Error("现场已有新行动，旧 AI 结果已停止；请继续以当前现场行动"); }
        turn.phase = "applying"; await this.save();
      }
      this.state = "applying"; this.notify();
      for (const action of turn.actions) {
        if (abort.signal.aborted || this.disposed || this.journal!.paused) return;
        if (this.options.host.getAiSeat(turn.tableSeatId)?.extensions.tableAiAssignmentId !== turn.assignmentId) { turn.phase = "done"; await this.save(); return; }
        this.assertModule();
        const events = await this.options.repository.listAuthorityEventsV2(this.options.host.room.id);
        if (events.some(event => event.causedByCommandId === action.commandId)) continue;
        const own = new Set(turn.actions.map(item => item.commandId));
        if (events.some(event => event.sequence > turn.baseline! && !own.has(event.causedByCommandId as ReturnType<Crypto["randomUUID"]>))) throw new Error("现场变化后已停止未执行的旧 AI 行动；请取消后继续");
        if (action.kind === "roll") await this.options.host.rollAsAiSeat(turn.tableSeatId, action.payload, action.commandId);
        else await this.options.host.submitAsAiSeat(turn.tableSeatId, action.rewardWrite ? rewardCardProposal(action.rewardWrite, this.world(), events) : action.proposal, action.commandId);
        await this.save();
      }
      turn.phase = "done"; this.state = "idle"; this.error = undefined;
      if (turn.actions.some(action => action.kind === "event" && action.proposal.type === "table.action" && action.proposal.payload.action.kind === "story.ending")) {
        this.journal!.completed = true;
        for (const queued of this.journal!.turns) if (queued.phase === "pending") queued.phase = "done";
      }
      await this.serialize(async () => { await this.scan(); await this.save(); });
    } catch (cause) {
      if (!abort.signal.aborted && !this.disposed) {
        turn.phase = "error"; turn.error = cause instanceof Error ? cause.message : String(cause);
        this.state = "error"; this.error = turn.error; await this.save();
      }
    } finally { if (this.abort === abort) this.abort = undefined; this.notify(); }
  }
  private async plan(turn: Turn, actor: SeatV2, signal: AbortSignal): Promise<Action[]> {
    const host = this.options.host;
    const tableSeat = this.world().tableSeats.get(turn.tableSeatId);
    if (!tableSeat || tableSeat.occupantKind !== "ai" || (turn.role === "keeper" ? tableSeat.gameRole !== "keeper" : tableSeat.gameRole !== "investigator")) return [];
    if (turn.role === "keeper") {
      const module = this.options.module;
      if (!module || !this.world().activeModule) throw new Error("AI KP 需要当前房间已经指定的真实模组版本");
      const events = await this.options.repository.listAuthorityEventsV2(host.room.id);
      const previous = this.journal!.turns.slice(0, this.journal!.turns.indexOf(turn)).reverse().find(item => item.trigger.id === turn.trigger.id && item.role === "keeper" && item.phase === "done");
      // Follow-up KP turns require new actual investigator activity since its last answer.
      if (turn.afterSequence !== undefined && !events.some(event => event.sequence > (previous?.baseline ?? turn.afterSequence!) && event.sender.seatId !== actor.seatId
        && event.audience.kind === "room" && ["chat.message", "dice.result", "check.requested"].includes(event.type) && event.sender.gameRole !== "keeper")) return [];
      const trigger = turn.afterSequence === undefined ? turn.trigger : { ...turn.trigger, kind: "continue" as const };
      const request = buildSoloKeeperTurnRequest({ module, provider: this.options.provider, model: this.options.model, sourceText: this.options.sourceText }, turn.requestId, trigger, this.world(), events);
      request.context.tableRole = { seatId: actor.seatId, displayName: actor.displayName, mode: "multiplayer",
        roomId: host.room.id, tableSeatId: turn.tableSeatId, assignmentId: turn.assignmentId,
        agentId: JSON.stringify([host.room.id, actor.seatId, turn.assignmentId ?? turn.tableSeatId]) };
      for (let attempt = 0; attempt < 2; attempt++) {
        const output = await (this.options.runKeeper ?? draftSoloKeeperTurn)(request, signal);
        try {
          validateSoloKeeperOpening(output, module, trigger);
          return (await planSoloKeeperActions(output, module, this.world(), actor, { sourceText: this.options.sourceText, events })).map(action => action.roll
            ? { commandId: action.commandId, kind: "roll" as const, payload: action.roll }
            : { ...action, kind: "event" as const });
        } catch (cause) {
          if (attempt || signal.aborted || this.world().lastSequence !== turn.baseline) throw cause;
          request.requestId = crypto.randomUUID(); turn.requestId = request.requestId;
          request.context.correction = { reason: (cause instanceof Error ? cause.message : String(cause)).slice(0, 2_000), previousOutput: output };
          await this.save();
        }
      }
      throw new Error("AI KP没有返回可执行的裁定");
    }
    const projected = host.projectForSeat(actor.seatId);
    const world = projected.world;
    const character = tableSeat.characterId ? world.latestCharacters.get(tableSeat.characterId) : undefined;
    if (!character) return [];
    const pending = [...world.checkRequests.values()].filter(request => request.characterId === character.id && !world.checkClosures.has(request.requestId));
    const approved = pending.filter(request => {
      const auth = world.checkAuthorizations.get(request.requestId);
      return auth && !auth.resolvedByEventId && auth.requesterSeatId === actor.seatId;
    });
    if (approved.length) return approved.map(request => {
      const auth = world.checkAuthorizations.get(request.requestId)!;
      return { kind: "roll" as const, commandId: crypto.randomUUID(), payload: { expression: "1d100", reason: request.reason.slice(0, 500),
        checkRequestId: request.requestId, target: auth.target, requiredDifficulty: auth.requiredDifficulty, bonusDice: auth.bonusDice, penaltyDice: auth.penaltyDice } };
    });
    if (turn.role === "roll" || pending.some(request => !world.checkAuthorizations.get(request.requestId)?.resolvedByEventId
      || !world.checkOutcomes.has(request.requestId))) return [];
    // Exact visible event stream, including only this seat's private knowledge.
    const events = projected.views.flatMap(view => view.view === "full" ? [view.event] : []);
    const context = buildTableInvestigatorContext(world, events, actor, character, {
      roomId: host.room.id, seatId: actor.seatId, tableSeatId: turn.tableSeatId, assignmentId: turn.assignmentId,
      agentId: JSON.stringify([host.room.id, actor.seatId, turn.assignmentId ?? turn.tableSeatId]),
    });
    const override = this.options.provider === "deepseek" ? this.options.investigatorModel : undefined;
    const investigatorModel = typeof override === "function" ? override() : override ?? this.options.model;
    const message = await (this.options.runInvestigator ?? draftTableInvestigatorAction)({ requestId: turn.requestId,
      provider: this.options.provider, model: investigatorModel, context }, signal);
    if (!message.trim() || message.length > 8_000) throw new Error("AI 调查员返回的行动格式无效");
    return [{ kind: "event", commandId: crypto.randomUUID(), proposal: { type: "chat.message", audience: { kind: "room" }, payload: { message: message.trim(), format: "plain" } } }];
  }
}
function hash(value: string): number { let result = 0; for (const char of value) result = (Math.imul(result, 31) + char.charCodeAt(0)) >>> 0; return result; }
