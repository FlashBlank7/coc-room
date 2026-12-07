import {
  coc7CharacterSchema,
  coc7CharacteristicsSchema,
  type Coc7Character,
  type SeatV2,
} from "@coc-room/protocol";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import type { RoomWireMessage } from "../network/RoomTransport";
import type { CharacterAiRequestOptions } from "../components/characters/HostCharacterRequests";
import { ActionError } from "../lib/action-error";
import { z } from "zod";
import {
  characterAssistActionSchema, extractRoomPublicScenarioContext, isScopedAiCompletionCurrent,
  parseCharacterAssistResult, scopedAiCompletionRequestSchema,
  type CharacterAssistAction, type ScopedAiCompletionRequest,
} from "./scoped-character-completion";

type AiJobRequest = Extract<RoomWireMessage, { kind: "ai.job.request" }>;
type AiJobStatus = Extract<RoomWireMessage, { kind: "ai.job.status" }>;
type AiJobCancel = Extract<RoomWireMessage, { kind: "ai.job.cancel" }>;

export interface LateCharacterDraft {
  jobId: string;
  character: Coc7Character;
  draftId?: string;
  baselineRevision?: number;
}
export interface LateScopedCompletion extends Omit<LateCharacterDraft, "draftId" | "baselineRevision">, DraftBinding {
  request: ScopedAiCompletionRequest;
}
export type LateCharacterAssist = CharacterAssistAction & {
  jobId: string;
  result: ReturnType<typeof parseCharacterAssistResult>;
  draftId?: string;
  baselineRevision?: number;
};

interface CharacterDraftExecutionFields {
  jobId: string;
  task: "character-draft";
  provider: "deepseek" | "codex";
  model: string;
  prompt: string;
  playerName: string;
  ownerSeatId: string;
  completionScope?: ScopedAiCompletionRequest["mask"];
  lockedCharacteristics?: Coc7Character["characteristics"];
  weaponIds?: string[];
  gender?: string;
  randomMode?: boolean;
  eraHint?: ScopedAiCompletionRequest["eraHint"];
  roomScenarioPublicContext?: ScopedAiCompletionRequest["roomScenarioPublicContext"];
}
type CharacterOperation = CharacterAssistAction | { action?: undefined; actionInput?: never };
export type CharacterDraftExecutionRequest = CharacterDraftExecutionFields & CharacterOperation;
export type LocalCharacterExecutionRequest = Omit<CharacterDraftExecutionFields, "provider" | "model"> & CharacterOperation;

type DraftBinding = Pick<ScopedAiCompletionRequest, "draftId" | "baselineRevision" | "mask">;
const bindingSchema = scopedAiCompletionRequestSchema.pick({ draftId: true, baselineRevision: true, mask: true });
function draftBinding({ draftId, baselineRevision, mask }: DraftBinding): DraftBinding {
  return { draftId, baselineRevision, mask };
}
function staleDraft() { return new Error("草稿、座位或模组已经变更，请重新生成候选。"); }
const lockedInputsSchema = z.object({
  lockedCharacteristics: coc7CharacteristicsSchema.optional(),
  weaponIds: z.array(z.string().min(1).max(160)).max(500).optional(),
  gender: z.string().max(160).optional(),
}).strict();

/** The editor supplies its live binding again at delivery, after any edits or navigation. */
export interface ScopedRoomDraftOptions extends z.infer<typeof lockedInputsSchema> {
  request: ScopedAiCompletionRequest;
  currentBinding(): DraftBinding | undefined;
}

