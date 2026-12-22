import { presetSchema, skillSchema, validate } from '../schema.js'
import type { WorkerPreset, Skill } from '../contracts.js'
import { check } from '../common.js'
import { readFile } from 'node:fs/promises'

/** Build the two default worker profiles supplied out of the box (common and config-global). */
export function presets(model: string): WorkerPreset[] {
    return [
        {
            id: 'common',
            name: 'common',
            description: 'Coordinate subtasks and handle assignments that span several specialties.',
            model,
            system_prompt:
                'Be methodical, concise, and thorough. Verify changes carefully and report concrete evidence and any remaining issues clearly.',
            skills: [],
            supported_abilities: ['*'],
        },
        {
            id: 'config-global',
            name: 'config-global',
            description:
                'Modify the global agent model, kernel skills and generation settings in config.toml.',
            model,
            system_prompt:
                'Manage global agent settings requested by your parent using config.global.read and config.global.update.',
            skills: [],
            supported_abilities: ['config.global'],
        },
    ]
}

/** Exposes delegation metadata to agents and clients without private worker instructions. */
export type WorkerInfo = Pick<
    WorkerPreset,
    'id' | 'description' | 'model' | 'skills' | 'supported_abilities'
> & {
    name: string
}

/** Apply overrides by stable ID before checking the shared namespace of IDs and names. */
export function createWorkerRegistry(model: string, configured: readonly WorkerPreset[] = []) {
    const byId = new Map(presets(model).map((preset) => [preset.id, preset]))
    const configuredIds = new Set<string>()
    configured.forEach((item) => {
        const preset = validate(presetSchema, item, 'worker preset', 'CONFIG')
        check(!configuredIds.has(preset.id), 'Duplicate worker ID ' + preset.id, 'CONFIG')
        configuredIds.add(preset.id)
        byId.set(preset.id, preset)
    })

    const aliases = new Map<string, WorkerPreset>()
    const workers: WorkerInfo[] = []
    byId.forEach((preset) => {
        const { id, name = id, description, model, skills, supported_abilities } = preset
        new Set([id, name]).forEach((key) => {
            check(key !== 'kernel', 'Reserved worker name ' + key, 'CONFIG')
            check(!aliases.has(key), 'Ambiguous worker name or ID ' + key, 'CONFIG')
            aliases.set(key, preset)
        })
        workers.push({ id, name, description, model, skills, supported_abilities })
    })

    /** Resolve a worker alias or reject an unknown preset before starting a task. */
    function get(key: string) {
        const preset = aliases.get(key)
        check(preset, 'Unknown worker preset ' + key)
        return preset
    }
    return { get, workers }
}

/** Parse a local JSON skill and validate its instructions and declared requirements. */
export async function loadSkill(file: string): Promise<Skill> {
    const data = JSON.parse(await readFile(file, 'utf8'))
    return validate(skillSchema, data, 'skill', 'CONFIG')
}
