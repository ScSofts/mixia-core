import { userMessage, systemMessage } from '../message/create.js'
import { budget } from '../context/budget.js'
import { compact } from '../context/compression/compact.js'
import type { State } from '../task/state.js'
import { compactOptionsSchema, resolveViewPolicy, validate, type CompactOptions } from '../schema.js'
import { check } from '../common.js'
import type { Assignment, Delivery, WorkerPreset } from '../contracts.js'
import { createWorkerRegistry } from '../agent/presets.js'
import { context, instructions } from '../context/assemble.js'
import { kernelSyscalls, taskSyscalls } from '../syscall/registry.js'
import type { Catalog } from '../ability/catalog.js'
import type { Access } from '../ability/access.js'
import type { Storage } from '../workspace/store.js'
import type { AssignMessage, AuthoritySnapshot } from '../process/protocol.js'
import type { InitTemplate } from '../process/pool.js'
import { createModelCatalog } from './model-catalog.js'
import type { Settings } from './options.js'
import type { Hooks, SpawnOverrides } from './engine.js'

/** Resolve assignments and model inputs using the configured workers and catalog. */
export function createAgents(
    options: Settings,
    catalog: Catalog,
    storage: Storage,
    requests: () => ReturnType<Access['requests']>,
) {
    const { model } = options
    const viewPolicy = resolveViewPolicy(options.context)
    const { get: worker, workers } = createWorkerRegistry(model, options.workers)
    const skills = new Map((options.skills ?? []).map((s) => [s.id, s]))

    const kernel: WorkerPreset = {
        id: 'kernel',
        description: 'Coordinator',
        model,
        skills: options.kernel?.skills ?? [],
        supported_abilities: ['*'],
        system_prompt: [
            'You are the user-facing kernel. Plan, delegate, validate results, maintain WORKSPACE.md and report to the user.',
            options.kernel?.instructions,
            options.kernel?.memory && 'Kernel memory\n' + options.kernel.memory,
        ]
            .filter(Boolean)
            .join('\n\n'),
    }

    /** Resolve the worker preset or root kernel descriptor for a task state. */
    const presetOf = (s: State) => (s.task.parent_tid ? worker(s.task.preset) : kernel)

    const models = createModelCatalog(options, presetOf, (nextModel) => {
        kernel.model = nextModel
    })

    /** Reject delegated leaves outside the worker's supported prefixes. */
    function compatible(id: string, abilities: string[]) {
        const supported = worker(id).supported_abilities
        check(
            abilities.every((a) => supported.some((b) => b === '*' || a === b || a.startsWith(b + '.'))),
            'Unsupported abilities for ' + id,
            'DENIED',
        )
    }

    /** Resolve the target model for a new kernel or worker task, honoring explicit and workspace overrides. */
    async function resolveTaskModel(
        workspace: string,
        preset: WorkerPreset,
        parent?: State,
        overrides?: SpawnOverrides,
    ) {
        if (overrides?.model) {
            models.assertKnownModel(overrides.model)
            return overrides.model
        }
        if (parent) {
            return preset.model === model ? models.currentDefault() : preset.model
        }
        const workspaceOverride = await storage.locks.reading(workspace, () =>
            options.workspaceModel?.(workspace),
        )
        return workspaceOverride && workspaceOverride !== model ? workspaceOverride : models.currentDefault()
    }

    /** Resolve a preset and its grants before constructing private assignment messages. */
    const prepare =
        (access: Access): Hooks['prepare'] =>
        async (input, workspace, parent, overrides) => {
            check(workspace !== 'global' && storage.list().includes(workspace), 'Expected regular workspace')
            const preset = parent ? worker(input.preset) : kernel
            const abilities = parent
                ? access.delegate(parent, preset.id, input.abilities ?? [])
                : catalog.expand(input.abilities ?? [])
            const assignment: Assignment = { ...input, preset: preset.id, abilities, prompt: input.prompt }
            const history = await context(assignment, storage, workspace, parent, viewPolicy)
            parent?.controller.signal.throwIfAborted()
            history.push(
                userMessage(
                    assignment.prompt,
                    parent ? { type: 'agent', tid: parent.task.tid } : { type: 'user' },
                ),
            )
            const selected = await resolveTaskModel(workspace, preset, parent, overrides)
            const generation =
                overrides?.reasoning_effort !== undefined
                    ? {
                          ...models.profileGeneration(selected),
                          ...preset.generation,
                          reasoning_effort: overrides.reasoning_effort,
                      }
                    : undefined
            return { input: assignment, workspace, model: selected, history, generation }
        }

    /** Rebuild authority and instructions before selecting the conversation view. */
    function assemble(s: State, request?: CompactOptions, targetModel?: string) {
        const preset = presetOf(s)
        const tools = [...taskSyscalls, ...(s.task.parent_tid ? [] : kernelSyscalls)]
        const header = instructions(
            s,
            preset,
            skills,
            workers,
            catalog.list(),
            tools.map((t) => t.name),
            catalog.visible(s.task.abilities, preset.id),
        )
        const pending = requests().filter((req) => req.approver === s.task.tid)
        if (pending.length) {
            header.push(systemMessage(JSON.stringify({ pending_permissions: pending.map((p) => p.id) })))
        }
        const view = compact(
            s,
            budget(options, targetModel ?? s.model, header, tools),
            options.context,
            request,
        )
        return { header, view, tools, generation: models.effectiveGeneration(s) }
    }

    /** Validate the target and return counts without starting a new inference. */
    function manual(s: State, request: CompactOptions = {}) {
        return assemble(s, validate(compactOptionsSchema, request, 'compact options')).view.result
    }

    /** Compact a task's history against a target model's context window before switching models. */
    function compactForModel(s: State, targetModel: string) {
        return assemble(s, {}, targetModel).view.result
    }

    /** Record instruction changes and consume recalled payloads for the next request. */
    const infer: Hooks['infer'] = (s) => {
        const { header, view, tools, generation } = assemble(s)
        s.saveInstructions?.(JSON.stringify(header.map((m) => m.content)))
        s.history.transient.clear()
        return { messages: [...header, ...view.selected], tools, generation }
    }

    /** Build the static catalog and context policy transmitted once when child processes start. */
    function initTemplate(): InitTemplate {
        return {
            ...(options.context ? { context: options.context } : {}),
            ...(options.modelProfiles ? { modelProfiles: structuredClone(options.modelProfiles) } : {}),
            contextChars: options.limits.contextChars,
            workers: workers.map((entry) => ({
                ...entry,
                skills: [...entry.skills],
                supported_abilities: [...entry.supported_abilities],
            })),
            available: catalog.list(),
            skills: (options.skills ?? []).map((skill) => ({
                ...skill,
                required_abilities: [...skill.required_abilities],
            })),
        }
    }

    /** Build the current live authority, visible tools, todos and pending approvals for one task. */
    function authority(s: State): AuthoritySnapshot {
        const preset = presetOf(s)
        return {
            abilities: [...s.task.abilities],
            ability_tools: catalog.visible(s.task.abilities, preset.id),
            todos: structuredClone(s.todos),
            pending_permissions: requests()
                .filter((req) => req.approver === s.task.tid)
                .map((req) => req.id),
        }
    }

    /** Build the complete task assignment payload that seeds a kernel or replaces a worker's context. */
    function assignMessage(s: State, assignment: string, mailbox: Delivery[]): AssignMessage {
        const preset = presetOf(s)
        const role = s.task.parent_tid ? 'worker' : 'kernel'
        const tools = [...taskSyscalls, ...(s.task.parent_tid ? [] : kernelSyscalls)]
        return {
            type: 'assign',
            assignment,
            role,
            task: {
                tid: s.task.tid,
                ...(s.task.parent_tid ? { parent_tid: s.task.parent_tid } : {}),
                kernel_tid: s.task.kernel_tid,
                workspace_id: s.task.workspace_id,
                preset: s.task.preset,
                rounds: s.task.rounds,
            },
            model: s.model,
            generation: models.effectiveGeneration(s),
            preset: {
                ...structuredClone(preset),
                skills: [...preset.skills],
                supported_abilities: [...preset.supported_abilities],
            },
            tools: structuredClone(tools),
            authority: authority(s),
            conversation: {
                messages: s.history.snapshot(),
                pinned: [...s.history.pinned],
                through: s.history.state.through,
                round: s.history.state.round,
                requested: s.history.state.requested,
            },
            mailbox: structuredClone(mailbox),
        }
    }

    return {
        manual,
        compactForModel,
        prepare,
        compatible,
        infer,
        initTemplate,
        authority,
        assignMessage,
        assertKnownModel: models.assertKnownModel,
        nextTaskGeneration: models.nextTaskGeneration,
        listModels: models.listModels,
        updateDefault: models.updateDefault,
        /** Return a detached catalog of available worker profiles. */
        listWorkers: () => structuredClone(workers),
    }
}