export interface RoomAiDraftExecutor {
  executeCharacterDraft(
    request: CharacterDraftExecutionRequest,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

export interface RoomAiJobCoordinatorOptions {
  session: RoomSessionV2;
  executor?: RoomAiDraftExecutor;
  provider: "deepseek" | "codex";
  model: string;
  maxConcurrent?: number;
  maxQueued?: number;
  timeoutMs?: number;
  onHostStatus?(seat: SeatV2, status: AiJobStatus): void;
  onClientStatus?(status: AiJobStatus): void;
  onLateCharacterDraft?(result: LateCharacterDraft): void;
  onLateScopedCompletion?(result: LateScopedCompletion): void;
  onLateCharacterAssist?(result: LateCharacterAssist): void;
}

interface QueuedJob {
  jobId: string;
  requester: SeatV2;
  execution: CharacterDraftExecutionRequest;
  binding?: DraftBinding;
  seatContext: string;
}

interface PendingClientRequest {
  request: AiJobRequest;
  resolveResult(result: Record<string, unknown>): void;
  reject(error: Error): void;
  timer: ReturnType<typeof globalThis.setTimeout>;
  awaitingReview: boolean;
  seatContext: string;
  onPhase?: CharacterAiRequestOptions["onPhase"];
  deliverLate(result: Record<string, unknown>): void;
  detachAbort(): void;
}

const MAX_PROMPT_CODE_POINTS = 100_000;
const DEFAULT_TIMEOUT_MS = 600_000;

/**
 * Host-controlled broker for room AI drafts. Remote peers can request the
 * fixed `character-draft` operation only; provider/model selection and the
 * actual executor stay on the host. Approval belongs to the connection host
 * in every table role. Results are delivered privately to the requesting seat.
 */
export class RoomAiJobCoordinator {
  private readonly callbacks: RoomAiJobCoordinatorOptions;
  private readonly session: RoomSessionV2;
  private readonly executor?: RoomAiDraftExecutor;
  private readonly provider: "deepseek" | "codex";
  private readonly model: string;
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly timeoutMs: number;
  private readonly onHostStatus?: (seat: SeatV2, status: AiJobStatus) => void;
  private readonly onClientStatus?: (status: AiJobStatus) => void;
  private readonly queue: QueuedJob[] = [];
  private readonly running = new Map<string, AbortController>();
  /** jobId → requesting seatId; also the idempotency ledger for replays. */
  private readonly seenJobIds = new Map<string, string>();
  private readonly pendingClients = new Map<string, PendingClientRequest>();
  private readonly pendingApproval = new Map<string, QueuedJob>();
  /** FIFO bounded recovery inbox, retaining validation and cancellation bindings. */
  private readonly lateInbox = new Map<string, PendingClientRequest>();
  private readonly pendingCancels = new Map<string, AiJobCancel>();
  private readonly terminalByJobId = new Map<string, AiJobStatus>();
  private readonly outbox = new Map<string, AiJobStatus[]>();
  private disposed = false;

  constructor(options: RoomAiJobCoordinatorOptions) {
    this.callbacks = options;
    this.session = options.session;
    this.executor = options.executor;
    this.provider = options.provider;
    this.model = options.model.trim();
    this.maxConcurrent = clampInteger(options.maxConcurrent ?? 4, 1, 64);
    this.maxQueued = clampInteger(options.maxQueued ?? 64, 1, 1024);
    this.timeoutMs = clampInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000, 60 * 60_000);
    this.onHostStatus = options.onHostStatus;
    this.onClientStatus = options.onClientStatus;
  }

  async requestCharacterDraft(prompt: string, playerName: string,
    scopedOrOptions?: ScopedRoomDraftOptions | CharacterAiRequestOptions,
    requestOptions: CharacterAiRequestOptions = {}): Promise<Coc7Character> {
    const scoped = scopedOrOptions && "request" in scopedOrOptions ? scopedOrOptions : undefined;
    const options = scoped ? requestOptions : (scopedOrOptions as CharacterAiRequestOptions | undefined) ?? requestOptions;
    const scope = scoped && scopedAiCompletionRequestSchema.parse(scoped.request);
    const locked = scoped && lockedInputsSchema.parse({
      lockedCharacteristics: scoped.lockedCharacteristics, weaponIds: scoped.weaponIds, gender: scoped.gender,
    });
    const binding = scope && draftBinding(scope);
    if (binding && scoped) {
      const current = scoped.currentBinding();
      if (!current || !isScopedAiCompletionCurrent(binding, current)) throw staleDraft();
    }
    const input = { prompt: scope?.prompt ?? validatePrompt(prompt), ...(scope && { scope, locked }) };
    return this.requestJob(input, playerName, result => {
      if (binding && scoped) {
        const current = scoped.currentBinding();
        const echoed = bindingSchema.safeParse(result.binding);
        if (!current || !echoed.success || !isScopedAiCompletionCurrent(binding, echoed.data)
          || !isScopedAiCompletionCurrent(binding, current)) throw staleDraft();
      }
      return coc7CharacterSchema.parse(result.character);
    }, options, (jobId, result) => {
      const character = coc7CharacterSchema.parse(result.character);
      if (scope && binding) {
        const echoed = bindingSchema.parse(result.binding);
        if (!isScopedAiCompletionCurrent(binding, echoed)) throw staleDraft();
        this.callbacks.onLateScopedCompletion?.({ jobId, character, ...binding, request: scope });
      } else {
        this.callbacks.onLateCharacterDraft?.({ jobId, character, draftId: options.draftId, baselineRevision: options.baselineRevision });
      }
    });
  }

  async requestCharacterAssist(action: CharacterAssistAction, playerName: string, options: CharacterAiRequestOptions = {}): Promise<{ candidate: string } | { titles: string[] }> {
    const assist = characterAssistActionSchema.parse(action);
    return this.requestJob({ assist }, playerName, result => parseCharacterAssistResult(assist.action, result), options,
      (jobId, result) => {
        const parsed = parseCharacterAssistResult(assist.action, result);
        this.callbacks.onLateCharacterAssist?.({ jobId, ...assist,
          result: parsed, draftId: options.draftId, baselineRevision: options.baselineRevision });
      });
  }

  private requestJob<T>(input: Record<string, unknown>, playerName: string, readResult: (result: Record<string, unknown>) => T,
    options: CharacterAiRequestOptions, deliverLate: (jobId: string, result: Record<string, unknown>) => void): Promise<T> {
    if (this.disposed) return Promise.reject(new Error("房间 AI 草稿代理已经关闭"));
    if (options.signal?.aborted) return Promise.reject(cancelledError());
    const normalizedPlayerName = validatePlayerName(playerName);
    const jobId = globalThis.crypto.randomUUID();
    const request: AiJobRequest = {
      kind: "ai.job.request",
      jobId,
      task: "character-draft",
      // These wire values are informational only. The host replaces them with
      // its own configured provider and model before invoking an executor.
      provider: this.provider,
      model: this.model,
      input: { ...input, playerName: normalizedPlayerName },
    };

    const seatContext = this.seatContext(this.session.localSeat.seatId);
    const abort = () => { this.cancelJob(jobId); };
    const promise = new Promise<T>((resolve, reject) => {
      this.pendingClients.set(jobId, {
        request,
        resolveResult: result => {
          if (this.seatContext(this.session.localSeat.seatId) !== seatContext) throw staleDraft();
          resolve(readResult(result));
        },
        reject,
        timer: this.armClientTimer(jobId),
        awaitingReview: false,
        seatContext,
        onPhase: options.onPhase,
        deliverLate: result => deliverLate(jobId, result),
        detachAbort: () => options.signal?.removeEventListener("abort", abort),
      });
    });
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) this.cancelJob(jobId);

    if (!this.pendingClients.has(jobId)) return promise;
    if (this.session.isHost) {
      this.acceptHostRequest(this.session.localSeat, request);
    } else {
      try {
        this.session.sendAiJobRequest(request);
      } catch (error) {
        this.rejectPending(jobId, toError(error));
      }
    }
    return promise;
  }

