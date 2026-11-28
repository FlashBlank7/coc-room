import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import type { Coc7Character, RoomEventV2, RoomWorldStateV2, SeatV2 } from "@coc-room/protocol";
import { soloKeeperAllowedChecks } from "./solo-keeper-engine";
import { runWebDevelopmentAiTask, type WebDevelopmentAiBridgeRunner } from "./web-development-ai-bridge";

/** Deliberately takes the already projected world, never a module or repository. */
export function buildTableInvestigatorContext(world: RoomWorldStateV2, events: readonly RoomEventV2[], actor: SeatV2, character: Coc7Character) {
  return {
    actor: { seatId: actor.seatId, name: character.name, occupation: character.occupation,
      characteristics: { ...character.characteristics }, derived: { ...character.derived }, status: { ...character.status },
      allowedChecks: soloKeeperAllowedChecks(character) },
    scene: world.activeSceneEntityId ? (() => { const scene = world.entities.get(world.activeSceneEntityId!); return scene ? { name: scene.name, description: scene.description.slice(0, 4_000) } : undefined; })() : undefined,
    // Do not serialize data/extensions, source references, attachments or other character cards.
    knownEntities: [...world.entities.values()].slice(-24).map(entity => ({ name: entity.name, kind: entity.kind, description: entity.description.slice(0, 500) })),
    knownArtifacts: [...world.artifacts.values()].filter(artifact => !artifact.archived).slice(-20).map(artifact => ({ title: artifact.title, description: artifact.description.slice(0, 200), body: artifact.body.slice(0, 700) })),
    knownFacts: [...world.tableStory.facts.values()].slice(-16).map(text => text.slice(0, 400)),
    messages: events.filter(event => event.type === "chat.message" || event.type === "dice.result" || event.type === "check.outcome.described" || event.type === "table.action" && !event.payload.action.kind.startsWith("activity.canvas."))
      .slice(-24).map(event => ({ speaker: event.sender.displayName,
        text: (event.type === "chat.message" ? event.payload.message : event.type === "check.outcome.described" ? event.payload.text : event.type === "table.action" ? JSON.stringify(event.payload.action) : event.type === "dice.result" ? JSON.stringify({ reason: event.payload.reason, result: event.payload.result }) : "").slice(0, 800) })),
  };
}
export type TableInvestigatorContext = ReturnType<typeof buildTableInvestigatorContext>;
export interface TableInvestigatorRequest { requestId: string; provider: "codex" | "deepseek"; model: string; context: TableInvestigatorContext }
type NativeInvoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;

/** The existing tool-free roleplay boundary returns one attempted action. All
 * actual checks, rolls and consequences remain authoritative game operations. */
export async function draftTableInvestigatorAction(request: TableInvestigatorRequest, signal: AbortSignal,
  deps: { native?: boolean; invokeNative?: NativeInvoke; runWeb?: WebDevelopmentAiBridgeRunner } = {}): Promise<string> {
  const context = request.context;
  const payload = { id: request.requestId, provider: request.provider, model: request.model,
    npcCard: { id: "table-investigator", name: context.actor.name,
      description: `本席调查员，职业：${context.actor.occupation}。只扮演本人。`,
      role: "CoC7调查员：主动提出一个当前可行的尝试或向同伴说话。只知道挂载的角色知识；不猜测模组秘密，不替KP裁定、不替其他玩家行动，不虚构发现、成功或骰子。",
      motivations: [], traits: [], source_refs: [] },
    pins: [{ id: "known-table", title: "本席实际可见现场与自身规则数值", content: JSON.stringify(context) }],
    messages: [{ id: "take-turn", role: "human", senderLabel: "本席行动时机",
      content: "轮到你扮演这名调查员。依据实际可见的现场、最近的同伴行动和KP发言，以第一人称作出一个具体而简短的尝试或回应，给真人留出参与空间。不要复述上一回合，不要叙述结果。若事情需要检定，描述尝试并等KP批准；不要掷骰。只返回本席这一次行动的说话和动作。" }] };
  if (signal.aborted) throw new DOMException("已暂停", "AbortError");
  try {
    let raw: unknown;
    if (deps.native ?? ("__TAURI_INTERNALS__" in globalThis)) {
      const nativeInvoke = deps.invokeNative ?? invoke;
      const abort = () => { void nativeInvoke("cancel_npc_reply", { requestId: request.requestId }).catch(() => undefined); };
      signal.addEventListener("abort", abort, { once: true });
      try {
        raw = await new Promise<unknown>((resolve, reject) => {
          const cancelled = () => reject(new DOMException("已暂停", "AbortError"));
          signal.addEventListener("abort", cancelled, { once: true });
          void nativeInvoke("run_npc_reply", { request: { id: payload.id, action: "generate_npc_reply", provider: payload.provider, model: payload.model,
            npc_card: payload.npcCard, pins: payload.pins, messages: payload.messages.map(({ senderLabel, ...message }) => ({ ...message, sender_label: senderLabel })) } })
            .then(resolve, reject).finally(() => signal.removeEventListener("abort", cancelled));
        });
      } finally { signal.removeEventListener("abort", abort); }
    } else raw = await (deps.runWeb ?? runWebDevelopmentAiTask)("npc-reply", payload, signal);
    if (signal.aborted) throw new DOMException("已暂停", "AbortError");
    if (!Array.isArray(raw) || raw.some(message => message?.request_id !== request.requestId || message?.protocol_version !== "1.0" || !["progress", "result", "error"].includes(message?.type))) throw new Error("invalid envelope");
    const terminals = raw.filter(message => message?.type === "result" || message?.type === "error");
    if (terminals.length !== 1 || terminals[0] !== raw.at(-1) || terminals[0].type !== "result") throw new Error("invalid terminal");
    const reply = z.object({ spokenText: z.string().trim().min(1).max(4_000), stageDirection: z.string().max(2_000).nullable().optional() }).passthrough().parse(terminals[0].result?.reply);
    return [reply.stageDirection, reply.spokenText].filter(Boolean).join("\n");
  } catch {
    throw signal.aborted ? new DOMException("已暂停", "AbortError") : new Error("AI 调查员暂时无法行动；请检查所选模型连接后重试。当前进度已保留。");
  }
}
