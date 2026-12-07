import { invoke } from "@tauri-apps/api/core";
import { soloKeeperTurnOutputSchema, type SoloKeeperTurnOutput, type SoloKeeperTurnRequest } from "./solo-keeper-contract";
import { runWebDevelopmentAiTask, WebDevelopmentAiBridgeError, type WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";
import { compactKeeperPromptContext } from "./keeper-prompt-context";
import { expandLocalKeeperEvidence } from "./keeper-scene-context";
import { useAppStore } from "../store/app-store";
import { ActionError } from "../lib/action-error";

const providerFailure = "AI 主持暂时无法完成本回合；请检查所选模型的本地连接后重试。当前游戏进度已保留。";

// Diagnostic phrases emitted by supported bridges/providers. Unrecognized
// model prose may echo private source material, so it is never propagated.
const safeProviderMessages = new Set([
  "AI service unavailable", "Service unavailable", "AI provider unavailable", "Connection refused", "Request timed out",
  "keeper turn task validation failed", "keeper turn generation failed",
  "AI 主持回合失败，当前游戏进度已保留", "未找到本机 Codex CLI", "本机 Codex CLI 版本不兼容", "请先完成 Codex 登录",
  "请先在桌面设置中保存 DeepSeek Key", "本地 AI 任务已达到固定时间上限", "已有本地 AI 任务正在运行",
  "无法访问 Windows Credential Manager", "尚未保存 DeepSeek API Key", "AI 文本任务超时，已终止执行器",
  "未找到 Codex CLI；请先安装 Codex 或 OpenAI VS Code 扩展",
  "Windows Credential Manager 中没有 DeepSeek API Key", "未找到 Codex CLI", "Codex CLI 版本不兼容", "请先运行 codex login", "本地 AI 桥执行失败",
]);

// Sidecar summaries can combine a provider, diagnostic, HTTP status and
// duration. Only diagnostic vocabulary crosses the boundary. Free-form
// stderr, including trailing credentials or filesystem details, stays local.
const diagnosticWords = new Set((
  "a access after again ai an api at auth authentication authorization busy by cancelled cli codex code configuration configured connect connection " +
  "credential credentials deepseek denied dns endpoint error exceeded expired failed failure fetch forbidden found from gateway generation http https " +
  "has in incompatible insufficient internal invalid is json key keeper limit limited log login many mismatch missing model network no not of on out " +
  "permission permissions please provider proxy quota rate reached refused rejected request requested requests required reset resource response " +
  "retry returned run running schema seconds server service session sidecar sign status task temporarily the timed timeout to token too turn " +
  "unable unavailable unauthorized unconfigured unknown unprocessable unsupported upstream validation was with"
).split(" "));

function sidecarDiagnostic(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 500 || /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) return;
  const message = value.trim();
  if (safeProviderMessages.has(message)) return message;
  // Strip attachments as a whole. Paths can contain spaces, and credentials
  // are opaque even if some of their words look like part of a diagnosis.
  const summary = message.split(/(?:["'=\x60/\\]|[a-z]:[/\\]|(?:https?|file):\/\/|\b(?:bearer\s+|sk-|(?:api[-_ ]?key|token|password|secret)\s*[:=]))/iu, 1)[0]!
    .replace(/[\s:,(.-]+$/u, "");
  const words = summary.toLowerCase().split(/[\s:;,().-]+/u).filter(Boolean);
  if (words.length && words.every(word => diagnosticWords.has(word) || /^(?:[1-5]\d{2}|\d{1,5}(?:ms|s))$/u.test(word))
    && /\b(?:auth\w*|busy|denied|error|exceeded|expired|fail\w*|forbidden|incompatible|invalid|limit\w*|missing|not found|quota|refused|required|reset|timed out|timeout|unavail\w*|unauthorized|unsupported|HTTP [1-5]\d{2})\b/iu.test(summary)) return summary;
}

class KeeperProviderError extends ActionError {
  readonly isAiOperation = true;
  constructor(detail: string) {
    super("ai_provider_error", detail, { operationName: "AI 主持回合", isAiOperation: true });
  }
}

type NativeInvoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;
interface ProviderDependencies {
  native?: boolean;
  invokeNative?: NativeInvoke;
  runWeb?: WebDevelopmentAiBridgeRunner;
}

/** A dedicated keeper boundary. The result has no authority until the turn
 * controller checks its references and commits allowed room events. */
export async function draftSoloKeeperTurn(
  request: SoloKeeperTurnRequest,
  signal: AbortSignal,
  deps: ProviderDependencies = {},
): Promise<SoloKeeperTurnOutput> {
  if (signal.aborted) throw cancelled();
  const mode = useAppStore.getState().keeperInputMode;
  const local = mode === "economy" && request.provider === "codex" && request.localSearchSource
    ? expandLocalKeeperEvidence(request.context, request.localSearchSource) : request.context;
  const data = mode === "compact" ? compactKeeperPromptContext(local) : local;
  const context = JSON.stringify(mode === "standard" ? data : { ...data, keeperInputMode: mode });
  if ([...context].length > 4_000_000) throw new Error("主持上下文超过本地容量，请另存当前进度后整理模组。");
  const payload = { id: request.requestId, provider: request.provider, model: request.model, context };
  try {
    const raw = (deps.native ?? ("__TAURI_INTERNALS__" in globalThis))
      ? await invokeKeeperTurn(payload, signal, deps.invokeNative ?? invoke)
      : await (deps.runWeb ?? runWebDevelopmentAiTask)("keeper-turn", payload, signal);
    if (signal.aborted) throw cancelled();
    if (!Array.isArray(raw) || raw.some(message => message?.request_id !== request.requestId || message?.protocol_version !== "1.0")) throw new Error("invalid turn envelope");
    const terminals = raw.filter(message => message?.type === "result" || message?.type === "error");
    if (terminals.length !== 1 || raw.at(-1) !== terminals[0] || raw.some(message => !["progress", "result", "error"].includes(message?.type))) throw new Error("invalid turn envelope");
    const terminal = terminals[0];
    if (terminal.type === "error") {
      // Both bridges sanitize provider prose. Preserve its bounded diagnostic
      // code while keeping arbitrary native/model text out of UI and logs.
      const code = typeof terminal.error?.code === "string" && /^[A-Z0-9_]{1,80}$/u.test(terminal.error.code) ? terminal.error.code : undefined;
      const diagnostic = sidecarDiagnostic(terminal.error?.message) ?? sidecarDiagnostic(terminal.message);
      const detail = diagnostic ? `${diagnostic}。${providerFailure}` : providerFailure;
      throw new KeeperProviderError(code ? `${detail} (${code})` : detail);
    }
    if (terminal?.type !== "result" || terminal?.request_id !== request.requestId || terminal?.protocol_version !== "1.0") {
      throw new Error("invalid turn envelope");
    }
    return soloKeeperTurnOutputSchema.parse(omitNullFields(terminal.result?.turn));
  } catch (error) {
    if (signal.aborted) throw cancelled();
    if (error instanceof ActionError) throw error;
    const detail = error instanceof WebDevelopmentAiBridgeError
      ? `${error.message.slice(0, 500)} (${/^[A-Z0-9_]{1,80}$/u.test(error.code) ? error.code : "LOCAL_AI_FAILED"})`
      : providerFailure;
    throw new KeeperProviderError(detail);
  }
}

async function invokeKeeperTurn(payload: Record<string, unknown>, signal: AbortSignal, nativeInvoke: NativeInvoke): Promise<unknown> {
  if (signal.aborted) throw cancelled();
  let detach = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => {
      void nativeInvoke("cancel_keeper_turn", { requestId: payload.id }).catch(() => undefined);
      reject(cancelled());
    };
    signal.addEventListener("abort", abort, { once: true });
    detach = () => signal.removeEventListener("abort", abort);
  });
  try {
    return await Promise.race([nativeInvoke("run_keeper_turn", { request: payload }), aborted]);
  } finally { detach(); }
}

function cancelled(): DOMException { return new DOMException("AI 主持回合已取消", "AbortError"); }

// Codex strict schemas represent optional fields as explicit null. Never loosen
// the game-operation schema to accept arbitrary nullable payloads.
function omitNullFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitNullFields);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null).map(([key, item]) => [key, omitNullFields(item)]));
}
