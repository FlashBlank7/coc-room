# coc-room 开发交接报告

**交接对象：接手日常开发的工程师 · 核查日期：2026-10-31 · 对象：本机当前工作树**

这份报告按“理解产品 → 走通业务 → 理解系统 → 定位代码 → 修改与验证”的顺序组织。七类图分别回答不同问题；它们是对当前实现的解释，不是新增功能承诺。建议第一次依次读第 1–6 节，实际改代码时使用第 7–11 节。

当前项目已经具备相当完整的房间协议、模组处理、调查交互和本地存储代码，也有自动测试**。适合进入持续开发与联调，尚不能凭本次检查认定为已经完成真人验收的稳定产品**。尤其要区分：模拟环境下的业务测试、真实 WebSocket 测试、真实浏览器 WebRTC、多机网络和 Tauri 安装包，是不同层次的证据。

## 1. 交接基线与阅读约定

| 项目 | 本次基线 |
| --- | --- |
| 本机目录 | `F:\code\coc-room` |
| HEAD | `c28b287de30a0625b85f4a837994a94b567f8f01`，提交日期 2026-09-01 |
| 工作树 | 核查开始时 `git status --short` 有 99 条记录；已跟踪文件的差异统计为 51 个文件、增加 2737 行、删除 648 行，另有未跟踪文件 |
| 版本标识 | 包版本 `0.1.0`；运行中的房间主线是 V2，模组格式仍可叫 `ModulePackageV1`，两者不是同一个版本维度 |
| 本次范围 | 读取实现与现有记录；构建共享协议；运行协议、Python、部分桌面测试及前端类型检查；不部署、不调用真实模型、不修改业务代码 |
| 报告附件 | [离线阅读版](developer-handover.html)、[图源与验证记录](handover-assets/README.md) |

**不要只把 HEAD 克隆到另一台机器就认为完成了交接**。主持资料工作流、若干角色/调查界面及测试仍有未跟踪文件，当前功能不完全包含在上述提交中。真正交付前，应确认需要保留的源码进入同一个可复现快照，同时审查用户模组、生成结果及凭据，不能直接无差别添加全部文件。本报告没有替你提交这些改动。

本文采用三个证据等级：

- **实现证据**：能在当前源码中找到逻辑；不等于该路径已经在真实环境成功运行。
- **本次验证**：2026-10-31 在当前工作树实际执行的检查，结果和命令见第 9 节。
- **历史记录 / 待验收**：原有文档记录的实验，或尚未在本次复现的路径，明确标注。

## 2. 产品边界：要解决什么问题

coc-room 是面向 CoC 7 版调查型跑团的本地优先协作工具。KP 是主持人，负责读取模组、判断行动结果、决定公开什么；玩家负责角色与行动。系统把资料整理、房间同步、检定、场景呈现和 AI 辅助放进同一工作台。

接手时应守住三个产品约束：**AI 提供参考，KP 保留裁决权；玩家只得到被授权公开的信息；本地资料库和房间公开状态是不同的数据**。自动生成一段内容不等于发布，拖入场景标记也不等于公开整个场景原文。

### 图 1 · 功能分解图：系统有哪些能力

这张图按用户能力划分，不代表目录层级，也不表示每个分支都完成了真人验收。

```mermaid
flowchart LR
  R["coc-room / 密斯卡托尼克终端"]
  R --> A["开团前准备"]
  R --> B["房间与成员"]
  R --> C["调查与协作"]
  R --> D["AI 辅助"]
  R --> E["数据与交付"]
  A --> A1["模组导入、解析与编辑"]
  A --> A2["主持资料与玩家安全介绍"]
  A --> A3["角色创建、导入与分配"]
  B --> B1["建房、席位邀请与认证"]
  B --> B2["断线补发与权限投影"]
  C --> C1["聊天、行动申请与骰子检定"]
  C --> C2["场景、NPC、线索发布"]
  C --> C3["画板、棋子、关系与迷雾"]
  C --> C4["图片、音频与资源同步"]
  D --> D1["结构化模组与主持参考"]
  D --> D2["角色、NPC 属性与回复草稿"]
  D --> D3["图片候选；人工绑定与发布"]
  E --> E1["SQLite / IndexedDB 本地保存"]
  E --> E2["模组包、角色包与记录导出"]
```

暂不应当作已交付能力的事项：自动接替掉线房主、任意节点离线并发合并、端到端应用层加密，以及路线图中的进阶地图扩展。现有画板使用房主排序的最终操作事件，不是 CRDT 协同编辑器。原有路线图的性能目标也不能写成已经达到的性能。

### 图 2 · 用例图：谁能做什么

以下使用 Mermaid 表达 UML 用例关系：框是参与者，圆角节点是用户目标，连线表示参与，不表示执行顺序；这是用例视图，不是严格 UML 绘图语法。

