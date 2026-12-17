import { join, resolve } from 'node:path'
import { inspect, nonempty, resolvePath, runtimeError } from 'mixia-core'
import { endpointSchema, globalSchema } from '../settings/schema.js'
import { validate, decode } from '../settings/toml.js'
import { text } from './files.js'
import { loadAgents } from './agents.js'
import { loadWorkspaces } from './workspaces.js'

/**
 * Resolve global settings, environment overrides and configured resources before startup.
 * Requires the root settings file. Missing data produces an initialization hint.
 */
export function loadConfiguration(directory: string, env: NodeJS.ProcessEnv = process.env) {
    const root = resolve(validate(nonempty, directory, 'data directory'))
    const file = join(root, 'config.toml')
    if (!inspect(root) || !inspect(resolvePath(root, 'config.toml'))) {
        throw runtimeError('CONFIG', 'Missing ' + file + '. Run mixia --init --path $DATA_DIR')
    }
    const config = decode(globalSchema, text(file), file)
    const workspace = config.workspace ?? 'default'
    const model = env.MIXIA_MODEL ?? config.model ?? 'gpt-4.1-mini'
    validate(nonempty.trim().min(1), model, 'MIXIA_MODEL')
    const persist = config.persist ?? true
    const endpoint =
        env.MIXIA_CHAT_ENDPOINT === undefined
            ? config.chat_endpoint
            : validate(endpointSchema, env.MIXIA_CHAT_ENDPOINT, 'MIXIA_CHAT_ENDPOINT')
    const generation = config.generation ?? {}

    const paths = {
        root,
        config: file,
        history: resolvePath(root, 'history'),
        soul: resolvePath(root, 'SOUL.md'),
        memory: resolvePath(root, 'memory.md'),
        workers: resolvePath(root, 'workers'),
        skills: resolvePath(root, 'skills'),
        abilities: resolvePath(root, 'abilities'),
        workspaces: resolvePath(root, 'workspaces'),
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
        ...loadAgents(paths, model, config.skills ?? []),
        ...loadWorkspaces(paths.workspaces, model),
    }
}

/**
 * Provides validated host settings and resolved paths for startup.
 * The workspace model resolver reads overrides when a new kernel starts.
 */
export type Configuration = ReturnType<typeof loadConfiguration>
