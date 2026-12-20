<div align="center">

# Mixia

### 受操作系统启发的、基于系统调用的无头自治 AI Agent 运行时

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-9%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**运行时代码级安全强制 · 层级任务委派 · 隔离工作区 · 私有有界上下文回溯**

[English](README.md) · **简体中文**

[为什么选择 Mixia](#为什么选择-mixia) · [核心特性](#核心特性) · [系统架构](#系统架构) · [使用指南](#使用指南) · [嵌入 Mixia](#嵌入-mixia) · [文档索引](#文档索引)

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
- **精简稳定的编排原语**：Agent 通过统一系统调用协作——包括 `spawn`、`wait`（`all` / `any`）、`send`、`kill`、`call`、`call-batch`、`batch`、`review`、`submit`、`ability-*`、`context-*`、`view-*`、`knowledge-*`，以及仅限 Kernel 调用的 `todos`。
- **结构化交付物与原地修订**：Worker 结束当前轮次时提交结构化交付物（`summary`、`artifacts`、`verification`、`remaining_issues`）。父任务可验收关闭，或通过 `send` 给出具体修改意见，在同一 `tid` 上恢复该 Worker 继续执行。
- **非阻塞事件驱动调度**：等待子任务、文件锁或权限审批时自动释放推理槽位。最大任务深度、总并发数、单模型并发、活跃任务数、推理轮次、Token 与费用预算均可在宿主侧统一配置并沿任务树生效。

### 2. 基于能力的能力包与运行时鉴权
- **层级能力树**：能力按包组织（如 `fs.read.workspace`、`fs.write.global`、`share.copy.global.workspace`、`config.global.update`）。宽泛授权在授予时刻即展开为已注册的叶子能力，避免后续新注册工具悄悄扩大既有权限。
- **按链路向上提权**：Worker 调用 `ability-require` 时，运行时将请求路由至持有相应权限的最近祖先；若祖先均无该权限，则经由 Kernel 上报给用户。批准后的权限仅沿请求路径向下授予，不会扩散至兄弟任务。
- **即时递归撤销**：撤销能力后立即刷新模型可见工具列表，使受影响的整棵后代子树权限失效，拦截排队中的未授权调用，并安全中断支持取消的运行中工具。
- **Zod 4 强契约边界**：每个扩展工具均使用严格的 Zod 对象（`z.strictObject(...)`）声明参数。运行时自动派生面向模型的 JSON Schema，在鉴权前校验参数，并根据具体参数动态解析所需能力。

使用 `call` 传入 `{name, args}` 调用已授权的能力工具。使用 `call-batch` 传入 `{calls: [{name, args}, ...]}`，在一次推理中按顺序调用最多 20 个工具。每一步均会检查当前权限。

### 3. 工作区、分支快照、三方合并与文件锁
- **隔离工作区 + 单例 `global` 共享库**：常规工作区隔离项目文件与 `WORKSPACE.md`，同一工作区内可并行运行多个共享文件但对话与任务树完全独立的 Kernel；全局唯一的 `global` 工作区保存可复用模板、素材与参考库，访问受显式全局能力管控。
- **无需 Git 的 Fork 与三方合并**：只有用户可通过运行时 API 管理工作区。用户可调用 `workspace.fork`（复制普通文件与 `WORKSPACE.md`，不带入运行中任务、锁与授权）并在后续通过基于共同祖先的三方比对调用 `workspace.merge`，自动合并无冲突更改并将冲突交由用户审核。
- **受保护的 `WORKSPACE.md` 写入**：仅 Kernel 可更新 `WORKSPACE.md`，且强制经过运行时互斥锁与 SHA-256 乐观修订校验，推理期间不持有互斥锁。
- **全文件视图、分页读取与 `batch` 批量调用**：`[context.view]` 限制（默认 8,192 个 UTF-8 字节或 300 行）仅限制返回给模型的内容量，不截断底层视图范围。`fs.read` 与 `knowledge-read` 返回有界初始页（仍支持 `offset` 分页），同时将 `call_id` 绑定到当前版本的完整文件。`view-read` 通过定位读取与分块行定位访问任意位置，`view-search` 与 `view-match` 以流式扫描覆盖完整文件；每次访问都会复核权限与文件版本一致性，若文件已变更则返回 `CONFLICT`。完整读取附带 SHA-256 修订值，部分读取复用已有缓存（编辑前可设 `include_revision: true`，`fs.stat` 仅查元数据可设 `include_revision: false`）；`batch` 允许 Agent 在单次工具调用中顺序执行多条系统调用（例如一次读取文件视图的首行与末行）。
- **强制写锁**：文件修改、跨工作区传输、恢复和合并会自动一次性锁定所有写入路径。冲突时返回 `LOCKED`，允许并发读取。`fs.lock` 可跨操作保留锁，任务取消时会等待执行中的操作结束后再释放。

### 4. 有界上下文压缩、私有回溯与会话检查点
- **结构化不可变消息日志**：由 `mixia-history` 驱动，每个 Agent 将结构化内容块（文本、工具调用、按调用 ID 分组的工具结果、引用等）写入私有追加写 JSON Lines 日志，支持按游标双向分页与字面量检索。
- **确定性压缩 + 精确回溯**：上下文逼近预算时，运行时保留固定指令、当前任务要求与近期完整交互，将更早记录压缩为带源引用的有界摘要。Agent 可通过 `context-list`、`context-search` 与 `context-read` 按需回溯自己的历史原文，回溯严格限定在当前任务内并重新检查被撤销的权限。
- **明文会话检查点与安全清理**：客户端可通过 `session.list` 查看检查点、通过 `session.resume` 携带原 Kernel 历史在原工作区恢复新任务树（不重放未完成调用，也不恢复旧权限），或通过 `history.delete` 永久删除非活跃会话及其全部日志。

### 5. 无头 JSON-RPC 2.0 本地 API
- **标准 JSON-RPC 2.0（JSON Lines 帧格式）**：stdin/stdout 每行一条 UTF-8 JSON 消息，全链路 Zod 校验，提供 27 个标准方法、标准 JSON-RPC 2.0 错误码（`-32700`..`-32603`）与 Mixia 服务端错误码（`-32000`..`-32010`），完整支持无响应通知（Notification）与批量请求（Batch）。
- **实时可观测性与心跳探活**：运行时事件通过 `runtime.event` 通知实时推送（`task_*`、`ability_*`、`tool_*`、`lock_*`、`workspace_*`）。挂起的 `task.wait` 不会阻塞并发的 `server.heartbeat`、`permission.decide`、`task.cancel` 或查询请求。
- **客户端掌控交互与展示**：服务端不监听任何网络端口，不在 stdout 输出横幅或交互提示，可轻松集成至终端 UI、桌面应用、IDE 插件或自动化编排系统。

### 6. 多模型适配、Worker 预设与技能扩展
- **精简默认与可扩展 Worker 预设**：默认仅内置 **`common`** 与 **`config-global`** 两个 Worker 预设，保持核心精简中立。用户可按需在 `$DATA_DIR/workers/` 与 `$DATA_DIR/skills/` 中自由定义任意专业角色、独立模型、生成参数、兼容能力过滤与 `SKILL.md` 技能说明。
- **可插拔模型适配器**：内置 OpenAI Responses API（`openAI`）与 OpenAI 兼容 Chat Completions（`chatCompletions`）适配器，同时暴露简洁的 `Model` / `Executor` 契约用于接入自定义模型或编写无网络依赖的确定性测试。

---

## 系统架构

```text
多客户端（CLI、Web UI、IDE、脚本）
                    |
    HTTP + WebSocket JSON-RPC 2.0（Bearer 鉴权 / 一次性 WS 票据）
                    |
          mixia-daemon (packages/apps/mixia-daemon)
          |-- 目录初始化（init）、secrets.env 与 auth.token
          |-- 核心版本注册表与支持自动回滚的排空热切换
          |-- 心跳探测、指数退避重启、熔断器与对账钩子
          +-- 多客户端事件广播与中断会话恢复追踪
                    |
          基于 stdio 的双向 JSON-RPC 2.0（mixia-rpc）
                    |
          mixia-cli / mixia-core (Node.js)
          |-- 独立 Kernel 进程与共享 Worker 进程池
          |-- 调度器、系统调用、权限与私有历史
          |-- 受信任的工具与私有进程间通信
          +-- 工作区管理与共享写锁
              |-- 项目 A（文件与 WORKSPACE.md）
              |-- 项目 B（文件与 WORKSPACE.md）
              +-- 全局素材与模板
```

### 生态分层：`mixia-core` 与 `mixia-daemon`

Mixia 将无头 Agent 内核与宿主生命周期及面向网络的服务监管清晰解耦：

- **`mixia-core` / `mixia-cli`** 基于 `mixia-rpc` 通过本地 stdio 提供精简的无头 JSON-RPC 2.0 服务。每个 Kernel 和每个已分配的 Worker 各用一个独立的 Node.js 子进程执行模型决策。主进程负责调度、私有历史、权限、受信任的工具和工作区写锁；嵌入模式默认在宿主进程执行回调。
- **`mixia-daemon`** 负责数据目录初始化（`init`）、托管密钥文件（`secrets.env`）、Bearer 令牌鉴权与一次性 WebSocket 票据、`mixia-core` 版本注册表与带自动回滚的排空切换、子进程心跳监督、对账与崩溃恢复（绝不自动重放中断副作用），以及支持多客户端并发的 HTTP + WebSocket JSON-RPC 2.0 网关。

### Monorepo 包结构

Mixia 由 9 个按架构分层组织的 TypeScript Yarn Classic Workspace 包组成（`packages/core/*`、`packages/packs/*`、`packages/providers/*`、`packages/apps/*`），采用严格的项目引用且无循环依赖：

| 分层 | 包名 | 职责 |
|---|---|---|
| Core | [`mixia-history`](packages/core/mixia-history) | 通用类型化追加写 JSON Lines 流、序列索引、双向游标分页与字面量搜索 |
| Core | [`mixia-rpc`](packages/core/mixia-rpc) | 双向 JSON-RPC 2.0 JSON Lines 传输层：有界帧读取、`rpc.hello` 能力协商、超时、`rpc.cancel`、排空与流背压 |
| Core | [`mixia-core`](packages/core/mixia-core) | 独立于模型与界面的核心运行时：契约、Zod 4 Schema、任务注册表、调度器、系统调用、鉴权、工作区、文件锁、压缩与回溯 |
| Core | [`mixia-config`](packages/core/mixia-config) | 运行时 TOML 解析校验、Worker/技能加载与受控的 `config.global` 能力包 |
| Packs | [`mixia-fs`](packages/packs/mixia-fs) | 有界 UTF-8 文件操作（`fs.*`）、锁工具、可恢复回收站与 SHA-256 资产校验（`verify.asset`） |
| Packs | [`mixia-share`](packages/packs/mixia-share) | 带方向权限校验的跨工作区原生文件传输（`share.copy`、`share.move`），无损保留二进制内容 |
| Providers | [`mixia-openai`](packages/providers/mixia-openai) | OpenAI Responses API 与 OpenAI 兼容 Chat Completions 适配器，负责结构化消息转换与用量上报 |
| Apps | [`mixia-cli`](packages/apps/mixia-cli) | 基于 `mixia-rpc` 的精简无头 JSON-RPC 2.0 stdio 核心服务端、`.cli.pid` 租约、`server.drain` 与全部核心 API |
| Apps | [`mixia-daemon`](packages/apps/mixia-daemon) | 宿主生命周期管理：`init` 初始化、`secrets.env`、Bearer 鉴权、核心版本注册/切换、进程监督、崩溃恢复与 HTTP + WebSocket 网关 |

---

<a id="快速开始"></a>

## 使用指南

请在仓库根目录使用 Bash 运行以下命令。需要 **Node.js 22.18+** 和 **Yarn Classic 1.22.x**。检查守护进程和列出工作区无需模型 API 密钥。

### 1. 构建并初始化私有数据目录

```bash
yarn install --frozen-lockfile
yarn build
DATA_DIR="$PWD/.mixia"
yarn daemon init --path "$DATA_DIR"
```

构建成功时可能没有输出。初始化完成后，stderr 会显示数据目录的绝对路径。

```text
Initialized Mixia home /home/sam/mixia/.mixia
```

Mixia 根据已校验的默认值和预设生成根目录、Worker 和守护进程的 TOML 文件。重复初始化会保留已有修改。在 [daemon/daemon.toml](docs/configuration.md) 中设置监听地址、端口和工作区。如需执行模型任务，请在启动前将 `OPENAI_API_KEY` 或兼容接口的地址和密钥写入 `$DATA_DIR/daemon/secrets.env`。

### 2. 启动守护进程并检查状态

```bash
yarn daemon run --path "$DATA_DIR" --detach
yarn daemon status
```

每条命令输出一行 JSON。确认 `running` 为 `true`，且 `state` 为 `"ready"`。以下节选显示连接所需的字段。实际路径、进程 ID 和分配的端口可能不同。

```json
{"running":true,"state":"ready","pid":10272,"core_pid":14428,"url":"http://127.0.0.1:4789","home":"/home/sam/mixia/.mixia"}
```

如需前台运行，请省略 `--detach`。终端会显示监听地址和令牌文件路径，按 Ctrl+C 即可退出。每个数据目录只运行一个实例。参见[完整输出及 npm 等效命令](docs/daemon.md#manage-a-local-daemon)。

使用 npm 时，依次运行 `MIXIA_HOME="$DATA_DIR" npm run daemon -- init`、`MIXIA_HOME="$DATA_DIR" npm run daemon -- run --detach` 和 `npm run --silent daemon -- status`。

### 3. 发送第一个请求

请使用自己的守护进程返回的 URL。以下示例使用默认回环地址和自动生成的令牌文件。

```bash
BASE_URL="http://127.0.0.1:4789"
curl -fsS "$BASE_URL/healthz"
```

```json
{"status":"ok"}
```

通过需要身份验证的 JSON-RPC 列出工作区。令牌经 stdin 传给 curl。

```bash
printf 'Authorization: Bearer %s\n' "$(<"$DATA_DIR/daemon/auth.token")" |
  curl -fsS "$BASE_URL/v1/rpc" -H @- -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"workspace.list"}'
```

新初始化的数据目录会返回默认工作区。如需执行模型任务，请通过同一接口调用 [`kernel.start`、`task.wait` 并处理权限请求](docs/api.md#example-exchange)。

```json
{"jsonrpc":"2.0","result":["default"],"id":1}
```

### 4. 重启或停止

使用 `--path "$DATA_DIR"` 可明确指定目标。否则，CLI 会先检查 `MIXIA_HOME`，再查找当前目录下上次成功启动的数据目录。

| 命令 | 预期结果 |
|---|---|
| `yarn daemon restart` | 重新加载配置，返回就绪状态以及新的守护进程和核心进程 PID。 |
| `yarn daemon stop` | 等待核心进程收尾，返回下方的停止状态。 |
| 停止后执行 `yarn daemon status` | 返回相同的停止状态。 |

执行 `yarn daemon restart` 后的输出节选

```json
{"running":true,"state":"ready","pid":29292,"core_pid":19344,"url":"http://127.0.0.1:4789"}
```

执行 `yarn daemon stop` 后的输出

```json
{"running":false,"state":"stopped","home":"/home/sam/mixia/.mixia","pid":null,"url":null}
```

### 示例项目

如需让 Kernel 构建网站，请将 `logo.svg` 放入 `$DATA_DIR/workspaces/global`。在同一数据目录下启动独立 CLI 前，请先停止守护进程。在终端中设置模型服务密钥后，直接使用 Node 启动。

```bash
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

CLI 等待输入，每行接收一条 JSON-RPC 请求。按照 [stdio 使用示例](docs/clients.zh-CN.md) 检查心跳、提交网站任务、处理权限请求，并在 `$DATA_DIR/workspaces/website` 中查看结果。

## 嵌入 Mixia

参见 [Node.js 示例](docs/clients.zh-CN.md#嵌入-mixia)，了解如何在应用中运行 Kernel 并接入模型服务、文件系统工具和共享能力。

## 安全与运行时边界

Mixia 致力于提供清晰、可审计的信任边界：

- **单目录单运行时**：CLI 启动时获取 `.cli.pid` 进程租约；如需并发运行多个 Kernel，请在同一个运行时内调用 `kernel.start` / `runtime.start`。不同信任边界请使用独立的 `MIXIA_HOME`。
- **运行时边界而非操作系统沙箱**：路径检查会拦截目录穿越、绝对路径、非法文件名以及符号链接/联接点逃逸，锁、互斥与能力校验保护经由 Mixia 执行的全部操作；但外部宿主进程仍可直接访问磁盘，因此请妥善保管 `$DATA_DIR` 且勿加载不受信任的能力包。
- **本地私有持久化**：历史日志（`history/`）和会话检查点（`workspaces/.runtime/`）以受限权限（`0o700`/`0o600`）明文存储。恢复会话仅将 Kernel 历史带入新任务树，不会重放未完成调用或自动恢复旧权限。
- **纯本地无头运行**：CLI 不开启任何网络监听端口，且默认禁用 Shell 与脚本执行能力包。
- **运行特性说明**：取消与超时依赖协作式工具实现；在途模型请求可能在用量回传前略微超出 Token/费用预算；私有日志与检查点仍采用同步持久化。创建运行时、启动 Kernel、加载配置和执行工作区 I/O 时请使用 `await`。独立文件操作可并发进行，分支快照和合并会独占相关工作区直至清理结束。

---

## 项目进度与路线图

- **第 1–5 阶段（核心运行时、系统调用、能力体系、工作区、文件系统与共享传输）**：已完成并通过自动化单元测试。
- **第 6–7 阶段（模型适配器与无头 JSON-RPC 2.0 服务端）**：已完成 7 个包与 27 个 JSON-RPC 2.0 方法，并通过脚本化模型响应与单元测试验证。
- **第 8 阶段（持久化、上下文压缩与回溯）**：已实现会话检查点、恢复/删除、确定性压缩、持久化工具结果视图（`view-*`）与受权限校验的私有回溯。
- **第 9 阶段**已实现[文件系统写锁](docs/design/access.md#10-file-locking)（9.1）、[共享 Worker 池](docs/design/worker-and-container-sharing.md)（9.1a）、双向 `mixia-rpc` 传输层（9.3）以及 [`mixia-daemon`](docs/daemon.md)（9.4，涵盖 `init` 初始化、心跳监管、无自动重放崩溃恢复、带自动回滚的核心版本切换、`secrets.env` 隔离与多客户端 HTTP + WebSocket JSON-RPC 2.0 网关）。执行适配器（9.2）、Docker 沙箱（9.5–9.6）、Git 工作树（9.7）与特权宿主工具（9.8）将在后续推进。
- **后续里程碑**包括真实模型多 Worker 网站 MVP 验证、长会话压缩评估和机器可读的客户端 Schema。

详细阶段状态与验证记录请参阅 [docs/plan.md](docs/plan.md#15-implementation-roadmap)。

---

## 文档索引

| 文档 | 内容概览 |
|---|---|
| [守护进程参考（`mixia-daemon`）](docs/daemon.md) | 主目录 `init`、`daemon.toml`、`secrets.env`、Bearer 鉴权、版本注册/切换、崩溃恢复与 HTTP/WS 网关 |
| [API 参考（JSON-RPC 2.0）](docs/api.md) | 协议规范、错误码、通知、批量请求、`rpc.hello`、`server.heartbeat`、`server.drain` 与全部核心方法 |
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
