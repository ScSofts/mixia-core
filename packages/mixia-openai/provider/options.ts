import { z } from 'zod'
import { nonempty, callable } from 'mixia-core'

/** Validate credentials, optional HTTP transport and paired nonnegative prices. */
export const optionsSchema = z.strictObject({
    apiKey: nonempty.optional(),
    endpoint: z.url({ protocol: /^https?$/ }).optional(),
    fetch: callable<typeof fetch>().optional(),
    prices: z.strictObject({ input: z.number().nonnegative(), output: z.number().nonnegative() }).optional(),
})

/**
 * Describes one model connection. Prices are per million input or output tokens.
 * A custom fetch function may be supplied for a trusted transport.
 */
export type ProviderOptions = z.infer<typeof optionsSchema>
