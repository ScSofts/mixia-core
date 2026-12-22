import { check } from '../common.js'
import type { Message, MessageList, ToolSchema } from '../contracts.js'
import type { Settings } from '../runtime/options.js'
import { validate, offsetSchema } from '../schema/values.js'

/** Bind the selected model's counter or estimate one token per three UTF-8 bytes. */
export function tokenCounter(options: Settings, model: string) {
    const counter = options.countTokens

    /** Reject invalid counts supplied by a host. */
    return (text: string) =>
        counter
            ? validate(offsetSchema, counter(model, text), 'token count')
            : Math.ceil(Buffer.byteLength(text) / 3)
}

/**
 * Reserve space for instructions, tools, framing and output before selecting history.
 * Resolves per-model `context_window` and `reserve_tokens` before falling back to global settings.
 * Uses tokens with a window and UTF-16 units otherwise. Raises LIMIT on overflow.
 */
export function budget(options: Settings, model: string, header: MessageList, tools: ToolSchema[]) {
    const config = options.context
    const profile = options.modelProfiles?.[model]
    const window = profile?.context_window ?? config?.window
    const reserve = profile?.reserve_tokens ?? config?.reserve ?? 0
    const tokens = tokenCounter(options, model)
    const chars = window === undefined

    /** Price a serialized value in the active context unit. */
    const units = (value: unknown) => (chars ? JSON.stringify(value).length : tokens(JSON.stringify(value)))

    /** Include per-message framing when measuring one entry. */
    const cost = (m: Message) => units(m) + 4

    /** Sum complete message costs in the current budget unit. */
    const total = (list: MessageList) => list.reduce((sum, m) => sum + cost(m), 0)
    const max = window ?? options.limits.contextChars
    const reserved = chars ? 0 : reserve
    const overhead = total(header) + units({ tools, messages: [] }) + 8
    const available = max - reserved - overhead
    check(available > 0, 'Instructions and tools exceed context window', 'LIMIT')
    return {
        available,
        cost,
        total,
        overhead,
        /** Estimate tokens for the full request including tools and system messages. */
        report: (list: MessageList) => tokens(JSON.stringify({ messages: [...header, ...list], tools })),
        /** Convert policy targets into the context window's working unit. */
        fromTokens: (value: number) => (chars ? value * 3 : value),
    }
}

/** Provides available input capacity and consistent measurements for one inference. */
export type Budget = ReturnType<typeof budget>
