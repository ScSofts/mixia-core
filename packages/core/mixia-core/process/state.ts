import { z } from 'zod'
import { check } from '../common.js'
import { budget } from '../context/budget.js'
import { compact } from '../context/compression/compact.js'
import { instructions } from '../context/assemble.js'
import { createConversation, type Conversation } from '../context/history.js'
import { recall } from '../context/retrieval.js'
import type { Delivery, Message, Skill } from '../contracts.js'
import { systemMessage, userMessage } from '../message/create.js'
import { toolMessage, type Action } from '../message/model.js'
import { failure } from '../runtime/feedback.js'
import type { Settings } from '../runtime/options.js'
import { compactOptionsSchema, type CompactOptions, type CompactResult } from '../schema/context.js'
import { isContextSyscall } from '../syscall/names.js'
import type { State } from '../task/state.js'
import type { AssignMessage, AuthoritySnapshot, ConversationDelta, InitMessage } from './protocol.js'

/** Holds one child process's active task context, conversation state and effective ability permissions. */
export interface ActiveTaskState {
    readonly assignment: string
    readonly role: 'kernel' | 'worker'
    model: string
    generation: AssignMessage['generation']
    readonly preset: AssignMessage['preset']
    readonly tools: AssignMessage['tools']
    readonly task: AssignMessage['task']
    authority: AuthoritySnapshot
    readonly conversation: Conversation
    synced: number
    lastInstructions?: string
}

/** Report whether a syscall executes directly against the child process's own conversation state. */
export const isLocalContextCall = isContextSyscall

/** Build a State-shaped view over the child's private conversation for shared context helpers. */
function localStateView(active: ActiveTaskState): State {
    return {
        task: {
            tid: active.task.tid,
            parent_tid: active.task.parent_tid,
            kernel_tid: active.task.kernel_tid,
            workspace_id: active.task.workspace_id,
            preset: active.task.preset,
            prompt: '',
            context: [],
            abilities: active.authority.abilities,
            status: 'running',
            created_at: 0,
            rounds: active.task.rounds,
            tokens: 0,
            cost: 0,
        },
        model: active.model,
        controller: new AbortController(),
        children: new Set(),
        inbox: [],
        history: active.conversation,
        views: undefined as unknown as State['views'],
        results: [],
        listeners: new Set(),
        todos: active.authority.todos,
    }
}

/**
 * Manage private conversation state and ability permissions inside a kernel or worker process.
 * Workers replace all context and permissions on each new assignment and clear them when idle.
 */
