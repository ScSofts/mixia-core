# Mixia 客户端示例

运行以下示例前，请先[构建并初始化数据目录](../README.zh-CN.md#使用指南)。
在仓库根目录设置 `DATA_DIR="$PWD/.mixia"` 后执行命令。

## 通过 stdio 使用无头 CLI

如果守护进程正在使用该数据目录，请先停止它。选择下方一种模型服务，直接使用 Node 启动，让 stdout 只包含 JSON-RPC 消息。服务器会等待输入，不显示提示符。

**OpenAI Responses API：**

```bash
export OPENAI_API_KEY='<your-api-key>'
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

**OpenAI 兼容 Chat Completions 接口：**

```bash
export MIXIA_CHAT_ENDPOINT='https://your-provider.example/v1/chat/completions'
export MIXIA_MODEL='your-model-name'
export MIXIA_CHAT_KEY='<optional-api-key>'
node packages/apps/mixia-cli/bin.js --path "$DATA_DIR" website
```

可选设置 `MIXIA_INPUT_PRICE` 与 `MIXIA_OUTPUT_PRICE`（每百万 Token 单价）以启用费用统计与预算限制。`OPENAI_API_KEY` 绝不会被转发给 `MIXIA_CHAT_ENDPOINT`。完整配置与守护进程网关说明见 [docs/configuration.md](configuration.md) 与 [docs/daemon.md](daemon.md)。

### 使用 `server.heartbeat` 检查连接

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

任务被接收后会立即返回任务 ID。以下示例缩短了 ID。请使用实际返回的 `tid` 查询进度。

```json
{"jsonrpc":"2.0","result":{"tid":"K","workspace_id":"website"},"id":2}
```

将 `K` 替换为实际任务 ID，然后向同一进程发送下一行。

```json
{"jsonrpc":"2.0","id":3,"method":"task.wait","params":{"tid":"K"}}
```

任务结束后才会收到该请求的响应。等待期间请留意发给用户的 `runtime.event` 通知。使用不同的请求 ID，通过 `permission.list` 查看待审批事项，并调用 `permission.decide` 作出决定。参见[交互示例](api.md#example-exchange)。`id: 3` 的响应包含最终任务状态和已提交的结果。使用 `task.report` 查看用量汇总，在 `$DATA_DIR/workspaces/website` 中检查生成文件。

---

## 嵌入 Mixia

你可以将 `mixia-core` 直接嵌入任意 Node.js / TypeScript 应用，无需启动 CLI 子进程，只需通过核心契约注入模型适配器、能力包、预设、技能或自定义 `executor`：

```ts
import { createRuntime } from 'mixia-core'
import { filesystem, verification } from 'mixia-fs'
import { sharing } from 'mixia-share'
import { openAI } from 'mixia-openai'

const model = 'gpt-4.1-mini'
const runtime = await createRuntime({
    directory: '.mixia/workspaces',
    model,
    models: { [model]: openAI() },
    limits: { depth: 4, concurrency: 3, rounds: 40, tokens: 100_000 },
})

runtime.catalog.register(filesystem(runtime.storage))
runtime.catalog.register(verification(runtime.storage))
runtime.catalog.register(sharing(runtime.storage))

if (!runtime.storage.list().includes('demo')) {
    await runtime.storage.create('demo')
}

const tid = await runtime.start(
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
