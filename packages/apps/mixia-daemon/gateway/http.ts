import { readFile } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { createDispatcher, type RpcWireMessage } from 'mixia-rpc'
import type { NetworkConfig } from '../config/schema.js'
import type { DaemonLogger } from '../logging/store.js'
import { createTicketStore, verifyAuthorizationHeader } from '../security/auth.js'
import type { Supervisor } from '../supervisor/supervisor.js'
import type { RecoveryStore } from '../supervisor/recovery.js'
import type { VersionRegistry } from '../versions/registry.js'
import { createEventHub, type EventHub } from './events.js'
import { createDaemonRouter } from './methods.js'
import { attachWebSocketGateway } from './ws.js'

/** Configures the daemon HTTP and WebSocket JSON-RPC 2.0 gateway. */
export interface GatewayOptions {
    network: NetworkConfig
    token: string
    supervisor: Supervisor
    registry: VersionRegistry
    recovery: RecoveryStore
    logger?: DaemonLogger
}

/** Running HTTP/HTTPS and WebSocket gateway exposing daemon and proxied core RPC methods. */
export interface DaemonGateway {
    /** Bind and begin listening on the configured host and port. */
    start(): Promise<{ host: string; port: number; protocol: 'http' | 'https'; url: string }>
    /** Gracefully close active WebSocket clients and stop the HTTP/HTTPS listener. */
    close(): Promise<void>
    /** Return the active bound host, port and base URL once listening. */
    address(): { host: string; port: number; protocol: 'http' | 'https'; url: string } | null
    /** Event broadcast hub wired to supervisor notifications. */
    readonly hub: EventHub
}

/** Write a JSON HTTP response with strict non-caching and content-type security headers. */
function writeJson(res: ServerResponse, status: number, payload: unknown) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    })
    res.end(body)
}

/** Read a bounded UTF-8 HTTP request body, rejecting payloads exceeding maxBytes with 413. */
function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = []
        let size = 0
        let exceeded = false

        req.on('data', (chunk: Buffer) => {
            if (exceeded) {
                return
            }
            size += chunk.length
            if (size > maxBytes) {
                exceeded = true
                req.destroy()
                reject(Object.assign(new Error('Payload too large'), { httpStatus: 413 }))
                return
            }
            chunks.push(chunk)
        })
        req.once('end', () => {
            if (!exceeded) {
                resolve(Buffer.concat(chunks, size).toString('utf8'))
            }
        })
        req.once('error', (error) => {
            if (!exceeded) {
                reject(error)
            }
        })
    })
}

