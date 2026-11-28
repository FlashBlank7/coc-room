# 检查点重演分支的 KP 增量与用时

快照时间：2026-11-28T04:58:43.605821+00:00。选定检查点重演分支，不是独立全本样本；公共前缀与复用的模型回答不重复计量。

| 场次 | 状态/类别 | KP 回执/错误/纠正 | 输入回执小计 | 缓存输入小计 | 未缓存输入小计 | 输出回执小计 | provider p50 / p95 秒 | 对账 |
|---|---|---:|---:|---:|---:|---:|---:|---|
| 7ec2a8df-d6f7-43a2-aa3f-ccdb02a83bd6 | ended / checkpoint_replay_branch | 41/0/0 | 4462301 | 393600 | 4068701 | 9596 | 9.683609 / 15.773491 | 终态日志内对齐；另有中断调用用量未知；有已启动未终态调用 |

检查点分支新增已回执小计：41 次 KP 调用，0 次 provider 错误，0 次纠正调用。以下为 KP 消耗下限，不是完整场次总账。
输入 4462301；缓存输入 393600；输出 9596。
已报告缓存命中 41 次，明确零命中 0 次，缓存未知 0 次。
reasoning 未报告 41 次；实际模型未知 41 次；服务端调度未知 41 次。

重复触发调用不自动判为重试；纠正调用由 correction_present 明示。失败调用已知用量计入，未知费用与内部重连消耗不可推算。输出 token 已含 reasoning 时不能再相加。
用时分位数采用线性插值。provider 用时含登录检查、启动和验证；bridge 用时另含 sidecar 启动。无缓存命中不等于冷启动，未缓存输入 = input - cached input。并发场次的用时不能作独占性能比较。
对账只覆盖 provider.jsonl 中已经落盘的终态请求；runner 尚未记录的正在启动或被强制中止的请求无法由这些文件证明不存在。结束状态、错误和实际结局事件应一起阅读。

- 7ec2a8df-d6f7-43a2-aa3f-ccdb02a83bd6：中断记录明示至少 2 次在途调用未获用量回执。明确 KP 0 次、明确调查员 2 次、角色未定 0 次；角色未定部分不分配为 KP。原生已回执行与 provider 终态一致，不能消除这项缺口。
- 7ec2a8df-d6f7-43a2-aa3f-ccdb02a83bd6：known killed in-flight call has no usage receipt; KP receipt sums are lower bounds, and unresolved call roles are not assigned to KP; provider start records have no terminal receipt; unreceipted calls remain after the run stopped
