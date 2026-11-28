# 平台 AI KP 技能桌面构建验证（2026-11-28）

本页记录长局测试前的初版构建。调查员自由骰和切换场景的指引后来依据实际游玩作了修订。最终安装包与内嵌技能校验见[真实模组实验](../keeper-real-module-20261128/README.md)。

本次新建独立 QA 与发布目录，沿用产品 NSIS x64 配置，没有修改生产打包配置，也没有覆盖此前 QA 记录。工作树基于 `850b4e9`，包含本轮尚未提交的主持技能与 provider 度量改动；准确内容由冻结一致性记录约束。

安装包：[密斯卡托尼克终端_0.1.0_x64-setup.exe](../../.tmp/releases/20261128-platform-keeper/密斯卡托尼克终端_0.1.0_x64-setup.exe)，45,048,288 字节。
SHA-256：`4e26e7dd11604e244fd6f3a846eb842b393631a3b5c0a0d5d4b4ecd3d09f6fd1`。

独立 sidecar：[module-parser.exe](../../.tmp/releases/20261128-platform-keeper/module-parser.exe)，39,867,179 字节。
SHA-256：`82b9e1156fd123f1fa2c04847b73454d8bede1b2cc5773761508b68b78f7b24c`。同目录的 `coc-room.exe` 与该相邻 sidecar 配套；三份可执行文件的大小、完整哈希与校验和文件均在发布目录及 [packaging.json](./packaging.json)。

## 已确认

- F 盘 Python/PyInstaller、Node、Rust 与缓存路径均已解析到真实 F 盘位置，TEMP/TMP/TMPDIR 实际为 `F:/CodexData/tmp`，见 [环境](./environment.json)。协议编译、TypeScript/Vite、Rust release 与 NSIS 构建成功，见构建日志及 [复用脚本](./build.ps1)。
- 新冻结 sidecar 的 UTF-8 中文/emoji 模组解析冒烟通过。内嵌 4 份 Markdown 逐字节匹配源码；18 个 Python 模块的编译代码（只规范化文件名）匹配，见 [技能资源](./frozen-skill-resources.json) 与 [模块一致性](./frozen-source-consistency.json)。
- 实际启动新 sidecar，经 Codex 登录调用 `gpt-6.2-sol`。玩家仅说“我把柜子里的旧文件仔细翻找一遍”，KP 发起普通侦查，停在真实掷骰前，未公开私密纸条。该回合不提交到房间，不是完整跑团验证。[实际输入及输出](./frozen-keeper-smoke.json)
- 原生 release 程序在独立 F 盘 QA profile 启动，真实 WebView/SQLite 存储诊断通过：事件落库、重复幂等、HTML/Markdown 导出、内置 sidecar 确定性解析与清理成功。原用户数据库、WAL、SHM 的前后哈希未变。见 [原生结果](./native/qa-platform-keeper-20261128-0415/storage.result-g1.json) 与 [用户库核对](./native/qa-platform-keeper-20261128-0415/user-database-comparison.json)。这是自动原生诊断，未进行本轮人工界面走查。

## 适用范围

未运行安装向导，未在干净或断网 Windows 安装。本包沿用 `downloadBootstrapper`：已有 WebView2 的机器可使用现有 runtime，缺失 runtime 时安装器需联网下载。生成的 [NSIS 脚本](./installer.nsi) 第 55 行确认该实际模式。本轮未执行离线 WebView2 下载；不能称为完整离线安装包。公网、跨机、真人体验及本轮主测试的多模型主持结果由各自实跑记录说明。

冻结 sidecar 冒烟的原生度量：输入 19,600 tokens，缓存 0，输出 162；provider 7.816 秒，进程总耗时 14.78 秒。实际服务模型、reasoning tokens、service tier 和费用未返回，保留未知。该调用独立于主实跑统计。[原生回执](./metrics/keeper-calls.jsonl)
