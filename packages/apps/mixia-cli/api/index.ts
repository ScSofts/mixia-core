import { runtimeError, type Runtime } from 'mixia-core'
import { taskMethods } from './tasks.js'
import { permissionMethods } from './permissions.js'
import { storageMethods } from './storage.js'
import { serverMethods, type DrainOutcome } from './server.js'

/** Optional hooks supplied by the transport host to coordinate graceful server drain. */
export interface ApiHooks {
    onDrained?: (outcome: DrainOutcome) => void
}

/** Register the server's methods and provide cleanup for kernels started by this client. */
export async function createApi(runtime: Runtime, initial: string, hooks: ApiHooks = {}) {
    const { storage } = runtime
    if (!storage.list().includes(initial)) {
        await storage.create(initial)
    }
    const tasks = taskMethods(runtime, initial)

    /** Drain active kernels up to timeoutMs and notify the transport host to finish shutdown. */
    async function runDrain(timeoutMs: number): Promise<DrainOutcome> {
        const outcome = await tasks.drain(timeoutMs)
        hooks.onDrained?.(outcome)
        return outcome
    }

    const methods = {
        ...serverMethods(runtime, runDrain),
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

    return { dispatch, close: tasks.close, drain: tasks.drain }
}
