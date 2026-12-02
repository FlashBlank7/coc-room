# 项目知识入口

## 先读

- [整桌 AI 降本与连续跑团实测](../../qa/keeper-economy-study/README.md)记录同一旧桌全部 60 次主持决定、54 次队友发言与连续新桌的差别，附每席回放、真实骰子、停止原因和费用。
- [AI 调查员主动等待与主持交棒](2026-11-29-turn-handoff.md)说明怎样按每个人实际知道的事唤醒角色。[旧桌实际续玩](../../qa/keeper-economy-study/bench-runs/economy-fork-v4-npc-v5/player-assessment.md)区分了主持人替怪物掷出对抗骰、队友尝试掷骰，以及骰点被房间真正记录的三个时刻。

- [AI KP 的两种激进降本实验](../../qa/keeper-radical-study/README.md)记录《死去的房客》五个现场、每组各两遍的实测。报告附有生还奖励的手动领取口径及六条结局提醒复核，也记录了逐轮台词、缓存、重试、席位可见范围和旧整桌 63 次 KP 调用的覆盖分析。

- [AI KP 的成本与主持质量对照](../../qa/keeper-cost-study/README.md)记录《死去的房客》三个相同现场的 17 次真实 KP 调用、重试和房间验收。标准主持保留为默认，第一版精简输入可在设置中试用。[整桌换算成 DeepSeek 人民币](../../qa/keeper-cost-study/DeepSeek折算.md)。

- [真人旁观和 AI 角色见闻](../../qa/ai-knowledge-20261128/README.md)记录《死去的房客》分头私访、会合与部分转述。可读[两种视角的台词](../../qa/ai-knowledge-20261128/两种视角对照.html)、[同一现场的连续回放及逐席耗时](../../qa/ai-knowledge-20261128/分头现场回放-3.html)和[茶室的母女玩笑](../../qa/ai-knowledge-20261128/接梗.md)。

- [三位调查员从开场到结局的实跑](../../qa/multiplayer-field-20261128/README.md)有三个席位的逐句回放。三个 AI 具有独立身份，只有 KP 使用技能。可检查跨地点信息提前共享、战斗时的搀扶与真实骰、真人决定权及每一轮等候的对象和 token。

- [真人地点工作台、AI KP 裁定和 AI 调查员队友](../../qa/keeper-table-adoption-20261128/README.md) 记录工作台隔离、相同现场的检索与裁定复验、实际奖励骰及一人带两位 AI 队友的试团。包括网页入口接入及实验中观察到的失败。

- [按地点主持《死去的房客》的两种实验](../../qa/keeper-scene-study/README.md) 包含两个独立房间、三个相同历史截点的真实模型回应，以及可回看的席位记录。[记录页的导出和大厅归档](../../qa/record-archives-20261128/README.md) 有实际浏览器操作证据。

- [用《死去的房客》检验 AI KP](../../qa/keeper-real-module-20261128/README.md) 记录了提交 `5234d55` 的整局表现。后续[主持手册](../../services/module-parser/src/coc_module_parser/skills/coc-room-keeper/SKILL.md)的两次[问话回放](../../qa/keeper-skill-wording-review-20261128/README.md)独立记录。两份实验均含模组剧透。

- [产品使用模型](../human-use-model.md)：准备、座位、车卡、现场、公开边界。涉及默认模组模式时，以后续的两个模式约定为准。
- [两个模组整理模式](../module-generation-pipeline.md)：默认跑团辅助；主持参考为超集。文档后半段的完整模型审查只用于显式开发诊断。
- [当前开发交接](../developer-handover.md)：2026-10-31 的实现与验证快照，不能当作当前运行状态。
- [体验改造历史](../experience-rework.md)：历史修复及证据边界。勾选完成主要指实现与所列测试，不代表浏览器或真人验收。
- [成品验收清单](../workflow/acceptance.md)：当前需要证明的用户流程与缺口。

## 当前证据

- **2026-12-01 至 02 · `v0.9.1`。** 官方《鬼屋》（*The Haunting*）V2 抽取在 `v2_pipeline.py` 采用 16,000 UTF-16 代码单元预算跨标题分批、3 个并发 worker，执行 10 批，得到 29 个场景、52 个地点、29 名 NPC、40 条线索、44 件物品和 37 项检定，`spanValidation: "passed"`。真实 AI 跑完 81 轮，留下 324 条房间事件和 12 次 d100 检定。修复前 `gpt-6.2-astra` 调用在第 82 轮失控，耗时 1,025 秒、输出 50,997 token，实跑停在该轮，未触发 `ending` 或枪械射击。结团清算由另一次 16 轮确定性冒烟覆盖。`v0.9.1` 将 `codex exec` Sidecar 的常规跑团回合推理强度限制为 `medium`/`low`、单次子进程超时上限设为 180 秒（Codex 车卡、NPC 数值、主持指南生成及 DeepSeek HTTP 路径仍保留 1,500 秒默认上限）。`RoomViewV2` 增加无真人调查员时的非阻塞提示，Web/Tauri 同步放行 `retrieval.hybridContext`，青少年技能动态基础值随 `EDU`/`DEX` 重算，`weaponDamage` 要求已确认目标，并对移动和私密笔记加入有界词法检查。双隔离 Edge 真人与 AI 混合桌冒烟使用真实 WebSocket Relay 和 `codex exec`（`gpt-6.2-sol`），19/19 项断言通过（含 `0 pageErrors` 检查），留存 7 张截图。路径 A 的 AI 队友回复耗时 12.16 秒，暂停后 `newBridgeCalls=0`。路径 B 的 V2 开场耗时 22.39 秒，移动至 `Corbitt House` 并返回门锁与四道新插销的现场叙述耗时 25.76 秒，侦查（Spot Hidden）检定流程耗时 17.75 秒，玩家在 UI 实掷 d100 得到 `58/65`。该次仅覆盖单机 localhost，未复跑跨机 WAN、实时 WebRTC P2P 媒体和 Tauri 原生安装包打包。[本地混合桌回执](../../qa/mixed-human-ai-smoke-20261202/smoke-result.json)。

