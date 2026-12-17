import { z } from 'zod'
import { nonempty, validate, workspaceId } from 'mixia-core'

/** Require an empty parameter object for methods without options. */
export const empty = z.strictObject({})

/** Represent successful commands with no return payload as JSON null. */
export const ack = z.null()

/** Address a single live or archived task. */
export const task = z.strictObject({ tid: nonempty })

/** Identify a task family by its root ID. */
export const kernel = z.strictObject({ kernel_tid: nonempty })

/** Select a regular workspace and exclude the global storage root. */
export const workspace = z.strictObject({ workspace_id: workspaceId })

/** Bind a handler to strict input validation and a typed result projection. */
export function method<I, O>(input: z.ZodType<I>, output: z.ZodType<O>, run: (params: I) => unknown) {
    /** Validate before invoking the handler and normalize sync and async results. */
    return (params: unknown) => {
        const result = run(validate(input, params, 'params'))

        /** Validate the wire value and treat invalid handler output as an internal error. */
        const reply = (value: unknown) =>
            validate(output, value === undefined ? null : value, 'result', 'INTERNAL')
        return result instanceof Promise ? result.then(reply) : reply(result)
    }
}
