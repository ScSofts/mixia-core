import type { Args } from '../contracts.js'
import { argsSchema, nonempty, stringsSchema, validate } from '../schema/values.js'

/** Require a nonempty string at an untyped argument boundary. */
export function string(value: unknown): string {
    return validate(nonempty, value, 'string')
}

/** Validate a list of nonempty strings before processing grants or IDs. */
export function strings(value: unknown): string[] {
    return validate(stringsSchema, value, 'string array')
}

/** Require an argument record with string keys. */
export function object(value: unknown): Args {
    return validate(argsSchema, value, 'object')
}

/** Notify a snapshot of listeners so callbacks can unregister themselves safely. */
export function notifyAll(listeners: Set<() => void>) {
    Array.from(listeners).forEach((notify) => notify())
}