  /** A user stop also discards any result retained after a local timeout. */
  cancelJob(jobId: string): boolean {
    const pending = this.pendingClients.get(jobId) ?? this.lateInbox.get(jobId);
    if (!pending) return false;
    this.lateInbox.delete(jobId);
    pending.detachAbort();
    this.rejectPending(jobId, cancelledError());
    const message: AiJobCancel = { kind: "ai.job.cancel", jobId, reason: "user_stopped" };
    this.sendCancel(message);
    return true;
  }

  private sendCancel(message: AiJobCancel): boolean {
    if (this.session.isHost) {
      this.acceptHostCancel(this.session.localSeat, message);
      return true;
    }
    else {
      this.pendingCancels.set(message.jobId, message);
      try {
        this.session.sendAiJobCancel(message);
        // Socket send is not host acknowledgement. Keep replaying until a
        // terminal status confirms the host has finished handling this job.
        return true;
      } catch { return false; /* Flush cancellations before request replay on reconnect. */ }
    }
  }

  /** Multiplex this from RoomSessionV2.onUnhandledWireMessage. */
  handleWireMessage(fromSeat: SeatV2, message: RoomWireMessage): boolean {
    if (message.kind === "ai.job.cancel") {
      if (this.session.isHost) this.acceptHostCancel(fromSeat, message);
      return true;
    }
    if (message.kind === "ai.job.request") {
      if (!this.session.isHost) return true;
      this.acceptHostRequest(fromSeat, message);
      return true;
    }
    if (message.kind === "ai.job.status") {
      if (this.session.isHost || fromSeat.role !== "host") return true;
      this.acceptClientStatus(message);
      return true;
    }
    return false;
  }

