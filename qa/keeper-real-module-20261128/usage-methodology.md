# 实跑 KP 计量口径

在本目录运行：

```powershell
$env:TEMP = 'F:/CodexData/tmp'
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
../../services/module-parser/.venv-windows-f/Scripts/python.exe summarize_usage.py --smoke ../keeper-metrics-20261128/native-smoke
```

`usage-summary.json` 是逐场、总体和逐调用的可核对数据，`usage-summary.md` 是阅读摘要。脚本可在运行中刷新；必须看每场 `status` 及生成时间。进行中的快照不是最终账单，也不能证明结局已经达到。

- 正式场次只读 `runs/<runId>`。`run.json` 给出状态；没有任何 provider 或 KP 记录、动作数为零且尚未分配角色卡就中断的场次列为 `setup_failure`，不充作一次成功开团。角色卡已分配、但双边都无测量的中断保留 `interrupted_without_measurements`，不能断言模型没有调用。正式聚合保留中断后已发生的 KP 消耗。
- KP 用量只读 `keeper-calls.jsonl` 中 `scope=keeper_turn` 的记录。`provider.jsonl` 只用 `route=keeper-turn` 对账，`npc-reply` 的调查员调用排除。脚本不打开 `investigator-inputs.jsonl`。
- 按 `request_id` 与 provider 的 `id` 对齐，包括重复 ID 的数量。缺失、未匹配、未知 ID、状态冲突、重复 call ID、损坏行分别报告。读取 `interruption-note*.json` 的未回执声明，不能因为终态行互相一致就写零漏测。未标明的中断调用角色保持未知，不将其全部归给 KP。新启动 runner 在 spawn 前落盘 `provider-starts.jsonl`，只含 route/id/at；旧场次没有这份启动日志，不能补造完整覆盖。
- 每个 `calls[]` 的 `call_id` 对应测量记录，`request_id` 对应 provider 返回；`trigger_event_sequence/type` 将 UUID 触发 ID 接回实际房间事件。开场等非事件触发可以没有对应事件序号，不推造关联。
- token 同时给出 `known_sum`、`known_calls`、`unknown_calls`。只有已记录的每次都有值时才填该回执集合的严格 `total`，它不代表全部实际调用均有回执；全部未知时已知和也是 null。对外统一称“已回执小计／消耗下限”。有原生用量的失败调用照常计入。输入含缓存部分，未缓存输入按逐次 `input - cached` 计算；异常的缓存大于输入另标记。
- `correction_calls` 是明确存在 `correction` 的修复请求；`repeated_trigger_calls` 仅表示同一触发重复调用，两者不混为重试。原生 error 事件数单列，不根据错误次数推造额外 token 或费用。
- provider 时长是 Python 中围绕本次 KP provider 流程的墙钟时长，包含登录状态检查、进程启动和结果验证。provider 日志的 bridge 时间另含 sidecar 启动。分位数用线性插值，保留样本数、和、最小和最大值。正在并发的其他工作会影响它们，不能当成独占推理速度。
- 缓存命中、明确零命中和未知分别统计。零命中不证明是冷启动；分位时间也不由 token 比率推算。
- 原生事件没有明示的 reasoning、实际模型与服务端调度为 null。请求模型保留为 `requested_model`。没有价格或账单回执，不估计费用。输出 token 若已含 reasoning，不能再相加。
- `--smoke` 只进入独立的 `smoke[]`，不参加正式场次聚合。本次真实 native smoke 在相邻 [测量入口记录](../keeper-metrics-20261128/README.md) 中。

检查点重演分支以 `checkpoint_replay_branch` 单列；可用 `--runs corrected-run --output corrected-run` 生成分支自己的增量汇总。公共前缀只复制真实事件，不复制原用量文件；复用的模型回答经正式引擎重新校验提交，但不再记一次模型用量。它不是独立全本样本。

脚本的八项针对性测试覆盖缺失值汇总、分位数、KP 范围、失败与纠正计数、provider 漏测对账、初始化失败、终态冲突、运行中元数据不完整、未回执中断和新启动日志。运行 `python -m unittest test_summarize_usage`。
