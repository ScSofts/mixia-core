<div align="center">

# Mixia

具备隔离工作区、细粒度权限控制与 Docker 沙箱的自主 AI 智能体。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-10%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) · **简体中文**

[为什么选择 Mixia](#为什么选择-mixia) · [快速开始](#快速开始) · [使用指南](#使用指南) · [工作原理](#工作原理) · [文档索引](#文档索引) · [开发](#开发)

</div>

## 为什么选择 Mixia？

Mixia 是一个面向真实项目协作的多智能体 AI 助手——能够拆解复杂任务、委派专项子任务、验收成果并安全执行代码，而无需将宿主机权限无限制地暴露给模型。

- **规划、委派与验收**：面向用户的 **Kernel** 智能体负责拆解目标、将子任务委派给专项 **Worker** 智能体、验收交付物，并可在同一任务上要求返工而不丢失上下文。
- **以代码而非提示词强制保障安全**：每次文件修改、命令执行与权限申请都在执行前由代码严格校验，支持原子写锁与高权限操作的用户审批。
- **隔离工作区与 Docker 沙箱**：项目文件按工作区独立存放（支持 fork/merge 与共享 `WORKSPACE.md`）。Worker 可在加固的 Docker 沙箱中运行 Bash、Python 和 Node.js，默认只读并仅挂载显式授权的可写目录。
- **无头协议接口**：通过 HTTP、WebSocket 或 stdio 上的 JSON-RPC 2.0，自由接入任意 Web UI、桌面端或命令行客户端。

## 快速开始

在 Docker 容器中运行 Mixia，直接通过 `/var/run/docker.sock` 与 Linux `rslave` 挂载管理沙箱（RO ↔ RW 权限切换约 63 ms）：

```bash
# 在根挂载默认为 private 的 WSL2 或 Linux 宿主机上，首次需将主目录设为 rshared：
sudo mkdir -p /var/lib/mixia
sudo mount --bind /var/lib/mixia /var/lib/mixia
sudo mount --make-rshared /var/lib/mixia

docker compose up -d --build
```

首次启动时 Mixia 会自动初始化 `/var/lib/mixia` 并保留已有修改，Docker 沙箱始终启用。如需通过 Docker 的 `127.0.0.1:4789:4789` 端口映射访问网关，请编辑 `/var/lib/mixia/daemon/daemon.toml`（设置 `network.host = "0.0.0.0"` 与 `network.allow_remote = true`），然后执行 `docker compose restart`。

检查网关健康状态：

```bash
BASE_URL="http://127.0.0.1:4789"
curl -fsS "$BASE_URL/healthz"
# -> {"status":"ok"}
```

完整容器配置详见 [Docker 容器化运行](docs/daemon.md#running-in-docker-mixia-runtime)与[守护进程命令](docs/daemon.md#manage-a-local-daemon)。

## 使用指南

### 1. 配置模型服务

编辑 `/var/lib/mixia/config.toml`，设置默认 `model`、`[provider]` 适配器（`openai-responses` 或 `openai-completions`）、`api_key` 以及可选的多模型配置 `[models.<id>]`（支持独立的 `context_window` 与 `reasoning_effort`），然后重启生效：

```bash
docker compose restart
```

运行时可通过 `model.list` 查看已配置的模型列表，并随时通过 `model.switch` 动态切换运行中任务的模型或思考强度（切换不同模型前会自动按目标模型的上下文窗口执行压缩）。详见[模型与多模型配置文档](docs/configuration.md#model-provider)。

### 2. 通过 JSON-RPC 2.0 与 Mixia 交互

所有请求均使用 `/var/lib/mixia/daemon/auth.token` 中自动生成的 Bearer 令牌鉴权。例如列出当前工作区：

```bash
printf 'Authorization: Bearer %s\n' "$(</var/lib/mixia/daemon/auth.token)" |
  curl -fsS "$BASE_URL/v1/rpc" -H @- -H 'Content-Type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"workspace.list"}'
# -> {"jsonrpc":"2.0","result":["default"],"id":1}
```

参见 [JSON-RPC 交互示例](docs/api.md#example-exchange)，使用 `kernel.start` 发起任务、审批权限请求，并通过 `task.wait` 或 WebSocket 订阅实时事件。

### 3. 管理容器服务

编辑 `/var/lib/mixia/daemon/daemon.toml` 可调整监听地址、日志轮转或 `[sandbox]` 沙箱策略。

| 命令 | 说明 |
|---|---|
| `docker compose ps` | 查看容器运行状态与端口映射 |
| `docker compose restart` | 重新加载配置并平滑重启 |
| `docker compose logs -f` | 跟踪容器启动与运行诊断日志 |
| `docker compose down` | 排空活跃任务并安全停止容器 |

### 4. 独立 stdio 模式

如需在本地通过 stdin/stdout 进行测试或脚本集成（如[构建网站示例](docs/clients.zh-CN.md#示例项目)），请先停止容器再直接启动 CLI：

```bash
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

## 工作原理

- **Kernel 与 Worker 智能体**：用户只与 **Kernel** 对话。Kernel 负责拆解任务、维护共享 `WORKSPACE.md`，并按需向 **Worker** 委派最小权限与精选上下文；每个智能体的对话历史严格私密隔离。
- **进程池与守护进程**：`mixia-daemon` 提供带鉴权的 HTTP/WebSocket 网关，支持中断会话恢复而不自动重放副作用，并将每个活跃 Kernel 与可复用 Worker 隔离在独立 Node.js 进程中运行。
- **工作区、文件锁与 Docker 沙箱**：项目文件隔离在各自工作区中，并默认连接到共享的 `global` 工作区（在沙箱容器内以只读方式挂载到 `/global`）。写入必须持有独占路径锁，Worker 无法篡改 `WORKSPACE.md` 与 `workspace-config.toml`；`mixia-sandbox` 容器始终启用，在无特权环境中运行 Bash、Python 与 Node.js（默认 `--read-only`、`--cap-drop=ALL`、`--network=none`），仅对显式声明的 `lock_scopes` 开放写入。任何需要持久化安装的依赖包都必须放在本地工作区或 `global` 工作区，而非临时容器中。

请妥善保管 `$DATA_DIR`：会话历史以明文存储，Mixia 的权限边界仅约束通过智能体执行的读写与命令。

## 文档索引

| 主题 | 参考资料 |
|---|---|
| 启动与配置 | [守护进程与 Docker](docs/daemon.md) · [模型、Worker、技能与沙箱](docs/configuration.md) |
| 客户端集成 | [JSON-RPC API](docs/api.md) · [stdio 与嵌入式示例](docs/clients.zh-CN.md) |
| 内部设计 | [智能体、任务与系统调用](docs/design/agents.md) · [权限、文件锁与工作区](docs/design/access.md) · [调度机制](docs/design/runtime.md) · [上下文与回溯](docs/design/compression.md) · [Worker 池与 Docker 沙箱](docs/design/worker-and-container-sharing.md) |
| 项目进展 | [包结构与路线图](docs/plan.md) · [贡献指南](AGENTS.md) |

## 开发

Mixia 采用 10 个严格 TypeScript 配置的 Yarn Classic 工作区组织（`packages/core/*`、`packages/packs/*`、`packages/providers/*`、`packages/apps/*`）。

| 分层 | 包名 | 职责 |
|---|---|---|
| 核心层 | `mixia-core`、`mixia-config`、`mixia-history`、`mixia-rpc` | 智能体编排、系统调用、权限与文件锁、TOML 配置、历史流存储与 JSON-RPC 传输 |
| 扩展包 | `mixia-fs`、`mixia-share`、`mixia-sandbox` | 工作区文件操作与校验、跨工作区传输以及加固的 Docker Bash/Python/Node.js 沙箱 |
| 模型适配器 | `mixia-openai` | OpenAI Responses（`openai-responses`）与 Completions（`openai-completions`）适配器，支持思考强度配置 |
| 应用层 | `mixia-daemon`、`mixia-cli` | 后台守护进程（HTTP/WS 网关 + 进程池）与独立 stdio CLI |

### 常用脚本

| 命令 | 说明 |
|---|---|
| `yarn build` | 编译全部 10 个工作区（`tsc -b`） |
| `yarn typecheck` | 运行全工作区严格 TypeScript 类型检查（`tsc -b --pretty false`） |
| `yarn format` | 自动修复 Lint 问题（`eslint . --fix --max-warnings 0`）并使用 Prettier 格式化 |
| `yarn lint` | 运行 ESLint（不允许任何警告） |
| `yarn format:check` | 检查 Prettier 格式 |
| `yarn test` | 构建全部工作区并运行完整 `node --test` 测试套件 |

编码规范（函数式工厂、扁平控制流、单文件 ≤300 行、完整文档注释与 Commitizen 提交校验）见 [AGENTS.md](AGENTS.md) 与 [eslint.config.mjs](eslint.config.mjs)。

## 开源协议

[MIT](LICENSE)
