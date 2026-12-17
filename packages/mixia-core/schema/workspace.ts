import { z } from 'zod'
import { nonempty, offsetSchema } from './values.js'

/** Share the revision, content and byte-range fields between file and knowledge edits. */
export const textEditFields = {
    revision: nonempty,
    content: z.string(),
    mode: z.enum(['replace', 'append', 'range']).optional(),
    start: offsetSchema.optional(),
    end: offsetSchema.optional(),
}

/** Reject unknown edit parameters before checking the target revision. */
export const textEditSchema = z.strictObject(textEditFields)
