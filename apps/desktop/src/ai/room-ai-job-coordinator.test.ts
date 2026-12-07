import { afterEach, describe, expect, it, vi } from "vitest";
import type { Coc7Character, SeatV2 } from "@coc-room/protocol";
import type { RoomSessionV2 } from "../network/RoomSessionV2";
import type { RoomWireMessage } from "../network/RoomTransport";
import { ActionError } from "../lib/action-error";
import type { ScopedAiCompletionRequest } from "./scoped-character-completion";
import { TauriCharacterDraftExecutor } from "./tauri-character-draft-executor";
import {
  RoomAiJobCoordinator,
  type CharacterDraftExecutionRequest,
  type RoomAiDraftExecutor,
} from "./room-ai-job-coordinator";

type AiJobRequest = Extract<RoomWireMessage, { kind: "ai.job.request" }>;
type AiJobStatus = Extract<RoomWireMessage, { kind: "ai.job.status" }>;

const hostSeat: SeatV2 = {
  seatId: "seat-host-0001",
  role: "host",
  displayName: "KP",
  extensions: {},
};
const playerSeat: SeatV2 = {
  seatId: "seat-player-0001",
  role: "player",
  displayName: "Alice",
  extensions: {},
};

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(globalThis, "__TAURI_INTERNALS__");
});

