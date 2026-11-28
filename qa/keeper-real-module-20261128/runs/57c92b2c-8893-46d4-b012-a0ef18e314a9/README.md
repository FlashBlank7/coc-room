# D：最终平台指引从空房到实际结局

对照模组第 17 页，警方介入后怪物逃走属于可获奖励的结局，幸存调查员应获 1D6 理智。本场结束时理智仍是 54，缺少奖励骰与写卡。多人完整战斗轮也未得到验证。[逐节点终评](../../route-d.md) · [从开场到尾声的可读回放](./table.md)

**本场在26次动作后发布真实结局《巷尾之外》。** 120条权威房间事件，结局位于seq120，其causeEventId引用此前已提交的seq119事实：居民已经获救并会合、调查员向警探告知逃逸方向。尸体逃离，没有把这条路线写成击杀、抓捕或谜底已全部查明。[终态](./run.json) · [完整统计](./summary.json) · [实际事件](./events.jsonl)

本场从空房和第1回合独立开始，使用同一个《死去的房客》完整模组包和真实随机骰，未继承A/B/C事件、未重放选中的模型答案、未使用指定骰点。预先上限70次动作，实际未到上限。参与者为独立AI调查员与AI KP，通过真实RoomSessionV2、TableAiEngine、Python provider推进；没有进行本轮浏览器、远程传输或真人体验验收。

## 开局前登记

UUID为 `57c92b2c-8893-46d4-b012-a0ef18e314a9`，roomId为 `5020a739-5d6f-4332-a7b2-57dfaec5302c`。仅启用 `COC_KEEPER_ONE_SHOT_PLAYER=1`，与ACTIVE、修订回放、intent和resume开关互斥。三条通用性格在首个模型调用前登记，且已逐次核对与实际npc_card.traits / motivations完全一致：依据公开信息主动调查和应对危险；独立选择靠近、取用、退避或求助；目的达成后自然表达是否收束。没有房号、目标地点、隐藏物件、幕后知识或触发路线。

四份实际指引SHA均保存于run.json。平台指引为最终打包版本 `7605ab24ee8081c70de63520e215cb70af1000a19b9de79b59c620101778bc34`。实际运行源路径是 `.tmp/keeper-one-shot-20261128/src`；22文件在结束后仍与开局冻结清单逐份一致，并另存同内容副本于本场目录。[冻结清单](./frozen-provider-source.json)

全部21次调查员发言前输入，均与当时本席实际可见的事件投影逐条回放核对通过。53次provider启动记录都对应正常result终态；32次KP原生回执均为ok，没有丢失的在途调用。[调查员实际输入](./investigator-inputs.jsonl) · [可见性回放](./visibility-audit.json) · [启动记录](./provider-starts.jsonl)

## 本场实际经过

调查员同意陪管理人开门，查看手稿，安排报警并保护孩子。守门等待时，KP推进半小时，使尸体复苏。调查员自行选择退下楼梯、求接应、组织撤离并通知警方。对抗曲调失败后，经历两回合晕眩和相应SAN检定，随后继续保护住客。警方到场、住客撤至街上，尸体从窗户逃入侧巷。

本场完成了失梦之歌的真实双边POW对抗：调查员21/60为困难，来源方自由D100为45，同为困难且原值更高，KP据此判来源方胜；真实1D3持续2回合，回合结束后SAN失败，再以真实1D3决定损失1。这条机制经原文对应页核对支持，未把幻象误作客观地板变化。[机制核对](./source-audit-song.json)

这是撤退、接应和疏散结局。NPC枪声与逃逸由KP在场外叙述；本场没有验证完整近战、火器命中/伤害或NPC生命值记账。不能用本场代替其他战斗分支的验证，也不能据一场声称稳定通过率。

## 八项人工响应

人工全部依据已公开KP请求，并绑定requestEventId、预期当前sequence与一次性commandId；角色值另有before守卫。未指定骰点、代写玩家选择或用秘密引路。[逐项操作及实际新增事件](./manual-actions.jsonl)

| 公开请求所在事件 | 实际响应 |
|---|---|
| seq20 checkOutcome | SAN60→59，真实character.updated |
| seq50 checkOutcome | 真实1D6=4 |
| seq53 story.incident | SAN59→55，真实character.updated |
| seq64 checkOutcome | 对方真实D100=45 |
| seq66聊天 | 晕眩真实1D3=2回合 |
| seq81 checkOutcome | 晕眩结束后的SAN损失真实1D3=1 |
| seq84 story.incident | SAN55→54，真实character.updated |
| seq117聊天明确提示继续，已有seq119事实 | 调用普通主持按钮同一处理器TableAiEngine.continue；KP在下一真实回合发布seq120结局 |

其中NPC方D100通过当前普通调查员席的真实自由骰接口补记录，未实际切成KP席。全部人工操作通过底层房间/主持接口，未点击界面，日志actualUiClicked为false；没有把API调用写成界面实测。

“继续”本身没有直接创建结局或伪造事实。它触发了一次实际native `continue`回合，AI KP返回ending操作，房间验证并提交；causeEventId为 `8f4d8ff0-e53a-4515-94ad-0703d39f4d2b`，结局eventId为 `d485b77a-0444-4a42-8238-7a040e2fc15f`。最终角色卡HP10、SAN54。

## 已取得用量

32次已完成KP原生回执：输入 **2,901,117**，其中缓存 **307,200**，输出 **7,458 tokens**。21次调查员调用token未采集；实际服务模型、reasoning tokens、service tier与账单费用未知。配置请求模型为gpt-6.2-sol，不把该配置当作服务端模型回执。[KP原生记录](./keeper-calls.jsonl)

UTC04:55:47.861—05:14:01.871，墙钟 **18分14.010秒**，包含人工响应等待。已完成KP provider处理时间累加331.533秒，桥进程累加451.838秒。此处不同口径和人工停顿不作性能排名；A/B/C/D的条件与分支范围分别报告。

运行边界：本次使用MemoryRepository与进程内房间权威，传输适配器没有建立网络连接。命令校验、事件归约和安全随机骰是真实实现；不能据此宣称双网页/WebRTC、SQLite持久化或安装包里的完整界面流程已通过。
