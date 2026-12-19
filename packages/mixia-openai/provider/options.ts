import { z } from 'zod'
import { nonempty, callable, validate } from 'mixia-core'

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

const settings = optionsSchema.omit({ fetch: true })

/** Validate serializable provider settings before spawning and again at the IPC boundary. */
export function providerSettings(value: unknown) {
    return validate(settings, value, 'provider options', 'CONFIG')
}
