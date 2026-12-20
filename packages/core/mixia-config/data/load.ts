import { join, resolve } from 'node:path'
import { inspect, nonempty, resolvePath, runtimeError } from 'mixia-core'
import { endpointSchema, globalSchema } from '../settings/schema.js'
import { hostDefaults } from '../settings/defaults.js'
import { validate, decode } from '../settings/toml.js'
import { text } from './files.js'
import { loadAgents } from './agents.js'
import { loadWorkspaces } from './workspaces.js'

/**
 * Resolve global settings, environment overrides and configured resources before startup.
 * Requires the root settings file. Missing data produces an initialization hint.
 */
export async function loadConfiguration(directory: string, env: NodeJS.ProcessEnv = process.env) {
    const root = resolve(validate(nonempty, directory, 'data directory'))
    const file = join(root, 'config.toml')
    if (!(await inspect(root)) || !(await inspect(await resolvePath(root, 'config.toml')))) {
        throw runtimeError('CONFIG', 'Missing ' + file + '. Run mixia-daemon --init --path $DATA_DIR')
    }
    const config = decode(globalSchema, await text(file), file)
    const workspace = config.workspace ?? hostDefaults.workspace
    const model = env.MIXIA_MODEL ?? config.model ?? hostDefaults.model
    validate(nonempty.trim().min(1), model, 'MIXIA_MODEL')
    const persist = config.persist ?? hostDefaults.persist
    const endpoint =
        env.MIXIA_CHAT_ENDPOINT === undefined
            ? config.chat_endpoint
            : validate(endpointSchema, env.MIXIA_CHAT_ENDPOINT, 'MIXIA_CHAT_ENDPOINT')
    const generation = config.generation ?? {}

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
        persist,
        endpoint,
        generation,
        context: config.context,
        limits: config.limits ?? {},
        ...(await loadAgents(paths, model, config.skills ?? [])),
        ...(await loadWorkspaces(paths.workspaces, model)),
    }
}

/**
 * Provides validated host settings and resolved paths for startup.
 * The workspace model resolver reads overrides when a new kernel starts.
 */
export type Configuration = Awaited<ReturnType<typeof loadConfiguration>>