  listPendingApprovals() {
    return Array.from(this.pendingApproval.values(), ({ jobId, requester, execution }) => ({
      jobId, requesterSeatId: requester.seatId, requesterName: requester.displayName,
      playerName: execution.playerName, prompt: approvalSummary(execution),
    }));
  }

  /** The host grants the player's request to spend local compute. */
  approveRequest(jobId: string): boolean {
    const held = this.pendingApproval.get(jobId);
    if (!held) return false;
    this.pendingApproval.delete(jobId);
    if (this.queue.length + this.running.size >= this.maxQueued + this.maxConcurrent) {
      this.deliver(held.requester, status(jobId, "failed", "房主 AI 队列已满，请稍后重新申请"));
      return true;
    }
    this.queue.push(held);
    this.deliver(held.requester, status(jobId, "queued", "房主已同意，角色草稿进入生成队列"));
    this.drain();
    return true;
  }

  /** The host declines the player's request to spend local compute. */
  rejectRequest(jobId: string, reason?: string): boolean {
    const held = this.pendingApproval.get(jobId);
    if (!held) return false;
    this.pendingApproval.delete(jobId);
    const detail = reason?.trim();
    this.deliver(held.requester, status(
      jobId,
      "cancelled",
      `${this.approverLabel()} 拒绝了这次 AI 车卡申请${detail ? `：${detail}` : ""}`,
    ));
    return true;
  }

  /** Re-sends statuses that could not reach a seat while it was offline. */
  flushOutbox(seatId?: string): void {
    if (this.disposed) return;
    for (const seat of seatId === undefined ? [...this.outbox.keys()] : [seatId]) {
      const parked = this.outbox.get(seat);
      if (!parked?.length) continue;
      const remaining = parked.filter((message) => !this.session.sendAiJobStatusToSeat(seat, message));
      if (remaining.length === 0) this.outbox.delete(seat);
      else this.outbox.set(seat, remaining);
    }
  }

  /** Player-side recovery: re-request unfinished jobs after re-authentication. */
  resendPendingRequests(): void {
    if (this.disposed || this.session.isHost) return;
    for (const message of [...this.pendingCancels.values()]) {
      if (!this.sendCancel(message)) return;
    }
    for (const pending of this.pendingClients.values()) {
      if (pending.seatContext !== this.seatContext(this.session.localSeat.seatId)) {
        this.cancelJob(pending.request.jobId);
        continue;
      }
      try {
        this.session.sendAiJobRequest(pending.request);
      } catch {
        // Host still offline; the client timer keeps bounding the wait.
      }
    }
  }