```mermaid
flowchart LR
  KP["KP / 房主"]
  P["玩家 / 调查员"]
  AI["外部模型服务"]
  subgraph SYS["coc-room 系统边界"]
    U1(["准备与检查模组"])
    U2(["创建房间与管理席位"])
    U3(["确认并发布场景和线索"])
    U4(["创建角色、加入房间"])
    U5(["提出行动、接受检定"])
    U6(["协作查看画板和已授权资料"])
    U7(["请求 AI 辅助资料"])
    U8(["保存、恢复与导出可见记录"])
  end
  KP --- U1
  KP --- U2
  KP --- U3
  KP --- U5
  KP --- U6
  KP --- U7
  KP --- U8
  P --- U4
  P --- U5
  P --- U6
  P --- U8
  AI --- U7
```

这里的“玩家可协作”受具体对象权限约束：玩家并不能任意发布秘密资料或移动他人角色。玩家发起角色 AI 请求时，由房间消息交给 KP 执行；这不意味着玩家浏览器获得了本机凭据或通用模型执行权限。

## 3. 先走通一场调查，再看内部实现

接手开发的首个可观察目标，是完成“准备模组 → 两端入房 → 角色就座 → 发布场景 → 一次行动与结算 → 发布线索 → 重连与回放”。不要先用所有 AI 功能同时验证这条链，否则无法判断故障来自模型、权限、网络还是界面。

### 图 3 · 业务流程图：从资料到一次调查结算

```mermaid
flowchart TD
  A["导入模组文本 / 包"] --> B["解析、编辑并保存精确修订"]
  B --> C["KP 阅读并检查主持资料"]
  C --> D["建立房间；邀请玩家；角色就座"]
  D --> E["KP 确认玩家可见的场景内容"]
  E --> F["发布独立房间快照"]
  F --> G["玩家提出行动目标与做法"]
  G --> H{"KP 判断"}
  H -->|"可直接推进"| I["描述结果并结算"]
  H -->|"当前不可行"| J["解释限制；玩家调整做法"]
  J --> G
  H -->|"需要检定"| K["锁定目标、难度、奖惩骰与受众"]
  K --> L["获授权玩家掷骰；房主验证结果"]
  L --> M{"是否申请强推"}
  M -->|"符合失败后强推条件"| N["新做法；KP 预先确认失败代价"]
  N --> O["一次强推检定"]
  O --> I
  M -->|"不强推 / 不满足条件"| I
  I --> P["KP 按结果选择发布线索"]
  P --> Q["玩家查看、认领关注、在画板关联"]
  Q --> G
```

不是每次调查都必须掷骰，也不是检定成功就自动公开模组线索。检定结算、聊天叙述、发布线索是不同的业务动作。当前链路的代码入口是 `InvestigationWorkspaceV2`、检定相关组件和共享事件 reducer；不要在界面里用“添加一条聊天”代替正式结算事件。

### 图 4 · 泳道图：生成、保存、公开分别由谁负责

以下追踪“导入资料并公开一个场景”的职责交接。AI 路径是可选辅助；图中的保存回调由应用接入，不能仅凭生成函数返回就认定已经落盘。

```mermaid
flowchart TB
  subgraph L1["KP"]
    K1["选择来源与生成模式"]
    K2["查看资料；修订不确定内容"]
    K3["确认公开文本与受众"]
  end
  subgraph L2["应用 / 本地存储"]
    A1["解析输入；创建任务"]
    A2["结构与引用校验；保存草稿 / 检查点"]
    A3["生成房间发布命令"]
  end
  subgraph L3["Sidecar / 模型"]
    M1["抽取结构化资料"]
    M2["按模式整理主持参考"]
  end
  subgraph L4["房主会话"]
    H1["鉴权、排序、保存权威事件"]
    H2["按席位生成完整或脱敏视图"]
  end
  subgraph L5["玩家端"]
    P1["接收视图；更新本地投影"]
    P2["显示被授权内容；必要时请求资源"]
  end
  K1 --> A1 --> M1 --> A2
  A2 -->|"按需整理主持参考"| M2
  M2 --> A2
  A2 --> K2 --> K3 --> A3 --> H1 --> H2 --> P1 --> P2
```

这条线上的三个人工检查点不能混为一个：检查模型整理是否正确、确认玩家能看什么、确认发布给哪些席位。尤其不要把“模型输出通过 Schema”解释为“故事事实正确且没有剧透”。

## 4. 系统架构与必须保持的数据边界

### 图 5 · 架构图：程序在哪运行，谁拥有事实

