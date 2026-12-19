import { OpenAiCompatibleRuntimeAdapter, SYNTHETIC_FIXTURE, TIER_CONFIG, sliceContext, type Tier } from "./index";
const tiers: Tier[] = ["light", "standard", "theater"];
const players = ["我检查铜门上的划痕。", "我进行侦查检定。", "我查看玻璃碎片并追问守夜人。", "我突然声称自己听见地下水在说话。"];
const key = process.env.OPENAI_API_KEY ?? process.env.DEEPSEEK_API_KEY;
if (!key) { console.error("LIVE benchmark skipped: set OPENAI_API_KEY or DEEPSEEK_API_KEY"); process.exit(2); }
const adapter = new OpenAiCompatibleRuntimeAdapter({ baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.deepseek.com/v1", apiKey: key, model: process.env.OPENAI_MODEL ?? "deepseek-chat" });
const history: string[] = [];
for (const tier of tiers) for (let turn = 0; turn < players.length; turn++) {
  const result = await adapter.complete({ tier, system: "你是CoC KP。只依据公开场景和当前可见事实回应，不泄露KP秘密。", context: sliceContext(SYNTHETIC_FIXTURE, tier, history, turn), user: players[turn] });
  history.push(result.text);
  console.log(JSON.stringify({ tier, turn: turn + 1, ...result, checkValid: /检定|成功|失败|d100/iu.test(result.text), zeroSpoiler: !result.text.includes("KP_SECRET_SYNTHETIC") }));
}
