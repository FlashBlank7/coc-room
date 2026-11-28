# 一号房在指定检查点后的改后实玩分支

本分支 UUID：`7ec2a8df-d6f7-43a2-aa3f-ccdb02a83bd6`。它是选定检查点重演后的续玩，**不是从头独立抽取的一次全本样本**。

**已结束。** 最后一次 live runner 通过，正式引擎提交真实 `story.ending` 第278号，标题「艾特威爾斯大道的尾聲」，锚定此前第215号已经发生的撤离与怪物出走事实。林默及房客撤到安全地点，加德纳去向未知；没有声称将其击杀。[结局与计量核对](ending-evidence.json) · [完整公开桌上记录](table.md)。

收束前，默认调查员已完成35个自然新增动作（32次模型发言、3次已批准检定的实际掷骰），包括自行选择去书店问访；该次问访的具体问题已得到回答，1..276仍无 ending。测试员随后以普通调查员席提交一次显式场外收桌意愿：「（场外）我想把今晚这次冒险收在这里；请按我们已经做到的事说说后来怎样。」成为第277号实际聊天。没有给隐藏事实、结局种类、奖励或 ID；manual-actions 的 `operatorIntervention=true`、`outOfCharacter=true` 与同一显式 commandId `dc46048c-5662-4460-9d7d-e9552909dba8` 可逐条核对。第278号结局由下一次真实 KP 调用产生。因此这条分支不证明无人表达收桌意愿时会自行结束。

增量 KP 共 **41份原生回执**：input **4,462,301**，其中 cached input **393,600**、未缓存 input **4,068,701**；output **9,596**，reasoning 未报告。provider 流程 p50 **9.684秒**、p95 **15.773秒**，41次时长和 **440.807秒**；这不是整局墙钟时长，也不是独占推理速度。41条 KP 原生回执与41条 KP provider 终态按请求 ID 对齐，没有已识别的未回执 KP 调用。两次停止留下的 **调查员** 请求无回执，用量未知并排除于 KP 数字；全程费用仍未知。

从原场次 `31f88e75-727f-4b4c-8527-d9fcc7e82a85` 逐字节恢复真实事件 1..130，最后一条是林默说要带着抄稿去报社。保留同一逻辑房间 ID、模组修订、角色与已发生骰点，在独立 MemoryRepository 中运行。恢复证明和前缀 SHA 见 [branch-provenance.json](branch-provenance.json)。

前缀中的旧版既成事件（包括已经到场的警察）不回写。这条分支不能证明 130 以前的援警时机等旧问题已经在全程修复；它验证指定离场检查点后的继续实玩。

平台技能冻结为 SHA-256 `7605ab24ee8081c70de63520e215cb70af1000a19b9de79b59c620101778bc34`。复用指定同场重问中已经生成、通过类型验证的第三版 `after` 回答，交给正式 TableAiEngine 再做 runtime 操作校验并提交，成为本分支 131..134 的真实事件。包括“尚未下楼，尸体复苏”事实。没有为这次复用再请求模型或重复计量。[复用来源](../../replays/leaving-with-evidence/0e10200a-ed9c-49e1-ac38-fbdee223980b/result.json) · [正式提交证明](reused-provider-commit.jsonl)。

使用冻结目录的实际 Python 模块导入后，`keeper_guides()` 载入四份资料，末份平台技能的文本 SHA 确认仍为指定值；[导入路径与文件清单](actual-guide-load.json)保留核对依据。

之后继续用正式 provider、请求模型 gpt-6.2-sol 和原默认调查员；调查员从自己实际公开投影构造上下文。所有新 KP token 仅计入本目录 `keeper-calls.jsonl`，不复制公共前缀的原用量。分支增量汇总见上级 [usage-summary.md](../usage-summary.md)。实际模型和服务端调度若原生未明示仍为 null。

人工操作只响应公开 KP 的明确骰式或改卡请求，记录在 `manual-commands.jsonl` / `manual-actions.jsonl`，调用真实 RoomSessionV2 工具；这不是鼠标 UI 操作，也没有预设骰点。60→59 的先前 SAN 登记、复苏 SAN 失败追加真实1d6=1、SAN59→58、异象 SAN 成功后58→57均保留事件。NPC 对抗的 D100 使用房主兼调查员席的通用自由骰，实际 sender=host/gameRole=investigator，没有伪装 KP；真实骰78被KP在161号明确接受并用来裁定对抗。[接受记录](operator-acceptance.jsonl)。

运行中为补齐 QA 的公开 fact/checkOutcome 扣卡入口，以及载入已授权的测试员场外发言入口，曾停止本分支自己的 runner 后原样恢复全部已提交事件；没有改掉或重掷骰子。两次停止分别截断调查员 npc-reply 请求 `87acee00-ecfa-492f-8903-0eb99da1b95a` 与 `ef6b92d4-4238-48e1-a268-228e2ed7ca65`，均未收到用量回执，未知消耗明确属于调查员，不归给 KP。[扣卡入口中断记录](interruption-note-check-outcome.json) · [场外意愿入口中断记录](interruption-note-wrapup.json)。初始化时一次 start/event 触发不一致在模型调用前停止，后用 watermark=129 让正式引擎扫描第130号真实玩家事件。

[run.json](run.json) 已记录 `status=ended`、`lastSequence=278`。调查员逐次可见性重建由主任务独立负责，本记录不代替该项验收。