```mermaid
flowchart TB
  subgraph KP["KP 设备 / 房主权威"]
    UI["React + Zustand 界面"]
    S["会话与共享协议<br/>鉴权、排序、重放与投影"]
    T["RoomTransport"]
    DB["本地存储<br/>SQLite / IndexedDB 与资源库"]
    N["原生执行边界<br/>Tauri Rust / 开发专用安全桥"]
    PY["Python Sidecar<br/>LangGraph / 固定任务"]
    IMG["独立图片执行器"]
    UI --> S
    S <--> DB
    S <--> T
    UI --> N
    N --> PY
    N --> IMG
  end
  subgraph PLAYER["玩家设备 / 仅授权视图"]
    PT["RoomTransport"]
    PS["RoomSessionV2 / 连续事件投影"]
    PU["React 界面"]
    PD["本地视图库与资源缓存"]
    PT <--> PS
    PS --> PU
    PS <--> PD
  end
  R["Cloudflare Worker<br/>Durable Object<br/>在线状态、信令、临时中继"]
  M["远端模型服务<br/>Codex / 明确选择的 DeepSeek"]
  T <-->|"优先 WebRTC；条件允许时直连"| PT
  T <-->|"信令 / 中继"| R
  R <-->|"信令 / 中继"| PT
  PY --> M
  IMG --> M
```

**权威在房主，不在 Worker，也不在任意玩家的 React state**。Worker 负责连接与转发，不保存聊天历史。房主接收命令并给事件分配全局顺序；玩家维护的是按自己权限生成的视图。房主离线时，没有自动选举新房主来继续写入。

网络通路与业务权限是两层机制。WebRTC/WSS 决定消息如何到达；席位认证和事件受众决定能做什么、能看到什么。稳定身份是 `seatId`，连接身份是可能随重连变化的 peer ID；不要拿 peer ID 当角色所有者或资源授权主体。

### 4.1 五种容易混淆的数据

| 概念 | 属于哪里 | 接手时要记住的约束 |
| --- | --- | --- |
| 模组与精确修订 | KP 本机资料库 | 包含秘密与原文；不是房间全量同步对象 |
| 房间 Entity / Artifact | 房间事件重放出的业务对象 | 发布后是独立快照；可保留来源引用，但不等于动态读取全部原文 |
| 画板项目 | 某个画板内的空间表现 | 同一实体可以有多个表现，也可以完全不上画板 |
| 权威事件 / 席位视图 | 房主 / 对应玩家本地库 | 无权玩家只收到脱敏顺序占位，不收到秘密正文 |
| 资源描述符 / 文件字节 | 事件 / 独立资源通道 | 事件携带描述符；持有哈希本身不构成下载授权 |

例如，公开地图上的一个场景标记，只表示名称、来源关联与位置等获准信息；不会因此公开 KP 场景摘要和笔记。把公开画板连接到秘密线索也不能绕过权限，引用对象的受众必须覆盖画板受众。

### 4.2 修改时必须维持的不变量

1. **连续顺序与幂等**。重复命令不能制造第二个业务事件；缺失序号需要补发，不能跳过空洞假装状态完整。
2. **权限在共享逻辑校验**。界面隐藏按钮只改善体验，不能代替房主与 reducer 的授权检查。
3. **脱敏后不夹带秘密**。占位视图不能附带秘密类型、载荷或资源哈希；日志、数据库、导出也在检查范围内。
4. **已经公开不能收回知识**。`audience.expanded` 只扩大受众，不能通过改 UI 把已收到的数据变成“从未收到”。
5. **持久化先于正常广播**。`commitCommand` 保存权威事件后更新投影并分发；存储或其他步骤失败会进入重建序列器及错误处理路径。它不是覆盖数据库和网络的分布式事务。
6. **资源与事件分开验证**。当前资源块为 24 KiB，有确认、恢复与最终校验；同步页上限是 500 个视图或 4 MiB，这是两个不同机制。
7. **AI 输出不直接取得房间控制权**。生成内容仍通过固定结构、审核/明确发布路径和房间授权。

WSS 是传输保护，不代表应用层端到端加密。当前设计不向中继运营者提供密码学意义上的内容保密保证；这点属于架构约束，不是本次新发现的泄漏漏洞。

### 图 6 · 时序图：一条玩家命令如何成为所有人的状态

图省略了资源预传输和完整认证握手；起点是假定席位已经认证。重点是命令、事件、视图和确认分别是什么。

```mermaid
sequenceDiagram
  actor P as 玩家
  participant C as 玩家会话
  participant H as 房主 RoomSessionV2
  participant Q as 共享序列器 / reducer
  participant D as 房主本地库
  participant V as 各席位会话
  P->>C: 发起业务操作
  C->>H: command（commandId）
  H->>Q: 校验、授权并串行提交
  alt 新的合法命令
    Q-->>H: event（eventId、sequence）
    H->>D: 保存权威事件与相关资源引用
    D-->>H: 保存完成
    H->>H: 更新房主投影
    loop 每个已认证席位
      H->>Q: 按受众计算视图
      Q-->>H: full 或 redacted
      H-->>V: v2.event
      V->>V: 保存视图并重放连续前缀
    end
    H-->>C: command.result：成功及事件标识
  else 已提交的重复命令
    H-->>C: 返回已有事件标识，不再制造事件
  else 非法 / 无权限
    H-->>C: command.result：拒绝及错误信息
  end
  opt 玩家发现序号缺口或重连
    C->>H: sync.request（已知序号）
    H-->>C: 按该席位权限生成 sync.page
    C->>C: 保存、补齐并更新投影
    C-->>H: sync.ack
    Note over C,H: 逐页继续；已有脱敏视图可被授权完整视图升级
  end
```

