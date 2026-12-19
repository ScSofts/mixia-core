import { object, string, type AbilityPack, type Storage, type ToolDefinition } from 'mixia-core'
import { direction, transferSchema } from './transfer/direction.js'

/** Register copy and move operations between regular and global workspaces. */
export function sharing(storage: Storage): AbilityPack {
    const tools = ['copy', 'move'].map((op): ToolDefinition => {
        const name = 'share.' + op

        /** Require direction-specific transfer authority and source recycling permission for moves. */
        const needs = (dir: string) => [
            name + '.' + dir,
            ...(op === 'move' ? ['fs.recycle.' + dir.split('.')[0]] : []),
        ]
        return {
            name,
            description: op + ' between current and global workspaces, preserving binary data.',
            parameters: transferSchema,
            grants: [needs('global.workspace'), needs('workspace.global')],
            /** Resolve the exact leaves from the supplied source and destination scopes. */
            requires: (a) => needs(direction(a)),
            /** Transfer binary content using storage paths bound to the current task. */
            execute(a, { task, signal }) {
                const inbound = direction(a) === 'global.workspace'
                return storage.transfer(
                    inbound ? 'global' : task.workspace_id,
                    string(object(a.source).path),
                    inbound ? task.workspace_id : 'global',
                    string(object(a.destination).path),
                    task.tid,
                    op === 'move',
                    signal,
                )
            },
        }
    })
    return {
        id: 'share',
        description: 'Directional transfers',
        tools,
        abilities: tools.flatMap((t) => t.grants.map((set) => ({ id: set[0]!, description: t.description }))),
    }
}
