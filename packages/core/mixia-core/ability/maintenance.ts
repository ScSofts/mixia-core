import { z } from 'zod'
import { check } from '../common.js'
import type { AbilityPack } from '../contracts.js'

/** Register permanent session cleanup behind the explicit history deletion grant. */
export function maintenance(): AbilityPack {
    return {
        id: 'history',
        description: 'Session history maintenance',
        abilities: [{ id: 'history.delete', description: 'Permanently delete inactive session history' }],
        tools: [
            {
                name: 'history.delete',
                description: 'Permanently delete an inactive kernel session and its worker histories.',
                parameters: z.strictObject({ kernel_tid: z.uuid() }),
                grants: [['history.delete']],
                /** Require destructive maintenance authority independently of history read access. */
                requires: () => ['history.delete'],
                /** Delete an inactive kernel family through the operation-scoped cleanup callback. */
                execute(args, { history }) {
                    check(history.remove, 'Missing delete grant', 'DENIED')
                    history.remove(z.uuid().parse(args.kernel_tid))
                },
            },
        ],
    }
}