要追这条链，先读 `RoomSessionV2.prepareRemoteCommand`、`enqueueCommand`、`commitCommand`，再读 `HostEventSequencerV2`、`EventViewReplicaV2` 和 `reduceRoomWorldStateV2`。不要从 UI 的每个按钮逐个向下猜。

## 5. AI 应用部分：不是一个无边界的 Agent

本项目的 AI 价值主要体现在：把非结构化材料变成可检查的数据、给多次调用安排顺序、限定上下文、保存中间产物、允许恢复与人工确认。这里已有适合继续深入的 AI 应用工程工作，但不能据此称为“模型训练系统”或“可自主完成任意任务的 Agent”。

### 5.1 三条不同的生成链

| 链路 | 实际控制方式 | 出错时优先看哪里 |
| --- | --- | --- |
| 原文 → 结构化模组 | Python `ModuleParser` 的 LangGraph：normalize → segment → extract → resolve_references → validate → summarize | `workflow.py`、输入解析、Schema、引用解析与 provider 错误 |
| 模组 → 主持参考 | TypeScript 调度多次请求；事实台账、场景计划、分批草稿与检查点 | `keeper-workflow.ts`、`keeper-preparation.ts`、上下文和引用校验 |
| NPC 回复 / 属性 / 角色草稿 | 各自固定请求与输出结构；房主协调或本地执行 | 对应 executor/provider、请求上下文及发布前审核 |

图片生成又是独立执行器，不应把它当作文本 sidecar 的一个任意工具。图片候选导入资源库后，绑定到实体/画板和公开给玩家仍是后续动作。

“本地调用 Codex”指本机启动已登录的 CLI，并不表示模型在本地离线推理。DeepSeek 是明确选择的提供者路径，不应在失败时偷偷切换。网页开发桥只提供固定入口，通过来源、令牌等约束限制访问；它不是可公开部署的通用执行 API。

### 图 7 · 状态图：主持参考的检查点和恢复

本图只画 `prepareKeeperGuide` 在 `semanticReview` 未开启时的常规主持参考路径，不覆盖所有 AI 功能。`extract/plan/draft/complete/needs-review` 是真实持久化阶段名；“暂停或失败”是调用退出的说明，不是另外发明的数据库枚举。

```mermaid
stateDiagram-v2
  [*] --> Inspect
  state "校验输入与已有内容哈希" as Inspect
  state "extract：抽取事实台账" as Extract
  state "plan：规划场景与事实覆盖" as Plan
  state "draft：分批生成并合并" as Draft
  state "complete：满足当前完成条件" as Complete
  state "needs-review：需要人工核对" as NeedsReview
  state "调用暂停或失败；保留已保存检查点" as Paused
  Inspect --> Extract: 新任务或不能直接恢复
  Inspect --> Plan: 可恢复且已有事实
  Inspect --> Draft: 可恢复且已有事实与计划
  Extract --> Plan: Schema 与引用检查通过
  Plan --> Draft: 场景和事实引用检查通过
  Draft --> Draft: 下一批；合并后回调保存
  Draft --> NeedsReview: 存在不确定事实、缺原文或多来源
  Draft --> Complete: 未触发上述待核对条件
  Extract --> Paused: 取消或错误
  Plan --> Paused: 取消或错误
  Draft --> Paused: 取消或错误
  Paused --> Inspect: 用户再次发起
  NeedsReview --> Inspect: 用户再次整理或修改后重试
  Complete --> [*]
```

恢复并不是“找到旧 JSON 就接着跑”。当前判断同时使用工作流版本、输入哈希、内容哈希和完成状态；输入哈希包含源资料、提供者与模型，排除修订号和元数据时间等非语义字段。已有内容被人工改过时也要走相应保护逻辑。具体分批策略由 `keeper-preparation.ts` 决定：先小批建立可用资料，再继续剩余场景；缺少安全公开介绍时另行补齐。

Schema 中还保留 `review/repair/audit`，对应显式开启的语义诊断分支**。不能把历史诊断分支的多轮审查宣传为现在默认每次生成都会执行**。同样，`complete` 只表示通过当前程序的完成判定，不是“模型事实百分之百正确”。

NPC 上下文是另一个重要边界：只包含当前 NPC、KP 明确挂载的资料及当前面板的有限历史；不默认注入整本秘密模组、公共聊天或其他面板。自动发布也只是向原面板发言，不能自行改骰子、角色或线索。

### 5.2 后续 AI 质量工作怎么做

