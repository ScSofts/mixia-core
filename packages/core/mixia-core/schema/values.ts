import { z } from 'zod'
import { runtimeError } from '../shared/errors.js'

/** Parse a boundary value or raise a coded error naming only its source and invalid field. */
export function validate<T>(schema: z.ZodType<T>, input: unknown, source: string, code = 'INVALID'): T {
    const result = schema.safeParse(input)
    if (result.success) {
        return result.data
    }
    const issue = result.error.issues[0]!
    const field = [...issue.path, ...(issue.code === 'unrecognized_keys' ? issue.keys : [])].join('.')
    throw runtimeError(code, 'Invalid ' + source + (field ? ' at ' + field : ''))
}

/** Require at least one character without modifying the input. */
export const nonempty = z.string().min(1)

/** Accept portable aliases for workers and local resource directories. */
export const identifier = z.string().regex(/^[a-zA-Z0-9][\w-]*$/)

/** Validate a lowercase storage directory name, including the global workspace. */
export const storageId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)

/** Reserve global for shared storage and accept regular workspace names. */
export const workspaceId = storageId.refine((id) => id !== 'global')

/** Check at registration time that a typed host hook is callable. */
export const callable = <T>() => z.custom<T>((value) => typeof value === 'function')

/** Require a list of nonempty strings. */
export const stringsSchema = z.array(nonempty)

/** Accept a string-keyed argument object before operation-specific validation. */
export const argsSchema = z.record(z.string(), z.unknown())

/** Require a safe nonnegative integer for offsets and counters. */
export const offsetSchema = z.int().nonnegative()
