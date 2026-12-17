import { z } from 'zod'
import { check, object, nonempty as str } from 'mixia-core'
import type { Args } from 'mixia-core'

const endpoint = z.strictObject({ workspace: z.enum(['current', 'global']), path: str })

/** Require a path and workspace selector at each endpoint of a transfer. */
export const transferSchema = z.strictObject({ source: endpoint, destination: endpoint })

/** Reject same-scope transfers and derive the direction used for grant checks. */
export function direction(a: Args) {
    const from = object(a.source).workspace,
        to = object(a.destination).workspace
    check(
        (from === 'current' && to === 'global') || (from === 'global' && to === 'current'),
        'Expected current and global endpoints',
    )
    return from === 'global' ? 'global.workspace' : 'workspace.global'
}
