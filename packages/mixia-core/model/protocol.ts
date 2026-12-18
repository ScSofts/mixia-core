import {
    listContextSchema,
    readContextSchema,
    searchContextSchema,
    compactOptionsSchema,
    listViewSchema,
    readViewSchema,
    searchViewSchema,
    matchViewSchema,
} from '../schema/context.js'
import { z } from 'zod'
import {
    assignmentSchema,
    batchSchema,
    deliverableSchema,
    jsonParameters,
    nonempty as str,
    textReadFields,
    reviewSchema,
    stringsSchema as list,
    textEditFields,
    validate,
    workspaceId,
} from '../schema.js'
import type { Args, ToolSchema } from '../contracts.js'

const schemas = new Map<string, z.ZodObject>()

/** Register a validated syscall and generate its model-facing JSON Schema. */
function tool(name: string, description: string, schema: z.ZodObject): ToolSchema {
    schemas.set(name, schema)
    return { name, description, parameters: jsonParameters(schema) }
}

/** Validate known syscalls here and leave extension arguments for pack-specific validation. */
export function parseCall(name: string, args: Args): Args {
    const schema = schemas.get(name)
    return schema ? validate(schema, args, name) : args
}

const tid = z.strictObject({ tid: str })
const grant = tid.extend({ abilities: list })
const read = z.strictObject(textReadFields)
const empty = z.strictObject({})
const workspace = z.strictObject({ id: workspaceId })

/** Lists the task, permission and private context operations available to every agent. */
export const protocol = [
    tool(
        'context-list',
        'List message references in your own history. Default newest page.',
        listContextSchema,
    ),
    tool('context-read', 'Read historical data by message_id. Continue at next offset.', readContextSchema),
    tool('context-search', 'Search your own historical messages for literal text.', searchContextSchema),
    tool('context-compact', 'Compact older exchanges while retaining originals.', compactOptionsSchema),
    tool(
        'batch',
        'Execute multiple syscalls or tools in order within one tool call. ' +
            'Example (read the first and last line of a file view): ' +
            '{"calls":[{"name":"view-read","args":{"call_id":"<call_id>","line":1,"max_lines":1}},' +
            '{"name":"view-read","args":{"call_id":"<call_id>","line":350,"max_lines":1}}]}.',
        batchSchema,
    ),
    tool('view-list', 'List stored tool call outputs available in this task by call_id.', listViewSchema),
    tool(
        'view-read',
        'Seek by 1-based line or byte offset and read a bounded slice of a stored tool result.',
        readViewSchema,
    ),
    tool(
        'view-search',
        'Search a stored tool result for literal text with optional context lines and pagination.',
        searchViewSchema,
    ),
    tool(
        'view-match',
        'Regex match lines of a stored tool result with optional context lines and pagination.',
        matchViewSchema,
    ),
    tool(
        'spawn',
        'Delegate work with selected context and grants. Optional fork creates a workspace.',
        assignmentSchema,
    ),
    tool('kill', 'Cancel a direct child and its descendants.', tid),
    tool(
        'send',
        'Message parent or child. Sending to a submitted child requests revision.',
        tid.extend({ prompt: str }),
    ),
    tool(
        'wait',
        'Wait for children. Resume after handling interrupting mail.',
        z.strictObject({ tids: list.min(1), mode: z.enum(['any', 'all']) }),
    ),
    tool('review', 'Accept reviewed submitted children by ID.', reviewSchema),
    tool('submit', 'Submit verified work after accepting all completed children.', deliverableSchema),
    tool('ability-list', 'Inspect your grants or a child’s.', tid.partial()),
    tool(
        'ability-require',
        'Request additional abilities from above.',
        z.strictObject({ abilities: list, reason: str }),
    ),
    tool('ability-append', 'Grant abilities to a direct child.', grant),
    tool('ability-revoke', 'Revoke abilities from a direct child and descendants.', grant),
    tool('ability-decide', 'Decide a permission request.', z.strictObject({ id: str, approve: z.boolean() })),
    tool(
        'knowledge-read',
        'Read one WORKSPACE.md page. Continue at next when truncated. Set include_revision for the full hash before editing.',
        read,
    ),
]

/** Lists the workspace operations whose execution requires kernel ownership. */
export const kernelTools = [
    tool(
        'knowledge-update',
        'Edit WORKSPACE.md by revision. Range uses [start,end) byte offsets. Subject to context.view byte/line limits.',
        z.strictObject(textEditFields),
    ),
    tool('workspace-list', 'List workspaces.', empty),
    tool('workspace-create', 'Create an empty workspace.', workspace),
    tool('workspace-fork', 'Fork this workspace.', workspace),
    tool(
        'workspace-merge',
        'Merge a fork. Supply both reviewed revisions to approve knowledge changes.',
        workspace
            .extend({ source: str.optional(), destination: str.optional() })
            .refine((a) => (a.source === undefined) === (a.destination === undefined)),
    ),
    tool(
        'fork-knowledge',
        'Read one fork knowledge page. Set include_revision for the full hash before merging.',
        read.extend({ id: workspaceId }),
    ),
    tool('todos', 'Inspect your private task checklist.', empty),
]