现有 `module-generation-validation.md` 记录了真实模型生成和独立模型审阅，也记录过修复、恢复和源文歧义；它有研究与调试价值，但不是用户盲测。历史长案例经过恢复和修复，并非一次调用成功；实验过程还改过提示，不能当作冻结版本的严格对照结论。

下一轮应围绕**当前默认路径**重新冻结版本和样例：普通文本、跨场景条件、多来源冲突各一类；人工列出关键事实、允许公开范围和正确引用；记录遗漏、臆造、提前公开、耗时、调用数与恢复后结果。保留失败案例及原文歧义，不能只报最终成功率。本次没有重新调用模型或产生新的内容质量分数。

## 6. 本地运行：先得到可重复的开发回路

### 6.1 环境核对

仓库 `.node-version` 当前为 **22.23.2**，pnpm 为 **9.15.4**，Python sidecar 要 **3.12 或更高**。本机默认 PATH 实际命中 Node 18.12.1、Python 3.9.13；本次使用已安装的 Node 22.23.2 和 sidecar 自己的 Python 3.12.14 虚拟环境完成验证。这是机器环境选择问题，不是业务代码失败。

每次新终端先运行：

```powershell
Set-Location F:\code\coc-room
node --version
pnpm --version
```

若仍命中旧 Node，本机可先在当前终端选择已核实的 Node 22 目录；此操作不修改系统永久设置：

```powershell
$cocNodeDir = 'C:\Users\FlashBlack7\AppData\Local\Microsoft\WinGet\Packages\OpenJS.NodeJS.22_Microsoft.Winget.Source_8wekyb3d8bbwe\node-v22.23.2-win-x64'
$env:PATH = "$cocNodeDir;$env:PATH"
node --version
```

这个绝对路径只适用于本次核查机器。其他机器按 `.node-version` 配置，不要照搬用户名和安装目录。首次装依赖使用 `pnpm install --frozen-lockfile`，不要为绕过错误随手升级锁文件。

### 6.2 推荐运行顺序

```powershell
# 第一步：两端网页联调，自动启动本地中继，不自动调用模型
pnpm dev:web:duo --no-open

# 按启动器实际输出打开 KP 与玩家页面；默认分别为：
# http://127.0.0.1:1420
# http://127.0.0.1:1421
# 中继默认 http://127.0.0.1:8787
```

两个端口意味着两个 Origin、两套 IndexedDB，比在同一个来源开两个标签更适合检查数据隔离。KP 页有本地 AI 桥，玩家页没有；URL 上的角色标签不能代替实际授权。先用手工准备的简单数据走通房间，再验证 AI。

修改 UI、协议、房间逻辑不需要反复打安装包。需要验证原生 SQLite、文件框、托管资源和 Rust 命令时，再使用 `pnpm dev:tauri:first`（首次准备）或 `pnpm dev:tauri`。网页路径读取 Python 源码；桌面内嵌 sidecar 变更需要重新准备对应产物，不能以为改了 `.py` 安装包就自动变了。

Python 首次准备及测试：

```powershell
Push-Location services/module-parser
uv sync --locked --extra dev --python 3.12
.\.venv\Scripts\python.exe -m pytest
Pop-Location
```

本报告没有执行重新安装、Tauri 编译、真实模型请求或公网部署。`deploy:test` 名称里虽然有 test，但会部署 Worker，不是本地单元测试入口。

### 6.3 数据保全

原生运行使用 `sqlite:coc-room.db`，浏览器优先使用 IndexedDB；无 IndexedDB 的环境才回退 MemoryRepository。数据库之外还有托管资源和传输中间状态，备份不能只想起模组 JSON。更改 Schema 前应停止写入并备份相应运行环境的数据与资源；不要把“清理浏览器开发数据”当成清理原生数据库的通用办法。

V1 房间记录只能沿历史路径离线查看、导出，不会原地变成 V2 会话。读取数据失败时，先确认运行环境、协议版本和具体存储，再决定迁移，不能直接删库试运气。

## 7. 代码地图：一个需求应当改到哪里

下表路径相对仓库根目录；链接可直接定位源码。阅读时优先沿一条业务链，而不是一次读完整个仓库。

