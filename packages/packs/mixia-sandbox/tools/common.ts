import { z } from 'zod'
import type { AgentRole, ContainerOwnerKey, ToolContext } from 'mixia-core'
import type { ToolchainName } from '../config/schema.js'
import type { SandboxManager } from '../runtime/manager.js'

/** Shared validated parameter fields accepted by every sandbox execution tool. */
export const sharedSandboxFields = {
    cwd: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Optional workspace-relative working directory (defaults to workspace root).'),
    lock_scopes: z
        .array(z.string().trim().min(1))
        .max(32)
        .default([])
        .describe(
            'Explicit writable workspace subdirectories to reserve and mount read-write (workers only; empty means read-only).',
        ),
    timeout_ms: z
        .int()
        .positive()
        .max(600_000)
        .optional()
        .describe('Optional command timeout in milliseconds, capped by host toolchain policy.'),
    network: z
        .boolean()
        .default(false)
        .describe('Request container network access (requires both agent grant and host allow_network).'),
}

/** Normalized execution ownership resolved from runtime ToolContext. */
export interface ResolvedExecutionIdentity {
    readonly owner: ContainerOwnerKey
    readonly role: AgentRole
    readonly assignment: string
}

/** Extract worker-slot or kernel ownership metadata from ToolContext with an embedded fallback. */
export function resolveExecutionIdentity(context: ToolContext): ResolvedExecutionIdentity {
    if (context.execution) {
        return {
            owner: context.execution.owner,
            role: context.execution.role,
            assignment: context.execution.assignment ?? context.task.tid,
        }
    }
    const role: AgentRole = context.task.parent_tid ? 'worker' : 'kernel'
    return {
        owner: { kind: 'kernel', tid: context.task.tid },
        role,
        assignment: context.task.tid,
    }
}

/** Forward one validated sandbox tool execution request into the host SandboxManager. */
export function runSandboxTool(
    manager: SandboxManager,
    toolchain: ToolchainName,
    input: {
        command?: string
        code?: string
        file?: string
        args?: readonly string[]
        cwd?: string
        lock_scopes: readonly string[]
        timeout_ms?: number
        network: boolean
    },
    context: ToolContext,
) {
    const identity = resolveExecutionIdentity(context)
    return manager.run({
        tid: context.task.tid,
        role: identity.role,
        owner: identity.owner,
        assignment: identity.assignment,
        workspaceId: context.task.workspace_id,
        toolchain,
        command: input.command,
        code: input.code,
        file: input.file,
        args: input.args,
        cwd: input.cwd,
        lockScopes: input.lock_scopes,
        network: input.network,
        timeoutMs: input.timeout_ms,
        signal: context.signal,
    })
}
