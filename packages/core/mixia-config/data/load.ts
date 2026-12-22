import { join, resolve } from 'node:path'
import { inspect, nonempty, resolvePath, runtimeError } from 'mixia-core'
import { globalSchema, providerSchema } from '../settings/schema.js'
import { hostDefaults } from '../settings/defaults.js'
import { validate, decode } from '../settings/toml.js'
import { text, valid } from './files.js'
import { loadAgents } from './agents.js'
import { loadWorkspaces } from './workspaces.js'
import { mergeGeneration, resolveModels } from './models.js'

/**
 * Resolve global settings and configured resources from the selected home before startup.
 * Requires the root settings file. Missing data produces an initialization hint.
 */
export async function loadConfiguration(directory: string) {
    const root = resolve(validate(nonempty, directory, 'data directory'))
    const file = join(root, 'config.toml')
    const info = (await inspect(root)) && (await inspect(await resolvePath(root, 'config.toml')))
    if (!info) {
        throw runtimeError('CONFIG', 'Missing ' + file + '. Run mixia-daemon init --path "$DATA_DIR"')
    }
    const config = decode(globalSchema, await text(file), file)
    const workspace = config.workspace ?? hostDefaults.workspace
    const model = config.model ?? hostDefaults.model
    const persist = config.persist ?? hostDefaults.persist
    const provider = config.provider ?? providerSchema.parse(hostDefaults.provider)
    const generation = mergeGeneration(config.generation, config.reasoning_effort)
    const { models, providerBundle, hasApiKey } = resolveModels(
        model,
        provider,
        generation,
        config.models,
        config.context,
    )
    if (hasApiKey && process.platform !== 'win32') {
        valid((info.mode & 0o077) === 0, 'Restrict ' + file + ' to its owner (chmod 600)')
    }

    const paths = {
        root,
        config: file,
        history: await resolvePath(root, 'history'),
        soul: await resolvePath(root, 'SOUL.md'),
        memory: await resolvePath(root, 'memory.md'),
        workers: await resolvePath(root, 'workers'),
        skills: await resolvePath(root, 'skills'),
        abilities: await resolvePath(root, 'abilities'),
        workspaces: await resolvePath(root, 'workspaces'),
    }

    return {
        paths,
        workspace,
        model,
        models,
        persist,
        provider,
        providerBundle,
        generation,
        context: config.context,
        limits: config.limits ?? {},
        ...(await loadAgents(paths, model, config.skills ?? [])),
        ...(await loadWorkspaces(paths.workspaces, model)),
    }
}

/**
 * Provides validated host settings and resolved paths for startup. Only trusted
 * host code may access the provider connection, which can contain a plaintext key.
 * The workspace model resolver reads overrides when a new kernel starts.
 */
export type Configuration = Awaited<ReturnType<typeof loadConfiguration>>