| 责任 | 首先阅读 | 什么时候进入这里 |
| --- | --- | --- |
| 视图入口与全局 UI 状态 | [app-store.ts](../apps/desktop/src/store/app-store.ts)、[RoomViewV2.tsx](../apps/desktop/src/views/RoomViewV2.tsx) | 页面切换、房间工作台、当前选择状态 |
| 模组入口 | [ModulesView.tsx](../apps/desktop/src/views/ModulesView.tsx) | 导入、编辑、整理进度与保存衔接 |
| 调查工作台 | [InvestigationWorkspaceV2.tsx](../apps/desktop/src/components/room/v2/InvestigationWorkspaceV2.tsx) | 行动、发布、场景与线索 UI |
| 会话与恢复 | [RoomSessionV2.ts](../apps/desktop/src/network/RoomSessionV2.ts) | 席位认证、命令排队、事件保存、缺口同步 |
| 传输 | [RoomTransport.ts](../apps/desktop/src/network/RoomTransport.ts) | WebRTC 建连、WSS 回退、断线与消息传输 |
| 共享类型和授权 | [room-v2.ts](../packages/protocol/src/schemas/room-v2.ts)、[event-log-v2.ts](../packages/protocol/src/event-log-v2.ts) | 新命令、事件类型、幂等、谁能提交 |
| 业务状态重放 | [room-world-v2.ts](../packages/protocol/src/room-world-v2.ts) | 事件如何改变实体、检定、画板及受众 |
| 模组与房间之间 | [module-room-publishing-v2.ts](../apps/desktop/src/lib/module-room-publishing-v2.ts) | 精确修订如何发布成独立快照 |
| 资源授权与传输 | [RoomAssetCoordinator.ts](../apps/desktop/src/network/RoomAssetCoordinator.ts)、[AssetTransferManager.ts](../apps/desktop/src/network/AssetTransferManager.ts) | 资源缺失、权限、分块、恢复、音频预取 |
| 存储适配 | [repository.ts](../apps/desktop/src/data/repository.ts)、[indexeddb-repository.ts](../apps/desktop/src/data/indexeddb-repository.ts) | 桌面/网页差异、持久化、回放、升级 |
| 主持参考调度 | [keeper-workflow.ts](../apps/desktop/src/ai/keeper-workflow.ts)、[keeper-preparation.ts](../apps/desktop/src/ai/keeper-preparation.ts) | 多次请求、分批、校验、取消与恢复 |
| 模组解析 | [workflow.py](../services/module-parser/src/coc_module_parser/workflow.py) | 输入规范化、抽取、合并、引用和结果校验 |
| 本地 AI 边界 | [local-ai-bridge.ts](../apps/desktop/dev/local-ai-bridge.ts)、[lib.rs](../apps/desktop/src-tauri/src/lib.rs) | 浏览器开发桥与桌面 IPC 注册入口 |
| 中继 | [index.ts](../apps/relay/src/index.ts)、[room.ts](../apps/relay/src/room.ts)、[wrangler.jsonc](../apps/relay/wrangler.jsonc) | 房间连接、信令、在线状态与部署配置 |

新增一个持久化房间功能时，通常依次考虑：Schema → 命令授权 → reducer → 会话与投影 → UI → 导出/资源边界 → 测试。只改 React state 可能暂时看起来有效，却无法在重连后恢复；只加事件类型而不检查秘密视图，可能给其他席位泄漏信息。

纯 UI 展开折叠、当前选项等短期状态不必全变成房间事件。反过来，会改变其他人所见业务事实的操作，不应仅留在 Zustand。判断依据是“该操作是否需要跨端一致、持久化和回放”，不是“哪个文件改起来方便”。

## 8. 常见故障的定位路径

| 现象 | 先检查 | 再检查 / 最小复现 |
| --- | --- | --- |
| 启动失败或双端启动器退出 | Node 是否为 22；端口占用；锁文件依赖 | 先单独构建协议，不要立刻归因于 React 或 Python |
| 玩家连上但无法操作 | 席位是否认证、邀请是否失效、角色所有权 | peer ID 变化不是新席位；查拒绝的 commandId 和原因 |
| 两端看到的状态不同 | 最高连续序号、是否有同步缺口 | 区分合理的 full/redacted 差异与实际漏事件 |
| 重启后丢失资料 | 当前是 IndexedDB、SQLite 还是 MemoryRepository | 是否换了 Origin；草稿回调是否真的保存；是否用了旧包 |
| 图片可见于 KP、玩家下载失败 | 玩家是否收到完整描述符及持久授权 | 分块状态、哈希/MIME、真实通路；不能只看图片 URL |
| AI 显示完成但正文不可靠 | 源文和引用、事实覆盖、公开范围 | Schema 合法不等于语义正确；建立失败样例 |
| “继续整理”又从头开始 | 输入和内容哈希、提供者/模型变化 | 区分保护性重算与检查点未保存，不要直接删除哈希逻辑 |
| Web 正常、安装包异常 | 原生权限、资源路径、打包的 sidecar 版本 | Rust/原生验证单独做，网页通过不能代替桌面通过 |

调试记录建议只保留复现必需字段：运行版本、运行模式、操作顺序、commandId/eventId/sequence、错误类别、预期与实际。秘密正文、邀请密钥、模型凭据不应成为默认日志内容。

## 9. 验证记录：哪些结果可以作为交接依据

### 9.1 本次实际执行

