import { presetSchema, skillSchema, validate } from '../schema.js'
import type { WorkerPreset, Skill } from '../contracts.js'
import { check } from '../common.js'
import { readFileSync } from 'node:fs'

const specializations = {
    general: 'Solve general assignments and coordinate subtasks.',
    programmer: 'Implement maintainable software and verify behavior.',
    reviewer: 'Review deliverables against requirements. Report concrete findings with evidence.',
    researcher: 'Collect information and distinguish evidence from assumptions.',
    video_editor: 'Plan and execute video editing and composition using available tools.',
    web_designer: 'Design usable responsive websites and accessible interfaces.',
    writer: 'Write and edit for the requested audience.',
}

/** Build the standard worker profiles for the selected default model. */
export function presets(model: string): WorkerPreset[] {
    return Object.entries(specializations).map(([id, description]) => ({
        id,
        name: id,
        description,
        model,
        system_prompt: description,
        skills: [],
        supported_abilities: ['*'],
    }))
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
export function loadSkill(file: string): Skill {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return validate(skillSchema, data, 'skill', 'CONFIG')
}
