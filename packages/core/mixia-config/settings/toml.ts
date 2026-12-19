import { parse, TomlError } from 'smol-toml'
import type { z } from 'zod'
import { runtimeError, validate as parseValue } from 'mixia-core'

/** Attach the source name and CONFIG error code to schema failures. */
export function validate<T>(schema: z.ZodType<T>, input: unknown, source: string): T {
    return parseValue(schema, input, 'setting in ' + source, 'CONFIG')
}

/** Parse bounded-depth TOML and report syntax locations without exposing submitted values. */
export function decode<T>(schema: z.ZodType<T>, source: string, file: string): T {
    let values: unknown
    try {
        values = parse(source.replace(/^\uFEFF/, ''), { unsafeKeyBehaviour: 'throw', maxDepth: 32 })
    } catch (error) {
        const at = error instanceof TomlError ? ' at line ' + error.line + ', column ' + error.column : ''
        throw runtimeError('CONFIG', 'Invalid TOML in ' + file + at)
    }
    return validate(schema, values, file)
}
