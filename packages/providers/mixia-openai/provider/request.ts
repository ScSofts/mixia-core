import type { ToolSchema } from 'mixia-core'

/** Generate provider-safe function names and keep the reverse map for decoding replies. */
export function describeTools(tools: readonly ToolSchema[], chat: boolean) {
    const names = new Map<string, string>()
    const definitions = tools.map(({ name, description, parameters }, i) => {
        const wire = 'f' + i + '_' + name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 52)
        names.set(wire, name)
        const fn = { name: wire, description: name + ' — ' + description, parameters, strict: false }
        return chat ? { type: 'function', function: fn } : { type: 'function', ...fn }
    })

    return { names, definitions }
}
