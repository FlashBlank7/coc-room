# AI KP 三档 BYOK 实验报告

## 范围与证据

本分支新增的是可检查的 harness、原创合成场景和测试。`benchmark.ts` 会执行 3 档 × 4 个规范回合，并从 OpenAI-compatible `usage` 原样记录四项 token 字段和 latency。当前环境没有提供 API key，因此本次没有声称 12 次 live run 已完成，也没有把模拟数据当作实测数据。

## 参数

| tier | sliceChars | historyTurns | reasoningEffort | maxOutputTokens |
|---|---:|---:|---|---:|
| light 轻快带团 | 2500 | 6 | low | 256 |
| standard 标准演绎 | 5500 | 12 | medium | 512 |
| theater 沉浸剧场 | 10000 | 20 | high | 900 |

`sliceContext` 只放公开场景、可见事实和 NPC 声线。KP secret 留在 fixture 的私密字段，测试确保它不会被当作可见输出。

## 运行方式

```powershell
$env:TEMP='F:/CodexData/tmp'; $env:TMP='F:/CodexData/tmp'; $env:TMPDIR='F:/CodexData/tmp'
$env:OPENAI_BASE_URL='https://api.deepseek.com/v1'
$env:OPENAI_MODEL='deepseek-chat'; $env:OPENAI_API_KEY='…'
pnpm --filter @coc-room/desktop exec vitest run ../../experiments/ai-kp-tiers-byok/index.test.ts
pnpm exec tsx experiments/ai-kp-tiers-byok/benchmark.ts *> benchmark.jsonl
```

## 50 回合成本模型

成本必须使用供应商当日价格与实际 usage 替换。下表是公式示例，假设每回合 input/output 为 1,200/180 tokens，汇率 ¥7.20/USD。DeepSeek 数值采用公开价位的占位输入，未在本次运行核价，因此不能作为实付报价。

| model | input $/1M | cached input $/1M | output $/1M | 50-turn estimate |
|---|---:|---:|---:|---:|
| DeepSeek-V3 chat cache miss | 0.28 | 0 | 0.42 | ¥1.81 |
| DeepSeek-V3 chat cache hit | 0.28 | 0.028 | 0.42 | ¥0.94 |
| DeepSeek-R1 reasoner | 0.55 | 0.14 | 2.19 | ¥8.23 |
| OpenAI/OpenRouter mid | 2.50 | 1.25 | 10.00 | ¥27.36 |
| OpenAI/OpenRouter high | 5.00 | 2.50 | 20.00 | ¥54.72 |

Formula is `50 × (inputTokens × inputPrice + cachedTokens × cachedPrice + outputTokens × outputPrice) / 1,000,000 × 7.20`. Reasoning tokens are charged through output according to the provider response and should be included in `output_tokens` if that is how the provider bills them. The ¥1–3 claim is therefore a target for light tier under the stated token budget, not an empirical result from this checkout.

## Acceptance status

- Code and schema invariants: implemented and unit-tested.
- Live 12-call benchmark: blocked by missing API key, exact token/latency values remain unknown.
- Copyright hygiene: fixture and narration are original synthetic text, no published module text copied.