  shutdown(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.queue.splice(0);
    for (const controller of this.running.values()) controller.abort(new Error("房间 AI 草稿代理已经关闭"));
    this.running.clear();
    // Pending approvals live only in this host's memory; tell waiting players
    // the truth instead of letting their spinners run into a misleading timeout.
    for (const [jobId, held] of this.pendingApproval) {
      try {
        this.session.sendAiJobStatusToSeat(held.requester.seatId, status(
          jobId,
          "cancelled",
          "房主已离开房间，这次申请已失效",
        ));
      } catch {
        // The session is going down with us; nothing more to do.
      }
    }
    this.pendingApproval.clear();
    for (const pending of this.lateInbox.values()) pending.detachAbort();
    this.lateInbox.clear();
    this.pendingCancels.clear();
    this.outbox.clear();
    for (const [jobId] of this.pendingClients) this.rejectPending(jobId, new Error("房间 AI 草稿代理已经关闭"));
  }

  /**
   * Drops every artifact tied to a seat whose credentials were rotated: parked
   * statuses and held drafts must never reach the invitation's next holder.
   */
  forgetSeat(seatId: string): void {
    this.outbox.delete(seatId);
    if (seatId === this.session.localSeat.seatId) {
      for (const [jobId, pending] of this.lateInbox) {
        pending.detachAbort();
        this.lateInbox.delete(jobId);
      }
      for (const jobId of [...this.pendingClients.keys()]) this.rejectPending(jobId, staleDraft());
      this.pendingCancels.clear();
    }
    for (const [jobId, held] of [...this.pendingApproval]) {
      if (held.requester.seatId === seatId) this.pendingApproval.delete(jobId);
    }
    for (const [jobId, ownerSeatId] of [...this.seenJobIds]) {
      if (ownerSeatId === seatId) {
        this.running.get(jobId)?.abort();
        this.seenJobIds.delete(jobId);
        this.terminalByJobId.delete(jobId);
      }
    }
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]!.requester.seatId === seatId) this.queue.splice(i, 1);
    }
  }

  private seatContext(seatId: string): string {
    const world = this.session.world;
    const seats = Array.from(world?.tableSeats.values() ?? [])
      .filter(seat => seat.occupantSeatId === seatId)
      .map(seat => [seat.tableSeatId, world.seatEpochs.get(seat.tableSeatId),
        seat.characterId, seat.characterId && world.characterRevisions.get(seat.characterId)]);
    return JSON.stringify([seatId, world?.roomId, world?.activeModule?.moduleId, world?.activeModule?.revision, seats]);
  }

  private approverLabel(): string {
    return this.session.world?.sharedTable ? "房主" : "KP";
  }

  private acceptHostCancel(requester: SeatV2, message: AiJobCancel): void {
    if (this.disposed) return;
    const owner = this.seenJobIds.get(message.jobId);
    if (owner !== undefined && owner !== requester.seatId) return;
    const terminal = this.terminalByJobId.get(message.jobId);
    if (terminal) {
      this.dispatchToRequester(requester, terminal);
      return;
    }
    // Keep a tombstone when cancel overtakes the original request.
    this.seenJobIds.set(message.jobId, requester.seatId);
    this.pendingApproval.delete(message.jobId);
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i]!.jobId === message.jobId) this.queue.splice(i, 1);
    }
    this.deliver(requester, status(message.jobId, "cancelled",
      message.reason === "approval_timeout" ? "等待房主审批已超时，申请已撤回" : "已停止这次 AI 生成"));
    this.running.get(message.jobId)?.abort(cancelledError());
    this.drain();
  }

  private acceptHostRequest(requester: SeatV2, request: AiJobRequest): void {
    if (this.disposed) return;
    this.flushOutbox(requester.seatId);
    const ownerSeatId = this.seenJobIds.get(request.jobId);
    if (ownerSeatId !== undefined) {
      // Idempotent replay (player reconnected): re-send the current state to
      // the original requester only; never leak results to another seat.
      if (ownerSeatId !== requester.seatId) return;
      if (this.pendingApproval.has(request.jobId)) {
        this.sendToSeatOrPark(requester.seatId, approvalNotice(request.jobId, this.approverLabel()));
        return;
      }
      const terminal = this.terminalByJobId.get(request.jobId);
      if (terminal) {
        this.sendToSeatOrPark(requester.seatId, terminal);
        return;
      }
      this.sendToSeatOrPark(requester.seatId, status(request.jobId,
        this.queue.some(job => job.jobId === request.jobId) ? "queued" : "running", "角色草稿仍在处理中"));
      return;
    }
    this.seenJobIds.set(request.jobId, requester.seatId);

    try {
      if (request.task !== "character-draft") {
        throw new Error("玩家只能请求角色卡草稿；NPC 与模组任务由 KP 工作台发起");
      }
      const scope = request.input.scope === undefined ? undefined : scopedAiCompletionRequestSchema.parse(request.input.scope);
      const assist = request.input.assist === undefined ? undefined : characterAssistActionSchema.parse(request.input.assist);
      if (scope && assist) throw new Error("车卡与单项候选必须分别请求");
      const locked = scope ? lockedInputsSchema.parse(request.input.locked ?? {}) : undefined;
      if (scope && !scope.mask.characteristics && !locked?.lockedCharacteristics) throw new Error("请附上已锁定的九项属性");
      const prompt = assist ? "" : scope?.prompt ?? validatePrompt(request.input.prompt);
      const playerName = validatePlayerName(request.input.playerName ?? requester.displayName);
      if (this.pendingApproval.size + this.queue.length + this.running.size >= this.maxQueued + this.maxConcurrent) {
        throw new Error("房主 AI 队列已满，请稍后重试");
      }
      const world = this.session.world;
      const context = !assist && extractRoomPublicScenarioContext({
        activeModule: world?.activeModule, publishedBriefing: world?.characterBriefing,
      });
      const job: QueuedJob = {
        jobId: request.jobId, requester, binding: scope && draftBinding(scope), seatContext: this.seatContext(requester.seatId),
        execution: {
          jobId: request.jobId, task: "character-draft", provider: this.provider, model: this.model,
          prompt, playerName, ownerSeatId: requester.seatId,
          ...(scope && { completionScope: scope.mask, randomMode: !scope.prompt.trim() || scope.randomMode === true,
            eraHint: scope.eraHint, ...locked }),
          ...(context && { roomScenarioPublicContext: context }), ...assist,
        },
      };
      if (requester.seatId === this.session.localSeat.seatId) {
        // The host approving their own AI usage is meaningless; run directly.
        this.queue.push(job);
        this.deliver(requester, status(request.jobId, "queued", "角色草稿已进入房主队列"));
        this.drain();
        return;
      }
      this.pendingApproval.set(request.jobId, job);
      this.onHostStatus?.(requester, status(
        request.jobId,
        "queued",
        `${playerName} 申请用房主的 AI 生成角色草稿`,
        { approvalRequest: true, prompt: approvalSummary(job.execution), playerName },
      ));
      this.sendToSeatOrPark(requester.seatId, approvalNotice(request.jobId, this.approverLabel()));
    } catch (error) {
      this.deliver(requester, status(request.jobId, "failed", toError(error).message));
    }
  }

  private drain(): void {
    while (!this.disposed && this.running.size < this.maxConcurrent && this.queue.length > 0) {
      const job = this.queue.shift()!;
      const controller = new AbortController();
      this.running.set(job.jobId, controller);
      void this.run(job, controller).finally(() => {
        if (this.running.get(job.jobId) === controller) this.running.delete(job.jobId);
        this.drain();
      });
    }
  }

  private async run(job: QueuedJob, controller: AbortController): Promise<void> {
    const { jobId, requester, execution } = job;
    if (!this.executor) {
      this.deliver(requester, status(jobId, "failed", "房主未配置可用的 AI 草稿执行器"));
      return;
    }
    this.deliver(requester, status(jobId, "running", "房主正在生成候选"));
    const timeout = globalThis.setTimeout(() => controller.abort(new Error("角色草稿执行超时")), this.timeoutMs);
    try {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (job.seatContext !== this.seatContext(requester.seatId)) throw staleDraft();
      const raw = await raceExecutionAbort(this.executor.executeCharacterDraft(execution, controller.signal), controller.signal);
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error("角色草稿执行超时");
      if (this.disposed || this.seenJobIds.get(jobId) !== requester.seatId || this.terminalByJobId.has(jobId)) return;
      if (job.seatContext !== this.seatContext(requester.seatId)) throw staleDraft();
      const result = execution.action ? parseCharacterAssistResult(execution.action, raw) : {
        character: validateCharacterDraft(raw, requester, execution.playerName),
        ...(job.binding && { binding: job.binding }),
      };
      this.deliver(requester, status(jobId, "completed", "候选已生成", result));
    } catch (error) {
      if (this.disposed || this.seenJobIds.get(jobId) !== requester.seatId || this.running.get(jobId) !== controller
        || this.terminalByJobId.has(jobId)) return;
      const message = controller.signal.aborted ? "角色草稿执行超时" : toError(error).message;
      this.deliver(requester, status(jobId, "failed", message));
    } finally {
      globalThis.clearTimeout(timeout);
    }
  }

  private deliver(requester: SeatV2, message: AiJobStatus): void {
    if (requester.seatId !== this.session.localSeat.seatId) this.onHostStatus?.(requester, message);
    this.dispatchToRequester(requester, message);
  }

  private dispatchToRequester(requester: SeatV2, message: AiJobStatus): void {
    if (isTerminalStatus(message.status)) this.terminalByJobId.set(message.jobId, message);
    if (requester.seatId === this.session.localSeat.seatId) {
      this.acceptClientStatus(message);
      return;
    }
    this.sendToSeatOrPark(requester.seatId, message);
  }

  private sendToSeatOrPark(seatId: string, message: AiJobStatus): void {
    if (this.session.sendAiJobStatusToSeat(seatId, message)) return;
    const parked = this.outbox.get(seatId) ?? [];
    // Only the latest status per job matters once the seat comes back.
    this.outbox.set(seatId, [...parked.filter((item) => item.jobId !== message.jobId), message]);
  }

  private acceptClientStatus(message: AiJobStatus): void {
    if (this.pendingCancels.has(message.jobId)) {
      if (isTerminalStatus(message.status)) this.pendingCancels.delete(message.jobId);
      // A stopped editor cannot recover a result, even if completion won the
      // race at the host. The terminal only acknowledges our cancel replay.
      return;
    }
    const pending = this.pendingClients.get(message.jobId);
    if (pending && pending.seatContext !== this.seatContext(this.session.localSeat.seatId)) {
      this.rejectPending(message.jobId, staleDraft());
      return;
    }
    if (!pending) {
      const late = this.lateInbox.get(message.jobId);
      if (!late) return;
      if (late.seatContext !== this.seatContext(this.session.localSeat.seatId)) {
        late.detachAbort();
        this.lateInbox.delete(message.jobId);
        return;
      }
      if (!isTerminalStatus(message.status)) {
        late.onPhase?.(phaseOf(message));
        this.onClientStatus?.(message);
        return;
      }
      late.detachAbort();
      this.lateInbox.delete(message.jobId);
      if (message.status === "completed") {
        try { late.deliverLate(asRecord(message.result)); }
        catch { return; /* Malformed or wrongly bound results are never recoverable. */ }
      }
      this.onClientStatus?.(message);
      return;
    }
    if (message.status === "completed") {
      try {
        pending.resolveResult(asRecord(message.result));
        globalThis.clearTimeout(pending.timer);
        pending.detachAbort();
        this.pendingClients.delete(message.jobId);
      } catch (error) {
        this.rejectPending(message.jobId, new Error(`房主返回了无效角色草稿：${toError(error).message}`));
      }
    } else if (message.status === "failed" || message.status === "cancelled") {
      this.rejectPending(message.jobId, message.status === "cancelled"
        ? cancelledError(message.message) : new ActionError("ai_provider_error", message.message));
    } else {
      // The host is alive and still holds this job; restart the full wait.
      globalThis.clearTimeout(pending.timer);
      pending.timer = this.armClientTimer(message.jobId);
      pending.awaitingReview = isReviewNotice(message);
      pending.onPhase?.(phaseOf(message));
      this.onClientStatus?.(message);
    }
  }

  private armClientTimer(jobId: string): ReturnType<typeof globalThis.setTimeout> {
    return globalThis.setTimeout(() => {
      const pending = this.pendingClients.get(jobId);
      if (!pending) return;
      this.pendingClients.delete(jobId);
      this.lateInbox.set(jobId, pending);
      while (this.lateInbox.size > 8) {
        const oldest = this.lateInbox.keys().next().value!;
        this.lateInbox.get(oldest)?.detachAbort();
        this.lateInbox.delete(oldest);
      }
      pending.reject(new ActionError("ai_provider_error", pending.awaitingReview
        ? (this.session.world?.sharedTable ? "房主尚未同意这次 AI 车卡申请，可以稍后重新申请" : "KP 尚未同意这次 AI 车卡申请；可以稍后重新申请，或当面和 KP 说一声")
        : "角色草稿请求超时"));
    }, this.timeoutMs + 5_000);
  }

  private rejectPending(jobId: string, error: Error): void {
    const pending = this.pendingClients.get(jobId);
    if (!pending) return;
    globalThis.clearTimeout(pending.timer);
    pending.detachAbort();
    this.pendingClients.delete(jobId);
    pending.reject(error);
  }
}

