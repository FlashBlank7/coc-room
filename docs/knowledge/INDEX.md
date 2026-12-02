# 项目证据索引

- **2026-12-02 · `v0.9.1`**：统一全仓版本至 `0.9.1`；`v2_pipeline.py` 跨标题 16,000 UTF-16 代码单元分批与 3 路并发抽取验证通过（官方 *The Haunting* 10 批完成，`spanValidation: "passed"`）；`codex exec` Sidecar 常规跑团回合锁定 `medium`/`low` 推理档位与 180 秒子进程超时上限（车卡、NPC 数值、主持指南与 DeepSeek HTTP 路径保留 1,500 秒）；`RoomViewV2` 增加无真人调查员非阻塞提示条；Web/Tauri 同步放行 `retrieval.hybridContext`；单机双隔离 Edge + 真实 WebSocket Relay + 真实 `codex exec`（`gpt-6.2-sol`）混合桌两条主流路径 19/19 断言通过（0 `pageErrors`）。未在本次冒烟重跑跨机公网 WAN、WebRTC P2P 媒体与 Tauri 安装包打包。
- [公开版 README 与本机双端验证，2026-11-24](2026-11-24-public-readme-validation.md)：基于公开提交 `f589d44` 的全新 clone；记录首次构建要求、浏览器双端开房/邀请/聊天/骰子/导出与本机只读记录检查。未验证公网、跨设备、桌面原生功能或真实 AI。
- [机器可读目录](catalog.json)

历史开发说明与路线图不能直接作为当前运行验收。新增结论请保留版本、实际步骤、结果与未检查范围。