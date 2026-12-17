import { z } from 'zod'
import { nonempty as str, check, relativePath, type Args, type ToolDefinition } from 'mixia-core'

/** Translate a tool's optional workspace selector to the corresponding permission suffix. */
const scope = (args: Args) => {
    const value = args.workspace ?? 'current'
    check(value === 'current' || value === 'global', 'Invalid scope')
    return value === 'current' ? 'workspace' : 'global'
}
const workspace = z.enum(['current', 'global']).optional()

/** Create a filesystem operation with common path arguments and per-workspace authorization. */
export function tool(
    op: string,
    description: string,
    extra: z.ZodRawShape,
    run: (args: Args, id: string, path: string, ctx: Parameters<ToolDefinition['execute']>[1]) => unknown,
): ToolDefinition {
    const ability = 'fs.' + (['unlock', 'locks'].includes(op) ? 'lock' : op)
    const hasPath = op !== 'locks'
    return {
        name: 'fs.' + op,
        description,
        parameters: z.strictObject({ workspace, ...(hasPath ? { path: str } : {}), ...extra }),
        grants: [[ability + '.workspace'], [ability + '.global']],
        /** Select the leaf permission for the requested storage scope. */
        requires: (args) => [ability + '.' + scope(args)],
        /** Resolve the caller's workspace and validate the path before running the operation. */
        execute(args, ctx) {
            const id = scope(args) === 'global' ? 'global' : ctx.task.workspace_id
            const path = hasPath ? relativePath(args.path, op === 'list') : ''
            return run(args, id, path, ctx)
        },
    }
}
