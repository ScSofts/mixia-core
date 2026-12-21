import { z } from 'zod'
import { callable, identifier, jsonParameters, nonempty, stringsSchema, validate } from '../schema.js'
import { check, strings } from '../common.js'
import type { AbilityPack, ToolDefinition, ToolSchema } from '../contracts.js'

const packSchema = z.strictObject({
    id: nonempty,
    description: nonempty,
    abilities: z.array(
        z.strictObject({
            id: z.string().regex(/^[\w-]+(\.[\w-]+)*$/),
            description: nonempty,
        }),
    ),
    tools: z.array(
        z.strictObject({
            name: z.string().regex(/^[\w-]+(\.[\w-]+)+$/),
            description: nonempty,
            parameters: z.instanceof(z.ZodObject),
            presets: identifier.array().optional(),
            parkable: z.boolean().optional(),
            grants: stringsSchema.min(1).array().min(1),
            requires: callable<ToolDefinition['requires']>(),
            execute: callable<ToolDefinition['execute']>(),
        }),
    ),
})

/** Check that every requested leaf occurs in the available grant set. */
export function contains(have: readonly string[], need: readonly string[]) {
    return need.every((id) => have.includes(id))
}

/** Match canonical worker IDs when a tool limits which presets may execute it. */
export function supportsPreset(tool: ToolDefinition, preset?: string) {
    return !tool.presets || (preset !== undefined && tool.presets.includes(preset))
}

/** Maintain the set of grantable leaves, implementations and model-facing schemas. */
export function createCatalog() {
    const leaves = new Set<string>()
    const tools = new Map<string, ToolDefinition>()
    const schemas = new Map<string, ToolSchema>()

    /** Validate the entire pack before publishing any ability or executable tool. */
    function register(input: AbilityPack) {
        const pack = validate(packSchema, input, 'ability pack', 'CONFIG')
        const next = new Set(leaves)
        for (const { id } of pack.abilities) {
            check(!next.has(id), 'Duplicate ability')
            check(
                [...next].every((key) => !key.startsWith(id + '.') && !id.startsWith(key + '.')),
                'Expected leaf',
            )
            next.add(id)
        }
        const pending = new Map<string, ToolSchema>()
        for (const { name, description, parameters, grants } of pack.tools) {
            // Workspace management belongs exclusively to the user-facing runtime API.
            check(!name.startsWith('workspace.'), 'Reserved workspace API namespace')
            check(!tools.has(name) && !pending.has(name), 'Duplicate tool')
            check(
                grants.every((set) => set.every((id) => next.has(id))),
                'Missing tool permissions',
            )
            pending.set(name, { name, description, parameters: jsonParameters(parameters) })
        }
        // Publish only after every tool can be represented for the model.
        next.forEach((id) => leaves.add(id))
        pending.forEach((schema, name) => schemas.set(name, schema))
        pack.tools.forEach((tool) => tools.set(tool.name, tool))
    }

    /** Resolve each ability prefix to distinct registered leaves and reject unknown paths. */
    function expand(ids: readonly string[]) {
        const matches = strings(ids).flatMap((id) => {
            const group = [...leaves].filter((key) => key === id || key.startsWith(id + '.'))
            check(group.length, 'Unknown ability ' + id)
            return group
        })
        return [...new Set(matches)]
    }

    /** Return tool schemas allowed by both the current grants and the selected preset. */
    function visible(grants: readonly string[], preset?: string): ToolSchema[] {
        return [...tools.values()]
            .filter((t) => supportsPreset(t, preset) && t.grants.some((set) => contains(grants, set)))
            .map((t) => schemas.get(t.name)!)
    }
    return {
        register,
        expand,
        visible,
        tools,
        /** Return an independent array of registered leaf identifiers. */
        list: () => [...leaves],
    }
}

/** Represents one runtime's trusted pack registry and permission lookup operations. */
export type Catalog = ReturnType<typeof createCatalog>
