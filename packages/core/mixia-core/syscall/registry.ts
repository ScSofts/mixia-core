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
import { check } from '../common.js'
import { z } from 'zod'
import {
    assignmentSchema,
    batchSchema,
    batchStepSchema,
    deliverableSchema,
    jsonParameters,
    nonempty as str,
    textReadFields,
    reviewSchema,
    stringsSchema as list,
    textEditFields,
    validate,
} from '../schema.js'
import type { Args, ToolSchema } from '../contracts.js'
import type { ContextSyscall, ViewSyscall } from './names.js'

const schemas = new Map<string, z.ZodObject>()

/** Register a validated syscall and generate its model-facing JSON Schema. */
function tool(name: string, description: string, schema: z.ZodObject): ToolSchema {
    schemas.set(name, schema)
    return { name, description, parameters: jsonParameters(schema) }
}

/** Register one typed syscall group so missing or extra family members fail at compile time. */
function toolGroup<K extends string>(entries: Record<K, { description: string; schema: z.ZodObject }>) {
    return (Object.entries(entries) as [K, { description: string; schema: z.ZodObject }][]).map(
        ([name, { description, schema }]) => tool(name, description, schema),
    )
}

/** Reject unregistered actions before dispatch. Only call and call-batch can reach pack tools. */
export function parseCall(name: string, args: Args, worker: boolean): Args {
    check(!worker || !kernelSyscalls.some((tool) => tool.name === name), 'Kernel only', 'DENIED')
    check(name !== 'submit' && name !== 'review', 'Use structured response for ' + name)
    const schema = schemas.get(name)
    check(schema, 'Unknown syscall ' + name, 'NOT_FOUND')
    return validate(schema, args, name)
}

const tid = z.strictObject({ tid: str })
const grant = tid.extend({ abilities: list })
const read = z.strictObject(textReadFields)
const empty = z.strictObject({})

const contextTools = toolGroup<ContextSyscall>({
    'context-list': {
        description: 'List message references in your own history. Default newest page.',
        schema: listContextSchema,
    },
    'context-read': {
        description: 'Read historical data by message_id. Continue at next offset.',
        schema: readContextSchema,
    },
    'context-search': {
        description: 'Search your own historical messages for literal text.',
        schema: searchContextSchema,
    },
    'context-compact': {
        description: 'Compact older exchanges while retaining originals.',
        schema: compactOptionsSchema,
    },
})

const viewTools = toolGroup<ViewSyscall>({
    'view-list': {
        description: 'List stored tool call outputs available in this task by call_id.',
        schema: listViewSchema,
    },
    'view-read': {
        description: 'Seek by 1-based line or byte offset and read a bounded slice of a stored tool result.',
        schema: readViewSchema,
    },
    'view-search': {
        description:
            'Search a stored tool result for literal text with optional context lines and pagination.',
        schema: searchViewSchema,
    },
    'view-match': {
        description: 'Regex match lines of a stored tool result with optional context lines and pagination.',
        schema: matchViewSchema,
    },
})

/** Lists the task, permission and private context operations available to every agent. */
export const taskSyscalls = [
    ...contextTools,
    tool(
        'call',
        'Execute one granted ability tool by name with its args. See ability_tools for schemas.',
        batchStepSchema,
    ),
    tool(
        'call-batch',
        'Execute up to 20 ability tools in order. Each entry takes the same name and args as call. Stops on error by default.',
        batchSchema,
    ),
    tool(
        'batch',
        'Execute multiple syscalls in order within one tool call. ' +
            'Example (read the first and last line of a file view): ' +
            '{"calls":[{"name":"view-read","args":{"call_id":"<call_id>","line":1,"max_lines":1}},' +
            '{"name":"view-read","args":{"call_id":"<call_id>","line":350,"max_lines":1}}]}.',
        batchSchema,
    ),
    ...viewTools,
    tool(
        'spawn',
        'Delegate work with selected context and grants. Children inherit the caller’s workspace.',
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

/** Lists the task operations whose execution requires kernel ownership. */
export const kernelSyscalls = [
    tool(
        'knowledge-update',
        'Edit WORKSPACE.md by revision. Range uses [start,end) byte offsets. Subject to context.view byte/line limits.',
        z.strictObject(textEditFields),
    ),
    tool('todos', 'Inspect your private task checklist.', empty),
]
