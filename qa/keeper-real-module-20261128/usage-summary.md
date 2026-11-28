# 正式实跑的 KP 用量与用时

快照时间：2026-11-28T05:14:26.208236+00:00。仅统计指定真实模组 runs 下的 KP 调用，调查员和独立 smoke 均不计入正式汇总。

| 场次 | 状态/类别 | KP 回执/错误/纠正 | 输入回执小计 | 缓存输入小计 | 未缓存输入小计 | 输出回执小计 | provider p50 / p95 秒 | 对账 |
|---|---|---:|---:|---:|---:|---:|---:|---|
| 31f88e75-727f-4b4c-8527-d9fcc7e82a85 | interrupted / formal_game | 71/0/0 | 6793646 | 643200 | 6150446 | 11906 | 8.429628 / 11.100223 | 终态日志内对齐 |
| 57c92b2c-8893-46d4-b012-a0ef18e314a9 | ended / formal_game | 32/0/0 | 2901117 | 307200 | 2593917 | 7458 | 9.747415 / 13.465286 | 终态日志内对齐 |
| 6912e7c1-4bb4-4b5c-a760-30ffd758f267 | interrupted / formal_game | 72/0/0 | 6996125 | 691200 | 6304925 | 12558 | 8.285809 / 13.358939 | 终态日志内对齐；另有中断调用用量未知 |
| b089940d-b74c-46b5-8ab8-9ff76fc09725 | interrupted / setup_failure | 0/0/0 | 0 | 0 | 0 | 0 | None / None | 终态日志内对齐 |

正式场次已回执小计：175 次 KP 调用，0 次 provider 错误，0 次纠正调用。以下为 KP 消耗下限，不是完整场次总账。
输入 16690888；缓存输入 1641600；输出 31922。
已报告缓存命中 171 次，明确零命中 4 次，缓存未知 0 次。
reasoning 未报告 175 次；实际模型未知 175 次；服务端调度未知 175 次。

重复触发调用不自动判为重试；纠正调用由 correction_present 明示。失败调用已知用量计入，未知费用与内部重连消耗不可推算。输出 token 已含 reasoning 时不能再相加。
用时分位数采用线性插值。provider 用时含登录检查、启动和验证；bridge 用时另含 sidecar 启动。无缓存命中不等于冷启动，未缓存输入 = input - cached input。并发场次的用时不能作独占性能比较。
对账只覆盖 provider.jsonl 中已经落盘的终态请求；runner 尚未记录的正在启动或被强制中止的请求无法由这些文件证明不存在。结束状态、错误和实际结局事件应一起阅读。

- 6912e7c1-4bb4-4b5c-a760-30ffd758f267：中断记录明示至少 1 次在途调用未获用量回执。明确 KP 0 次、明确调查员 0 次、角色未定 1 次；角色未定部分不分配为 KP。原生已回执行与 provider 终态一致，不能消除这项缺口。
- 6912e7c1-4bb4-4b5c-a760-30ffd758f267：known killed in-flight call has no usage receipt; KP receipt sums are lower bounds, and unresolved call roles are not assigned to KP

## 独立 smoke（不计正式汇总）

- qa\keeper-metrics-20261128\native-smoke\keeper-calls.jsonl：1 次，输入 19365，输出 50。
