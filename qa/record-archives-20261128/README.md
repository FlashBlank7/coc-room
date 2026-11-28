# 记录导出与本机归档

2026-11-28，在 `coc-room-scene-retrieval` 工作树通过 Edge headless 实际浏览器操作。机器临时目录、浏览器 profile 和 QA 输出都在 F 盘。运行结果见 [result.json](result.json)，复现脚本 [acceptance.cjs](acceptance.cjs)。

记录页直接提供 HTML / Markdown 导出及「归档到本机」。归档是当前席位投影的冻结 HTML / Markdown，不带连接凭据和 authority 事件；写入后读回核对再登记到大厅索引。每份归档独立 ID，两标签页通过 Web Locks 串行更新索引；非浏览器仓库的后备机制是进程内队列。当前 Edge Web Locks 环境实测，不宣称不支持 Web Locks 的旧浏览器也具有跨标签页写入锁。

大厅「已归档记录」可以在没有房间连接的情况下阅读和下载。归档属于当前设备 / 浏览器数据，不需要账号；清除网站数据会删除归档，UI 提示下载备份。已生成归档不会随继续跑团变化，也不会因原房间删除而失效。分享前要核对本席位拥有的私密内容；本机档案库不是多账户权限隔离系统。

## 已实测

- 1440 × 1000 的实际记录页直接下载 HTML，文件包含公开内容和本席私密便笺，缺少 KP、其他席位私密正文与连接凭据。
- 两个真实浏览器标签页同时点击归档，大厅保留两个独立快照。
- 关闭 Edge 并以同一 F 盘 profile 重启，在大厅打开归档和下载 Markdown；阻断站点以外网络，实际没有房间 / 账号网络请求。
- 下载的 HTML 在浏览器离线模式下作为本地文件打开并显示全部可见正文。
- 查看 `local-results/archive-reader.png`：标题、归档身份、正文、下载和关闭入口可见；长文由 iframe 自身滚动。
- 单测覆盖快照独立于原房间、存储失败不登记、并发索引与共享桌玩法权限：连接创建者作为调查员时不获取 KP 私密；远程成员作为 KP 时保留其可见私密。

## 验证范围

App shell 仍由本地 Vite 提供，未验证完全断网时网页应用冷启动；独立下载 HTML 已验证离线。使用构造的本地房间和事件，未声称公网部署、跨机联机或真人验收。媒体复用既有 `prepareTranscriptAssetsV2` 和导出器；本次浏览器 fixture 仅含文字，图片 / 音频上限与缺失资源占位由既有媒体回归测试覆盖。

实际角色：父代理委派当前实施子代理，无再次委派；本次服务端调度证据、token 和费用均未知（null）。

运行示例（先在 19825 端口启动本工作树 Vite）：

```powershell
$env:TEMP = 'F:/CodexData/tmp'; $env:TMP = $env:TEMP; $env:TMPDIR = $env:TEMP
& 'F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe' qa/record-archives-20261128/acceptance.cjs
```
