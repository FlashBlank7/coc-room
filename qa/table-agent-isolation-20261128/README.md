# 共享桌每席身份、上下文与原生用量

验证时间：2026-11-28；工作树基于当时 main，未提交。CLI 为本机 `codex-cli 0.169.0-alpha.11.1`。真实长局的结果由 `qa` 下对应局的记录另行判断，本目录不替代长局验收。

## 已实现和已验证

- `TableAiEngine` 每次请求带房间、实际席位、桌席、分配版本和应用层 `agentId`。`agentId` 是 `[roomId, seatId, assignmentId ?? tableSeatId]` 的 JSON 字符串，同一分配在页面恢复后稳定，重新分配会改变。KP 在 `context.tableRole` 带身份；调查员在其已有 `known-table` pin 内的 `context.identity` 带身份，没有增加 sidecar 顶层字段。
- 各调查员仅从 `host.projectForSeat(actor.seatId)` 重建当席的 world 和完整可见事件，然后生成有界上下文：最近 24 条事件、可见实体和资料、本人角色的数值与人格。其他席定向私信、KP 的主持资料和完整模组不会经过该调用路径。`background.traits` 与 `personalDescription` 每次随本人卡进入上下文；任意 campaign notes、其他背景和 extensions 不进入。
- 玩家使用专门的调查员开发者角色指令，只尝试本席行动、等待实际裁定、禁止公开本席定向隐私。不使用玩家 skill。只有 KP 的 Python 入口 `keeper_model_input()` 挂载项目拥有的主持、规则及房间能力 guides。
- 每次 Codex 调用是新建临时工作目录、`exec --ephemeral`，无 `resume` 或 `fork`。这里的独立 agent 是应用层身份与席位事件重建记忆，**不是持久原生会话**。原生 `thread_id` 每次可能不同，单独写入收据。
- 执行器禁用户配置、项目文档、技能提示、bundled skills、memories、hooks、shell、apps、plugins、multi_agent 与 multi_agent_v2 等入口，临时工作目录在 F 盘。`--ignore-rules` 仅禁 execpolicy `.rules`，不能将它解释为禁 AGENTS；AGENTS 隔离靠临时 cwd 和 `project_doc_max_bytes=0`。
- opt-in `COC_ROOM_KEEPER_METRICS_DIR` 目录同时接收 `keeper-calls.jsonl` 与 `npc-calls.jsonl`；正式局约定 `F:/CodeField/coc-room/.tmp/coop-field/metrics`。两者均记录 request、room、seat、table seat、assignment、agent、角色、耗时、错误和原生 tokens。调用失败仍保留已收到的原生计数。未收到的 token、模型、tier 等为 null；不估算费用，不把 requested model 当作实际模型。
- 原生 JSONL 只提取 allowlist 字段，不保存提示、回应、工具参数、工具结果或凭据。`native_item_counts` 将 `agent_message` 和 `reasoning` 与 `command_execution`、`mcp_tool_call`、`collab_tool_call` 等工具条目分开计数。没有 item 事件或遇到未知类型时，工具统计保留未知，不因有 turn usage 就推定工具为零。started 与 completed 是各自事件数量，不能相加当作调用数。

## 本机原生提示审计的限制

[`native-prompt-audit.json`](native-prompt-audit.json) 来自本机 `codex debug prompt-input`，用执行器相同 config/disable overrides 和空的 F 盘临时 `CODEX_HOME`，未登录或调用模型。debug 子命令没有 `--ignore-user-config`，所以使用空 home 重现无用户配置的条件；这不是服务器请求跟踪。

有效提示中未发现实际 skills catalog、工作区指令、通用 memory 内容或 KP guides；调查员专属角色存在。**仍发现通用 Codex 基础开发者提示及 functions.exec/wait、clock.sleep 和 collaboration 工具声明**。当前 CLI 即显式关闭相关 feature 仍暴露这些声明。因此不能声称原生提示只有角色、或原生完全没有工具。实际工具行为须看正式局的原生事件；未报告时为未知。应用模型输入仍由当席投影限制。

## 验证

- 71 项针对 Python 测试通过：`test_table_agent_usage.py`、`test_npc_provider.py`、`test_table_investigator_reply.py`、`test_keeper_usage_measurement.py`、`test_keeper_turn_provider.py`、`test_cli.py`。
- 11 项桌面 TypeScript 测试通过：`table-investigator-provider.test.ts`、`table-ai-engine.test.ts`，涵盖身份恢复稳定、KP 身份、人格持续输入、定向私密与公开信息、原生取消及现有共享桌行为。
- 桌面 TypeScript 类型构建通过。
- 变更初次漏查 web/native 的 `tableRole` 重新验证，正式局进入 bridge 时出现 HTTP 400，尚未调用模型。主代理随后负责修补这两个严格验证入口和测试。这一失败必须保留在对应真实局记录中；本目录的 Python/TS 通过不代表该失败未发生。
- 正式局 `live-20261128-three` 的第一份 KP 原生收据已即时读回：request `01427fdd-8af3-4b1a-acf0-26b87d1b313a`，input 50320、cached input 12416、output 239，耗时 12.903795 秒；房间、席位、分配和 agent 身份完整，`agent_message=1`，已报告工具 started/completed 均为 0。这仅证明该次真实 KP 请求；其后玩家与长局结果在原局记录里继续核对。
- 两个玩家的首份真实原生收据随后读回：request `9c3f433f-5290-421f-b45e-47f931c440f4` 为 input 13210、output 61、6.513584 秒；request `ed238ec1-e06e-4c7f-a424-5e0973d30fc0` 为 input 13303、output 46、6.685511 秒。两席、assignment、agent 和 native thread ID 各自不同，均只报告 1 个 agent_message、0 个工具条目，且与 route 的开始/结束记录按 requestId 对上。[前三份回执快照](initial-native-receipts.json)不含故事正文；后续完整局仍以原局记录为准。

## 接续

若桥进程没有继承 metrics 环境变量，应重启桥。Python sidecar 新进程读取源码即可；已冻结的 native sidecar/package 需要重建，不能把源码验证等同于安装包已更新。实际长局按 requestId 关联 route、收据及房间事件；不要用角色名或原生 thread ID 代替应用层身份。