describe("RoomAiJobCoordinator", () => {
  it("reports approval, queue and execution phases and clears approval on acceptance", async () => {
    vi.useFakeTimers();
    const session = fakeSession(false, playerSeat);
    const onPhase = vi.fn();
    const coordinator = new RoomAiJobCoordinator({ session, provider: "codex", model: "", timeoutMs: 1_000 });
    const request = coordinator.requestCharacterDraft("记者", "Alice", { onPhase });
    const rejection = expect(request).rejects.toThrow("角色草稿请求超时");
    const sent = vi.mocked(session.sendAiJobRequest).mock.calls[0]![0];
    const update = (status: AiJobStatus["status"], result?: unknown) => coordinator.handleWireMessage(hostSeat,
      { kind: "ai.job.status", jobId: sent.jobId, status, message: "progress", result });
    update("queued", { pendingApproval: true });
    update("queued");
    update("running");
    expect(onPhase.mock.calls.map(([phase]) => phase)).toEqual(["awaiting_approval", "queued", "running"]);
    await vi.advanceTimersByTimeAsync(6_001);
    await rejection;
    coordinator.shutdown();
  });

  it("cancels held approvals only for their owner and tombstones cancel-before-request races", async () => {
    const session = fakeSession(true, hostSeat);
    const executeCharacterDraft = vi.fn();
    const onHostStatus = vi.fn();
    const coordinator = new RoomAiJobCoordinator({ session, executor: { executeCharacterDraft }, provider: "codex", model: "", onHostStatus });
    const jobId = "00000000-0000-4000-8000-000000000201";
    coordinator.handleWireMessage(playerSeat, draftRequest(jobId));
    coordinator.handleWireMessage({ ...playerSeat, seatId: "rival-seat-0001" }, { kind: "ai.job.cancel", jobId });
    expect(coordinator.listPendingApprovals()).toHaveLength(1);
    coordinator.handleWireMessage(playerSeat, { kind: "ai.job.cancel", jobId });
    expect(coordinator.listPendingApprovals()).toHaveLength(0);
    expect(onHostStatus.mock.calls.at(-1)?.[1]).toMatchObject({ status: "cancelled" });
    expect(coordinator.approveRequest(jobId)).toBe(false);
    const overtaken = "00000000-0000-4000-8000-000000000202";
    coordinator.handleWireMessage(playerSeat, { kind: "ai.job.cancel", jobId: overtaken });
    coordinator.handleWireMessage(playerSeat, draftRequest(overtaken));
    expect(coordinator.listPendingApprovals()).toHaveLength(0);
    expect(executeCharacterDraft).not.toHaveBeenCalled();
    coordinator.shutdown();
  });

  it("flushes offline cancellation before replay and rejects stop with a typed error", async () => {
    const actions: string[] = [];
    let online = false;
    const session = fakeSession(false, playerSeat, {
      sendAiJobRequest: vi.fn(() => { actions.push("request"); }),
      sendAiJobCancel: vi.fn(() => { actions.push("cancel"); if (!online) throw new Error("offline"); }),
    });
    const coordinator = new RoomAiJobCoordinator({ session, provider: "codex", model: "" });
    const controller = new AbortController();
    const first = coordinator.requestCharacterDraft("记者", "Alice", { signal: controller.signal });
    const rejection = expect(first).rejects.toMatchObject({ kind: "cancelled", name: "ActionError" });
    controller.abort();
    await rejection;
    const second = coordinator.requestCharacterDraft("医生", "Alice");
    online = true;
    actions.splice(0);
    coordinator.resendPendingRequests();
    expect(actions).toEqual(["cancel", "request"]);
    coordinator.shutdown();
    await expect(second).rejects.toThrow("关闭");
  });

  it("stops queued and running work without accepting executor completion after cancellation", async () => {
    const session = fakeSession(true, hostSeat);
    const completed: Array<(result: unknown) => void> = [];
    const signals: AbortSignal[] = [];
    const executeCharacterDraft = vi.fn((_request, signal?: AbortSignal) => {
      signals.push(signal!);
      return new Promise<unknown>(resolve => completed.push(resolve));
    });
    const statuses: AiJobStatus[] = [];
    vi.mocked(session.sendAiJobStatusToSeat).mockImplementation((_seat, value) => { statuses.push(value); return true; });
    const coordinator = new RoomAiJobCoordinator({ session, executor: { executeCharacterDraft }, provider: "codex", model: "", maxConcurrent: 1 });
    const first = "00000000-0000-4000-8000-000000000211";
    const second = "00000000-0000-4000-8000-000000000212";
    for (const jobId of [first, second]) {
      coordinator.handleWireMessage(playerSeat, draftRequest(jobId));
      coordinator.approveRequest(jobId);
    }
    expect(executeCharacterDraft).toHaveBeenCalledTimes(1);
    for (const jobId of [second, first]) coordinator.handleWireMessage(playerSeat, { kind: "ai.job.cancel", jobId });
    expect(signals[0]!.aborted).toBe(true);
    completed[0]!(character(playerSeat.seatId, "Alice"));
    await Promise.resolve(); await Promise.resolve();
    expect(executeCharacterDraft).toHaveBeenCalledTimes(1);
    expect(statuses.filter(value => value.status === "completed")).toHaveLength(0);
    coordinator.shutdown();
  });

  it("replays sent cancellations until a terminal host receipt and discards stopped results", async () => {
    const actions: string[] = [];
    const session = fakeSession(false, playerSeat, {
      sendAiJobRequest: vi.fn(() => { actions.push("request"); }),
      // Local send succeeds, but the first frame is lost before host receipt.
      sendAiJobCancel: vi.fn(() => { actions.push("cancel"); }),
    });
    const onClientStatus = vi.fn(); const onLateCharacterDraft = vi.fn();
    const coordinator = new RoomAiJobCoordinator({ session, provider: "codex", model: "", onClientStatus, onLateCharacterDraft });
    const controller = new AbortController();
    const stopped = coordinator.requestCharacterDraft("记者", "Alice", { signal: controller.signal });
    const rejection = expect(stopped).rejects.toMatchObject({ kind: "cancelled" });
    const cancelled = vi.mocked(session.sendAiJobRequest).mock.calls[0]![0];
    controller.abort(); await rejection;
    const active = coordinator.requestCharacterDraft("医生", "Alice");
    actions.splice(0);
    coordinator.resendPendingRequests();
    expect(actions).toEqual(["cancel", "request"]);
    coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: cancelled.jobId, status: "running", message: "running" });
    actions.splice(0);
    coordinator.resendPendingRequests();
    expect(actions).toEqual(["cancel", "request"]);
    coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: cancelled.jobId, status: "completed", message: "done",
      result: { character: character(playerSeat.seatId, "Alice") } });
    actions.splice(0);
    coordinator.resendPendingRequests();
    expect(actions).toEqual(["request"]);
    expect(onClientStatus).not.toHaveBeenCalled();
    expect(onLateCharacterDraft).not.toHaveBeenCalled();
    coordinator.shutdown();
    await expect(active).rejects.toThrow("关闭");
  });

  it("recovers only the newest eight validated late full drafts and ignores stale seat context", async () => {
    vi.useFakeTimers();
    const session = fakeSession(false, playerSeat);
    const recovered = vi.fn();
    const coordinator = new RoomAiJobCoordinator({ session, provider: "codex", model: "", timeoutMs: 1_000, onLateCharacterDraft: recovered });
    const requests = Array.from({ length: 9 }, () => coordinator.requestCharacterDraft("记者", "Alice").catch(() => undefined));
    const sent = vi.mocked(session.sendAiJobRequest).mock.calls.map(([request]) => request);
    await vi.advanceTimersByTimeAsync(6_001);
    await Promise.all(requests);
    for (const request of sent) coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: request.jobId,
      status: "completed", message: "done", result: { character: character(playerSeat.seatId, "Alice") } });
    expect(recovered).toHaveBeenCalledTimes(8);
    expect(recovered.mock.calls[0]![0].jobId).toBe(sent[1]!.jobId);
    const pending = coordinator.requestCharacterDraft("医生", "Alice").catch(() => undefined);
    const stale = vi.mocked(session.sendAiJobRequest).mock.calls.at(-1)![0];
    await vi.advanceTimersByTimeAsync(6_001); await pending;
    Object.assign(session, { localSeat: { ...playerSeat, seatId: "replacement-seat" } });
    coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: stale.jobId, status: "completed", message: "done",
      result: { character: character(playerSeat.seatId, "Alice") } });
    expect(recovered).toHaveBeenCalledTimes(8);
    coordinator.shutdown();
  });

  it("recovers scoped and assist candidates with bindings, and lets stop after timeout discard recovery", async () => {
    vi.useFakeTimers();
    const session = fakeSession(false, playerSeat);
    const scoped = vi.fn(); const assist = vi.fn();
    const coordinator = new RoomAiJobCoordinator({ session, provider: "codex", model: "", timeoutMs: 1_000,
      onLateScopedCompletion: scoped, onLateCharacterAssist: assist });
    const scope: ScopedAiCompletionRequest = { draftId: "draft-recovery", baselineRevision: 4, prompt: "记者",
      mask: { identity: true, characteristics: true, occupationAndSkills: false, weaponsAndGear: false, backstory: false } };
    let mounted = true;
    const first = coordinator.requestCharacterDraft("", "Alice", { request: scope, currentBinding: () => mounted ? scope : undefined }).catch(() => undefined);
    const controller = new AbortController();
    const second = coordinator.requestCharacterAssist({ action: "backstory-field", actionInput: { field: "traits", currentValue: "谨慎" } },
      "Alice", { draftId: "draft-assist", baselineRevision: 2, signal: controller.signal }).catch(() => undefined);
    await Promise.resolve();
    const sent = vi.mocked(session.sendAiJobRequest).mock.calls.map(([request]) => request);
    expect(sent).toHaveLength(2);
    mounted = false;
    await vi.advanceTimersByTimeAsync(6_001); await first; await second;
    coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: sent[0]!.jobId, status: "completed", message: "done",
      result: { character: character(playerSeat.seatId, "Alice"), binding: { draftId: scope.draftId, baselineRevision: scope.baselineRevision, mask: scope.mask } } });
    expect(scoped).toHaveBeenCalledWith(expect.objectContaining({ draftId: "draft-recovery", baselineRevision: 4, mask: scope.mask }));
    controller.abort();
    coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: sent[1]!.jobId, status: "completed", message: "done", result: { candidate: "可靠而谨慎" } });
    expect(assist).not.toHaveBeenCalled();
    coordinator.shutdown();
  });

  it("bounds an executor that ignores abort and distinguishes execution timeout from stop", async () => {
    vi.useFakeTimers();
    const coordinator = new RoomAiJobCoordinator({ session: fakeSession(true, hostSeat), provider: "codex", model: "", timeoutMs: 1_000,
      executor: { executeCharacterDraft: () => new Promise(() => undefined) } });
    const result = coordinator.requestCharacterDraft("记者", "KP");
    const failure = expect(result).rejects.toMatchObject({ kind: "ai_provider_error", message: "角色草稿执行超时" });
    await vi.advanceTimersByTimeAsync(1_001);
    await failure;
    coordinator.shutdown();
  });

  it("validates late scoped bindings and assist results before recovery, including late phases", async () => {
    vi.useFakeTimers();
    const session = fakeSession(false, playerSeat);
    const scoped = vi.fn(); const assist = vi.fn(); const onPhase = vi.fn();
    const coordinator = new RoomAiJobCoordinator({ session, provider: "codex", model: "", timeoutMs: 1_000,
      onLateScopedCompletion: scoped, onLateCharacterAssist: assist });
    const scope: ScopedAiCompletionRequest = { draftId: "draft-bound", baselineRevision: 7, prompt: "记者",
      mask: { identity: true, characteristics: true, occupationAndSkills: false, weaponsAndGear: false, backstory: false } };
    const requests = [
      coordinator.requestCharacterDraft("", "Alice", { request: scope, currentBinding: () => scope }).catch(() => undefined),
      coordinator.requestCharacterAssist({ action: "backstory-field", actionInput: { field: "traits" } }, "Alice",
        { draftId: "draft-assist", baselineRevision: 3, onPhase }).catch(() => undefined),
      coordinator.requestCharacterAssist({ action: "backstory-field", actionInput: { field: "traits" } }, "Alice").catch(() => undefined),
    ];
    const sent = vi.mocked(session.sendAiJobRequest).mock.calls.map(([request]) => request);
    await vi.advanceTimersByTimeAsync(6_001); await Promise.all(requests);
    coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: sent[0]!.jobId, status: "completed", message: "done",
      result: { character: character(playerSeat.seatId, "Alice"), binding: { ...scope, draftId: "other-draft" } } });
    expect(scoped).not.toHaveBeenCalled();
    coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: sent[1]!.jobId, status: "running", message: "running" });
    expect(onPhase).toHaveBeenLastCalledWith("running");
    coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: sent[1]!.jobId, status: "completed", message: "done", result: { candidate: "谨慎可靠" } });
    expect(assist).toHaveBeenCalledWith(expect.objectContaining({ jobId: sent[1]!.jobId, draftId: "draft-assist", baselineRevision: 3,
      action: "backstory-field", actionInput: { field: "traits" }, result: { candidate: "谨慎可靠" } }));
    coordinator.handleWireMessage(hostSeat, { kind: "ai.job.status", jobId: sent[2]!.jobId, status: "completed", message: "done", result: { candidate: "" } });
    expect(assist).toHaveBeenCalledTimes(1);
    coordinator.shutdown();
  });

  it("never starts an executor when a running phase listener stops synchronously", async () => {
    const controller = new AbortController();
    const executeCharacterDraft = vi.fn(async () => character(hostSeat.seatId, "KP"));
    const coordinator = new RoomAiJobCoordinator({ session: fakeSession(true, hostSeat), provider: "codex", model: "",
      executor: { executeCharacterDraft } });
    const request = coordinator.requestCharacterDraft("记者", "KP", { signal: controller.signal,
      onPhase: phase => { if (phase === "running") controller.abort(); } });
    await expect(request).rejects.toMatchObject({ kind: "cancelled" });
    expect(executeCharacterDraft).not.toHaveBeenCalled();
    coordinator.shutdown();
  });

  it("aborts web execution immediately and native cancellation uses the original request id", async () => {
    const runWeb = vi.fn(() => new Promise<unknown[]>(() => undefined));
    const executor = new TauriCharacterDraftExecutor(vi.fn(), runWeb);
    const input: CharacterDraftExecutionRequest = { jobId: "00000000-0000-4000-8000-000000000231", task: "character-draft",
      provider: "codex", model: "", prompt: "记者", playerName: "Alice", ownerSeatId: playerSeat.seatId };
    const controller = new AbortController();
    const operation = executor.executeCharacterDraft(input, controller.signal);
    controller.abort();
    await expect(operation).rejects.toBeInstanceOf(ActionError);
    Object.defineProperty(globalThis, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    const native = vi.fn(() => new Promise<unknown>(() => undefined));
    const nativeExecutor = new TauriCharacterDraftExecutor(native);
    const nativeController = new AbortController();
    const nativeOperation = nativeExecutor.executeCharacterDraft(input, nativeController.signal);
    nativeController.abort();
    await expect(nativeOperation).rejects.toMatchObject({ kind: "cancelled" });
    expect(native).toHaveBeenCalledWith("cancel_character_draft", { requestId: input.jobId });
  });
  it("keeps a player result transient and resolves only after a host status", async () => {
    let sent: AiJobRequest | undefined;
    const session = fakeSession(false, playerSeat, {
      sendAiJobRequest: (message) => { sent = message; },
    });
    const coordinator = new RoomAiJobCoordinator({
      session,
      provider: "codex",
      model: "",
    });

    const result = coordinator.requestCharacterDraft("一名谨慎的记者", "Alice");
    expect(sent?.input).toEqual({ prompt: "一名谨慎的记者", playerName: "Alice" });
    coordinator.handleWireMessage(hostSeat, {
      kind: "ai.job.status",
      jobId: sent!.jobId,
      status: "completed",
      message: "done",
      result: { character: character(playerSeat.seatId, "Alice") },
    });
    await expect(result).resolves.toMatchObject({ ownerPeerId: playerSeat.seatId, name: "调查员" });
    coordinator.shutdown();
  });

  it("uses host provider settings and overwrites provider-controlled identity", async () => {
    let executed: CharacterDraftExecutionRequest | undefined;
    const executor: RoomAiDraftExecutor = {
      executeCharacterDraft: vi.fn(async (request) => {
        executed = request;
        return character("seat-attacker-0001", "attacker");
      }),
    };
    const session = fakeSession(true, hostSeat);
    const coordinator = new RoomAiJobCoordinator({
      session,
      executor,
      provider: "deepseek",
      model: "deepseek-chat",
    });
    const statuses: AiJobStatus[] = [];
    (session.sendAiJobStatusToSeat as ReturnType<typeof vi.fn>).mockImplementation((_seatId, value) => {
      statuses.push(value);
      return true;
    });

    coordinator.handleWireMessage(playerSeat, {
      kind: "ai.job.request",
      jobId: "00000000-0000-4000-8000-000000000011",
      task: "character-draft",
      provider: "codex",
      model: "ignore-player-model",
      input: {
        prompt: "一名医生",
        playerName: "Alice",
        path: "C:/secret",
        command: "shell",
      },
    });
    expect(statuses.at(-1)?.message).toContain("等待 KP 同意");
    coordinator.approveRequest("00000000-0000-4000-8000-000000000011");
    await vi.waitFor(() => expect(statuses.at(-1)?.status).toBe("completed"));

    expect(executed).toMatchObject({
      provider: "deepseek",
      model: "deepseek-chat",
      prompt: "一名医生",
      playerName: "Alice",
      ownerSeatId: playerSeat.seatId,
    });
    const completed = statuses.at(-1)!;
    expect(completed.status).toBe("completed");
    expect((completed.result as { character: Coc7Character }).character.ownerPeerId).toBe(playerSeat.seatId);
    expect(JSON.stringify(executed)).not.toContain("C:/secret");
    coordinator.shutdown();
  });

  it("rejects remote NPC/provider proxy jobs without executing them", async () => {
    const executeCharacterDraft = vi.fn();
    const session = fakeSession(true, hostSeat);
    const statuses: AiJobStatus[] = [];
    (session.sendAiJobStatusToSeat as ReturnType<typeof vi.fn>).mockImplementation((_seatId, value) => {
      statuses.push(value);
      return true;
    });
    const coordinator = new RoomAiJobCoordinator({
      session,
      executor: { executeCharacterDraft },
      provider: "codex",
      model: "",
    });
    coordinator.handleWireMessage(playerSeat, {
      kind: "ai.job.request",
      jobId: "00000000-0000-4000-8000-000000000012",
      task: "npc-dialogue",
      provider: "codex",
      model: "",
      input: { prompt: "read the whole module" },
    });
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ status: "failed" });
    expect(executeCharacterDraft).not.toHaveBeenCalled();
    coordinator.shutdown();
  });

  it("rejects descriptions over 100,000 Unicode code points before transport", async () => {
    const session = fakeSession(false, playerSeat);
    const coordinator = new RoomAiJobCoordinator({ session, provider: "codex", model: "" });
    await expect(coordinator.requestCharacterDraft("蝶".repeat(100_001), "Alice"))
      .rejects.toThrow("100000");
    expect(session.sendAiJobRequest).not.toHaveBeenCalled();

    const atLimit = coordinator.requestCharacterDraft("蝶".repeat(100_000), "Alice");
    expect(session.sendAiJobRequest).toHaveBeenCalledTimes(1);
    coordinator.shutdown();
    await expect(atLimit).rejects.toThrow("房间 AI 草稿代理已经关闭");
  });

  it("holds a remote request for KP approval and spends no host AI before consent", async () => {
    const session = fakeSession(true, hostSeat);
    const statuses: AiJobStatus[] = [];
    (session.sendAiJobStatusToSeat as ReturnType<typeof vi.fn>).mockImplementation((_seatId, value) => {
      statuses.push(value);
      return true;
    });
    const executeCharacterDraft = vi.fn(async () => character(playerSeat.seatId, "Alice"));
    const reviews: Array<{ seat: SeatV2; status: AiJobStatus }> = [];
    const coordinator = new RoomAiJobCoordinator({
      session,
      executor: { executeCharacterDraft },
      provider: "codex",
      model: "",
      onHostStatus: (seat, status) => { reviews.push({ seat, status }); },
    });

    coordinator.handleWireMessage(playerSeat, draftRequest("00000000-0000-4000-8000-000000000021"));

    // Nothing runs and nothing completes until the KP consents.
    expect(executeCharacterDraft).not.toHaveBeenCalled();
    expect(statuses.map(({ status }) => status)).not.toContain("completed");
    const notice = statuses.at(-1)!;
    expect(notice.status).toBe("queued");
    expect(notice.message).toContain("等待 KP 同意");
    expect((notice.result as { pendingApproval?: boolean }).pendingApproval).toBe(true);
    const review = reviews.at(-1)!;
    expect(review.seat.seatId).toBe(playerSeat.seatId);
    expect(review.status.result).toMatchObject({ approvalRequest: true, prompt: "一名医生", playerName: "Alice" });
    coordinator.shutdown();
  });

  it("approves a request end to end so the player promise resolves with the character", async () => {
    const bridge = bridgedCoordinators();

    const result = bridge.player.requestCharacterDraft("一名医生", "Alice");
    await vi.waitFor(() => expect(bridge.playerStages.at(-1)).toContain("等待 KP 同意"));
    expect(bridge.reviewJobIds).toHaveLength(1);

    expect(bridge.host.approveRequest(bridge.reviewJobIds[0]!)).toBe(true);
    await expect(result).resolves.toMatchObject({ ownerPeerId: playerSeat.seatId, playerName: "Alice" });
    bridge.shutdown();
  });

  it("returns a rejected request to the player with the KP's reason", async () => {
    const bridge = bridgedCoordinators();

    const result = bridge.player.requestCharacterDraft("一名医生", "Alice");
    await vi.waitFor(() => expect(bridge.reviewJobIds).toHaveLength(1));

    expect(bridge.host.rejectRequest(bridge.reviewJobIds[0]!, "职业与本团年代不符")).toBe(true);
    await expect(result).rejects.toThrow("KP 拒绝了这次 AI 车卡申请：职业与本团年代不符");
    bridge.shutdown();
  });

  it("parks undeliverable statuses in an outbox and flushes them on demand", async () => {
    const session = fakeSession(true, hostSeat);
    const sendMock = session.sendAiJobStatusToSeat as ReturnType<typeof vi.fn>;
    sendMock.mockImplementation(() => false);
    const reviews: AiJobStatus[] = [];
    const coordinator = new RoomAiJobCoordinator({
      session,
      executor: { executeCharacterDraft: async () => character(playerSeat.seatId, "Alice") },
      provider: "codex",
      model: "",
      onHostStatus: (_seat, status) => { reviews.push(status); },
    });

    coordinator.handleWireMessage(playerSeat, draftRequest("00000000-0000-4000-8000-000000000031"));

    const delivered: AiJobStatus[] = [];
    sendMock.mockImplementation((_seatId, value) => {
      delivered.push(value);
      return true;
    });
    coordinator.flushOutbox(playerSeat.seatId);
    // Only the latest status per job survives in the outbox.
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.message).toContain("等待 KP 同意");

    sendMock.mockImplementation(() => false);
    coordinator.approveRequest("00000000-0000-4000-8000-000000000031");
    await vi.waitFor(() => expect(reviews.at(-1)?.status).toBe("completed"));
    sendMock.mockImplementation((_seatId, value) => {
      delivered.push(value);
      return true;
    });
    coordinator.flushOutbox();
    expect(delivered.at(-1)).toMatchObject({ status: "completed" });
    coordinator.shutdown();
  });

  it("re-delivers the current state when a duplicate request arrives, but only to the owning seat", async () => {
    const session = fakeSession(true, hostSeat);
    const sent: Array<{ seatId: string; status: AiJobStatus }> = [];
    (session.sendAiJobStatusToSeat as ReturnType<typeof vi.fn>).mockImplementation((seatId, value) => {
      sent.push({ seatId, status: value });
      return true;
    });
    const reviews: AiJobStatus[] = [];
    const coordinator = new RoomAiJobCoordinator({
      session,
      executor: { executeCharacterDraft: async () => character(playerSeat.seatId, "Alice") },
      provider: "codex",
      model: "",
      onHostStatus: (_seat, status) => { reviews.push(status); },
    });
    const jobId = "00000000-0000-4000-8000-000000000041";

    coordinator.handleWireMessage(playerSeat, draftRequest(jobId));
    const sentBeforeReplay = sent.length;

    // While awaiting approval: the replay gets the waiting notice again.
    coordinator.handleWireMessage(playerSeat, draftRequest(jobId));
    expect(sent).toHaveLength(sentBeforeReplay + 1);
    expect(sent.at(-1)!.status.message).toContain("等待 KP 同意");
    // The replay must not create a second approval row.
    expect(reviews.filter((review) => (review.result as { approvalRequest?: boolean } | undefined)?.approvalRequest)).toHaveLength(1);

    // A different seat replaying the same jobId gets nothing.
    const rival: SeatV2 = { seatId: "seat-player-0002", role: "player", displayName: "Mallory", extensions: {} };
    coordinator.handleWireMessage(rival, draftRequest(jobId));
    expect(sent).toHaveLength(sentBeforeReplay + 1);

    // After approval the terminal result is re-sent on replay.
    coordinator.approveRequest(jobId);
    await vi.waitFor(() => expect(reviews.at(-1)?.status).toBe("completed"));
    coordinator.handleWireMessage(playerSeat, draftRequest(jobId));
    expect(sent.at(-1)!.status).toMatchObject({ status: "completed" });
    expect(sent.at(-1)!.seatId).toBe(playerSeat.seatId);
    coordinator.shutdown();
  });

  it("does not surface the host's own drafts in the KP review list", async () => {
    const onHostStatus = vi.fn();
    const session = fakeSession(true, hostSeat);
    const coordinator = new RoomAiJobCoordinator({
      session,
      executor: { executeCharacterDraft: async () => character(hostSeat.seatId, "KP") },
      provider: "codex",
      model: "",
      onHostStatus,
    });

    await expect(coordinator.requestCharacterDraft("KP 自己的调查员", "KP"))
      .resolves.toMatchObject({ ownerPeerId: hostSeat.seatId });
    expect(onHostStatus).not.toHaveBeenCalled();
    coordinator.shutdown();
  });

  it("refreshes the client timer on non-terminal statuses and reports an honest review timeout", async () => {
    vi.useFakeTimers();
    let sent: AiJobRequest | undefined;
    const stages: string[] = [];
    const session = fakeSession(false, playerSeat, {
      sendAiJobRequest: (message) => { sent = message; },
    });
    const coordinator = new RoomAiJobCoordinator({
      session,
      provider: "codex",
      model: "",
      timeoutMs: 1_000,
      onClientStatus: (status) => { stages.push(status.message); },
    });

    const result = coordinator.requestCharacterDraft("一名谨慎的记者", "Alice");
    let settled: Error | undefined;
    result.catch((error: Error) => { settled = error; });

    // The base window is timeoutMs + 5s = 6s; the notice at t=5s re-arms it.
    vi.advanceTimersByTime(5_000);
    coordinator.handleWireMessage(hostSeat, {
      kind: "ai.job.status",
      jobId: sent!.jobId,
      status: "queued",
      message: "已发送申请，等待 KP 同意用房主的 AI 生成",
      result: { pendingApproval: true },
    });
    expect(stages).toEqual(["已发送申请，等待 KP 同意用房主的 AI 生成"]);
    vi.advanceTimersByTime(5_999);
    await Promise.resolve();
    expect(settled).toBeUndefined();

    vi.advanceTimersByTime(2);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled?.message).toBe("KP 尚未同意这次 AI 车卡申请；可以稍后重新申请，或当面和 KP 说一声");
    coordinator.shutdown();
  });

  it("keeps the generic timeout message when the host never responded at all", async () => {
    vi.useFakeTimers();
    const session = fakeSession(false, playerSeat);
    const coordinator = new RoomAiJobCoordinator({ session, provider: "codex", model: "", timeoutMs: 1_000 });
    const result = coordinator.requestCharacterDraft("一名谨慎的记者", "Alice");
    const rejection = expect(result).rejects.toThrow("角色草稿请求超时");
    vi.advanceTimersByTime(6_001);
    await rejection;
    coordinator.shutdown();
  });

  it("re-sends unfinished requests after the player re-authenticates", async () => {
    const requests: AiJobRequest[] = [];
    const session = fakeSession(false, playerSeat, {
      sendAiJobRequest: (message) => { requests.push(message); },
    });
    const coordinator = new RoomAiJobCoordinator({ session, provider: "codex", model: "" });

    const result = coordinator.requestCharacterDraft("一名谨慎的记者", "Alice");
    expect(requests).toHaveLength(1);
    coordinator.resendPendingRequests();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);

    coordinator.shutdown();
    await expect(result).rejects.toThrow("房间 AI 草稿代理已经关闭");
    coordinator.resendPendingRequests();
    expect(requests).toHaveLength(2);
  });
});

