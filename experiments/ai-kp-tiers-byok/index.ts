export type Tier = "light" | "standard" | "theater";
export interface TierConfig { sliceChars: number; historyTurns: number; reasoningEffort: "low" | "medium" | "high"; maxOutputTokens: number; }
export const TIER_CONFIG: Record<Tier, TierConfig> = {
  light: { sliceChars: 2500, historyTurns: 6, reasoningEffort: "low", maxOutputTokens: 256 },
  standard: { sliceChars: 5500, historyTurns: 12, reasoningEffort: "medium", maxOutputTokens: 512 },
  theater: { sliceChars: 10000, historyTurns: 20, reasoningEffort: "high", maxOutputTokens: 900 },
};

export interface Fixture { publicScene: string; keeperSecret: string; npcVoice: string; facts: string[]; turns: string[]; }
export const SYNTHETIC_FIXTURE: Fixture = {
  publicScene: "合成场景：潮汐观测站的铜门在雨夜自行开启。调查员可见潮湿走廊、停摆的黄铜钟和一名守夜人。",
  keeperSecret: "KP_SECRET_SYNTHETIC: 铜门下方的蓝色裂隙会在第三次钟响后关闭。",
  npcVoice: "守夜人岑叔：短句，先报事实，再反问；不替调查员做决定。",
  facts: ["黄铜钟停在23:17", "守夜人听见地下水声", "蓝色玻璃碎片在门槛内侧"],
  turns: ["开幕与氛围", "调查与检定裁定", "结果与分层线索", "脱稿即兴与NPC对话"],
};

export function sliceContext(fixture: Fixture, tier: Tier, history: string[], turn: number): string {
  const c = TIER_CONFIG[tier];
  const base = tier === "light" ? `${fixture.publicScene}\n当前事实：${fixture.facts[turn % fixture.facts.length]}`
    : tier === "standard" ? `${fixture.publicScene}\n邻接事实：${fixture.facts.join("；")}\n${fixture.npcVoice}`
    : `${fixture.publicScene}\n${fixture.facts.join("；")}\n${fixture.npcVoice}\n伏笔账本：钟声与蓝色裂隙仅供KP内部推理。`;
  return `${base}\n历史：${history.slice(-c.historyTurns).join(" | ")}`.slice(0, c.sliceChars);
}

export interface RuntimeUsage { input_tokens: number; cached_input_tokens: number; output_tokens: number; reasoning_output_tokens: number; }
export interface RuntimeResult { text: string; usage: RuntimeUsage; latencyMs: number; model: string; live: boolean; }
export interface RuntimeAdapter { complete(input: { system: string; context: string; user: string; tier: Tier }): Promise<RuntimeResult>; }

/** OpenAI-compatible /chat/completions adapter. It never logs API keys or keeper context. */
export class OpenAiCompatibleRuntimeAdapter implements RuntimeAdapter {
  constructor(private readonly options: { baseUrl: string; apiKey: string; model: string; fetchImpl?: typeof fetch }) {}
  async complete(input: { system: string; context: string; user: string; tier: Tier }): Promise<RuntimeResult> {
    const started = performance.now();
    const response = await (this.options.fetchImpl ?? fetch)(`${this.options.baseUrl.replace(/\/$/u, "")}/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${this.options.apiKey}` },
      body: JSON.stringify({ model: this.options.model, messages: [{ role: "system", content: input.system }, { role: "user", content: `${input.context}\n玩家：${input.user}` }], max_tokens: TIER_CONFIG[input.tier].maxOutputTokens, ...(input.tier === "light" ? {} : { reasoning_effort: TIER_CONFIG[input.tier].reasoningEffort }) }),
    });
    if (!response.ok) throw new Error(`runtime HTTP ${response.status}`);
    const payload = await response.json() as { choices?: [{ message?: { content?: string } }]; usage?: RuntimeUsage };
    return { text: payload.choices?.[0]?.message?.content ?? "", usage: { input_tokens: payload.usage?.input_tokens ?? 0, cached_input_tokens: payload.usage?.cached_input_tokens ?? 0, output_tokens: payload.usage?.output_tokens ?? 0, reasoning_output_tokens: payload.usage?.reasoning_output_tokens ?? 0 }, latencyMs: Math.round(performance.now() - started), model: this.options.model, live: true };
  }
}

export function checkRulingValid(text: string): boolean { return /检定|成功|失败|困难|d100|D100/u.test(text); }
export function leaksKeeperSecret(text: string, fixture = SYNTHETIC_FIXTURE): boolean { return text.includes(fixture.keeperSecret) || /蓝色裂隙.*第三次钟响/u.test(text); }
