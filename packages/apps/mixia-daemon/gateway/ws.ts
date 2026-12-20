import type { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket, type RawData } from 'ws'
import { createDispatcher, rpcError, type DispatchHandler, type RpcWireMessage } from 'mixia-rpc'
import type { DaemonLogger } from '../logging/store.js'
import { verifyAuthorizationHeader, type TicketStore } from '../security/auth.js'
import { defaultEventFilter, EVENT_CHANNELS, subscriptionFilterSchema, type EventHub } from './events.js'

/** Configures the authenticated multi-client WebSocket JSON-RPC 2.0 gateway. */
export interface WebSocketGatewayOptions {
    server: HttpServer | HttpsServer
    token: string
    tickets: TicketStore
    hub: EventHub
    dispatch: DispatchHandler
    maxClients: number
    maxPayloadBytes: number
    pingIntervalMs: number
    logger?: DaemonLogger
}

/** Write a minimal HTTP error response on a rejected WebSocket upgrade socket and destroy it. */
function rejectUpgrade(socket: Duplex, status: number, reason: string) {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    socket.destroy()
}

/** Extract the raw WebSocket message text from a ws RawData buffer/array. */
function rawDataToText(data: RawData): string {
    if (typeof data === 'string') {
        return data
    }
    if (Buffer.isBuffer(data)) {
        return data.toString('utf8')
    }
    if (Array.isArray(data)) {
        return Buffer.concat(data).toString('utf8')
    }
    return Buffer.from(data).toString('utf8')
}

/** Authenticate an HTTP upgrade request via Authorization Bearer header or single-use ticket. */
function authenticateUpgrade(
    request: IncomingMessage,
    url: URL,
    token: string,
    tickets: TicketStore,
): boolean {
    if (verifyAuthorizationHeader(request.headers.authorization, token)) {
        return true
    }
    const ticket = url.searchParams.get('ticket') ?? undefined
    return tickets.consume(ticket)
}

/**
 * Attach a multi-client JSON-RPC 2.0 WebSocket server at GET /v1/ws.
 * Each client owns an isolated request-ID dispatcher and subscription filter; disconnecting
 * a client cancels only its pending proxy signals without affecting running kernels.
 */
export function attachWebSocketGateway(options: WebSocketGatewayOptions) {
    const wss = new WebSocketServer({
        noServer: true,
        maxPayload: options.maxPayloadBytes,
    })
    const alive = new WeakMap<WebSocket, boolean>()
    let nextClient = 1

    /** Handle one authenticated WebSocket connection with isolated dispatch and event delivery. */
    function handleConnection(socket: WebSocket) {
        const clientId = 'ws-' + String(nextClient++)
        alive.set(socket, true)
        socket.on('pong', () => {
            alive.set(socket, true)
        })

        /** Send one JSON-RPC 2.0 frame when the WebSocket is open. */
        function sendFrame(message: RpcWireMessage) {
            if (socket.readyState === socket.OPEN) {
                socket.send(JSON.stringify(message))
            }
        }

        const subscriber = {
            id: clientId,
            filter: defaultEventFilter(),
            /** Report current outbound WebSocket buffer depth in bytes. */
            bufferedAmount: () => socket.bufferedAmount,
            /** Send one serialized notification string while the socket remains open. */
            send: (payload: string) => {
                if (socket.readyState === socket.OPEN) {
                    socket.send(payload)
                }
            },
            /** Disconnect this subscriber when its outbound buffer exceeds the configured cap. */
            evict: () => {
                options.logger?.daemon('warn', 'gateway.ws', 'Evicted slow WebSocket client', {
                    code: 'LIMIT',
                    data: { client_id: clientId },
                })
                if (socket.readyState === socket.OPEN) {
                    socket.close(1013, 'Slow client buffer exceeded')
                }
            },
        }
        options.hub.add(subscriber)

        /** Validate and apply a daemon.event.subscribe filter for this WebSocket connection. */
        function applySubscribe(params: Record<string, unknown>) {
            const parsed = subscriptionFilterSchema.safeParse(params)
            if (!parsed.success) {
                throw rpcError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid subscription filter')
            }
            const nextFilter = {
                channels: parsed.data.channels ?? [...EVENT_CHANNELS],
                workspace_id: parsed.data.workspace_id,
                kernel_tid: parsed.data.kernel_tid,
            }
            options.hub.setFilter(clientId, nextFilter)
            return nextFilter
        }

        /** Handle per-connection daemon.event.subscribe / unsubscribe or delegate to shared router. */
        function dispatchClient(
            method: string,
            params: Record<string, unknown>,
            context: { signal: AbortSignal; notification: boolean },
        ) {
            if (method === 'daemon.event.subscribe') {
                return applySubscribe(params)
            }
            if (method === 'daemon.event.unsubscribe') {
                options.hub.setFilter(clientId, { channels: [] })
                return { channels: [] }
            }
            return options.dispatch(method, params, context)
        }

        const dispatcher = createDispatcher({
            dispatch: dispatchClient,
            send: sendFrame,
        })

        socket.on('message', (data) => {
            dispatcher.receive(rawDataToText(data))
        })

        socket.on('close', () => {
            options.hub.remove(clientId)
            dispatcher.beginDrain()
            dispatcher.abortAll()
        })

        socket.on('error', () => {
            options.hub.remove(clientId)
            dispatcher.beginDrain()
            dispatcher.abortAll()
        })
    }

    /** Authenticate and admit WebSocket upgrade requests targeting /v1/ws. */
    function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
        const url = new URL(request.url ?? '/', 'http://localhost')
        if (url.pathname !== '/v1/ws') {
            rejectUpgrade(socket, 404, 'Not Found')
            return
        }
        if (!authenticateUpgrade(request, url, options.token, options.tickets)) {
            options.logger?.daemon('warn', 'gateway.ws', 'Rejected unauthorized WebSocket upgrade', {
                code: 'DENIED',
            })
            rejectUpgrade(socket, 401, 'Unauthorized')
            return
        }
        if (options.hub.count() >= options.maxClients) {
            rejectUpgrade(socket, 503, 'Service Unavailable')
            return
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
            wss.emit('connection', ws, request)
        })
    }

    wss.on('connection', handleConnection)
    options.server.on('upgrade', handleUpgrade)

    const pingTimer = setInterval(() => {
        wss.clients.forEach((client) => {
            if (alive.get(client) === false) {
                client.terminate()
                return
            }
            alive.set(client, false)
            client.ping()
        })
    }, options.pingIntervalMs)
    pingTimer.unref()

    /** Close all active WebSocket clients and detach upgrade listeners. */
    function close(): Promise<void> {
        clearInterval(pingTimer)
        options.server.off('upgrade', handleUpgrade)
        wss.clients.forEach((client) => {
            client.close(1001, 'Daemon shutting down')
        })
        return new Promise<void>((resolve) => {
            wss.close(() => resolve())
        })
    }

    return { close }
}