| 检查 | 命令 / 范围 | 实测结果 | 可以说明什么 |
| --- | --- | --- | --- |
| 共享协议构建 | `pnpm --filter @coc-room/protocol build` | 通过 | 共享包可编译 |
| 协议测试 | `pnpm --filter @coc-room/protocol test` | 11 个文件，98 项通过 | 覆盖现有 Schema、事件、投影、同步、导出及规则用例 |
| Python 测试 | sidecar 虚拟环境执行 `python -m pytest` | 231 项通过 | 解析与提供者适配等现有测试通过；不是本次真实模型质量评测 |
| 前端类型检查 | `pnpm --filter @coc-room/desktop check` | 通过 | TypeScript 当前类型检查通过，不代表 UI 已人工验收 |
| 桌面定向测试 | 下方 9 个测试文件 | 8 个文件通过、1 个文件跳过；86 项通过、1 项跳过 | 房间、资源、恢复和场景发布的选定自动测试通过 |

合计 **415 项测试通过，1 项跳过**。跳过的是 `ImportedModuleTableJourney`：未提供 `COC_REVIEW_MODULE` 指定的真实模组文件。这个用例本身是可选组件旅程，不会调用模型，也不是浏览器或真实传输测试。未将它计入通过项。本次未执行 Worker/Rust 全套测试、真实中继联调或完整桌面测试集。

所有结果只针对本文的工作树快照。测试选择覆盖协议、解析、会话、资源、恢复和部分业务旅程；它不是完整发布验收。日志保存在 `handover-assets/verification/`，不把跳过的 live 测试计作通过。

复现本次桌面测试选择：

```powershell
pnpm --filter @coc-room/desktop exec vitest run `
  src/network/RoomSessionV2.test.ts `
  src/network/RoomTransport.test.ts `
  src/network/RoomAssetCoordinator.test.ts `
  src/network/AssetTransferManager.test.ts `
  src/ai/keeper-workflow.test.ts `
  src/ai/keeper-preparation.test.ts `
  src/data/indexeddb-repository.test.ts `
  src/test/journeys/ImportedModuleTableJourney.test.tsx `
  src/test/journeys/ScenePublicationJourney.test.tsx
