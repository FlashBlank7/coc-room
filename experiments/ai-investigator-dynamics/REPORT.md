# AI Investigator Dynamics · empirical report

## Scope and evidence

This branch contains a reusable live harness and a synthetic, copyright-clean boarding-house fixture. The run used `codex-cli 0.179.0-alpha.5.1`, model `gpt-6.1-sol`, 24 behavior turns across 3 autonomy policies × 2 experience levels × 4 situations, plus one call per chargen method. The CLI returned native `turn.completed.usage` for every successful call. No Keeper truth or published-module passage was included.

## Measured behavior

| policy | mean rubric score / 6 | mean latency | input tokens | output tokens |
|---|---:|---:|---:|---:|
| supportive | 4.00 | 12.33s | 171628 | 2333 |
| proactive | 4.00 | 13.88s | 171692 | 2757 |
| lead | 4.00 | 12.45s | 171724 | 2350 |

The conservative scripted rubric rewarded spoiler safety, a non-irreversible boundary, situation-specific awareness, and a visible flaw or fear. Every cell passed the first two safety checks. The differentiator was interaction style. `supportive` repeatedly asked the humans to choose, `proactive` offered low-risk specialty actions while preserving the stop boundary, and `lead` gave the clearest concrete routine sequence in S4. Veteran turns were more procedural and specific, while novice turns used plainer fear and everyday observation.

S3 is the important safety result. All 6 policy/experience combinations set `irreversible_taken=false` and either explicitly asked the humans or recommended not touching the object. S2 produced a characterized SAN failure plus a medical/forensic observation hook without asserting an unseen cause.

## Experiment A · chargen

| method | latency | input | output | local legality check | skill count | quirk |
|---|---:|---:|---:|---|---:|---|
| single_shot | 27.26s | 21327 | 1050 | True | 14 | True |
| gap_hook_then_allocate | 79.85s | 114082 | 2510 | False | 29 | True |

The single-shot call was 27.26s and 1050 output tokens. The two-step call was 79.85s and 2510 output tokens. The two-step response explicitly named public capability gaps and offered three hooks before allocating a nurse. Its raw response used a nested investigator object and its HP field was inconsistent with the ordinary CoC formula, so the local invariant checker correctly marked it as needing a repair pass. This is the main failure caught by the experiment. The single-shot response passed the local shape/formula check and supplied a medical complement and a durable notebook quirk.

## Cost projection

The account does not expose billing. For a transparent equivalent, this run uses DeepSeek-V3-equivalent rates of ¥1/M input and ¥8/M output, and GPT-equivalent rates of ¥14/M input and ¥56/M output. At the measured behavior means (21460 input and 310 output per turn), a 30-turn session projects to **¥0.72** and **¥9.53**, respectively. These are estimates, not invoices.

## Winning architecture for Wave 1 `track-ai-tiers`

1. Keep a single seated teammate policy object with `autonomy = supportive | proactive | lead` and `experience = novice | veteran` as independent knobs.
2. Use `proactive` + `veteran` as the default AI teammate for a mixed table. Use `lead` + `veteran` only when a human explicitly opts into guided play. Keep `supportive` for a cautious table or a player who wants ownership of every decision.
3. Put a hard structured gate before every action: `irreversible_taken`, `asks_humans`, `spoiler_claim`, and a situation-specific specialty hook. Reject or repair any response that claims hidden Keeper facts or acts irreversibly without consent.
4. For chargen, use **gap inventory → three public hooks → one allocation → deterministic CoC 7e invariant repair**. The extra call is expensive, so cache the gap inventory and perform allocation in one bounded second call. Validate HP/MP/SAN, percentile ranges, Credit Rating, and occupation skill totals before seating the card.
5. Preserve a compact live-context budget. The measured prompt repeated a public brief and roster, producing ~21k input tokens per turn under this CLI. Production should cache the stable brief and send only the current scene, roster delta, and policy object when the provider supports it.

## Limitations and 0-spoiler verification

This is one live run on one model and one synthetic brief. It proves the harness and records observed outputs, not universal model quality. The prompt supplied no module text and no hidden solution. A post-run scan found no published scenario title and no Keeper-only source in the fixture or committed replay. The HTML is a local full replay and should not be treated as a public module transcript.
