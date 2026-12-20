import { z } from 'zod'
import { nonempty, offsetSchema, stringsSchema, storageId, workspaceId, type Storage } from 'mixia-core'
import { workspace, ack, method, empty } from './method.js'
const scope = z.strictObject({ workspace_id: storageId.optional() })

const transfer = workspace.partial().extend({ source: nonempty, destination: nonempty })

const lock = z.strictObject({
    workspace_id: nonempty,
    path: nonempty,
    owner_tid: nonempty,
    acquired_at: offsetSchema,
})

/** Register host workspace, merge, lock, transfer and recovery operations. */
export function storageMethods(storage: Storage, initial: string) {
    return {
        'lock.list': method(scope, lock.array(), (p) => storage.locks.list(p.workspace_id)),
        'workspace.list': method(empty, workspaceId.array(), () => storage.list()),
        'workspace.create': method(workspace, workspace, async (p) => ({
            workspace_id: await storage.create(p.workspace_id),
        })),
        'workspace.knowledge.read': method(
            scope,
            z.strictObject({ content: z.string(), revision: nonempty }),
            (p) => storage.document(p.workspace_id ?? initial),
        ),
        'workspace.fork': method(
            workspace.partial().extend({ destination: workspaceId }),
            workspace,
            async (p) => ({ workspace_id: await storage.fork(p.workspace_id ?? initial, p.destination) }),
        ),
        'workspace.merge': method(
            workspace.partial().extend({
                source: workspaceId,
                review: z.strictObject({ source: nonempty, destination: nonempty }).optional(),
            }),
            z.strictObject({ changes: stringsSchema, conflicts: stringsSchema }),
            (p) => storage.merge(p.source, p.workspace_id ?? initial, 'user', p.review),
        ),
        'global.import': method(transfer, ack, (p) =>
            storage.transfer(p.workspace_id ?? initial, p.source, 'global', p.destination, 'user', false),
        ),
        'global.export': method(transfer, ack, (p) =>
            storage.transfer('global', p.source, p.workspace_id ?? initial, p.destination, 'user', false),
        ),
        'global.recycle': method(
            z.strictObject({ path: nonempty }),
            z.strictObject({ key: nonempty }),
            async (p) => ({ key: await storage.recycle('global', p.path, 'user') }),
        ),
        'file.restore': method(scope.extend({ key: nonempty, path: nonempty }), ack, (p) =>
            storage.restore(p.workspace_id ?? initial, p.key, p.path, 'user'),
        ),
    }
}