function validateCharacterDraft(raw: unknown, requester: SeatV2, playerName: string): Coc7Character {
  const record = asRecord(raw);
  const candidate = "character" in record ? asRecord(record.character) : record;
  return coc7CharacterSchema.parse({
    ...candidate,
    schemaVersion: 1,
    id: typeof candidate.id === "string" && candidate.id.length > 0
      ? candidate.id
      : globalThis.crypto.randomUUID(),
    ownerPeerId: requester.seatId,
    playerName,
    updatedAt: new Date().toISOString(),
    extensions: asOptionalRecord(candidate.extensions),
  });
}

function approvalSummary(execution: CharacterDraftExecutionRequest): string {
  if (execution.action === "session-titles") return "为本局生成三个结团称号";
  if (execution.action === "backstory-field") return "为调查员生成单栏背景";
  return execution.prompt;
}

function validatePrompt(value: unknown): string {
  if (typeof value !== "string") throw new Error("角色描述必须是文本");
  const normalized = value.trim();
  const length = Array.from(normalized).length;
  if (length === 0) throw new Error("请先描述想创建的调查员");
  if (length > MAX_PROMPT_CODE_POINTS) throw new Error(`角色描述不能超过 ${MAX_PROMPT_CODE_POINTS} 个字符`);
  return normalized;
}

