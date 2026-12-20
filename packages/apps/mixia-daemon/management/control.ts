import { once } from 'node:events'
import { unlink } from 'node:fs/promises'
import { createServer, createConnection, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { checkRpc, createRpcPeer, rpcError, type RpcPeer } from 'mixia-rpc'
import type { MixiaDaemon } from '../daemon.js'
import { verifyToken } from '../security/auth.js'
import { writeJsonAtomic } from '../storage/json.js'
import {
    controlFile,
    controlPipe,
    createInstance,
    liveOwner,
    readInstance,
    type Instance,
} from './instance.js'

/** Report the actual bound URL and daemon PID alongside the core's operational status. */
export function runningStatus(daemon: MixiaDaemon) {
    return {
        running: true,
        home: daemon.config.paths.root,
        pid: process.pid,
        url: daemon.gateway.address()?.url,
        ...daemon.supervisor.status(),
        connected_clients: daemon.gateway.hub.count(),
        logging: daemon.logger.stats(),
    }
}

/** Retain bounded JSON Lines framing and deadlines on the private management channel. */
function controlPeer(socket: Socket, dispatch: Parameters<typeof createRpcPeer>[0]['dispatch']) {
    socket.setTimeout(5000, () => socket.destroy())
    const peer = createRpcPeer({
        input: socket,
        output: socket,
        dispatch,
        maxLineBytes: 16384,
        maxInFlight: 2,
    })
    socket.once('close', () => void peer.close())
    return peer
}

/** Expose status and graceful shutdown only over a per-launch authenticated local socket. */
export async function listenForCommands(daemon: MixiaDaemon, stop: () => void) {
    const instance = createInstance(daemon)
    const file = controlFile(daemon.config.paths.root)
    const clients = new Map<Socket, RpcPeer>()

    /** Reject requests for other instances and keep lifecycle control off the public gateway. */
    function dispatch(method: string, params: Record<string, unknown>) {
        checkRpc(
            typeof params.token === 'string' && verifyToken(params.token, instance.token),
            'Unauthorized',
            'DENIED',
        )
        if (method === 'status') {
            return runningStatus(daemon)
        }
        checkRpc(method === 'stop', 'Unknown control command', 'UNKNOWN_METHOD')
        stop()
        return { stopping: true }
    }

    const server = createServer((socket) => {
        clients.set(socket, controlPeer(socket, dispatch))
        socket.once('close', () => clients.delete(socket))
    })
    server.maxConnections = 16
    server.listen(controlPipe(instance.id))
    await once(server, 'listening')
    try {
        await writeJsonAtomic(file, instance)
    } catch (error) {
        server.close()
        throw error
    }

    /** Flush acknowledgements before releasing the daemon lease. */
    return async function close() {
        server.close()
        await Promise.all(
            [...clients].map(async ([socket, peer]) => {
                await peer.drain(1000)
                socket.end()
            }),
        )
        await unlink(file)
    }
}

/** Connect only to the socket for the verified instance, and close it after one command. */
async function request(instance: Instance, command: 'status' | 'stop') {
    const socket = createConnection(controlPipe(instance.id))
    const peer = controlPeer(socket, () => {
        throw rpcError('UNKNOWN_METHOD', 'Unexpected management callback')
    })
    try {
        return await peer.call(command, { token: instance.token }, { timeoutMs: 5000 })
    } finally {
        await peer.close()
        socket.destroy()
    }
}

/** Return a stopped snapshot when no owner exists, including for a stale lease after a crash. */
export async function status(home: string) {
    const instance = await readInstance(home)
    return instance ? request(instance, 'status') : stoppedStatus(home)
}

/** Supply a consistent result for both a completed stop and an already stopped home. */
export function stoppedStatus(home: string) {
    return { running: false, state: 'stopped', home, pid: null, url: null }
}

/** Wait until the previous owner releases its lease so restart cannot race the draining core. */
export async function stopDaemon(home: string) {
    const instance = await readInstance(home)
    if (!instance) {
        return
    }
    await request(instance, 'stop')
    const deadline = Date.now() + instance.timeout
    while ((await liveOwner(home)) === instance.pid) {
        checkRpc(Date.now() < deadline, 'Timed out waiting for daemon shutdown', 'TIMEOUT')
        await delay(50)
    }
}
