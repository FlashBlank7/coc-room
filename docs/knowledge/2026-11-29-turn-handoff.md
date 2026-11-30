# 可选的主持交棒与调查员主动等待

启用 `TableAiEngine({ turnTaking: "keeper-handoff" })`。需要先收集同地队友声明时，再加 `sharedDeclarations: true`；不经过旧 spotlight 的席位筛选。现有设置与未启用的桌沿用原行为，目前没有新增公开设置页开关。本地整桌实验入口支持 `COC_ECONOMY_TURN_TAKING=keeper-handoff`，组合声明另设 `COC_ECONOMY_SHARED_DECLARATIONS=1`。这两个选项不改变真实骰的授权、所有者或先后。

KP 请求中的 `context.world.turnHandoffEnabled === true` 才启用提示。每次最多给一个可选 `next`：

```json
{"kind":"seat","tableSeatId":"实际调查员席位ID","quote":"周文，你准备问老人什么？"}
```

`quote` 必须连续照抄本次 KP 已输出的 narration 或 operation.text，明确向该席实际角色或席位名称提问/请求。运行时核对实际席位、文字、称呼，并在提交后绑定真正包含该句的事件。单纯提到某人不算点名。

```json
{"kind":"action","eventId":"请求前已存在的真实调查员事件UUID"}
```

`action` 只接续真实调查员的 `chat.message`、`dice.result` 或 `check.requested`，不替该调查员选择答案。完整正式输出为 `{narration, operations, next?}`；`next` 可省略或为 null。无效提示被忽略，既有裁定仍按原方式执行。V5 紧凑输出须由 binder 还原到上述两个形状，席位与事件短别名还原为实际 ID；不能引用尚未提交的事件。`seat` 引文本身无需预先存在的事件 ID。

调查员只在本席已经获得的一次正常模型调用中，自愿返回 `sleep: {plan, basis:{eventId,quote}}`。依据须来自传入的 `turnHandoff.visibleBasis`，与本席当前 assignment 之后实际可见事件精确匹配。它只记录本人计划与等待事由；不选择别人、也不会自动触发下一轮。新版 `draftTableInvestigatorTurn` 保留这一结构；旧 `draftTableInvestigatorAction` 继续返回文字。普通 NPC 的输出结构保持原样；未启用的调查员 schema 不含 sleep。

只有主动声明等待的席位会被跳过。没有声明的医生仍可检查呼吸，记者仍可找电话；真人待骰本身不会让两席一起沉默。本席真实已授权检定先于等待处理。可见的危险、点名或请求、本人检定结果、地点变化、明确任务变更会唤醒。隐藏事件、跨地点未见事件、旧 assignment 事件不唤醒或消耗公平预算。措辞判断是保守的本地规则，可能多唤醒或漏掉隐晦称呼；不调用分类模型。

公平上限为三个**已调度且有本席可见实质变化的调查员检查点**。一个既有有界回合内多条消息合并为一拍；第三拍恢复正常调用，让本人重估并可重新声明。空的继续、不相关管理事件不计拍，也不自行安排额外 KP 或循环。醒来时传回旧计划与唤醒原因。等待计划、进度、交棒引用保存在原 journal v1 的可选字段中；旧存档缺字段可读取，重开房间保留等待，assignment 更换使旧等待失效。

本次只做免模型验证，没有云调用或费用测量。程序测试不能证明实际节省 token、费用或真人体验。

验证文件：`table-handoff.test.ts`、`table-handoff-runtime.test.ts`、`table-investigator-provider.test.ts`、`test_table_handoff.py`。覆盖：旧 r1/r3 两席有用行动；#140 老人等待计划与只问周文时跳过重复站位且只调用一次 KP；显式点名只唤醒该席；真实本席骰优先；隐藏远处事件；三拍公平；journal 重启和 assignment 失效；输出序列化与旧返回值兼容。另运行既有 `table-ai-engine.test.ts` 与 Python provider 回归。

本轮角色：上级委派的独立实施；未再委派。工具可见的 token、费用、服务端调度证据均未取得，不估算账单。