/** Format a host string for URL display, bracketing IPv6 literals when needed. */
function formatHost(host: string): string {
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/** Create the authenticated HTTP/HTTPS and WebSocket JSON-RPC 2.0 gateway. */
export async function createGateway(options: GatewayOptions): Promise<DaemonGateway> {
    const hub = createEventHub(options.network.max_client_buffered_bytes)
    const tickets = createTicketStore({ ttlMs: options.network.ws_ticket_ttl_ms })
    const router = createDaemonRouter({
        supervisor: options.supervisor,
        registry: options.registry,
        recovery: options.recovery,
        logger: options.logger,
        /** Report active WebSocket client count for daemon.status. */
        clientCount: () => hub.count(),
    })

    /** Execute one HTTP POST /v1/rpc payload and write the resulting JSON-RPC 2.0 response. */
    async function handleRpcPost(req: IncomingMessage, res: ServerResponse) {
        const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
        if (!contentType.includes('application/json')) {
            writeJson(res, 415, { error: 'Content-Type must be application/json' })
            return
        }
        let body: string
        try {
            body = await readBoundedBody(req, options.network.max_body_bytes)
        } catch (error) {
            const status = (error as { httpStatus?: number }).httpStatus ?? 400
            writeJson(res, status, { error: status === 413 ? 'Payload too large' : 'Invalid request body' })
            return
        }
        let reply: RpcWireMessage | undefined
        const dispatcher = createDispatcher({
            dispatch: router.dispatch,
            /** Capture the single or batch JSON-RPC response produced for this HTTP POST. */
            send: (message) => {
                reply = message
            },
        })
        req.once('close', () => {
            if (!res.writableEnded) {
                dispatcher.abortAll()
            }
        })
        dispatcher.receive(body)
        await dispatcher.settle()
        if (reply === undefined) {
            res.writeHead(204, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
            res.end()
            return
        }
        writeJson(res, 200, reply)
    }

    /** Serve the minimal unauthenticated liveness endpoint. */
    function serveHealthz(method: string, res: ServerResponse) {
        if (method !== 'GET') {
            writeJson(res, 405, { error: 'Method not allowed' })
            return
        }
        const healthy = options.supervisor.status().state !== 'degraded'
        writeJson(res, healthy ? 200 : 503, { status: healthy ? 'ok' : 'degraded' })
    }

    /** Serve single-use WebSocket upgrade tickets to authenticated callers. */
    function serveTicket(method: string, res: ServerResponse) {
        if (method !== 'POST') {
            writeJson(res, 405, { error: 'Method not allowed' })
            return
        }
        writeJson(res, 200, tickets.issue())
    }

    /** Serve authenticated HTTP POST JSON-RPC 2.0 calls. */
    function serveRpc(method: string, req: IncomingMessage, res: ServerResponse) {
        if (method !== 'POST') {
            writeJson(res, 405, { error: 'Method not allowed' })
            return
        }
        void handleRpcPost(req, res)
    }

    /** Route incoming HTTP requests across /healthz, /v1/ws-ticket and /v1/rpc. */
    function handleRequest(req: IncomingMessage, res: ServerResponse) {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const method = req.method ?? 'GET'
        if (url.pathname === '/healthz') {
            serveHealthz(method, res)
            return
        }
        if (!verifyAuthorizationHeader(req.headers.authorization, options.token)) {
            options.logger?.daemon('warn', 'gateway.http', 'Rejected unauthorized HTTP request', {
                code: 'DENIED',
                data: { method, path: url.pathname },
            })
            writeJson(res, 401, { error: 'Unauthorized' })
            return
        }
        if (url.pathname === '/v1/ws-ticket') {
            serveTicket(method, res)
            return
        }
        if (url.pathname === '/v1/rpc') {
            serveRpc(method, req, res)
            return
        }
        writeJson(res, 404, { error: 'Not found' })
    }

    const protocol: 'http' | 'https' = options.network.tls ? 'https' : 'http'
    const server = options.network.tls
        ? createHttpsServer(
              {
                  cert: await readFile(options.network.tls.cert),
                  key: await readFile(options.network.tls.key),
              },
              handleRequest,
          )
        : createHttpServer(handleRequest)

    const wsGateway = attachWebSocketGateway({
        server,
        token: options.token,
        tickets,
        hub,
        dispatch: router.dispatch,
        maxClients: options.network.max_ws_clients,
        maxPayloadBytes: options.network.max_body_bytes,
        pingIntervalMs: options.network.ws_ping_interval_ms,
        logger: options.logger,
    })

    let bound: { host: string; port: number; protocol: 'http' | 'https'; url: string } | null = null

    /** Start listening on the configured host and port and return the bound URL. */
    function start() {
        return new Promise<{ host: string; port: number; protocol: 'http' | 'https'; url: string }>(
            (resolve, reject) => {
                server.once('error', reject)
                server.listen(options.network.port, options.network.host, () => {
                    server.off('error', reject)
                    const info = server.address() as AddressInfo
                    const host = info.address
                    const port = info.port
                    bound = { host, port, protocol, url: `${protocol}://${formatHost(host)}:${port}` }
                    resolve(bound)
                })
            },
        )
    }

    /** Close WebSocket clients first, then stop accepting new HTTP connections. */
    async function close() {
        await wsGateway.close()
        await new Promise<void>((resolve) => {
            server.close(() => resolve())
        })
        bound = null
    }

    return {
        start,
        close,
        /** Return the active bound listener address, or null when stopped. */
        address: () => bound,
        hub,
    }
}
