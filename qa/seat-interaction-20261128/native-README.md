# Windows release EXE 实机补验

2026-11-28 01:56–02:04 UTC，在真实 Windows Tauri / WebView2 中运行，不是浏览器网页或组件测试。使用现有 `scripts/prepare-native-smoke-profile.ps1` 的 interactive 隔离流程，原生启动层再次验证目录和 QA identity；数据实际位于本目录忽略的 `native-runtime` 下，物理路径均在 F 盘。未运行安装器、修改注册表或修改正常产品资料目录。

第一份内嵌新画廊的 EXE，SHA-256 `145476833F58E6321684DD839139F5FCC91054F27619CA4FBA43CCEFF30D9EEE`，通过正常产品界面创建本机中继房间，点击自己的命名图像席位，选择调查员，通过 Escape 关闭并恢复焦点，再分别从真实文件输入上传受控头像和封面。图片实际显示成功；`native-own-seat.png` / `native-seat-gallery.png` 已目视核对。结果见 `native-results.json`。

最终构建完成后的 EXE，SHA-256 `6E62C93EC601FCFCD283BBDB8F5080552E222CB0682C4C6FFA47CA87160894D7`，复制到 QA 目录后，以同一隔离资料和新进程 generation 2 打开，通过「继续调查」恢复同一房间。调查员身份、128×128 头像、640×240 封面均成功解码显示；再次 reload / 重连后相同资源 URL 与尺寸保持。`native-final-seat-gallery.png` / `native-final-seat-restored.png` 已目视核对，结果见 `native-restart-results.json`。其中 `priorRunChecks` 明确归属前一份二进制，未把之前的创建及上传动作算成最终二进制重新执行。

普通窗口关闭**没有验收通过**：`CloseMainWindow` 请求后原生进程在十秒内未退出；正常 Tauri window close API 被现有 ACL 拒绝。未修改权限，也未扩大恢复流程。随后仅按完整进程收据核对 PID、EXE、命令行和创建时间，终止所属进程树，再启动最终 EXE。因此本项证明的是进程边界后的恢复，不能称为普通关闭后重开。最终测试进程也已按同样收据停止。

原生图片来自 `asset.localhost`，浏览器安全策略禁止把这类跨源图片读回 Canvas 像素；本次没有绕过该限制。原生依据为实际图片 decode、自然尺寸、稳定来源 URL 和真实截图；本目录原有网页验收另有受控像素比对，两项证据分开。

`native-isolation-results.json` 确认正常产品数据库、WAL、SHM 的前后文件摘要完全一致。QA profile、数据库、运行 EXE、进程收据、环境与日志已由本目录 `.gitignore` 排除，不进入交付。没有进行真实 AI 调用、跨设备连接、公网或安装器验收。

## AI 席位来源补查与一次新房间复现

最终恢复画面包含 AI KP，但隔离数据库中的历史已确认它来自恢复前的两项明确操作：01:58:03.982 UTC 的第 6 条事件 `table.seat.updated` 创建空位，01:58:12.879 UTC 的第 7 条事件 `table.seat.ai.assigned` 分配 AI KP。两项均晚于头像/封面更新，早于最终 EXE 重启；重启是在恢复已有座位。验收脚本没有执行这两个操作，具体操作者未知，不推定来自用户、其他代理或产品自动逻辑。只读历史查询、逐阶段重放和事件创建入口依据见 `native-ai-event-trace.json`。

为核对本次疑点，只追加一次正常 UI 的新房间复现：最终 EXE generation 3，在同一隔离 profile 创建唯一新房间「Native 无手动AI复现 1128-b」。全程未点击添加座位或分配 AI；新入座未分工、选择调查员后、短暂等待后、上传头像后、刷新并继续该房间后、再次短暂等待后，六次实际观察都只有自己的一个真人座位。未复现未经分配出现 AI。见 `native-ai-reproduce-results.json` / `native-ai-reproduce.png`。本结论限于这一次明确步骤，不推广成所有房间状态的保证。generation 3 的所属进程树也已停止，正常产品 DB/WAL/SHM 摘要仍完全一致。

该新房间的只读事件历史只有 `table.opened`、`table.member.joined`、`table.member.updated`、`table.seat.image.updated`，没有创建空位或分配 AI 事件；与六次界面观察一致。