- [B：自动场景证据与滚动现场上下文](../../qa/keeper-scene-retrieval-20261128/README.md) 记录真实《死去的房客》历史状态下的原文切片、全局离场/复苏/生还奖励保留和 42.72%–51.57% 请求字节减少。仅离线重建与针对测试；新版长局质量、token 与耗时另验。

- [AI KP 怎么把裁定接回现场](../../qa/keeper-skills-20261128/README.md) 记录官方规则来源、七种配置的同题盲评、两回合续局和一次通过房间实际侦查骰的主持过程。

- [现场聊天与阅读位置](../../qa/chat-flow-20261128/README.md) 记录了切换画布丢失阅读位置的复现，以及两端实测的消息、检定与输入区交互。

- [顶部席位与角色图片](../../qa/seat-interaction-20261128/README.md) 包含双浏览器上传与重连验证、席位选择和手机界面实拍。[共享图片的协议验证](../../qa/shared-seat-media-20261128/protocol-verification.md)记录了图片归属、过期上传、资源授权和导出结果。

- [共享房间与席位分工](../../qa/shared-table-20261128/README.md) 记录创建者当调查员、朋友同时当 KP、重连复用席位，以及用已解析的《死去的房客》在桌上安排 AI KP 的浏览器实测。

- [AI KP 单人调查](../../qa/solo-keeper-20261128/README.md) 记录用《死去的房客》开团、手动掷骰、按现场事实收束结局、暂停与重新进入。包含旧调查员履历导致串场的复现与复验。

- [模组关联查询](../../qa/module-associations-20261128/README.md) 记录从《死去的房客》已保存包按地点、人物、物品和检定反查的结果。[有序解析实验](../../qa/ordered-parser-20261128/README.md) 记录 `ff8a26d` 时的三阶段试验。按用户更正，生成流程已恢复到 `898a9d9` 的行为。已有包中的物品、场景物品引用和关联仍可读取。
- [画布地点与当前场景](../../qa/scene-instances-20261128/result.json) 与 [骰子收件箱和聊天引用](../../qa/dice-inbox-20261128/result.json) 记录 KP 与调查员在两个浏览器端的操作结果。

- [网页和桌面的模组迁移、房间记录及按需 AI](../../qa/product-integration-20261128/README.md) 记录已有模组的原文、修订号与附件如何在独立资料库间读回，以及同版冲突和模型能力请求的验证。

- [继续使用已经保存的模组包](../../qa/module-library-return-20261127/README.md) 记录旧版打开错误模组的复现，以及新版对两份真实模组包的刷新、新标签页与浏览器重启验收。

- [2026-11-15 浏览器试用部署计划](2026-11-15-web-trial-plan.md)：个人网站入口、现有 Worker 只读检查与分阶段验收要求。
- [2026-11-07 续作记录](2026-11-07-product-readiness.md)：Astra 规划、F 盘环境、默认参考任务恢复、原生双端直连/进程恢复实测及网页操作缺口。
- [ModulePackageV2 浏览器导入与双端同步实测](../../qa/modv2-gate-c-20261130/gate-c-result.json)：2026-11-30 基于工作树（基线提交 `5bf2e47`）执行真实 Python `parse-v2`、`sample-v2.cocmod` 打包、Edge IndexedDB 刷新持久化与双浏览器 KP/调查员防剧透及地点连线同步（14/14 PASS，0 `pageErrors`）；随后补修 3 项盲审边界并在 Node v24.22.3 下复验 Protocol 440/440、Desktop 定向 149/149、Python V2+CLI 119/119。真实中文长模组（如《死去的房客》）的完整 V2 AI 跑团与 Tauri 原生打包尚未实测。
- [车卡重设计、预设武器、现场围观与结团清算双浏览器实测](../../qa/chargen-gate-c-20261201/gate-c-result.json)：2026-12-01 基于基线 `4f9cacb` 后的工作树执行双隔离 Edge + 真实 Vite/Relay/IndexedDB 全链路实测（24/24 PASS，0 `pageErrors`，26 张截图），覆盖带卡入座/现场车卡双入口、KP 实时围观（185 个 WebSocket 帧与 DOM 零私密笔记泄露）、第 8 步先存库再独立入桌、《鬼屋》金色官方称号悬停、枪械攻击扣弹与 `1D8+1D4` 复合伤害、双端刷新重连保留 `10/12 HP` 与 `5/6 弹药`、最高成功战绩记录与结团单项回退（`60→66→60`）、以及 `RetiredPC` 禁入座与 `12/12 HP` 克隆新建。随后针对 6 处微调（含退场一键保存）在 Node v24.22.3 下通过 Protocol 528/528 与桌面定向 107/107；6 处微调后未重跑双浏览器 Gate C，Tauri 原生打包与真人 5 分钟效率待另验。
- [证据目录](catalog.json)：直接观察、用户报告、历史结果与待验证推断分开登记。

新增经验先标明适用版本、观察方法及失败边界，再更新本索引。不得把测试数量、截图存在或运行配置存在当作体验已经通过。
