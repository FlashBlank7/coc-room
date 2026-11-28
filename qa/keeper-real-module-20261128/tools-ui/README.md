# 调查员的自由骰与手动 SAN：实际网页验收

2026-11-28，在 `http://127.0.0.1:19803` 使用全新 F 盘 Edge profile 创建本机桌，选择调查员身份。未使用用户的浏览器资料；模型路由与房间中继创建请求已阻断。独立复跑记录 `modelRequests=0`。只使用页面按钮写入测试房间；IndexedDB 仅用于读取和核对真实事件。

**自由 1d4 可用。** 点击右上工具图标 →「我的工具」→「自由掷骰」→ 骰式填 `1d4` →「掷骰并记录」。本次首次实际结果为 **3**，现场聊天同步出现 3。[输入前截图](01-investigator-free-d4-before.png) · [现场结果截图](02-investigator-d4-result.png) · [只读事件证据](result.json)。真实 `dice.result` 中 expression=1d4、rolls=[3]、total=3，没有伪造骰点。

**调查员可以手动更新自己的当前 SAN。** 从「我的工具」中自己的角色卡点「打开角色卡」→「游戏中的数值」→「当前理智 SAN」→「更新当前房间角色卡」。本次从 **50 改为 47**，保存后自动回到现场，再开「我的工具」显示 SAN 47，实际 `character.updated` 事件也是 47。[修改输入截图](04-edit-own-san.png) · [房间结果截图](05-room-san-updated.png)。只点「保存到我的角色库」不会替代房间更新按钮。

权限范围：本机创建者担任调查员，事件中 `role=host`、`gameRole=investigator`。这次没有验证非创建者调查员、跨机同步或公网部署，不将它们记为通过。

[可复跑脚本](browser.cjs) 又在另一全新 profile 中完整跑通：真实 d4 结果 **2**，SAN 同样 50→47，未请求模型。[复跑结果](replay-2026-11-28T04-29-32-857Z/result.json) · [复跑房间 SAN 截图](replay-2026-11-28T04-29-32-857Z/05-room-san-updated.png)。脚本调试中曾因骰子动画与现场出现相同文字导致定位器重复，收紧到「现场聊天记录」后复跑通过；该失败不是掷骰产品失败。浏览器均已关闭；profile 为本次在 F 盘新生成的隔离测试资料，已用本目录 `.gitignore` 排除。自动审批以 policy 拒绝 profile 的递归清理命令，因此保留，没有尝试改删用户资料。

运行脚本前将 TEMP/TMP/TMPDIR 设为 `F:/CodexData/tmp`，使用本机 Node：

```powershell
F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe qa/keeper-real-module-20261128/tools-ui/browser.cjs
```
