# Multilingual parser experiment

Synthetic, copyright-clean fixtures only.

| Source | Target | Anchor | Full ms | Cover ms | Skills |
|---|---|---:|---:|---:|---|
| zh-CN | zh-CN | True | 2.62 | 0.056 | 侦查, 图书馆, 理智 |
| zh-TW | zh-TW | True | 0.033 | 0.024 | 偵察, 圖書館, 心智 |
| zh-TW | zh-CN | True | 0.045 | 0.033 | 侦查, 图书馆, 理智 |
| en | en | True | 0.839 | 0.052 | Spot Hidden, Library Use, Sanity |
| en | zh-CN | True | 0.057 | 0.05 | 侦查, 图书馆, 理智 |
| ja | ja | True | 0.025 | 0.02 | 目星, 図書館, 正気度 |
| ja | zh-CN | True | 0.027 | 0.024 | 侦查, 图书馆, 理智 |

All anchors are verified by slicing the original UTF-16 source at the reported offsets. Timings are local deterministic baseline measurements, not provider latency.
