# KP 原生用量测量入口

测试进程按房间或实验单独设置 `COC_ROOM_KEEPER_METRICS_DIR` 为 F 盘绝对目录。启动现有独立 Python sidecar：`python -m coc_module_parser`，多请求使用 `--loop`。请求仍是原有 `generate_keeper_turn` action，不增加任何房间协议字段。目录通过进程环境授权，不接受模型或房间输入指定文件目的地。

每次有效的 KP 请求在 `<目录>/keeper-calls.jsonl` 追加一行。`request_id` 是 sidecar 请求 ID，`call_id` 是每次调用独立生成的 UUID；`trigger_id`、`trigger_kind` 和 `correction_present` 用于关联现场触发与纠正重试。调用失败仍写一行，保留已观察到的用量和安全错误码；未知用量为 `null`。使用不同目录隔离并行房间。没有配置环境变量时沿用原行为。

Codex 保持原来的无工具、临时会话与结构化输出限制，额外开启 `exec --json`，只从进程 stdout 的 `turn.completed.usage` 取 input、cached input、output 和可选 reasoning token。原始 stdout、提示词、回答和错误消息不写进测量文件。`native_error_events` 只计数观察到的 `error` / `turn.failed` 事件；多个 `turn.completed` 的各项用量求和，有任何缺失的项则为 `null`。没有原生用量的失败或内部重连成本无法推算。`elapsed_seconds` 包括本次 provider 流程、登录状态检查、进程与验证时间，不包含玩家思考或投骰等待；属于本机并发环境观测，不代表独占推理速度。

DeepSeek `/responses` 路径读取返回 JSON 的 `usage` 及其明示的 `model`。本次仅用 fixture 验证 DeepSeek，没有真实 DeepSeek 调用。Codex 的实际模型与服务端调度没有在该原生事件中出现，因此 `actual_model`、`service_tier` 为 `null`，不能用请求配置代替回执。计数不等同费用。

## 2026-11-28 本机实测

通过独立 Python stdio sidecar 发起最小开场请求，真实调用本机 Codex 原生程序，保持现有禁用工具选项。请求成功返回 `result`，stderr 为空。[安全测量记录](native-smoke/keeper-calls.jsonl)：input 19365、cached input 9600、output 50、reasoning 未报告、整次 provider 流程 5.224618 秒。仅证明单次原生测量链路可用，完整房间流程另由现场验收证明。

针对性的测量、原 provider 和 CLI 测试合计 32 项通过，覆盖原生 JSONL fixture、缺失及非法用量、多个完成事件的聚合、超时的部分 stdout、失败与纠正调用、DeepSeek fixture、请求 ID 关联、没有显式开启时的兼容性及敏感内容不落入测量记录。
