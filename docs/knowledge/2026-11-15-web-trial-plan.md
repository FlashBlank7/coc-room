# CoC Room 浏览器试用部署计划

状态：方案，尚未发布或做联机验收。初版面向从个人网站来的访客，优先桌面浏览器，目标是在几分钟内完成一小段真实的备团和跑团操作。

## 已核实的起点

- 个人网站的 [CoC Room 项目页](https://flashblank7.github.io/research/projects/coc-room/) 返回 HTTP 200，目前没有试用入口。源码所在网站仓库的 `main` 分支通过 GitHub Actions 发布 `dist/`。GitHub Pages 支持静态网页，运行中的中继交由 CoC Room 的 Worker。[GitHub Pages 文档](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages)
- [现有 Worker 域名](https://coc-room-relay.coc-room-relay.workers.dev/) 返回应用 HTML，入口 JS 返回 200，未知 `/v1/` 路径返回 JSON 404。线上 `/health` 返回了应用 HTML，与本地工作树给 `/health` 增加 Worker 路由的差异吻合。线上 bundle 的初始中继地址是 `http://127.0.0.1:8787`。这是 HTTP 和产物检查，尚未验证两人能从公网建房或加入。
- CoC Room 仓库的 `apps/relay/wrangler.jsonc` 已配置 Worker 同源托管 `../desktop/dist` 和 WebSocket 路由，并使用 SQLite-backed Durable Object。浏览器走 IndexedDB，桌面端走 Tauri/SQLite。默认的 Codex 文档解析依赖本机 CLI 或开发桥。源码另有浏览器自备 DeepSeek Key 的路径，适用范围、跨域请求和凭据保存方式需要专项验收。[Worker 静态资源](https://developers.cloudflare.com/workers/static-assets/)

## 实施顺序

| 阶段 | 工作 | 进入下一阶段的条件 |
| --- | --- | --- |
| 1. 固定浏览器候选版 | 从当前工作树挑出经过检查的差异，固定可复现提交。复用现有 Worker 同源部署，加入显式浏览器试用配置，设好 HTTPS 中继地址，确认新访客无需打开设置，解决 `/health` 的 HTML 回退。为候选版本保留独立预览地址或已知的回滚版本。 | 公开入口与资产可载入，`/health` 返回预期 JSON，建房响应给出正确的 `wss://` 地址。浏览器没有 AI 开发桥会话令牌、账号凭据或模型密钥。 |
| 2. 样例试玩 | 准备一份原创短模组，一幕、一个 NPC、一条线索、两张预置角色卡。提供一键加载样例，复用已有模组编辑、公开信息、检定和记录组件。把加载样例及重置限定在试用数据。现有建房流程会用到中继，先用邀请范围内的 Worker 候选版验证一个人能完成的操作。 | 一个新访客可独立加载样例、看主持资料、发布一条线索、完成一次检定并查看记录。若展示原文到结构化结果，标明结果已经预生成。默认试玩无模型调用。 |
| 3. 邀请制真实联机 | 两个独立浏览器身份及两台不同网络的设备开一桌。验证席位邀请、公开和秘密信息、聊天和骰子、刷新重连、WSS 回退。准备公网建房和握手的限流及连接内消息量控制，试用房间与正式使用隔离。 | 用动态新增的私密内容验证玩家页面、同步载荷、本机存储和导出。刷新可按设计补发，骰子不重复。分别验证真实 DataChannel 与 WSS 回退。中国大陆访客先实测目标网络的主页、试玩页面和 WSS，若 Worker 路径无法访问再评估仓库已有的 Azure 网关和可信转发主机配置。 |
| 4. 接入个人网站 | 在现有双语 CoC Room 案例页加「浏览器试玩 / Try in browser」，新页面打开独立 Worker。个人站原有发布流程继续发布 `dist/`。保留演示截图作为试玩不可用时的入口内容。 | GitHub Pages 线上点击能用，验证链接、初次加载与隐私模式。按已验收范围说明体验，展示站和 Worker 各自保留已验证回滚版本。 |

按第 1–4 阶段推进。如果公开联机验收延后，可先挂限于浏览样例的入口，暂不开放访客建房。若重用现有浏览器链路，估计首个完整受邀试玩候选需约 2–4 个工作日。当前生产构建及真实浏览器流程尚未运行，估算随验收调整。

## 后续选择

- 小流量联机可先评估 Workers Free，仓库使用的 SQLite-backed Durable Object 属于其支持范围。超过免费额度可能导致操作失败，开放前用真实会话核对请求量和连接行为。[Cloudflare Durable Objects 定价](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- 公共样例使用可公开发布的原创内容与素材。部署前核对静态构建文件清单和隐私说明。实际联机的主持页完整模组留在主持方，WSS 回退不具备应用层端到端加密。
- 若想让访客实时用 AI 解析，另做受限 API，将模型密钥留在服务端，限制输入体积、并发、每人额度与总预算，明确第三方处理和文件留存。可先验证浏览器已有的自备 DeepSeek Key 路径，继续把默认示例和实时生成分开。

## 本轮记录

- 规划角色：实际调用 `gpt-6-astra` / `ultra`，无实施委派。服务端档位、token、费用未取得。
- 证据范围：仓库配置与源码检查，个人网站及线上 Worker 的只读 HTTP 检查。实际浏览器操作、跨网联机、可访问性及模型调用留待实施时验收。
