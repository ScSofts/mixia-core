<div align="center">

# Mixia

通过系统调用协调多个 AI 智能体的无头 Node.js 运行时。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-10%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) · **简体中文**

[为什么选择 Mixia](#为什么选择-mixia) · [快速开始](#快速开始) · [使用指南](#使用指南) · [系统架构](#系统架构) · [文档索引](#文档索引) · [开发](#开发)

</div>

## 为什么选择 Mixia？

Kernel 负责任务分配和验收。例如，构建网站时，可以让一个 Worker 修改页面，另一个 Worker 以只读权限审查成果。

- 每次调用工具时，Mixia 都会检查权限，写入时会锁定文件。
- Worker 可以共享项目文件，各自的对话保持私密。
- Kernel 可以要求 Worker 在原任务上返工，保留任务历史。

## 快速开始

使用 **Node.js 22.18+**、**Yarn Classic 1.22.x** 和 Bash，在仓库根目录执行以下命令。以下步骤无需模型 API 密钥。

```bash
yarn install --frozen-lockfile
yarn build
DATA_DIR="$PWD/.mixia"
yarn daemon init --path "$DATA_DIR"
yarn daemon run --path "$DATA_DIR" --detach
yarn daemon status
```

初始化会补齐缺失文件并保留已有修改。守护进程就绪后，`run --detach` 和 `status` 各输出一行 JSON，以下为节选。

```json
{"running":true,"state":"ready","mode":"direct","pid":10272,"core_pid":10272,"url":"http://127.0.0.1:4789"}
```

使用实际状态输出中的 `url` 检查网关。

```bash
BASE_URL="http://127.0.0.1:4789"
curl -fsS "$BASE_URL/healthz"
```

网关运行正常时会返回 `{"status":"ok"}`。

省略 `--detach` 可在前台运行。使用 npm 时，运行 `MIXIA_HOME="$DATA_DIR" npm run daemon -- run --detach`。参见[完整命令与预期输出](docs/daemon.md#manage-a-local-daemon)。

## 使用指南

### 列出工作区

向运行中的守护进程发送需要身份验证的 JSON-RPC 请求。此示例通过标准输入将自动生成的令牌传给 curl。

```bash
printf 'Authorization: Bearer %s\n' "$(<"$DATA_DIR/daemon/auth.token")" |
  curl -fsS "$BASE_URL/v1/rpc" -H @- -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"workspace.list"}'
```

新初始化的数据目录包含一个项目工作区。

```json
{"jsonrpc":"2.0","result":["default"],"id":1}
```

### 运行模型任务

1. 编辑 `$DATA_DIR/config.toml`，在顶层设置 `model`，在 `[provider]` 中选择[适配器](docs/configuration.md#model-provider)并填写对应的 `api_key`。
2. 运行 `yarn daemon restart`，使用返回的 URL 重新连接。
3. 按照 [JSON-RPC 示例](docs/api.md#example-exchange) 启动 Kernel、处理权限请求并等待结果。

### 管理守护进程

编辑 `$DATA_DIR/daemon/daemon.toml` 可修改监听地址、端口和工作区。

| 命令 | 预期结果 |
|---|---|
| `yarn daemon status` | 返回包含运行状态、监听地址和进程 ID 的 JSON |
| `yarn daemon restart` | 重新加载配置并返回新的守护进程和核心进程 PID |
| `yarn daemon stop` | 等待任务收尾后停止，返回 `"running":false` 和 `"state":"stopped"` |
| `yarn daemon logs` | 读取 `$DATA_DIR/logs/{daemon,kernels,workers}/` 下脱敏后的最新日志（支持 `--category`、`--level`、`--limit`） |

这些命令优先使用 `--path`，其次是 `MIXIA_HOME`，最后是当前目录下上次启动时使用的数据目录。

### 示例项目

如需[通过 stdio 构建网站](docs/clients.zh-CN.md#示例项目)，请先停止守护进程，再使用同一份 `config.toml` 启动 CLI。

```bash
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

CLI 不显示提示符，每行接收一条 JSON-RPC 请求。

## 系统架构

客户端通过 HTTP 或 WebSocket 连接 `mixia-daemon`，也可以通过 stdio 直接连接 `mixia-cli`。两种方式都使用 JSON-RPC 2.0，并直接承载 `mixia-core`。

- **守护进程**负责身份验证、中断会话恢复，并直接承载核心运行时来管理独立的 Kernel 进程与可复用的 Worker 进程池。
- **Kernel 与 Worker 进程**各自运行独立的智能体循环并管理自身的对话状态；空闲 Worker 进程在接收新任务时会替换其上下文与能力权限后再执行推理。
- **核心运行时、扩展包和模型适配器**统一强制校验权限、文件锁与工作区边界，提供文件、跨工作区传输以及可选的 Docker 沙箱执行能力（`mixia-sandbox`，支持 Bash、Python 与 Node.js）和模型访问。每个 Worker 槽位绑定独立容器并通过显式 `lock_scopes` 挂载可写子目录（保护 `WORKSPACE.md` 与 `workspace-config.toml`），Kernel 仅拥有工作区只读沙箱与容器内临时 `tmpfs`。

请妥善保管数据目录。会话历史以明文保存。Mixia 的权限检查仅约束通过运行时执行的操作，宿主机上的其他进程仍可直接访问文件。

## 文档索引

| 主题 | 参考资料 |
|---|---|
| 启动和配置 | [守护进程](docs/daemon.md) · [模型、Worker 和技能](docs/configuration.md) |
| 客户端集成 | [JSON-RPC API](docs/api.md) · [stdio 示例](docs/clients.zh-CN.md) · [嵌入 Node.js](docs/clients.zh-CN.md#嵌入-mixia) |
| 内部设计 | [任务与系统调用](docs/design/agents.md) · [权限与文件](docs/design/access.md) · [调度](docs/design/runtime.md) · [上下文与回溯](docs/design/compression.md) |
| 项目进展 | [包结构与路线图](docs/plan.md) · [贡献指南](AGENTS.md) |

## 开发

### 环境要求与初始化

本项目使用 **Node.js 22.18+** 和 **Yarn Classic 1.22.x**，在 10 个工作区之间启用严格的 TypeScript Project References。

```bash
yarn install --frozen-lockfile
yarn build
```

### 工作区结构

| 分层 | 包路径 | 职责 |
|---|---|---|
| 核心层 | `packages/core/mixia-core`、`mixia-config`、`mixia-history`、`mixia-rpc` | 运行时调度、独立进程 Kernel/Worker 循环、TOML 配置加载、历史流存储与 JSON-RPC 2.0 传输 |
| 扩展包 | `packages/packs/mixia-fs`、`mixia-share`、`mixia-sandbox` | 文件操作、文件锁、资产校验、跨工作区传输以及基于 Docker 的 Bash/Python/Node.js 沙箱执行 |
| 模型适配器 | `packages/providers/mixia-openai` | OpenAI Responses 与 Chat Completions 协议适配器 |
| 应用层 | `packages/apps/mixia-daemon`、`mixia-cli` | 直接托管核心的守护进程与 HTTP/WebSocket 网关、独立的 `kernel.ts`/`worker.ts` 入口以及独立 stdio CLI |
| 测试与工具 | `tests/`、`tooling/eslint/` | `node:test` 单元与集成测试、进程测试夹具以及自定义 ESLint 文档校验规则 |

### 常用脚本

| 命令 | 说明 |
|---|---|
| `yarn build` | 按依赖顺序编译全部 10 个工作区（`tsc -b`） |
| `yarn typecheck` | 执行全工作区严格 TypeScript 类型检查（`tsc -b --pretty false`） |
| `yarn format` | 自动修复 Lint 问题（`eslint . --fix --max-warnings 0`）并使用 Prettier 格式化 |
| `yarn lint` | 对所有 `.ts`、`.js` 和 `.mjs` 文件运行 ESLint，不允许存在任何警告 |
| `yarn format:check` | 检查 Prettier 代码格式，不修改文件 |
| `yarn test` | 构建全部工作区并运行完整的 `node --test` 测试套件 |
| `yarn daemon <cmd>` | 构建并运行守护进程 CLI（`init`、`run`、`status`、`restart`、`stop`、`logs`） |
| `yarn start` | 构建并启动独立的 stdio JSON-RPC 服务（`mixia-cli`） |

构建后也可以单独运行某个测试文件：

```bash
yarn build
node --test tests/worker-pool.test.mjs
```

### 编码规范与验证流程

项目通过 [eslint.config.mjs](eslint.config.mjs) 和 [AGENTS.md](AGENTS.md) 强制执行架构与静态检查约束：

- **函数式模块化**：使用函数、组合与带类型的工厂实现功能，禁止使用类和继承。
- **扁平控制流**：禁止在循环或条件语句中直接嵌套另一层循环或条件语句；通过守卫语句、提前返回和具名辅助函数保持逻辑扁平，并始终使用花括号。
- **小文件与完整注释**：单文件不超过 300 行，每个函数和导出上方都需提供描述性注释，重要接口与契约需编写 JSDoc；禁止使用行内 ESLint 禁用注释。
- **运行时边界**：保持 `mixia-core` 独立于模型适配器、扩展包和交互界面；权限、任务归属、路径隔离与取消均在运行时代码中强制执行，不依赖提示词。

推荐的开发与提交前验证顺序：

1. 每个实现阶段完成后运行 `yarn typecheck`。
2. 在 `tests/` 下补充或更新针对新行为与关键失败路径的聚焦测试。
3. 提交前依次执行格式化、静态检查与全量测试：

```bash
yarn format
yarn lint
yarn format:check
yarn test
```

4. 如架构、命令、包结构或配置有变更，同步更新 `README.md` 与 `README.zh-CN.md`，并使用 Commitizen 校验提交信息（`cz check --message "<message>"`）。

## 开源协议

[MIT](LICENSE)
