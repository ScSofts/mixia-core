import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { checkRpc } from 'mixia-rpc'

/** Minimum required character length for daemon bearer authentication tokens. */
export const MIN_TOKEN_LENGTH = 32

/** Default maximum number of active unconsumed single-use WebSocket tickets. */
const DEFAULT_MAX_TICKETS = 256

/** Describes a short-lived single-use WebSocket upgrade ticket. */
export interface WsTicket {
    ticket: string
    expires_at: number
}

/** Manages short-lived single-use WebSocket tickets issued via authenticated HTTP POST. */
export interface TicketStore {
    /** Issue a new random single-use ticket expiring after ttlMs. */
    issue(now?: number): WsTicket
    /** Verify and immediately consume a ticket; returns true only once before expiry. */
    consume(ticket: string | undefined, now?: number): boolean
    /** Report how many active unexpired tickets are currently stored. */
    size(now?: number): number
}

/** Determine whether a bind host string refers exclusively to a local loopback interface. */
export function isLoopbackHost(host: string): boolean {
    const normalized = host.trim().toLowerCase()
    if (normalized === 'localhost' || normalized === '::1' || normalized === '[::1]') {
        return true
    }
    return /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(normalized)
}

/** Generate a cryptographically random hexadecimal token of the requested byte length. */
export function generateToken(bytes = 32): string {
    return randomBytes(bytes).toString('hex')
}

/** Hash a string with SHA-256 so constant-time comparison always operates on equal lengths. */
function digest(value: string): Buffer {
    return createHash('sha256').update(value, 'utf8').digest()
}

/** Compare a candidate secret against the expected secret in constant time. */
export function verifyToken(candidate: string | undefined, expected: string): boolean {
    if (!candidate || !expected) {
        return false
    }
    return timingSafeEqual(digest(candidate), digest(expected))
}

/** Extract a bearer token from an HTTP Authorization header when formatted as Bearer <token>. */
export function extractBearer(authorization: string | string[] | undefined): string | undefined {
    if (typeof authorization !== 'string') {
        return undefined
    }
    const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim())
    return match?.[1]
}

/** Verify an HTTP Authorization header directly against the expected daemon bearer token. */
export function verifyAuthorizationHeader(
    authorization: string | string[] | undefined,
    expectedToken: string,
): boolean {
    return verifyToken(extractBearer(authorization), expectedToken)
}

/** Create a bounded store of short-lived single-use WebSocket authentication tickets. */
export function createTicketStore(options: { ttlMs: number; maxTickets?: number }): TicketStore {
    const maxTickets = options.maxTickets ?? DEFAULT_MAX_TICKETS
    const entries = new Map<string, number>()

    /** Remove expired tickets so memory remains strictly bounded. */
    function sweep(now: number) {
        entries.forEach((expiresAt, key) => {
            if (expiresAt <= now) {
                entries.delete(key)
            }
        })
    }

    /** Issue one random single-use ticket, evicting expired entries first. */
    function issue(now = Date.now()): WsTicket {
        sweep(now)
        checkRpc(entries.size < maxTickets, 'Too many pending WebSocket tickets', 'LIMIT')
        const ticket = generateToken(24)
        const expires_at = now + options.ttlMs
        entries.set(ticket, expires_at)
        return { ticket, expires_at }
    }

    /** Consume a ticket once if present and unexpired. */
    function consume(ticket: string | undefined, now = Date.now()): boolean {
        sweep(now)
        if (!ticket) {
            return false
        }
        const expiresAt = entries.get(ticket)
        if (expiresAt === undefined || expiresAt <= now) {
            entries.delete(ticket)
            return false
        }
        entries.delete(ticket)
        return true
    }

    /** Return the count of unexpired tickets currently waiting for upgrade. */
    function size(now = Date.now()): number {
        sweep(now)
        return entries.size
    }

    return { issue, consume, size }
}
