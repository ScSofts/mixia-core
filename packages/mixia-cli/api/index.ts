import { runtimeError, type Runtime } from 'mixia-core'
import { taskMethods } from './tasks.js'
import { permissionMethods } from './permissions.js'
import { storageMethods } from './storage.js'
import { serverMethods } from './server.js'

/** Register the server's methods and provide cleanup for kernels started by this client. */
export async function createApi(runtime: Runtime, initial: string) {
    const { storage } = runtime
    if (!storage.list().includes(initial)) {
        await storage.create(initial)
    }
    const tasks = taskMethods(runtime, initial)
    const methods = {
        ...serverMethods(runtime),
        ...tasks.methods,
        ...permissionMethods(runtime),
        ...storageMethods(storage, initial),
    }

    /** Resolve only registered method names and pass parameters through the method validator. */
    function dispatch(name: string, params: unknown) {
        if (!Object.hasOwn(methods, name)) {
            throw runtimeError('UNKNOWN_METHOD', 'Unknown method')
        }
        return methods[name as keyof typeof methods](params)
    }

    return { dispatch, close: tasks.close }
}
