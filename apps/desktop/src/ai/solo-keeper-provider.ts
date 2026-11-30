import { invoke } from "@tauri-apps/api/core";
import { soloKeeperTurnOutputSchema, type SoloKeeperTurnOutput, type SoloKeeperTurnRequest } from "./solo-keeper-contract";
import { runWebDevelopmentAiTask, type WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";
import { compactKeeperPromptContext } from "./keeper-prompt-context";
import { expandLocalKeeperEvidence } from "./keeper-scene-context";
import { useAppStore } from "../store/app-store";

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
    if (terminal?.type !== "result" || terminal?.request_id !== request.requestId || terminal?.protocol_version !== "1.0") {
      throw new Error("invalid turn envelope");
    }
    return soloKeeperTurnOutputSchema.parse(omitNullFields(terminal.result?.turn));
  } catch {
    throw signal.aborted ? cancelled() : new Error("AI 主持暂时无法完成本回合；请检查所选模型的本地连接后重试。当前游戏进度已保留。");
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
