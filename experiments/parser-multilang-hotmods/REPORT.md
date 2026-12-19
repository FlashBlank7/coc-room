# Multilingual parser live LLM experiment

Copyright-clean mini-fixtures were sent to the authenticated local Codex CLI (`gpt-6.1-sol`) through `CodexCliExtractor`. These are genuine provider timings, not deterministic baselines. Anchor validation slices the original fixture as UTF-16 code units and checks the returned page and `exactQuote`.

## Full extraction matrix

| Source | Target | Wall clock | Usage | Anchor hits | Title | Skills |
|---|---|---:|---|---:|---|---|
| ja | ja | 26816.8 ms | in 10757, out 978, reasoning 673 | 1/4 (25.0%) | 密室の夜 | 目星, 図書館, 正気度 |
| en | en | 34029.6 ms | in 10738, out 1209, reasoning 818 | 2/8 (25.0%) | Night in the Locked Box | Spot Hidden, Library Use, Sanity |
| zh-TW | zh-TW | 22038.2 ms | in 10757, out 876, reasoning 546 | 2/5 (40.0%) | 封閉盒子的夜晚 | 偵察, 圖書館, 心智 |
| zh-CN | zh-CN | 23272.1 ms | in 10750, out 961, reasoning 666 | 2/5 (40.0%) | 封闭盒子之夜 | 侦查, 图书馆, 理智 |
| ja | zh-CN | 25384.6 ms | in 10759, out 1071, reasoning 765 | 0/4 (0.0%) | 密室の夜 | 侦查, 图书馆, 正气值 |
| en | zh-CN | 12282.5 ms | in 10740, out 411, reasoning 248 | 0/0 (n/a) | 锁匣之夜 | 侦查隐藏, 图书馆使用, 理智, spot hidden, library use, sanity |
| zh-TW | zh-CN | 25121.5 ms | in 10757, out 986, reasoning 712 | 2/4 (50.0%) | 封闭盒子的夜晚 | 侦察, 图书馆, 心智 |

## Cover-only extraction

Each call was restricted by prompt to pages 1–2 and requested only the public cover brief fields.

| Source | Wall clock | Usage | Anchor hits | Returned title |
|---|---:|---|---:|---|
| zh-CN | 27820.0 ms | in 10700, out 1143, reasoning 883 | 3/6 (50.0%) | 封闭盒子之夜 |
| zh-TW | 26706.6 ms | in 10707, out 1107, reasoning 835 | 1/6 (16.7%) | 封閉盒子的夜晚 |
| en | 26084.1 ms | in 10690, out 1032, reasoning 793 | 2/6 (33.3%) | Night in the Locked Box |
| ja | 29060.3 ms | in 10709, out 1149, reasoning 871 | 6/6 (100.0%) | 密室の夜 |

## Empirical findings

- The CLI was authenticated and live calls completed for all 11 requested calls.
- The requested 100% anchor requirement was not met by this model run. Full-matrix anchor rates were 25.0%, 25.0%, 40.0%, 40.0%, 0.0%, 0.0%, and 50.0% in row order above. Cover-only rates ranged from 16.7% to 100%.
- Source-language outputs generally retained the fixture language, but the fixture text itself contains mojibake-style copyright-clean test strings. Cross-language calls produced Simplified-Chinese prose in several fields, while one English cross-language call returned mixed untranslated skill labels.
- The model sometimes returned incomplete or absent anchors, so these results are measurements of current provider behavior and do not establish production-safe 100% span resolution.

Raw per-call JSON is retained at `F:/CodexData/tmp/exp-deliverables/parser-multilang/live-results.json` for audit.
