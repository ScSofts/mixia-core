import { resolveViewPolicy, type AbilityPack, type Storage, type ViewOptions } from 'mixia-core'
import { contentTools } from './tools/content.js'
import { entryTools } from './tools/entries.js'
import { lockTools } from './tools/locks.js'

/** Expose the asset verification pack alongside workspace filesystem operations. */
export { verification } from './tools/verify.js'

/** Assemble file tools and derive the set of distinct leaf permissions they advertise. */
export function filesystem(storage: Storage, view?: ViewOptions): AbilityPack {
    const policy = resolveViewPolicy({ view })
    const tools = [...contentTools(storage, policy), ...entryTools(storage), ...lockTools(storage)]
    const ids = new Set(tools.flatMap((t) => t.grants.flat()))
    return {
        id: 'fs',
        description: 'Workspace files',
        tools,
        abilities: [...ids].map((id) => {
            const [, operation, scope] = id.split('.')
            return { id, description: operation + ' in ' + scope }
        }),
    }
}
