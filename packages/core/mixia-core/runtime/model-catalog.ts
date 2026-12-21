import { check } from '../common.js'
import type { Args, WorkerPreset } from '../contracts.js'
import type { ModelProfile, ReasoningEffort } from '../schema.js'
import type { State } from '../task/state.js'
import type { Settings } from './options.js'

/**
 * Manage configured non-sensitive model profiles, the mutable runtime default model
 * and default reasoning effort, and layered per-task generation resolution.
 */
export function createModelCatalog(
    options: Settings,
    resolvePreset: (s: State) => WorkerPreset,
    onDefaultModelChange: (nextModel: string) => void,
) {
    const profiles: Record<string, ModelProfile> = options.modelProfiles ?? {}
    let defaultModel = options.model
    const defaultGeneration: Args = { ...options.generation }
    let defaultEffortOverride: ReasoningEffort | undefined

    /** Reject unknown model IDs when an explicit model catalog is configured. */
    function assertKnownModel(id: string) {
        if (Object.keys(profiles).length > 0) {
            check(id in profiles, 'Unknown model: ' + id, 'NOT_FOUND')
        }
    }

    /** Layer global defaults with a model profile's configured generation and reasoning effort. */
    function profileGeneration(modelId: string): Args {
        const profile = profiles[modelId]
        const profileEffort = profile?.reasoning_effort
        const activeEffort =
            modelId === defaultModel && defaultEffortOverride !== undefined
                ? defaultEffortOverride
                : profileEffort
        return {
            ...defaultGeneration,
            ...(profile?.generation ?? {}),
            ...(activeEffort !== undefined ? { reasoning_effort: activeEffort } : {}),
        }
    }

    /** Resolve the effective generation map for one task, honoring any explicit per-task override. */
    function effectiveGeneration(s: State): Args {
        if (s.generation) {
            return { ...s.generation }
        }
        const preset = resolvePreset(s)
        return { ...profileGeneration(s.model), ...preset.generation }
    }

    /** Compute the next generation map when switching a task's model and/or reasoning effort. */
    function nextTaskGeneration(s: State, nextModel: string, effort?: ReasoningEffort): Args {
        const preset = resolvePreset(s)
        const base =
            nextModel !== s.model
                ? { ...profileGeneration(nextModel), ...preset.generation }
                : effectiveGeneration(s)
        if (effort === undefined) {
            return base
        }
        return { ...base, reasoning_effort: effort }
    }

    /** Return the current runtime default model ID and all configured non-sensitive model profiles. */
    function listModels() {
        const configured = Object.values(profiles)
        const list = configured.length ? configured : [{ id: defaultModel, model: defaultModel }]
        return { default_model: defaultModel, models: structuredClone(list) }
    }

    /** Update the runtime default model and/or default reasoning effort for future tasks. */
    function updateDefault(nextModel?: string, effort?: ReasoningEffort) {
        const previous = defaultModel
        if (nextModel !== undefined) {
            assertKnownModel(nextModel)
            defaultModel = nextModel
            defaultEffortOverride = undefined
            onDefaultModelChange(nextModel)
        }
        if (effort !== undefined) {
            defaultEffortOverride = effort
        }
        const effectiveEffort = profileGeneration(defaultModel).reasoning_effort as
            ReasoningEffort | undefined
        return {
            previous_model: previous,
            model: defaultModel,
            ...(effectiveEffort !== undefined ? { reasoning_effort: effectiveEffort } : {}),
            compacted: false,
        }
    }

    return {
        /** Read the current mutable default model ID used for newly spawned tasks. */
        currentDefault: () => defaultModel,
        assertKnownModel,
        profileGeneration,
        effectiveGeneration,
        nextTaskGeneration,
        listModels,
        updateDefault,
    }
}
