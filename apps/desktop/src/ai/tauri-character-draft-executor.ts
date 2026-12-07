import { invoke } from "@tauri-apps/api/core";

import { getRepository } from "../data/repository";
import { ActionError } from "../lib/action-error";
import { characterAssistActionSchema, parseCharacterAssistResult } from "./scoped-character-completion";
import { generateBrowserDeepSeekCharacterAssist, generateBrowserDeepSeekCharacterDraft } from "./browser-deepseek-character-draft";
import type {
  CharacterDraftExecutionRequest,
  RoomAiDraftExecutor,
} from "./room-ai-job-coordinator";
import {
  runWebDevelopmentAiTask,
  type WebDevelopmentAiBridgeRunner,
} from "./web-development-ai-bridge";

export type CharacterDraftInvoke = (
  command: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

/** Fixed host-side executor; it cannot carry paths, tools, room data, or arbitrary prompts. */
export class TauriCharacterDraftExecutor implements RoomAiDraftExecutor {
  constructor(
    private readonly invokeNative: CharacterDraftInvoke = (command, args) => invoke(command, args),
    private readonly runWeb: WebDevelopmentAiBridgeRunner = runWebDevelopmentAiTask,
  ) {}

  async executeCharacterDraft(
    input: CharacterDraftExecutionRequest,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<unknown> {
    if (signal.aborted) throw abortReason(signal);
    return raceAbort(this.runDraft(input, signal), signal);
  }

  private async runDraft(
    input: CharacterDraftExecutionRequest,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (signal.aborted) throw abortReason(signal);
    if (input.action !== undefined || input.actionInput !== undefined) characterAssistActionSchema.parse({ action: input.action, actionInput: input.actionInput });

    // Explicit construction is the trust boundary from an untrusted player job.
    const request: Record<string, unknown> = {
      id: input.jobId,
      provider: input.provider,
      model: input.model,
      prompt: input.prompt,
      playerName: input.playerName,
      ownerSeatId: input.ownerSeatId,
    };
    for (const key of ["completionScope", "lockedCharacteristics", "randomMode", "eraHint", "roomScenarioPublicContext", "gender", "weaponIds", "actionInput"] as const) {
      if (input[key] !== undefined) request[key] = input[key];
    }
    if (input.action !== undefined) request.taskAction = input.action;
    if (!("__TAURI_INTERNALS__" in globalThis)) {
      // DeepSeek is a plain HTTPS API with browser CORS: when the keeper has
      // stored a key in this browser, call it directly — the deployed test
      // site has no local bridge, and even the dev bridge holds no key.
      if (input.provider === "deepseek") {
        const apiKey = (await (await getRepository()).getSetting("deepseekApiKey"))?.trim();
        if (signal.aborted) throw abortReason(signal);
        if (apiKey) {
          const browserRequest = { ...input, apiKey, signal };
          if (input.action && input.actionInput) {
            return generateBrowserDeepSeekCharacterAssist({ ...browserRequest, action: input.action, actionInput: input.actionInput });
          }
          return { character: await generateBrowserDeepSeekCharacterDraft(browserRequest) };
        }
        try {
          return extractCharacterDraft(await this.runWeb("character-draft", request, signal), input.action);
        } catch (error) {
          if (error instanceof Error && error.message.includes("本地 AI 开发会话")) {
            throw new Error("要在网页端使用 DeepSeek 车卡，请先到 设置 → AI 文字服务(DeepSeek) 保存 API Key。");
          }
          throw error;
        }
      }
      return extractCharacterDraft(await this.runWeb("character-draft", request, signal), input.action);
    }

    const { id, ...fields } = request;
    const nativeRequest = { id, action: "generate_character_draft", ...fields };
    const cancel = () => {
      void this.invokeNative("cancel_character_draft", { requestId: nativeRequest.id }).catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const operation = this.invokeNative("run_character_draft", { request: nativeRequest });
      return extractCharacterDraft(await raceAbort(operation, signal), input.action);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  async executeCharacterAssist(input: CharacterDraftExecutionRequest, signal?: AbortSignal): Promise<unknown> {
    if (!input.action) throw new Error("角色辅助请求缺少操作类型");
    return this.executeCharacterDraft(input, signal);
  }
}

function extractCharacterDraft(value: unknown, action?: "backstory-field" | "session-titles"): unknown {
  if (!Array.isArray(value)) throw new Error("角色草稿 sidecar 返回了非法消息列表");
  for (const message of value) {
    if (!isRecord(message) || message.type !== "error") continue;
    const code = isRecord(message.error) ? message.error.code : undefined;
    throw new Error(characterDraftErrorMessage(code));
  }
  for (const message of value) {
    if (!isRecord(message) || message.type !== "result" || !isRecord(message.result)) continue;
    if (action) return parseCharacterAssistResult(action, message.result);
    if (message.result.character !== undefined) return message.result.character;
  }
  throw new Error("角色草稿提供者没有返回角色卡");
}

// Only map fixed codes. Upstream messages may contain prompts or credentials.
function characterDraftErrorMessage(code: unknown): string {
  switch (code) {
    case "CODEX_NOT_FOUND": return "未找到本机 Codex。请在设置中检查 Codex 服务，或改用已配置的 DeepSeek。（CODEX_NOT_FOUND）";
    case "CODEX_NOT_AUTHENTICATED":
    case "CODEX_LOGIN_REQUIRED": return "本机 Codex 尚未登录。请完成登录后重新生成角色。（CODEX_LOGIN_REQUIRED）";
    case "CODEX_INCOMPATIBLE": return "本机 Codex 版本不支持角色生成，请更新后重试。（CODEX_INCOMPATIBLE）";
    case "MISSING_CREDENTIAL":
    case "DEEPSEEK_KEY_MISSING": return "没有可用的 DeepSeek API Key，请到设置中保存后重试。（MISSING_CREDENTIAL）";
    case "CODEX_TIMEOUT": return "Codex 生成角色超时，请稍后重试。（CODEX_TIMEOUT）";
    case "CODEX_EXEC_FAILED": return "Codex 生成进程未能完成，请检查设置中的模型是否可用后重试。（CODEX_EXEC_FAILED）";
    case "CODEX_STATUS_FAILED": return "无法检查本机 Codex 登录状态，请在设置中重新检查服务。（CODEX_STATUS_FAILED）";
    case "INVALID_STRUCTURE": return "AI 返回的角色资料格式不完整，无法保存为角色卡，请重新生成。（INVALID_STRUCTURE）";
    case "EMPTY_RESPONSE": return "AI 没有返回角色资料，请重新生成。（EMPTY_RESPONSE）";
    case "TRUNCATED_RESPONSE": return "AI 返回的角色资料被截断，请重新生成。（TRUNCATED_RESPONSE）";
    case "PROVIDER_ERROR": return "AI 服务请求失败，请检查模型和服务连接后重试。（PROVIDER_ERROR）";
    case "INVALID_CHARACTER_TASK": return "角色生成请求有误，请刷新页面后重试。（INVALID_CHARACTER_TASK）";
    case "INTERNAL_ERROR":
    case "BRIDGE_INTERNAL_ERROR": return "角色生成服务发生内部错误，请重试；若仍失败，请反馈错误码 INTERNAL_ERROR。";
    default: return "角色生成失败，请检查 AI 服务后重试。（LOCAL_AI_FAILED）";
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(abortReason(signal)); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(value => { signal.removeEventListener("abort", abort); resolve(value); },
      error => { signal.removeEventListener("abort", abort); reject(error); });
  });
}

function abortReason(signal: AbortSignal): ActionError {
  if (signal.reason instanceof ActionError && signal.reason.kind === "cancelled") return signal.reason;
  const detail = signal.reason instanceof Error && signal.reason.name !== "AbortError" ? signal.reason.message : "角色草稿已取消";
  return new ActionError("cancelled", detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
