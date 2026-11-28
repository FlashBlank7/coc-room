# 二号盲玩人工操作与续局说明

本场 UUID 为 `6912e7c1-4bb4-4b5c-a760-30ffd758f267`，房间为 `b0fe8c39-ed79-4b74-a065-4b1698b5ebc6`。调查员只读取自己的公开投影。三个通用性格指导词保存在 run.json，并逐次原样载入 investigator-inputs.jsonl 的 npc_card.traits / motivations，不含模组知识或路线。

原循环在 SAN 失败后没有执行追加 1D4 的能力。第一次公开请求为 seq28，随后 seq31/34 仍在等待。停止独立二号进程树，保留原日志 *.before-resume；从完整35个事件恢复同一房间及AI席，逐项核对前缀相等后续接。未重开团、未删去已经实际提交的玩家行动。被停止的在途模型调用若没有原生最终回执，其用量未知，不能当作零。

续局 Python 模块与初始技能已复制到 frozen-provider-source，22个文件的 SHA 保存在 frozen-provider-source.json。后续当前源码的技能修订不会进入本场。

人工动作只能通过 manual-commands.jsonl 进入，必须关联实际公开 KP 发言的 requestEventId 和当前 expectedSequence。一次性UUID是实际房间commandId；记录查重，角色值另有 before 守卫防止双扣。操作落入真实 RoomSessionV2 接口，实际事件和角色卡随后回读。manual-actions.jsonl 保留每次请求、接口、提交前阶段和新增事件。manual-state.json 在明确追加骰或人工扣卡请求时进入 waiting，此时不再调用玩家模型。

已完成：公开请求seq34→真实 rollDiceConfirmed 产生seq36，1D4自然骰点2；KP在seq37公开确认SAN60→58；人工 character.updated 在seq38登记SAN58。没有指定随机结果，没有改变其他角色值，没有代写玩家下一步。

界面名称核查：先前仅查看KP浮动骰子便推断调查员无自由骰入口，这个结论不完整。RoomViewV2.tsx:2270 的“我的工具 → 自由掷骰 → 骰式 → 掷骰并记录”只受 !readOnly 约束，普通玩家可见；KP专属浮动骰是另一个控件。本场是通过普通调查员席的真实底层接口响应，不是实际点击任何界面。主线将独立复验界面。本场仍使用初始技能，因此保留其“浮动骰子”措辞问题，未静默更换技能。
