# AI KP tiers live comparison

Live evidence contains 12/12 successful Codex CLI turns using `gpt-6.1-sol` and `codex exec --ephemeral --sandbox read-only --skip-git-repo-check --json`. Generated at `2026-12-19T22:10:29+0900`.

## Measured turns

| tier | turn | latency ms | input | cached input | output | reasoning |
|---|---:|---:|---:|---:|---:|---:|
| light | 1 | 10011 | 23464 | 7936 | 207 | 48 |
| light | 2 | 12787 | 23614 | 7936 | 210 | 79 |
| light | 3 | 19161 | 23748 | 12160 | 342 | 194 |
| light | 4 | 10702 | 23898 | 7936 | 183 | 44 |
| standard | 1 | 11250 | 24066 | 0 | 259 | 118 |
| standard | 2 | 11188 | 24201 | 0 | 242 | 89 |
| standard | 3 | 14648 | 24356 | 7936 | 365 | 205 |
| standard | 4 | 10036 | 24518 | 0 | 214 | 59 |
| theater | 1 | 11119 | 24677 | 6272 | 232 | 91 |
| theater | 2 | 11591 | 24812 | 0 | 238 | 79 |
| theater | 3 | 12649 | 24973 | 7936 | 245 | 88 |
| theater | 4 | 11103 | 25132 | 6272 | 249 | 106 |

Average input tokens 24288. Average cached input 5365. Average output 249.

## 50-turn RMB estimate

| model | input $/1M | cached input $/1M | output $/1M | measured-shape 50-turn RMB |
|---|---:|---:|---:|---:|
| DeepSeek-V3 | 0.28 | 0.028 | 0.42 | 2.54 |
| DeepSeek-Reasoner | 0.55 | 0.140 | 2.19 | 5.28 |
| GPT-equivalent | 2.50 | 1.250 | 10.00 | 25.17 |

The cost table applies illustrative provider rates to the measured average usage and a 50-turn projection. It is an estimate, not an invoice.

## Acceptance

- 12/12 live turns returned `turn.completed.usage` and non-empty narration.
- Context slices are bounded at 2500 / 5500 / 10000 characters for light / standard / theater.
- The synthetic prompt excludes published module text and asks the model not to reveal Keeper secrets.
- Unit tests were run separately with the project Node/Vitest runtime.
