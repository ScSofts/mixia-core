import { createMessage, systemMessage, textBlock, userMessage } from '../message/create.js'
import { check, string, object } from '../common.js'
import type { Assignment, Message, Skill, ToolSchema, WorkerPreset } from '../contracts.js'
import type { WorkerInfo } from '../agent/presets.js'
import type { State } from '../task/registry.js'
import type { Storage } from '../workspace/store.js'
import { readChunk } from '../workspace/content.js'
import { relativePath } from '../workspace/paths.js'
import { viewDefaults, type ViewPolicy } from '../schema.js'
import { buildSystemPrompt } from './prompt.js'

/** Resolve explicit assignment inputs after checking file access on both sides of delegation. */
export async function context(
    input: Assignment,
    storage: Storage,
    workspace: string,
    parent?: State,
    viewPolicy: ViewPolicy = viewDefaults,
): Promise<Message[]> {
    check(Array.isArray(input.context ?? []), 'Expected context array')
    const messages: Message[] = []
    for (const item of input.context ?? []) {
        parent?.controller.signal.throwIfAborted()
        messages.push(await resolveItem(item))
    }
    return messages

    /** Read one context item in assignment order, retaining only authorized content. */
    async function resolveItem(item: NonNullable<Assignment['context']>[number]) {
        object(item)
        if (item.type === 'text') {
            return userMessage(string(item.content), { type: 'runtime' })
        }
        check(item.type === 'file' || item.type === 'artifact', 'Unknown context type')
        const path = relativePath(item.type === 'file' ? item.path : item.id)
        check(
            input.abilities?.includes('fs.read.workspace') &&
                (!parent || parent.task.abilities.includes('fs.read.workspace')),
            'File context requires read access',
            'DENIED',
        )
        const chunk = await storage.read(workspace, path, (file) => readChunk(file, 0, viewPolicy))
        const reference =
            item.type === 'file'
                ? { type: 'file' as const, path, workspace_id: workspace, revision: chunk.revision }
                : item
        return createMessage({
            role: 'user',
            sender: { type: 'runtime' },
            content: [reference, textBlock(JSON.stringify(chunk))],
            metadata: { required_abilities: ['fs.read.workspace'] },
        })
    }
}

/** Assemble role-specific system instructions, SOUL persona, skills and live runtime metadata. */
export function instructions(
    s: State,
    preset: WorkerPreset,
    skills: Map<string, Skill>,
    workers: readonly WorkerInfo[],
    available: string[],
    tools: string[],
    ability_tools: ToolSchema[],
): Message[] {
    const { tid, parent_tid, workspace_id, abilities } = s.task
    const role = parent_tid ? 'worker' : 'kernel'
    const presetName = preset.name ?? preset.id
    const system = systemMessage
    const soul = preset.system_prompt.trim()
    return [
        system(
            buildSystemPrompt({
                role,
                tid,
                ...(parent_tid ? { parent_tid } : {}),
                workspace_id,
                presetName,
                tools,
                abilityTools: ability_tools,
            }),
        ),
        ...(soul ? [system(soul)] : []),
        ...preset.skills.map((id) => {
            const skill = skills.get(id)
            check(skill, 'Missing skill ' + id)
            return system(skill.instructions + '\nRequires: ' + skill.required_abilities.join(', '))
        }),
        system(JSON.stringify({ role, tid, parent_tid, workspace_id, name: presetName })),
        system(JSON.stringify({ abilities, available, tools, ability_tools, workers })),
        ...(role === 'kernel' ? [system(JSON.stringify({ todos: s.todos }))] : []),
    ]
}