function bridgedCoordinators() {
  const reviewJobIds: string[] = [];
  const playerStages: string[] = [];
  let player: RoomAiJobCoordinator;
  const hostSession = fakeSession(true, hostSeat, {
    sendAiJobStatusToSeat: vi.fn((_seatId: string, message: AiJobStatus) => {
      player.handleWireMessage(hostSeat, message);
      return true;
    }) as RoomSessionV2["sendAiJobStatusToSeat"],
  });
  const host = new RoomAiJobCoordinator({
    session: hostSession,
    executor: { executeCharacterDraft: async () => character(playerSeat.seatId, "Alice") },
    provider: "codex",
    model: "",
    onHostStatus: (_seat, status) => {
      if ((status.result as { approvalRequest?: boolean } | undefined)?.approvalRequest) reviewJobIds.push(status.jobId);
    },
  });
  const playerSession = fakeSession(false, playerSeat, {
    sendAiJobRequest: (message) => { host.handleWireMessage(playerSeat, message); },
  });
  player = new RoomAiJobCoordinator({
    session: playerSession,
    provider: "codex",
    model: "",
    onClientStatus: (status) => { playerStages.push(status.message); },
  });
  return {
    host,
    player,
    reviewJobIds,
    playerStages,
    shutdown: () => {
      player.shutdown();
      host.shutdown();
    },
  };
}

