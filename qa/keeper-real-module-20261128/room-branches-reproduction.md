# 两项独立房间 QA 的准备与复跑

本实验冻结于提交 `5234d55`。请先按[旧提供器的还原步骤](./复跑.md)设置 `COC_QA_PROVIDER_SOURCE`，然后在同一终端执行下文命令。

不需要 Git 忽略的 `source-prefix.jsonl` 或 `frozen-provider-source` 缓存。准备脚本从已保存的 C 真实 `events.jsonl` 按原字节截取 1..139 / 1..145，核对登记 SHA；Windows 换行被 Git 检出转换时，只接受同样能通过登记哈希的 Git 原始 blob。两个 QA 默认使用**当前正式** `services/module-parser/src`，并在开始前强制核验平台技能仍为 `7605…bc34`。本次历史运行用的是当时的冻结副本，原记录保留；复跑不会覆盖历史 UUID。

依赖是用户已经拥有并保存在本机的匹配版本 PDF、`.cocmod` 包，以及 C 的真实事件记录；本仓库不替代这些依赖。脚本会验证包与原文哈希。需要这些路径：

- `local-modules/死去的房客-繁體中文.pdf`
- `local-modules/死去的房客-跑团辅助-待核对.cocmod`
- 默认 C 事件：`qa/keeper-real-module-20261128/corrected-run/7ec2a8df-d6f7-43a2-aa3f-ccdb02a83bd6/events.jsonl`；也可用 `--source-events` 指向用户另存的同一份记录。

已安装本项目 Python / pnpm 依赖并保持本机 Codex 登录后，在项目根目录执行。**以下准备步骤不调用模型**；缺少提取稿时会用现有 `prepare_source.py` 从用户 PDF 重建并核对版本：

```powershell
$env:TEMP = 'F:/CodexData/tmp'
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
$env:PYTHONUTF8 = '1'
$env:UV_CACHE_DIR = 'F:/CodexData/package-cache/uv'
$env:XDG_CACHE_HOME = 'F:/CodexData/user-cache'
services/module-parser/.venv-windows-f/Scripts/python.exe qa/keeper-real-module-20261128/prepare_room_branches.py --branch all --provider-source $env:COC_QA_PROVIDER_SOURCE
```

显式设置开关后，以下命令才会产生**新的真实模型调用与随机骰点**。不开开关时对应测试跳过。本轮交付只验证了准备路径，没有为检查文档重复现场模型。

```powershell
$env:COC_KEEPER_MADNESS_ROOM = '1'
F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe F:/CodexData/user-cache/corepack/v1/pnpm/9.15.4/bin/pnpm.cjs --filter @coc-room/desktop exec vitest run src/ai/keeper-madness-room.live.test.ts --reporter=verbose
```

```powershell
$env:COC_KEEPER_COMBAT_ROOM = '1'
F:/CodexData/user-cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe F:/CodexData/user-cache/corepack/v1/pnpm/9.15.4/bin/pnpm.cjs --filter @coc-room/desktop exec vitest run src/ai/keeper-combat-room.live.test.ts --reporter=verbose
```

若需使用另存、已核对的 provider，准备时传 `--provider-source <源码根>`，运行前把相同路径设置到 `COC_QA_PROVIDER_SOURCE`。它必须包含 `coc_module_parser`，且平台技能通过相同 SHA 检查。默认值无需此覆盖。

每次生成新 UUID，分别写入 `madness-room/runs/` 或 `combat-room/runs/`，不读取 D，也不复用旧骰。条件抽样可能选中不同序号或达到上限而未覆盖，这是实际结果，不能要求重现本次第11克隆或100大失败。

真实 KP 有手动工具请求时，进程写 `manual-state.json` 并等待操作员阅读公开事件，再在同目录追加 `manual-commands.jsonl`。每条命令需独立 UUID `id`、该状态的 `expectedSequence` 与已公开 `publicBasisEventIds`；掷已批准检定用 `kind=roll, checkRequestId=<实际授权>`，额外自由骰使用公开要求的 `expression/reason`，角色登记用 `kind=character`。`continueAfter=false` 可先登记卡再投下一颗骰，避免模型提前结算。命令执行后才进入 `manual-actions.jsonl` 与真实事件；仅写入命令文件不代表已执行。`finish` 是只读停止观察，不写结局；原上限先到则自动停止。需要根据新随机结果执行操作，不能照抄历史骰面、请求 ID 或角色值。

准备脚本已经在只放登记文件的新 F 盘临时目录中重建两份前缀，且使用正式 provider 核对通过；没有使用被忽略的前缀/冻结源码缓存。
