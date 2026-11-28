# 普通多人房间 AI 座位运行验证

2026-11-28，在当前工作树使用既有《死去的房客》包，模组 `module:58ee4dab19d1a43d` 修订 1，包 SHA-256 为 `2ffb66dde5a202cb15df81eb6f0b0af98fb277ae2c642db5477d393f891aa67b`。未重新解析模组，未复制原包进报告。

普通 `RoomSessionV2` 房间包含一名真人调查员、一个 AI KP、两名 AI 调查员。四次真实 Codex `gpt-6.2-sol` 请求依次为 KP、调查员、调查员、KP；运行约 66 秒。KP 开场使用 1931 年公寓与加德纳的实际设定，两名 AI 调查员分别尝试询问邻居及向管理员追问，KP 根据实际已提交的行动回应。七个有界运行步骤结束后回到 idle，再观察房间没有增加模型请求。[实际请求与事件记录](real-provider.json)

AI KP 接收房间指定的模组修订。AI 调查员只从其席位投影获得已知现场、公开/定向内容和自身当前数值，边界中没有模组对象。AI 发言保留独立席位身份，经普通房间权威提交。本轮真实模型没有请求检定，因此真实模型路线不声称验证了掷骰。

针对性自动测试使用实际房间权威验证：真人 KP 与 AI 调查员共处、秘密资料排除、多个 AI KP 的确定性仲裁、批准后的真实规则掷骰、提交成功但日志未更新时重开不重掷、暂停后晚到结果不发布、重开保留暂停。旧单人引擎与提供者回归仍通过。各项断言见 `apps/desktop/src/ai/table-ai-engine.test.ts`、`table-investigator-provider.test.ts` 和原单人测试。Python 提供者 11 项测试通过。

追加原生验证：使用项目 F 盘 Cargo/Rustup/LLVM/sysroot，在 `x86_64-pc-windows-msvc` debug profile 运行新主持上下文验证器测试，1 项通过、69 项过滤，退出码 0。它覆盖旧单人上下文、多玩家席位标识、拒绝错误模式及外部控制字段。[原生日志](native-validator.log) · [运行环境与结果](native-validator.json)

追加窗口释放回归：共享桌 AI 引擎等待浏览器确认 `navigator.locks.request` 已结束后才允许原房间重新取得锁。模拟浏览器延迟确认的测试通过，共享桌引擎 6 项测试通过。[权限边界检查](permission-review.md)

范围：真实 AI 提供者、本机桥和进程内普通房间权威。未以本报告代替实际网页操作、远端真人网络、原生 WebView 或安装包验收。角色调用由父任务分配；此子任务未再委派。服务端 tier、token 与费用未知。

重跑需显式设置 `COC_TABLE_AI_LIVE=1`、`COC_QA_MODULE` 指向本机保存的 `.cocmod`，可用 `COC_TABLE_AI_ORIGIN`、`COC_QA_MODEL`、`COC_QA_OUTPUT` 覆盖入口、模型及报告目录，然后运行：

`pnpm --filter @coc-room/desktop exec vitest run src/ai/table-ai-provider.live.test.ts`

默认测试会跳过真实模型调用。源码、缓存、临时目录及 QA 产物均使用 F 盘。