export function createAgentState(init: InitMessage) {
    const skills = new Map<string, Skill>(init.skills.map((skill) => [skill.id, skill]))
    const settings = {
        context: init.context,
        modelProfiles: init.modelProfiles,
        limits: { contextChars: init.contextChars },
    } as Settings
    let active: ActiveTaskState | undefined

    /** Require an active task assignment before reading or mutating conversation state. */
    function current() {
        check(active, 'No active task assignment', 'AGENT_PROTOCOL')
        return active
    }

    /** Completely replace the process's conversation context and ability permissions for a task. */
    function replace(assign: AssignMessage) {
        const pinnedSet = new Set(assign.conversation.pinned)
        const prior = assign.conversation.messages.filter((message) => !pinnedSet.has(message.id))
        const pinned = assign.conversation.messages.filter((message) => pinnedSet.has(message.id))
        const conversation = createConversation(assign.task.tid, [], [])
        assign.conversation.messages.forEach((message) => conversation.append(message))
        conversation.pinned.clear()
        pinned.forEach((message) => conversation.pinned.add(message.id))
        if (!pinned.length && prior.length) {
            assign.conversation.pinned.forEach((id) => conversation.pinned.add(id))
        }
        conversation.state.through = assign.conversation.through
        conversation.state.round = assign.conversation.round
        conversation.state.requested = assign.conversation.requested
        active = {
            assignment: assign.assignment,
            role: assign.role,
            model: assign.model,
            generation: structuredClone(assign.generation),
            preset: structuredClone(assign.preset),
            tools: structuredClone(assign.tools),
            task: { ...assign.task },
            authority: structuredClone(assign.authority),
            conversation,
            synced: assign.conversation.messages.length,
        }
        appendMailbox(assign.mailbox)
        return active
    }

    /** Wipe all active conversation messages, summaries, recalls and ability permissions on park or submit. */
    function clear() {
        if (!active) {
            return
        }
        active.conversation.transient.clear()
        active = undefined
    }

    /** Replace the live ability permissions, visible tools, todos and pending approvals from the manager. */
    function setAuthority(authority: AuthoritySnapshot) {
        current().authority = structuredClone(authority)
    }

    /** Append incoming mailbox deliveries into the process's own conversation stream. */
    function appendMailbox(mailbox: readonly Delivery[]) {
        const state = current()
        mailbox.forEach((delivery) => state.conversation.append(delivery.message))
    }

    /** Append a structured runtime feedback message to the process's own conversation stream. */
    function appendFeedback(value: unknown) {
        current().conversation.append(userMessage(JSON.stringify(value), { type: 'runtime' }))
    }

    /** Append a tool result, preserving transient full recall text only for the immediate next turn. */
    function appendToolResult(parent: Message, action: Action, grants: string[], result: unknown) {
        const state = current()
        const message = toolMessage(parent, action, grants, result)
        if (action.name === 'context-read') {
            const page = z.object({ message_id: z.uuid() }).parse(result)
            const reference = toolMessage(parent, action, grants, {
                reference: page.message_id,
                offset: action.arguments.offset,
            })
            state.conversation.append(reference)
            state.conversation.transient.set(reference.id, { ...message, id: reference.id })
            return
        }
        state.conversation.append(message)
    }

    /** Append a failed tool call result to the process's own conversation stream. */
    function appendToolError(
        parent: Message,
        action: Action,
        grants: string[],
        error: { code: string; message: string },
    ) {
        current().conversation.append(toolMessage(parent, action, grants, null, error))
    }

    /** Assemble instructions, apply compaction using live abilities and return the model request view. */
    function assemble(request?: CompactOptions, targetModel?: string) {
        const state = current()
        const viewState = localStateView(state)
        const header = instructions(
            viewState,
            state.preset,
            skills,
            init.workers,
            init.available,
            state.tools.map((tool) => tool.name),
            state.authority.ability_tools,
        )
        if (state.authority.pending_permissions.length) {
            header.push(
                systemMessage(JSON.stringify({ pending_permissions: state.authority.pending_permissions })),
            )
        }
        const view = compact(
            viewState,
            budget(settings, targetModel ?? state.model, header, state.tools),
            init.context,
            request,
        )
        return { header, view }
    }

    /** Compact against the target model's context window before applying a live model or effort switch. */
    function switchModel(
        nextModel: string,
        nextGeneration: AssignMessage['generation'],
        shouldCompact: boolean,
    ) {
        const state = current()
        let compaction: CompactResult | undefined
        if (shouldCompact) {
            compaction = assemble({}, nextModel).view.result
        }
        state.model = nextModel
        state.generation = structuredClone(nextGeneration)
        return { compacted: shouldCompact, ...(compaction ? { compaction } : {}) }
    }

    /** Build the next inference payload from the child's own conversation and consume transient recalls. */
    function buildInference() {
        const state = current()
        const { header, view } = assemble()
        state.lastInstructions = JSON.stringify(header.map((message) => message.content))
        state.conversation.transient.clear()
        return {
            model: state.model,
            messages: [...header, ...view.selected],
            tools: state.tools,
            generation: state.generation,
        }
    }

    /** Run manual compaction or private recall directly against the child's own conversation state. */
    function runContextOp(name: string, args: Record<string, unknown>) {
        const state = current()
        if (name === 'context-compact') {
            return {
                result: assemble(compactOptionsSchema.parse(args)).view.result,
                grants: [] as string[],
            }
        }
        const viewState = localStateView(state)
        const result = recall(viewState, name, args, settings)
        return { result, grants: viewState.resultGrants ?? [] }
    }

    /** Extract newly appended messages and compaction counters since the last delta sent to manager. */
    function takeDelta(): ConversationDelta {
        const state = current()
        const messages = structuredClone(state.conversation.messages.slice(state.synced))
        state.synced = state.conversation.messages.length
        const instructionsHeader = state.lastInstructions
        state.lastInstructions = undefined
        return {
            messages,
            through: state.conversation.state.through,
            round: state.conversation.state.round,
            requested: state.conversation.state.requested,
            ...(instructionsHeader === undefined ? {} : { instructions: instructionsHeader }),
        }
    }

    /** Convert an in-process exception into a safe coded error payload for feedback or tool results. */
    function formatFailure(error: unknown) {
        return failure(error)
    }

    return {
        /** Return the active task state if one is currently loaded. */
        get: () => active,
        current,
        replace,
        clear,
        setAuthority,
        appendMailbox,
        appendFeedback,
        appendToolResult,
        appendToolError,
        buildInference,
        runContextOp,
        switchModel,
        takeDelta,
        formatFailure,
    }
}

/** Exposes child-owned conversation and permission state operations to the agent loop. */
export type AgentState = ReturnType<typeof createAgentState>
