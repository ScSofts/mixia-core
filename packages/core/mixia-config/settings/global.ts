import { isDeepStrictEqual } from 'node:util'
import { stringify } from 'smol-toml'
import { z } from 'zod'
import { atomic, bounded, check, resolvePath, revision, documentAt, contentRevision } from 'mixia-core'
import type { AbilityPack, Args } from 'mixia-core'
import type { Configuration } from '../data/load.js'
import { decode, validate } from './toml.js'
import { changeSchema, globalSchema } from './schema.js'

const read = 'config.global.read'
const update = 'config.global.update'

/** Expose scoped read and revision-checked update tools for global agent settings. */
export function globalSettings(config: Configuration): AbilityPack {
    /** Select only model, skills and generation settings for the authorized worker. */
    async function snapshot() {
        const file = await resolvePath(config.paths.root, 'config.toml')
        const { revision: version, content: source } = await documentAt(file)
        const values = decode(globalSchema, source, 'config.toml')
        const settings = {
            revision: version,
            model: values.model,
            skills: values.skills ?? [],
            generation: values.generation ?? {},
            ...(values.reasoning_effort !== undefined ? { reasoning_effort: values.reasoning_effort } : {}),
        }
        bounded(JSON.stringify(settings))
        return { file, source, values, settings }
    }

    /** Validate the patch and current revision before atomically saving TOML changes. */
    async function apply(args: Args, signal: AbortSignal) {
        bounded(JSON.stringify(args))
        const change = validate(changeSchema, args, 'config.global.update')
        const { file, source, values, settings } = await snapshot()
        check(change.revision === settings.revision, 'Global settings changed', 'CONFLICT')
        if (change.model !== undefined) {
            values.model = change.model
        }
        if (change.skills) {
            check(
                change.skills.every((id) => config.skills.some((skill) => skill.id === id)),
                'Unknown skill',
            )
            values.skills = change.skills
        }
        if (change.reasoning_effort !== undefined) {
            values.reasoning_effort = change.reasoning_effort
        }
        if (change.generation) {
            values.generation = { ...settings.generation, ...change.generation }
        }
        const updated = {
            model: values.model,
            skills: values.skills ?? [],
            generation: values.generation ?? {},
            ...(values.reasoning_effort !== undefined ? { reasoning_effort: values.reasoning_effort } : {}),
        }
        bounded(JSON.stringify({ revision: settings.revision, ...updated }))
        check(
            !isDeepStrictEqual({ revision: settings.revision, ...updated }, settings),
            'No changes supplied',
        )
        const header = source.match(/^(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*/)?.[0] ?? ''
        const content = header + stringify(values)
        check(
            isDeepStrictEqual(decode(globalSchema, content, 'config.toml'), values),
            'Could not preserve global settings',
            'CONFIG',
        )
        check((await revision(file)) === settings.revision, 'Global settings changed', 'CONFLICT')
        await atomic(file, content, signal)
        return { revision: contentRevision(content), restart_required: true }
    }

    let writing = false

    /** Keep revision checks and replacement exclusive across awaited settings I/O. */
    async function updateSettings(args: Args, { signal }: { signal: AbortSignal }) {
        check(!writing, 'Global settings busy', 'LOCKED')
        writing = true
        try {
            return await apply(args, signal)
        } finally {
            writing = false
        }
    }

    return {
        id: 'config',
        description: 'Global agent settings',
        abilities: [
            { id: read, description: 'Inspect saved global agent settings' },
            { id: update, description: 'Change saved global agent settings' },
        ],
        tools: [
            {
                name: read,
                description:
                    'Read the configured global model, kernel skill IDs, generation settings and revision.',
                presets: ['config-global'],
                parameters: z.strictObject({}),
                grants: [[read]],
                /** Require permission to inspect global agent settings. */
                requires: () => [read],
                /** Return saved agent settings without host connection details. */
                execute: async () => (await snapshot()).settings,
            },
            {
                name: update,
                description:
                    'Save changes against the current revision. Skills replace the list. Generation keys merge. Restart required.',
                presets: ['config-global'],
                parameters: changeSchema,
                grants: [[read, update]],
                /** Require both read and update grants for a revision-checked write. */
                requires: () => [read, update],
                execute: updateSettings,
            },
        ],
    }
}
