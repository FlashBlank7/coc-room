# 普通房间 AI 与本机桥的权限边界

2026-11-28 对当前源码进行定向检查，范围是新 AI 座位流程与混合 KP/调查员身份。此记录是代码检查，不代替渗透测试。

- 普通桌 AI 引擎只在传输房主进程启动。AI KP 读取权威状态与当前指定模组；AI 调查员读取 `projectForSeat` 的席位投影，提供者请求中不包含模组对象。所有模型结果经独立 AI 席位提交，权威端重新推导游戏身份并检查座位分配代次。
- 房间网络的 AI 任务代理只接受固定车卡任务，不提供 `keeper-turn` 路由。远端请求主持资料需要有效 KP 身份，读取仓库之后还会重新检查身份，调查员不能通过该网络接口取得模组。
- 本机开发桥校验 loopback Host、Origin、当前 Vite 进程的随机 capability token；浏览器发送 Sec-Fetch-Site 时还须为 same-origin。`keeper-turn` 的请求字段白名单是请求 ID、提供者、模型和 JSON 上下文；新 `tableRole` 只是关闭结构的叙事上下文，不是授权凭据。此端点只处理调用方已经提供的文本，不读取房间状态、不提交事件。原生提供者也只转交关闭字段，调用方不能指定命令、路径、tools 或提供者 URL。
- 本机开发桥并不使用房间身份来鉴权。持有当前本机页面 capability 的人能够调用本地 AI 服务，或使用既有 workspace-module 导入接口读取本机资料库。这是本机用户能力，不是 KP 专用的权限凭据。不能把本机桥校验描述为“阻止控制同一机器/页面 DevTools 的调查员查看本地私密资料”。传输房主机器本身持有完整权威状态，属于受信任的房间服务端；远端参与者的内容隔离由网络席位投影和权威权限承担。

相关源码：`apps/desktop/dev/local-ai-bridge.ts`、`dev/workspace-module-packages.ts`、`src/ai/table-ai-engine.ts`、`src/ai/table-investigator-provider.ts`、`src/ai/room-ai-job-coordinator.ts`、`src/network/RoomSessionV2.ts`、`src-tauri/src/npc_reply.rs`。

本轮检查未发现新 AI 端点赋予远端调查员主持权限的路径，未修改权限实现。对同机本地用户实施隔离需要另一种服务端会话与身份设计，不在当前 loopback 开发桥的能力边界内。
