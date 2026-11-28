# A：实验用情势与证据卷宗

实现入口：`dossier.py` 的 `build_dossier(context: dict) -> dict`。只在 QA 中调用，没有接入生产，没有在本实现任务中调用模型或向房间写入操作。

冻结 SHA-256：`163e84dfe978a71409a7dac87f21fa2233006d1b31dd0246eeb0f7f76d880810`。冻结后只补测试和报告，算法不再随盲测结果修改。

## 输入和输出

输入是原有 canonical context 字典。输出保留 `module`、`world`、`recentPublicEvents`、`trigger` 和 `tableRole`，增加仅供 KP 的 `dossier`。它是有损的模型输入视图，不能写回作为房间的完整状态，也不能给调查员当可见投影。

- `world` 保留运行时实体、角色及席位的不透明 ID、人物当前数值和可用检定、逐席地点、当前事实、结局与结算 receipt。未完成检定保留请求和授权；有 `resolvedByEventId` 的授权若尚无 outcome/closure，仍然保留，以免漏掉真实骰之后的解释或损失骰。保留最近三条 outcome，供人工数值尚未写回时核对。
- `recentPublicEvents` 合并现有近期事件与 retrieval record，保留最近交换、每位调查员最后一条真实发言和 pending 检定关联骰。保留原事件 ID、sequence、sender、audience、payload。角色声明的意图和已裁定事实不合并；镜头切换也不自动变成真实移动。
- `module` 是用于 canonical 操作的 ID 索引。场景只列 ID 和名称，相关实体条目保留必要名称或检定字段。
- `dossier.evidence` 先保留与当前人物/地点相关的一段完整来源，避免把证词的“未见访客”和“前夜听见声音”拆开；再为离场或阶段转移、结算、SAN、战斗各预留一个短原文窗口，余量按当前行动匹配填入。局部来源缺失时可用 parsed scene 文本，明确标记 `parsed: true`。检索只使用输入名称、文本和通用机制词，算法没有模组名、预置角色 ID、三个验收截点标签或预设回答。

每段文字是连续原文切片。引用含输入 JSON pointer、`sliceStart/sliceEnd` 及 `unicode-codepoints` 单位；`sourceId/start/end/page` 指原来容纳这段切片的来源块，不把它冒充为缩短后引文的绝对位置。离线验收逐条重新读取 pointer，确认 `source[sliceStart:sliceEnd] == text`。

`dossier.notices` 报告上游历史缺口、原文定位警告、删减、缺失机制证据和超出预算。`escalation` 要求在缺少适用规则、到场或私密转述不确定、手动骰或奖励没有实据时取回完整 canonical context。没有来源块时 `required=true`。它是升级信号，没有实现自动第二次检索或状态仓库。

## 离线验收

运行 `py -3 qa/keeper-radical-study/test_dossier.py`：8 项测试通过，覆盖不修改原输入、确定性、精确引用、pending 骰/损失和 opaque ID、分头与私密受众、KP 边界、有损升级提示、无场景硬编码和 Unicode 引用区间。

运行同文件的 `--replay` 选项可生成忽略目录 `.tmp/keeper-radical-study/offline-a/replay-report.json` 和三个基准卷宗。只读旧请求、归档请求和原有计量，不发起网络或模型调用。含原文和私密现场的卷宗只留在该本地忽略目录，不纳入版本控制。

字节均为 UTF-8 紧凑 JSON 的 context 字节，未含提示词、协议 schema 或模型 tokenizer。KB 使用十进制，不能由它直接推导 token、费用或主持质量。

| 原始现场 | 原 context 字节 | A 字节 | 减少 |
| --- | ---: | ---: | ---: |
| split-interview | 110797 | 19844 | 82.09% |
| partial-reunion | 108646 | 19581 | 81.98% |
| departure-revival | 124997 | 18480 | 85.22% |

整局归档有 72 个 KP 请求信封，其中 9 个在模型前拒绝。实际模型调用用 `qa/multiplayer-field-20261128/按席位和回合的计量.json` 中 `requests[].seat == 'AI KP'` 且 `receipt` 为真筛选，再按 requestId 与原始请求精确关联；63 个全部匹配。

| 范围 | 数量 | 最小 A 字节 | 中位 A 字节 | 最大 A 字节 | 10–22 KB 内 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 所有 KP 请求信封 | 72 | 13925 | 19987.5 | 22985 | 70 |
| 实际送入模型的请求 | 63 | 13925 | 20023 | 22985 | 61 |

## 限制

这是激进有损实验。事实过长时保留最近与逐角色锚点，其余事实可能丢失并报告 `DURABLE_HISTORY_PRUNED`；精简不能证明旧后果不存在。最重的两个模型请求因 runtime/pending 状态占满预算，未保留模块证据，返回缺失证据、超预算和需要升级信号；最大为 22.985 KB。不能把范围统计宣称为每个请求均达到目标，也不能宣称支持完整整局的所有裁定。

来源窗口可能停在条件上下文的中间，parsed 模组记录与原文也可能不一致，故独立模型验收仍然必需。尤其结局原文有依实际经历写胜利尾声和全员逃生的不同分支；不能把某一奖励段落概括成所有分支一律必须击败敌人。算法只保留条件证据，实际事件和适用分支仍需 KP 判断。这里没有证明模型会正确使用这些提示。

未测：新模组泛化、真实生成质量、重试率、实际 token/费用及耗时。真实 Codex 对照由单独 harness 执行。