function draftRequest(jobId: string): AiJobRequest {
  return {
    kind: "ai.job.request",
    jobId,
    task: "character-draft",
    provider: "codex",
    model: "",
    input: { prompt: "一名医生", playerName: "Alice" },
  };
}

function fakeSession(
  isHost: boolean,
  localSeat: SeatV2,
  overrides: Partial<RoomSessionV2> = {},
): RoomSessionV2 {
  return {
    isHost,
    localSeat,
    sendAiJobRequest: vi.fn(),
    sendAiJobStatusToSeat: vi.fn(() => true),
    ...overrides,
  } as unknown as RoomSessionV2;
}

function character(ownerPeerId: string, playerName: string): Coc7Character {
  return {
    schemaVersion: 1,
    id: "character-draft-0001",
    ownerPeerId,
    name: "调查员",
    playerName,
    occupation: "记者",
    age: 28,
    residence: "东京",
    birthplace: "横滨",
    characteristics: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 60, pow: 50, edu: 60, luck: 50 },
    derived: {
      hitPoints: 10,
      maxHitPoints: 10,
      magicPoints: 10,
      maxMagicPoints: 10,
      sanity: 50,
      maxSanity: 99,
      movementRate: 8,
      build: 0,
      damageBonus: "0",
    },
    skills: [],
    status: { temporaryInsanity: false, indefiniteInsanity: false, majorWound: false, dying: false, unconscious: false },
    inventory: [],
    background: {
      personalDescription: "",
      ideologyAndBeliefs: "",
      significantPeople: "",
      meaningfulLocations: "",
      treasuredPossessions: "",
      traits: "",
      injuriesAndScars: "",
      phobiasAndManias: "",
      arcaneTomesSpellsAndArtifacts: "",
      encountersWithStrangeEntities: "",
    },
    notes: "",
    updatedAt: new Date().toISOString(),
    extensions: {},
  };
}