function validatePlayerName(value: unknown): string {
  if (typeof value !== "string") throw new Error("玩家名必须是文本");
  const normalized = value.trim();
  if (normalized.length === 0 || Array.from(normalized).length > 160) throw new Error("玩家名长度必须为 1–160 个字符");
  return normalized;
}

function status(
  jobId: string,
  state: AiJobStatus["status"],
  message: string,
  result?: unknown,
): AiJobStatus {
  return {
    kind: "ai.job.status",
    jobId,
    status: state,
    message: message.slice(0, 1_000),
    ...(result === undefined ? {} : { result }),
  };
}

function approvalNotice(jobId: string, approver: string): AiJobStatus {
  return status(jobId, "queued", `已发送申请，等待 ${approver} 同意用房主的 AI 生成`, { pendingApproval: true });
}

function isReviewNotice(message: AiJobStatus): boolean {
  return Boolean(
    message.result && typeof message.result === "object"
    && (message.result as { pendingApproval?: unknown }).pendingApproval === true,
  );
}

function phaseOf(message: AiJobStatus): "awaiting_approval" | "queued" | "running" {
  return isReviewNotice(message) ? "awaiting_approval" : message.status === "running" ? "running" : "queued";
}

function cancelledError(message = "已停止这次 AI 生成"): ActionError {
  return new ActionError("cancelled", message);
}

function raceExecutionAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    operation.then(value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

function isTerminalStatus(state: AiJobStatus["status"]): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("结果必须是 JSON 对象");
  return value as Record<string, unknown>;
}

function asOptionalRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function clampInteger(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, Math.trunc(value)));
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
