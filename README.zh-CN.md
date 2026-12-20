<div align="center">

# Mixia

通过系统调用协调多个 AI 智能体的无头 Node.js 运行时。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Protocol](https://img.shields.io/badge/Protocol-JSON--RPC%202.0-0A66C2)](docs/api.md)
[![Workspaces](https://img.shields.io/badge/Yarn%20Workspaces-9%20Packages-2C8EBB)](docs/plan.md#14-project-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) · **简体中文**

[为什么选择 Mixia](#为什么选择-mixia) · [快速开始](#快速开始) · [使用指南](#使用指南) · [系统架构](#系统架构) · [文档索引](#文档索引)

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
{"running":true,"state":"ready","pid":10272,"core_pid":14428,"url":"http://127.0.0.1:4789"}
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

这些命令优先使用 `--path`，其次是 `MIXIA_HOME`，最后是当前目录下上次启动时使用的数据目录。

### 示例项目

如需[通过 stdio 构建网站](docs/clients.zh-CN.md#示例项目)，请先停止守护进程，再使用同一份 `config.toml` 启动 CLI。

```bash
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

CLI 不显示提示符，每行接收一条 JSON-RPC 请求。

## 系统架构

客户端通过 HTTP 或 WebSocket 连接 `mixia-daemon`，也可以通过 stdio 直接连接 `mixia-cli`。两种方式都使用 JSON-RPC 2.0。

- **守护进程**负责身份验证、进程监控和中断会话恢复。
- **核心运行时**调度任务、检查权限、管理工作区，并保存各任务的私有历史。
- **扩展包和模型适配器**提供文件操作、跨工作区传输和模型访问能力。

请妥善保管数据目录。会话历史以明文保存。Mixia 的权限检查仅约束通过运行时执行的操作，宿主机上的其他进程仍可直接访问文件。

## 文档索引

| 主题 | 参考资料 |
|---|---|
| 启动和配置 | [守护进程](docs/daemon.md) · [模型、Worker 和技能](docs/configuration.md) |
| 客户端集成 | [JSON-RPC API](docs/api.md) · [stdio 示例](docs/clients.zh-CN.md) · [嵌入 Node.js](docs/clients.zh-CN.md#嵌入-mixia) |
| 内部设计 | [任务与系统调用](docs/design/agents.md) · [权限与文件](docs/design/access.md) · [调度](docs/design/runtime.md) · [上下文与回溯](docs/design/compression.md) |
| 项目进展 | [包结构与路线图](docs/plan.md) · [贡献指南](AGENTS.md) |

## 开发

```bash
yarn typecheck
yarn format
yarn lint
yarn format:check
yarn test
```

## 开源协议

[MIT](LICENSE)