```

### 9.2 有历史记录，但本次没有替代复现的部分

`experience-rework.md` 记录过真实 WebSocket 的多端业务链、无 WebRTC 时回退、重连恢复和私密视图测试。这些比只看 mock 更有价值，但不等于真实浏览器 WebRTC、多机 NAT、Tauri 安装包或真人可用性已经验证。

`module-generation-validation.md` 记录过真实模型的主持参考实验，见第 5 节的限制。项目已有测试文件名带 `live`，不表示普通测试命令会执行真实网络或模型；部分需要显式环境变量，否则跳过。

### 9.3 下一次交付前的最小人工验收

以虚构的最小模组和测试角色执行，避免拿私人资料验证公开范围：

1. KP 与玩家用不同 Origin 入房，公开和秘密内容各放一条明显的测试文本。
2. 玩家只能看到授权内容；检查其界面、本地记录和导出，而不只是按钮显隐。
3. 完成一次直接推进、一次失败检定及一次符合条件的强推；确认结算和骰子不会重复。
4. 发布场景、NPC 和线索；拖动允许移动的项目，尝试越权操作应被拒绝。
5. 玩家断线再连，序号补齐；重复提交不会制造重复事件。
6. 发布图片并中断传输再恢复；验证播放器/资源确实可用，而不只是描述符存在。
7. 在原生桌面重做关键保存/恢复与文件导入；另在真实两机网络验证连接与回退。
8. AI 取消、提供者失败和资料不确定时，界面应保留可解释的状态；不会伪造成功或自动替换提供者。

这些是建议的验收步骤，不是声称本次已经完成的人工操作。

## 10. 当前风险与接手优先级

| 优先级 | 事实或缺口 | 为什么影响接手 | 建议处理 |
| --- | --- | --- | --- |
| P0：交接前 | 当前能力依赖大量未提交及未跟踪文件 | 仅克隆 HEAD 不能复现你现在看到的功能 | 审查并固定一个完整开发快照，保存验证结果；不要无差别提交用户资料 |
| P0：开始运行前 | 默认 Node/Python 与项目要求不一致 | 环境错误会掩盖业务问题 | 核对运行时；使用项目虚拟环境；记录可复现启动命令 |
| P1：继续开发前 | `architecture.md` 仍主要描述 V1 | 容易按旧权限、旧存储和旧同步方案改错 | 以当前 V2 源码及本报告为主；后续单独整理历史文档标识 |
| P1：对外使用前 | 本次没有完整原生、多机、真人验收 | 单元/组件测试无法证明实际桌游流程顺畅 | 按第 9.3 节逐项留证据，尤其权限、恢复与资源 |
| P1：AI 质量迭代 | 历史多轮诊断评测不等于当前常规路径评测 | 无法凭旧分数比较现在效果与成本 | 固定当前路径和样例，重建事实、泄密、耗时指标 |
| P2：规模扩大前 | 性能目标和扩展地图仍在路线图 | 不能以设计目标承诺规模 | 先测现实房间负载，再决定数据结构或渲染优化 |
| 设计限制 | 房主单点权威、无应用层 E2EE | 决定可用性和信任边界 | 在使用说明中说明；如要改变，作为独立架构工作 |

P0/P1 是本报告建议的交接优先顺序，不表示已经发现了对应等级的安全漏洞。

### 旧文档中不能直接沿用的说法

| 历史 V1 描述 | 当前应按什么理解 | 核对入口 |
| --- | --- | --- |
| 以 `RoomEventV1` / `RoomWorldStateV1` 解释所有房间 | 当前主线 V2，历史 V1 仍有兼容阅读路径 | `room-v2.ts`、`room-world-v2.ts` |
| 未实现按受众隔离或资源能力 | V2 有席位投影、资源授权与独立传输 | `RoomSessionV2.ts`、`RoomAssetCoordinator.ts` |
| 浏览器刷新必定丢失全部数据 | 浏览器正常路径为 IndexedDB，特定环境才 Memory fallback | `getRepository()` |
| 不支持 PDF、多文档包 | 当前输入链路已有相关实现，扫描页另有视觉路径限制 | Python 输入模块及其测试、`v2-architecture.md` |
| 用旧的 32 KiB 同步分片解释所有传输 | V2 事件分页与 24 KiB 资源分块是独立机制 | `RoomSessionV2.ts`、资源协议 |

文档与源码存在差异并不自动说明代码是错的；但接手者必须知道哪份材料描述哪一代系统。本报告没有直接覆写历史设计文档。

## 11. 接手后的开发路线：先能解释，再能稳定修改

这不是要求重新学完整套软件工程，而是围绕现有项目建立可验证的能力。下列安排按工作顺序，时间可根据实际情况拆开。

| 阶段 | 具体任务 | 能交付什么才算完成 |
| --- | --- | --- |
| 第 1 次工作 | 确认快照与运行时；启动双端；用手工数据走一轮调查 | 一份可复现操作记录，含每一步预期、结果与运行模式 |
| 第 2 次工作 | 跟踪一条命令，从按钮到序列器、存储和玩家投影 | 能解释 commandId / eventId / sequence，以及为什么玩家拿到不同视图 |
| 第 3 次工作 | 阅读一个现有权限测试和一个重连测试，再改变输入观察失败 | 知道故障由哪层拒绝；不靠删校验使测试通过 |
| 第 4 次工作 | 跟踪一次主持参考 mock 生成；取消后恢复；更改原文再恢复 | 能说明检查点内容、哈希作用，以及何时必须重算 |
| 第 5 次工作 | 从实际复现中选一个小问题，只改一个明确边界 | 有复现步骤、必要回归、人工验证和限制说明的改动 |
| 后续第一轮 | 完成原生和两机验证；固定当前 AI 评测小集 | 可以区分产品缺陷、网络环境问题和模型质量问题 |

修改前写清五件事：用户遇到什么、当前可重现行为、业务不变量、涉及的层、如何证明修复。修改后保留同一条复现路径，并补足跨端/持久化检查；不要以“页面正常渲染”代替“功能已经完成”。

如果只是调整主持参考阅读布局，可以局限在组件与对应测试；如果新增一种线索公开规则，就必须考虑事件、受众、重放和导出。工作量由数据边界决定，不由按钮大小决定。

## 12. 交接资料与术语索引

优先资料：[README](../README.md) → [开发指南](development.md) → [V2 架构](v2-architecture.md) → 对应源码。了解历史选择再读 [体验重做记录](experience-rework.md)、[生成流水线](module-generation-pipeline.md)、[生成验证记录](module-generation-validation.md)。[旧架构文档](architecture.md) 要带着 V1 背景阅读；[进阶地图路线图](advanced-map-roadmap.md) 是计划，不是验收结果。

| 术语 | 在这个项目里的意思 |
| --- | --- |
| KP | 主持人；在当前房间中承担房主权威 |
| seatId | 稳定参与者身份，与短期网络连接分开 |
| command | 一次请求做某件事，可以被拒绝或识别为重复 |
| event | 房主接受并排序后的事实，用于保存、同步和回放 |
| view | 某个席位获准接收的事件表示，可能只含顺序占位 |
| reducer / 投影 | 按事件顺序计算当前业务状态的函数 / 结果 |
| audience | 谁被允许获得某项内容；房主隐含可见全部 |
| checkpoint | 可恢复的中间产物与阶段，不只是进度条百分比 |
| sidecar | 由应用管理生命周期的独立 Python 进程 |
| Origin | 协议、主机和端口组成的网页来源；影响浏览器数据与访问边界 |

交接完成的标准是：你能在自己的环境运行这份快照，解释一条完整业务链，明确数据和权限边界，修改一个真实问题并证明没有破坏恢复和隔离。七张图是这条路径上的导航，最终依据仍是源码、可复现记录和实际使用结果。
