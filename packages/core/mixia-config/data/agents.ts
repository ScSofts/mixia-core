import { createWorkerRegistry, inspect, resolvePath, type Skill, type WorkerPreset } from 'mixia-core'
import { decode } from '../settings/toml.js'
import { workerSchema } from '../settings/schema.js'
import { text, folders, valid } from './files.js'
import { mergeGeneration } from './models.js'

/** Resolve kernel instructions, skill files and worker presets for the selected model. */
export async function loadAgents(
    paths: { skills: string; workers: string; soul: string; memory: string },
    model: string,
    kernelSkills: string[],
) {
    const skills = await Promise.all(
        (await folders(paths.skills)).map(async (id): Promise<Skill> => {
            const instructions = (await text(await resolvePath(paths.skills, id + '/SKILL.md'))).trim()
            valid(instructions, 'Missing skill instructions for ' + id)
            return { id, description: id, instructions, required_abilities: [] }
        }),
    )

    /** Require configured skill IDs to exist in the loaded skill set. */
    function selected(ids: string[]) {
        ids.forEach((id) =>
            valid(
                skills.some((skill) => skill.id === id),
                'Unknown skill ' + id,
            ),
        )
        return ids
    }
    const workers = await Promise.all(
        (await folders(paths.workers)).map(async (id): Promise<WorkerPreset> => {
            const configFile = await resolvePath(paths.workers, id + '/config.toml')
            const worker = decode(workerSchema, await text(configFile), configFile)
            const name = worker.name ?? id
            const soul = (await text(await resolvePath(paths.workers, id + '/SOUL.md'))).trim()
            valid(soul, 'Empty SOUL.md for ' + id)
            return {
                id,
                name,
                description: worker.description ?? name,
                model: worker.model ?? model,
                generation: mergeGeneration(worker.generation, worker.reasoning_effort),
                skills: selected(worker.skills ?? []),
                system_prompt: soul,
                supported_abilities: worker.supported_abilities ?? ['*'],
            }
        }),
    )
    // Reject conflicts with built-in IDs before the CLI creates storage or acquires its lease.
    createWorkerRegistry(model, workers)
    const kernel = {
        instructions: (await inspect(paths.soul)) ? (await text(paths.soul)).trim() : '',
        memory: (await inspect(paths.memory)) ? (await text(paths.memory)).trim() : '',
        skills: selected(kernelSkills),
    }

    return { workers, kernel, skills }
}
