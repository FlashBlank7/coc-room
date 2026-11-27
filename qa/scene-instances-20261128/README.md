# 地点实例与场景切换验收（2026-11-28）

验收项目为 `F:/CodeField/coc-room`（真实位置 `F:/code/coc-room`）。脚本、截图和浏览器临时数据使用 F 盘。

## 复跑与配置

先启动本项目独立 QA 双端：KP 19813、玩家 19814、中继 8789。例如使用支持 Node 22+ 的运行时执行 `scripts/dev-web-duo.mjs --kp-port 19813 --player-port 19814 --relay-port 8789 --no-open`。若从 junction 入口运行启动器未进入 main，请使用真实路径 `F:/code/coc-room/scripts/dev-web-duo.mjs`。

设置 `TEMP`、`TMP`、`TMPDIR` 为 `F:/CodexData/tmp` 后运行 `node qa/scene-instances-20261128/acceptance.cjs`。脚本依次打印建房与加入、私密草稿和重复实例、确认进入和有限通知、双端刷新恢复四个阶段；每次使用独立临时浏览器上下文，并在结束时关闭该浏览器。

可选环境变量及本机默认值：

| 变量 | 默认值 |
| --- | --- |
| `COC_SCENE_PLAYWRIGHT_MODULE` | `F:/CodexData/tmp/job-browser/node_modules/playwright` |
| `COC_SCENE_BROWSER_PATH` | `C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe` |
| `COC_SCENE_FIXTURE_PATH` | 同仓库 `qa/table-room-journey-20261127/sample-fixture-state.json` |
| `COC_SCENE_HOST_ORIGIN` | `http://127.0.0.1:19813` |
| `COC_SCENE_PLAYER_ORIGIN` | `http://127.0.0.1:19814` |
| `COC_SCENE_OUTPUT_DIR` | 当前脚本目录 |

fixture 是公开的项目内置样例及示例角色库；覆写路径时仍须提供相同结构的公开 QA 样例，含名为“潮汐馆”的地点。脚本会在内存副本中添加空公开文案测试地点，不修改 fixture 文件。两个网页 Origin 必须不同，运行时会核对实际临时目录位于 F 盘。


## 实际浏览器验证

`acceptance.cjs` 使用真实 Edge/Playwright、两个独立 browser contexts 与两个 Origin（KP `http://127.0.0.1:19813`、玩家 `http://127.0.0.1:19814`），中继为独立的本地 `http://127.0.0.1:8789`。先在 KP 资料库预装项目原创《潮汐馆的第十三声》及示例角色库；fixture 不含房间、邀请、席位凭据和事件。为验证空公开文案，fixture 另加一条带私密名称/说明、没有 playerDescription 的合成地点。所有建房、启用模组、邀请、加入、拖动、草稿编辑/取消、发布、选地点与确认切换均走正常 UI；未使用 session/事件写入替代这些操作。

结果见 `result.json`，截图：

- `01-host-enter-location.png`：KP 确认进入地点。
- `02-player-current-location.png`：玩家当前情境与唯一调查公告。
- `03-player-reloaded-after-window.png`：超过五秒后玩家刷新并通过“继续调查”恢复最新地点实例。
- `04-host-inherited-reference.png`：地点实例继承的检定、线索；直接关联与同场景参考分开，仅 KP。
- `05-host-reloaded-durable-focus.png`：KP 刷新并通过“继续调查”恢复权威当前场景。

通过项：同一个 literal location template 拖入两次创建不同 locationId，保留相同不透明父引用；未确认草稿不向玩家发送；没有公开文案时名称与描述均留空，不使用私密说明作回退；选点后必须 KP 明确确认；一个 scene.focused 同时切换当前场景和生成“地点A调查”聊天记录；玩家没有进入控制；六秒后没有重复公告；切换同源的第二个实例后，玩家与 KP 刷新均恢复第二个实例。正常场景栏之外另有始终可见的当前场景提示。

保留的 `failure*` 与 `drag-log.json` 是验收脚本预演证据：初次拖动坐标落到了固定聊天输入栏；后续恢复脚本在应用完成启动前立即判断按钮存在，错过“继续调查”。脚本已改为可见画布内的真实鼠标拖动及等待正常恢复按钮。曾有一次远程浏览器页面附着失效；最终使用独立 browser instance，不将以上自动化故障当作产品验收通过或产品缺陷。

## 有限通知与持久化

所有支持的画布共用 `scene.focused` 与 `activeSceneEntityId`。正常提交先持久化和立即广播；随后仅一次 +2.5 秒的相同事件 ID 重发，五秒截止，浏览器休眠后若已过期不重发；新场景及 stop 会取消旧定时器。不会创建第二条 chat 或 focus 命令。重连仍按权威日志恢复，五秒不是删除状态/历史的期限。

自动验证：`SceneChangeDeliveryWindow.test.ts` 覆盖一次重发、五秒后无轮询、新场景取消旧通知、停止和睡眠超期；协议测试覆盖共享地点 focus 回放、玩家拒绝、非公开 audience 拒绝、同实例二次命令去重以及同模板兄弟实例可独立进入。聊天引用还在 host preflight/commit 校验既有公开事件和种类，未知/私密/种类伪造不能进入日志。

已执行的针对性结果：桌面 12 项（CanvasSceneEntry、TableActivities、SceneChangeDeliveryWindow）；协议 63 项（table-activities、room-v2、event-log-v2）；desktop TypeScript check 通过。上述数量只覆盖列出的针对性检查；实际 UI 证据单独记录。

## 范围与未知

证明范围为同一台 Windows 上两个独立网页与本地中继，不包含公网或跨机器运行。继承关系在 KP 本机按父模组、修订与关系索引解析；检定成功后会给出的秘密、线索草稿、原文依据不会因创建地点或切换场景自动传给玩家。
