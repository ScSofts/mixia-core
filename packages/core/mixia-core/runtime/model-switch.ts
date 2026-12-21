import { check } from '../common.js'
import type { Args } from '../contracts.js'
import {
    modelSwitchOptionsSchema,
    validate,
    type CompactResult,
    type ModelSwitchOptions,
    type ModelSwitchResult,
    type ReasoningEffort,
} from '../schema.js'
import { terminal, type Registry, type State } from '../task/registry.js'

/** Collaborators needed to apply a live model or reasoning effort switch with pre-switch compaction. */
export interface ModelSwitchDependencies {
    reg: Registry
    checkpoint: (tid: string) => void
    assertKnownModel: (id: string) => void
    nextTaskGeneration: (s: State, nextModel: string, effort?: ReasoningEffort) => Args
    compactForModel: (s: State, targetModel: string) => CompactResult
    updateDefault: (nextModel?: string, effort?: ReasoningEffort) => ModelSwitchResult
    switchModelLive: (
        tid: string,
        model: string,
        generation: Args,
        compact: boolean,
    ) => Promise<{ compacted: boolean; compaction?: CompactResult }> | undefined
}

/** Persist an updated kernel checkpoint after a live root task switches model or effort. */
function maybeCheckpoint(state: State, checkpoint: (tid: string) => void) {
    if (!state.task.parent_tid) {
        checkpoint(state.task.tid)
    }
}

/** Build the validated switch result payload from the settled model, generation and compaction counts. */
function formatSwitchResult(
    tid: string,
    previousModel: string,
    nextModel: string,
    generation: Args,
    compacted: boolean,
    compaction?: CompactResult,
): ModelSwitchResult {
    const effort = generation.reasoning_effort as ReasoningEffort | undefined
    return {
        tid,
        previous_model: previousModel,
        model: nextModel,
        ...(effort !== undefined ? { reasoning_effort: effort } : {}),
        compacted,
        ...(compaction ? { compaction } : {}),
    }
}

/**
 * Create the host model-switching controller supporting both runtime default changes
 * and live active-task switches with automatic compaction to the target model's context window.
 */
export function createModelSwitcher(deps: ModelSwitchDependencies) {
    /** Switch the runtime default (when `tid` is omitted) or an active task's model and/or effort. */
    return async function switchModel(input: ModelSwitchOptions): Promise<ModelSwitchResult> {
        const parsed = validate(modelSwitchOptionsSchema, input, 'model switch options')
        if (!parsed.tid) {
            return deps.updateDefault(parsed.model, parsed.reasoning_effort)
        }
        const state = deps.reg.get(parsed.tid)
        check(!terminal(state), 'Task already finished', 'INVALID')
        const previousModel = state.model
        const nextModel = parsed.model ?? previousModel
        if (parsed.model !== undefined) {
            deps.assertKnownModel(nextModel)
        }
        const nextGeneration = deps.nextTaskGeneration(state, nextModel, parsed.reasoning_effort)
        const shouldCompact = nextModel !== previousModel
        const live = deps.switchModelLive(state.task.tid, nextModel, nextGeneration, shouldCompact)
        if (live) {
            const outcome = await live
            state.model = nextModel
            state.generation = nextGeneration
            maybeCheckpoint(state, deps.checkpoint)
            return formatSwitchResult(
                state.task.tid,
                previousModel,
                nextModel,
                nextGeneration,
                outcome.compacted,
                outcome.compaction,
            )
        }
        const compaction = shouldCompact ? deps.compactForModel(state, nextModel) : undefined
        state.model = nextModel
        state.generation = nextGeneration
        maybeCheckpoint(state, deps.checkpoint)
        return formatSwitchResult(
            state.task.tid,
            previousModel,
            nextModel,
            nextGeneration,
            shouldCompact,
            compaction,
        )
    }
}
