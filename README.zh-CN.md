<div align="center">

# Mixia

### 受操作系统启发的、基于系统调用的无头自治 AI Agent 运行时

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-7%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**运行时代码级安全强制 · 层级任务委派 · 隔离工作区 · 私有有界上下文回溯**

[English](README.md) · **简体中文**

[为什么选择 Mixia](#为什么选择-mixia) · [核心特性](#核心特性) · [系统架构](#系统架构) · [快速开始](#快速开始) · [嵌入 Mixia](#嵌入-mixia) · [文档索引](#文档索引)

</div>

---

**Mixia** 是一个受操作系统内核设计启发的本地优先、无头（Headless）多 Agent 运行时。不同于依赖脆弱提示词来约束 Agent 行为的传统方案，Mixia 通过一组精简稳定的**系统调用（Syscalls）**、**基于能力（Capability）的权限包**、**支持三方合并的隔离工作区**、**显式文件锁**以及**事件驱动异步调度器**来协调多层级的自治 Agent 任务树。

用户和客户端通过标准的 **JSON-RPC 2.0**（基于 stdin/stdout 的 JSON Lines 协议）直接与**内核 Agent（Kernel）**交互，而不直接接触 Worker。Kernel 负责规划、递归创建 Worker 任务树、授予最小权限、评审结构化交付物、原地发起修订并维护共享工作区知识；而所有安全边界与资源不变量均由运行时代码强制执行。

---

## 为什么选择 Mixia？

大多数多 Agent 框架把编排、权限与上下文共享当作提示词约定来处理；Mixia 则将这些关键保证下沉到确定性的运行时内核中。

| 关注维度 | 传统提示词驱动的 Agent 循环 | Mixia 运行时 |
|---|---|---|
| **安全与边界强制** | 依赖系统提示词约束，易被模型忽略或提示词注入绕过 | **运行时代码强制**：每次工具调用前由运行时校验任务归属、能力授权、路径/链接隔离与取消状态 |
| **权限模型** | 所有 Agent 共享扁平的全局工具权限 | **基于能力的最小权限**：层级权限在授权时展开为明确叶子能力，按需向上申请，并支持整棵子树即时递归撤销 |
| **Agent 隐私隔离** | 共享全局对话记录，易在 Agent 间泄露指令与敏感上下文 | **严格对话隔离**：每个 Agent 拥有独立私有日志与有序信箱；公开 API、报告和事件绝不暴露提示词、工具输入或原始异常 |
| **任务委派与评审** | 一次性子调用，出错或返工时容易丢失上下文状态 | **有状态任务树**：通过 `spawn`/`wait`/`send`/`kill` 实现递归委派、结构化交付物评审，并在同一 UUIDv7 `tid` 上原地修订 |
| **并发文件访问** | 多 Agent 并行写文件易发生静默覆盖与数据损坏 | **无 Git 依赖的工作区与并发控制**：隔离工作区、快照分支（Fork）、三方合并、SHA-256 乐观修订校验、独占写锁与互斥保护的 `WORKSPACE.md` |
| **长会话上下文管理** | 滚动式 LLM 摘要易漂移、丢失早期纠偏并消耗额外推理成本 | **确定性压缩与精确回溯**：私有追加写 JSON Lines 日志支持 Agent 按引用分页检索原始证据，并在回溯时重新校验被撤销的权限 |
| **模型与界面解耦** | 深度绑定单一模型 SDK 或内置终端界面 | **无头且高度模块化**：核心运行时独立于模型厂商、能力包与客户端界面，基于 Zod 4 契约和标准 JSON-RPC 2.0 stdio 协议 |

---

## 核心特性

### 1. 类操作系统的系统调用与层级任务树
- **Kernel 与 Worker 职责分离**：用户只与 **Kernel** 交互。Kernel 负责理解目标、拆分计划、委派专业 Worker、维护 `WORKSPACE.md` 并向用户呈报越权请求；Worker 仅在被授予的上下文与能力范围内执行任务、可递归创建子任务，但无法直接联系用户或操作无关任务树。
- **精简稳定的编排原语**：Agent 通过统一系统调用协作——包括 `spawn`、`wait`（`all` / `any`）、`send`、`kill`、`review`、`submit`、`ability-*`、`context-*`、`view-*`、`knowledge-*`，以及仅限 Kernel 调用的 `workspace-*`。
- **结构化交付物与原地修订**：Worker 结束当前轮次时提交结构化交付物（`summary`、`artifacts`、`verification`、`remaining_issues`）。父任务可验收关闭，或通过 `send` 给出具体修改意见，在同一 `tid` 上恢复该 Worker 继续执行。
- **非阻塞事件驱动调度**：等待子任务、文件锁或权限审批时自动释放推理槽位。最大任务深度、总并发数、单模型并发、活跃任务数、推理轮次、Token 与费用预算均可在宿主侧统一配置并沿任务树生效。

### 2. 基于能力的能力包与运行时鉴权
- **层级能力树**：能力按包组织（如 `fs.read.workspace`、`fs.write.global`、`share.copy.global.workspace`、`config.global.update`）。宽泛授权在授予时刻即展开为已注册的叶子能力，避免后续新注册工具悄悄扩大既有权限。
- **按链路向上提权**：Worker 调用 `ability-require` 时，运行时将请求路由至持有相应权限的最近祖先；若祖先均无该权限，则经由 Kernel 上报给用户。批准后的权限仅沿请求路径向下授予，不会扩散至兄弟任务。
- **即时递归撤销**：撤销能力后立即刷新模型可见工具列表，使受影响的整棵后代子树权限失效，拦截排队中的未授权调用，并安全中断支持取消的运行中工具。
- **Zod 4 强契约边界**：每个扩展工具均使用严格的 Zod 对象（`z.strictObject(...)`）声明参数。运行时自动派生面向模型的 JSON Schema，在鉴权前校验参数，并根据具体参数动态解析所需能力。

### 3. 工作区、分支快照、三方合并与文件锁
- **隔离工作区 + 单例 `global` 共享库**：常规工作区隔离项目文件与 `WORKSPACE.md`，同一工作区内可并行运行多个共享文件但对话与任务树完全独立的 Kernel；全局唯一的 `global` 工作区保存可复用模板、素材与参考库，访问受显式全局能力管控。
- **无需 Git 的 Fork 与三方合并**：Kernel 可对工作区执行 `fork`（复制普通文件与 `WORKSPACE.md`，不带入运行中任务、锁与授权）并在后续通过基于共同祖先的三方比对执行 `merge`，自动合并无冲突更改并将冲突交由 Kernel 审核。
- **受保护的 `WORKSPACE.md` 写入**：仅 Kernel 可更新 `WORKSPACE.md`，且强制经过运行时互斥锁与 SHA-256 乐观修订校验，推理期间不持有互斥锁。
- **通用工具结果限制与 `view` 系统调用**：每次工具调用均分配唯一 UUIDv7 `call_id`。任意工具（包括 `fs.read`、`fs.list` 或自定义能力包）的超大输出都会受 `[context.view]` 统一限制（默认 **8,192 UTF-8 字节或 300 行**），完整内容存入任务私有的 `ViewStore`（有界内存缓存 + 启用持久化时落盘为 `.views.jsonl`），Agent 可通过 `view-list`、`view-read`（按行或字节偏移 seek 与限长）、`view-search`（字面量检索）和 `view-match`（按行正则匹配）按需查看，且每次查询均复核权限撤销。`fs.read` 同时保留可选 `offset` 参数以支持轻量分块读取；`fs.write` 使用同一字节/行上限与 SHA-256 修订校验。跨工作区传输（`share.copy`、`share.move`）与 `verify.asset` 在模型上下文之外原生搬运大文件与二进制资源。
- **显式独占文件写锁**：Agent 与宿主可通过规范路径上的独占写锁协调并发写入（允许并发读取）。取消任务时会等待正在进行的操作安全结束后再释放锁。

### 4. 有界上下文压缩、私有回溯与会话检查点
- **结构化不可变消息日志**：由 `mixia-history` 驱动，每个 Agent 将结构化内容块（文本、工具调用、按调用 ID 分组的工具结果、引用等）写入私有追加写 JSON Lines 日志，支持按游标双向分页与字面量检索。
- **确定性压缩 + 精确回溯**：上下文逼近预算时，运行时保留固定指令、当前任务要求与近期完整交互，将更早记录压缩为带源引用的有界摘要。Agent 可通过 `context-list`、`context-search` 与 `context-read` 按需回溯自己的历史原文，回溯严格限定在当前任务内并重新检查被撤销的权限。
- **明文会话检查点与安全清理**：客户端可通过 `session.list` 查看检查点、通过 `session.resume` 携带原 Kernel 历史在原工作区恢复新任务树（不重放未完成调用，也不恢复旧权限），或通过 `history.delete` 永久删除非活跃会话及其全部日志。

### 5. 无头 JSON-RPC 2.0 本地 API
- **标准 JSON-RPC 2.0（JSON Lines 帧格式）**：stdin/stdout 每行一条 UTF-8 JSON 消息，全链路 Zod 校验，提供 25 个标准方法、标准 JSON-RPC 2.0 错误码（`-32700`..`-32603`）与 Mixia 服务端错误码（`-32000`..`-32010`），完整支持无响应通知（Notification）与批量请求（Batch）。
- **实时可观测性与心跳探活**：运行时事件通过 `runtime.event` 通知实时推送（`task_*`、`ability_*`、`tool_*`、`lock_*`、`workspace_*`）。挂起的 `task.wait` 不会阻塞并发的 `server.heartbeat`、`permission.decide`、`task.cancel` 或查询请求。
- **客户端掌控交互与展示**：服务端不监听任何网络端口，不在 stdout 输出横幅或交互提示，可轻松集成至终端 UI、桌面应用、IDE 插件或自动化编排系统。

### 6. 多模型适配、Worker 预设与技能扩展
- **精简默认与可扩展 Worker 预设**：默认仅内置 **`common`** 与 **`config-global`** 两个 Worker 预设，保持核心精简中立。用户可按需在 `$DATA_DIR/workers/` 与 `$DATA_DIR/skills/` 中自由定义任意专业角色、独立模型、生成参数、兼容能力过滤与 `SKILL.md` 技能说明。
- **可插拔模型适配器**：内置 OpenAI Responses API（`openAI`）与 OpenAI 兼容 Chat Completions（`chatCompletions`）适配器，同时暴露简洁的 `Model` / `Executor` 契约用于接入自定义模型或编写无网络依赖的确定性测试。

---

## 系统架构

```text
                       用户应用（Web / 桌面端 / IDE 插件）
                                        │
                                    (Web API)
                                        ▼
                  ┌──────────────────────────────────────────────┐
                  │         mixia-daemon（独立配套项目）          │
                  │  版本管理 · Kernel 进程托管与保活             │
                  │  Web API 网关 · server.heartbeat 健康监控     │
                  └──────────────────────┬───────────────────────┘
                                         │ (基于 stdio 的 JSON-RPC 2.0)
                                         ▼
                         ┌───────────────┴───────────────┐
                         │                               │
                     Kernel A                        Kernel B
                         │                               │
                ┌────────┴────────┐             ┌────────┴────────┐
                │                 │             │                 │
            Worker A1         Worker A2     Worker B1         Worker B2
                │
          ┌─────┴─────┐
          │           │
     Worker A1.1  Worker A1.2

═════════════════════════════════════ Mixia Runtime ═════════════════════════════════════

   系统调用分发器       ·   事件驱动调度器       ·   任务注册表与信箱
   能力目录            ·   运行时鉴权引擎       ·   上下文压缩与 ViewStore
   工作区管理器         ·   独占文件锁管理器     ·   模型路由与事件流

═════════════════════════════════════════════════════════════════════════════════════════

       Workspace A                 Workspace B                Global Workspace
    (项目文件, WORKSPACE.md)    (项目文件, WORKSPACE.md)      (全局共享素材与模板)
```

### 生态分层：`mixia-core` 与 `mixia-daemon`

Mixia 将无头 Agent 内核与面向网络的服务管理解耦为两个独立项目：

- **`mixia-core`** *（本仓库）* — 无头多 Agent 运行时，仅通过本地 stdio 提供 JSON-RPC 2.0（JSON Lines）接口、不监听任何网络端口。Kernel 及其所有 Worker 协作运行在**同一个 Node.js 进程**内，且**所有任务均可中断**并持久化检查点、历史日志与 `ViewStore`；负责系统调用、权限强制、工作区管理以及（第 9 阶段）Git `worktree` 隔离与单工作区 Docker `node:vm` Ability Server。
- **`mixia-daemon`** *（独立项目）* — 作为受信任的本地 stdio 守护进程运行在 `mixia-core` 之上，负责管理 `mixia-core` 版本、持续托管 Kernel 进程、**在 Kernel 进程崩溃时自动拉起并通过 `session.resume` 恢复任务**（结合进程退出监听与 `server.heartbeat` 探活），并向上层用户应用（Web 界面、桌面端、IDE 插件与自动化集成）提供 Web API。

### Monorepo 包结构

Mixia 由 7 个 TypeScript Yarn Classic Workspace 包组成，采用严格的项目引用且无循环依赖：

| 包名 | 职责 |
|---|---|
| [`mixia-core`](packages/mixia-core) | 独立于模型与界面的核心运行时：契约、Zod 4 Schema、任务注册表、调度器、系统调用、鉴权、工作区、文件锁、压缩与回溯 |
| [`mixia-history`](packages/mixia-history) | 通用类型化追加写 JSON Lines 流、序列索引、双向游标分页与字面量搜索 |
| [`mixia-cli`](packages/mixia-cli) | 基于 stdio 的无头 JSON-RPC 2.0 服务端、进程租约、25 个 API 方法（含 `server.heartbeat`）与依赖装配 |
| [`mixia-config`](packages/mixia-config) | `$DATA_DIR` 初始化、内置模板、TOML 解析校验、Worker/技能加载与受控的 `config.global` 能力包 |
| [`mixia-fs`](packages/mixia-fs) | 有界 UTF-8 文件操作（`fs.*`）、锁工具、可恢复回收站与 SHA-256 资产校验（`verify.asset`） |
| [`mixia-share`](packages/mixia-share) | 带方向权限校验的跨工作区原生文件传输（`share.copy`、`share.move`），无损保留二进制内容 |
| [`mixia-openai`](packages/mixia-openai) | OpenAI Responses API 与 OpenAI 兼容 Chat Completions 适配器，负责结构化消息转换与用量上报 |

---

## 快速开始

### 环境要求

- **Node.js** `>= 22.18`
- **Yarn Classic** (`1.22.x`)

### 1. 安装依赖并构建

```bash
yarn install --frozen-lockfile
yarn build
```

### 2. 初始化私有数据目录

首次运行需初始化 `$DATA_DIR`，写入默认 `config.toml`、`SOUL.md`、`memory.md`、Worker 模板、示例技能及 `global` 工作区（重复执行会保留已有修改）：

```powershell
$DATA_DIR = Join-Path $PWD ".mixia"
node packages/mixia-cli/bin.js --init --path $DATA_DIR
```

> 若已将 `mixia` 加入 `PATH`，也可直接运行 `mixia --init --path $DATA_DIR` 与 `mixia --path $DATA_DIR website`。

### 3. 配置模型提供商并启动服务

**OpenAI Responses API：**

```powershell
$env:OPENAI_API_KEY = "<your-api-key>"
node packages/mixia-cli/bin.js --path $DATA_DIR website
```

**OpenAI 兼容 Chat Completions 接口：**

```powershell
$env:MIXIA_CHAT_ENDPOINT = "https://your-provider.example/v1/chat/completions"
$env:MIXIA_MODEL = "your-model-name"
$env:MIXIA_CHAT_KEY = "<optional-api-key>"
node packages/mixia-cli/bin.js --path $DATA_DIR website
```

可选设置 `MIXIA_INPUT_PRICE` 与 `MIXIA_OUTPUT_PRICE`（每百万 Token 单价）以启用费用统计与预算限制。`OPENAI_API_KEY` 绝不会被转发给 `MIXIA_CHAT_ENDPOINT`。完整 TOML 配置、Worker 预设与上下文预算说明见 [docs/configuration.md](docs/configuration.md)。

### 4. 使用 `server.heartbeat` 检查连接

无需配置 API Key 即可通过 stdin 发送一条 JSON-RPC 2.0 心跳请求验证服务可用性：

```json
{"jsonrpc":"2.0","id":1,"method":"server.heartbeat"}
```

服务端会立即在 stdout 返回一行 JSON-RPC 2.0 响应：

```json
{"jsonrpc":"2.0","result":{"status":"ok","time":1797321600000,"uptime_ms":42,"active_tasks":0,"pending_permissions":0},"id":1}
```

任务运行期间请保持 stdin 打开；关闭 stdin 会自动取消活跃 Kernel 并在排空所有待处理回复后干净退出。

### 示例项目

在 `.mixia/workspaces/global` 中放入一个素材文件（例如 `logo.svg`），然后向 stdin 发送如下请求启动多 Worker 协作任务：

```json
{"jsonrpc":"2.0","id":2,"method":"kernel.start","params":{"workspace_id":"website","prompt":"Build a responsive landing page using logo.svg from global storage. Delegate design and implementation separately. Request share.copy.global.workspace for the transfer. Inspect the result, request any corrections, and update WORKSPACE.md."}}
```

通过 stdout 监听 `runtime.event` 通知，随时用 `server.heartbeat` 检测服务健康状态，用 `permission.list` 与 `permission.decide` 处理权限申请，用 `task.report` 获取最终交付物及 Token/费用汇总。生成文件保存在 `.mixia/workspaces/website`。

---

## 嵌入 Mixia

你可以将 `mixia-core` 直接嵌入任意 Node.js / TypeScript 应用，无需启动 CLI 子进程，只需通过核心契约注入模型适配器、能力包、预设、技能或自定义 `executor`：

```ts
import { createRuntime } from 'mixia-core'
import { filesystem, verification } from 'mixia-fs'
import { sharing } from 'mixia-share'
import { openAI } from 'mixia-openai'

const model = 'gpt-4.1-mini'
const runtime = createRuntime({
    directory: '.mixia/workspaces',
    model,
    models: { [model]: openAI() },
    limits: { depth: 4, concurrency: 3, rounds: 40, tokens: 100_000 },
})

runtime.catalog.register(filesystem(runtime.storage))
runtime.catalog.register(verification(runtime.storage))
runtime.catalog.register(sharing(runtime.storage))

if (!runtime.storage.list().includes('demo')) {
    runtime.storage.create('demo')
}

const tid = runtime.start(
    'demo',
    'Summarize the project files and record key findings in WORKSPACE.md.',
    ['fs.list.workspace', 'fs.read.workspace'],
)

const result = await runtime.wait(tid)
console.log(result)
```

- **订阅实时事件**：在启动任务前遍历 `runtime.stream(signal)` 以接收 `RuntimeEvent`。
- **交互式权限审批**：监听目标为 `user` 的 `ability_requested` 事件，调用 `runtime.requests()` 查看详情并用 `runtime.decide(requestId, approved)` 做出决定。
- **注册自定义能力包**：为工具参数提供 Zod 4 `z.strictObject(...)` 定义，运行时会自动生成模型 JSON Schema 并在鉴权前完成严格参数校验。
- **无网络确定性测试**：传入 `executor` 回调替代真实模型，即可编写可重复的推理轮次、工具调用、提权审批与返工评审测试。

---

## 安全与运行时边界

Mixia 致力于提供清晰、可审计的信任边界：

- **单目录单运行时**：CLI 启动时获取 `.cli.pid` 进程租约；如需并发运行多个 Kernel，请在同一个运行时内调用 `kernel.start` / `runtime.start`。不同信任边界请使用独立的 `MIXIA_HOME`。
- **运行时边界而非操作系统沙箱**：路径检查会拦截目录穿越、绝对路径、非法文件名以及符号链接/联接点逃逸，锁、互斥与能力校验保护经由 Mixia 执行的全部操作；但外部宿主进程仍可直接访问磁盘，因此请妥善保管 `$DATA_DIR` 且勿加载不受信任的能力包。
- **本地私有持久化**：历史日志（`history/`）和会话检查点（`workspaces/.runtime/`）以受限权限（`0o700`/`0o600`）明文存储。恢复会话仅将 Kernel 历史带入新任务树，不会重放未完成调用或自动恢复旧权限。
- **纯本地无头运行**：CLI 不开启任何网络监听端口，且默认禁用 Shell 与脚本执行能力包。
- **运行特性说明**：取消与超时依赖协作式工具实现；在途模型请求可能在用量回传前略微超出 Token/费用预算；本地工作区快照、合并与文件操作为同步执行。

---

## 项目进度与路线图

- **第 1–5 阶段（核心运行时、系统调用、能力体系、工作区、文件系统与共享传输）**：已完成并通过自动化单元测试。
- **第 6–7 阶段（模型适配器与无头 JSON-RPC 2.0 服务端）**：已完成 7 个包与 25 个 JSON-RPC 2.0 方法，并通过脚本化模型响应与单元测试验证。
- **第 8 阶段（持久化、上下文压缩与回溯）**：已实现会话检查点、恢复/删除、确定性压缩、持久化工具结果视图（`view-*`）与受权限校验的私有回溯。
- **第 9 阶段（设计已完成 — Git Worktree、Docker 工作区容器与 `node:vm` 热重载）**：将常规工作区升级为独立 Git 仓库并基于 `git worktree` 实现 `fork`；在每个工作区独立的标准 Docker 容器内通过 Node.js `node:vm` 热重载运行 Ability Server；并在权限变更时基于 Linux 挂载传播（宿主机 `rshared` → 容器 `rslave`）动态重定义容器的数据卷边界（详见 [docs/design/access.md](docs/design/access.md#76-container-runtime-and-dynamic-mount-boundaries)）。
- **后续里程碑**：基于真实模型提供商完成多 Worker 网站 MVP 实测、推进第 9 阶段 Git/Docker/`node:vm` 落地、长会话压缩基准评估以及面向客户端的机器可读 Schema 发布。

详细阶段状态与验证记录请参阅 [docs/plan.md](docs/plan.md#15-implementation-roadmap)。

---

## 文档索引

| 文档 | 内容概览 |
|---|---|
| [API 参考（JSON-RPC 2.0）](docs/api.md) | 协议规范、错误码、通知、批量请求、`server.heartbeat` 与全部 25 个方法 |
| [数据目录与配置](docs/configuration.md) | `$DATA_DIR` 结构、`config.toml`、上下文预算、Worker、技能与 `config.global` |
| [架构与路线图](docs/plan.md) | 包划分、各阶段进度、验证记录、场景清单与下一步计划 |
| [Agent、任务与系统调用](docs/design/agents.md) | Kernel/Worker 模型、任务生命周期、交付物、递归委派与核心系统调用 |
| [能力、工作区与文件系统](docs/design/access.md) | 权限层级、提权、撤销、工作区 Fork/三方合并与文件锁 |
| [上下文、调度与模型抽象](docs/design/runtime.md) | 上下文装配、信箱投递、调度限制、事件流与模型/技能抽象 |
| [上下文压缩与回溯](docs/design/compression.md) | 不可变消息日志、确定性压缩策略与带权限复核的向后回溯 |
| [开发与贡献规范](AGENTS.md) | 项目边界、函数式与模块化编码规范、验证流程、README 同步与 Commitizen 检查 |

---

## 开发与贡献

Mixia 遵循严格的函数式与模块化工程规范，并由 TypeScript、ESLint（零警告）、Prettier 与 Commitizen 强制保障：

- 仅使用纯函数、函数组合与类型化工厂——禁止类（class）与继承
- 扁平控制流（禁止循环或条件嵌套），所有控制语句体必须使用大括号并换行
- 单一职责模块且单文件不超过 300 行，每个函数与导出均配有描述性注释
- 功能、架构、API、包结构、配置或项目状态变更时同步更新 `README.md` 与 `README.zh-CN.md`
- 提交信息须通过 Commitizen 校验（`cz check --message "<message>"`）

```bash
yarn typecheck      # 构建并类型检查全部 TypeScript 项目引用
yarn format         # 自动修复 ESLint 问题并运行 Prettier 格式化
yarn lint           # 运行 ESLint（--max-warnings 0，含自定义文档与控制流规则）
yarn format:check   # 检查全仓库 Prettier 代码风格
yarn test           # 构建全部包并运行 Node.js 单元测试套件
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
