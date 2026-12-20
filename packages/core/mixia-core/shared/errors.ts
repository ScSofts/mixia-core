/** Carries a stable machine-readable code and a message suitable for the caller. */
export type RuntimeError = Error & { readonly code: string }
const failures = new WeakSet<Error>()

/** Create a coded failure and mark its identity for safe error reporting. */
export function runtimeError(code: string, message: string): RuntimeError {
    const failure = Object.assign(new Error(message), { name: 'RuntimeError', code })
    failures.add(failure)
    return failure
}

/** Recognize runtime-issued errors without trusting arbitrary objects with a code field. */
export function isRuntimeError(value: unknown): value is RuntimeError {
    return value instanceof Error && failures.has(value)
}

/** Preserve constructor and instanceof compatibility for hosts using the original error API. */
export const RuntimeError = Object.defineProperty(runtimeError, Symbol.hasInstance, {
    value: isRuntimeError,
}) as typeof runtimeError & { new (code: string, message: string): RuntimeError }

/** Assert an invariant and throw a coded failure when it is violated. */
export function check(condition: unknown, message: string, code = 'INVALID'): asserts condition {
    if (!condition) {
        throw runtimeError(code, message)
    }
}

/** Extract a diagnostic string for private execution feedback. */
export function errorText(error: unknown) {
    return error instanceof Error ? error.message : String(error)
}
