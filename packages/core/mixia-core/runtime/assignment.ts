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
import type { Settings } from './options.js'
import type { Hooks } from './engine.js'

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

    /** Reject delegated leaves outside the worker's supported prefixes. */
    function compatible(id: string, abilities: string[]) {
        const supported = worker(id).supported_abilities
        check(
            abilities.every((a) => supported.some((b) => b === '*' || a === b || a.startsWith(b + '.'))),
            'Unsupported abilities for ' + id,
            'DENIED',
        )
    }

    /** Resolve a preset and its grants before constructing private assignment messages. */
    const prepare =
        (access: Access): Hooks['prepare'] =>
        async (input, workspace, parent) => {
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
            const selected = parent
                ? preset.model
                : await storage.locks.reading(
                      workspace,
                      async () => (await options.workspaceModel?.(workspace)) ?? preset.model,
                  )
            return { input: assignment, workspace, model: selected, history }
        }

    /** Rebuild authority and instructions before selecting the conversation view. */
    function assemble(s: State, request?: CompactOptions) {
        const preset = s.task.parent_tid ? worker(s.task.preset) : kernel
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
        const view = compact(s, budget(options, s.model, header, tools), options.context, request)
        return { header, view, tools, generation: { ...options.generation, ...preset.generation } }
    }

    /** Validate the target and return counts without starting a new inference. */
    function manual(s: State, request: CompactOptions = {}) {
        return assemble(s, validate(compactOptionsSchema, request, 'compact options')).view.result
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
        const preset = s.task.parent_tid ? worker(s.task.preset) : kernel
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
        const preset = s.task.parent_tid ? worker(s.task.preset) : kernel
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
            generation: { ...options.generation, ...preset.generation },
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
        prepare,
        compatible,
        infer,
        initTemplate,
        authority,
        assignMessage,
        /** Return a detached catalog of available worker profiles. */
        listWorkers: () => structuredClone(workers),
    }
}
