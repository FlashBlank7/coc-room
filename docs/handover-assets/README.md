# 交接报告附件

对应报告：[开发交接报告](../developer-handover.md)；阅读入口：[离线 HTML](../developer-handover.html)。日期：2026-10-31。

- `diagram-01` 至 `diagram-07`：功能分解、用例、业务流程、泳道、架构、时序、状态。`.mmd` 是 Mermaid 图源，`.svg` 是实际渲染结果。
- `verification/`：本次协议、Python、前端类型检查、桌面定向测试的日志，以及排除本报告新增文件后的工作树状态清单。它们不代表完整发布验收。
- `render-report.cjs`：将 Markdown 中的图源提取、渲染，再生成内嵌 SVG 的 HTML。渲染需要 Node、Playwright 浏览器、marked 及本地 Mermaid 浏览器脚本；阅读 HTML 无需网络或这些依赖。

本机重新渲染示例（运行时路径只适用于当前机器）：

```powershell
$env:COC_REPORT_NODE_MODULES = 'C:\Users\FlashBlack7\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\node_modules'
$env:COC_REPORT_MERMAID = Join-Path $env:TEMP 'coc-handover-render\mermaid.min.js'
# Mermaid 渲染版本：11.12.1；上述脚本文件是渲染依赖，不是阅读依赖。
node docs/handover-assets/render-report.cjs
```

报告是当前实现的交接说明，后续代码变化应同步修订正文及图源，再重新渲染。验证记录保留本次事实，不应随意覆盖为新的“全绿”结果。
