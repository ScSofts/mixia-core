import { z } from 'zod'
import { notificationMessage } from 'mixia-rpc'
import type { DaemonEvent } from '../supervisor/events.js'

/** Authoritative event push channels available to WebSocket subscribers. */
export const EVENT_CHANNELS = ['runtime', 'daemon'] as const

/** Union of valid WebSocket event push channel names. */
export type EventChannel = (typeof EVENT_CHANNELS)[number]

/** Validates per-client WebSocket event subscription filters. */
export const subscriptionFilterSchema = z.strictObject({
    channels: z.array(z.enum(EVENT_CHANNELS)).min(1).optional(),
    workspace_id: z.string().min(1).optional(),
    kernel_tid: z.string().min(1).optional(),
})

/** Per-client filter controlling which runtime.event and daemon.event notifications are pushed. */
export interface EventFilter {
    channels: readonly EventChannel[]
    workspace_id?: string
    kernel_tid?: string
}

/** Represents one connected WebSocket subscriber managed by the event hub. */
export interface EventSubscriber {
    readonly id: string
    filter: EventFilter
    /** Return current outbound socket buffer depth in bytes for slow-client protection. */
    bufferedAmount(): number
    /** Send one serialized JSON-RPC 2.0 notification string to this subscriber. */
    send(payload: string): void
    /** Disconnect a slow subscriber whose outbound buffer exceeded the configured limit. */
    evict(): void
}

/** Broadcasts runtime.event and daemon.event notifications across WebSocket clients with slow-client eviction. */
export interface EventHub {
    /** Register a newly connected subscriber and return its unique ID. */
    add(subscriber: EventSubscriber): void
    /** Remove a disconnected subscriber. */
    remove(id: string): void
    /** Replace a subscriber's event filter settings. */
    setFilter(id: string, filter: EventFilter): void
    /** Return the count of currently connected WebSocket subscribers. */
    count(): number
    /** Fan out one validated runtime.event notification to matching subscribers. */
    publishRuntime(event: Record<string, unknown>): void
    /** Fan out one daemon.event notification to matching subscribers. */
    publishDaemon(event: DaemonEvent): void
}

/** Default filter subscribed to both runtime and daemon event channels. */
export function defaultEventFilter(): EventFilter {
    return { channels: [...EVENT_CHANNELS] }
}

/** Determine whether a runtime.event payload satisfies a subscriber's filter criteria. */
function matchesRuntime(filter: EventFilter, event: Record<string, unknown>): boolean {
    if (!filter.channels.includes('runtime')) {
        return false
    }
    if (filter.workspace_id && event.workspace_id !== filter.workspace_id) {
        return false
    }
    if (filter.kernel_tid && event.kernel_tid !== filter.kernel_tid) {
        return false
    }
    return true
}

/** Create a multi-client event broadcast hub with per-client buffer overflow protection. */
export function createEventHub(maxClientBufferedBytes: number): EventHub {
    const subscribers = new Map<string, EventSubscriber>()

    /** Deliver one serialized frame to a subscriber or evict it if its buffer is saturated. */
    function deliver(subscriber: EventSubscriber, payload: string) {
        if (subscriber.bufferedAmount() > maxClientBufferedBytes) {
            subscribers.delete(subscriber.id)
            subscriber.evict()
            return
        }
        try {
            subscriber.send(payload)
        } catch {
            subscribers.delete(subscriber.id)
            subscriber.evict()
        }
    }

    /** Fan out a runtime.event notification to all matching subscribers. */
    function publishRuntime(event: Record<string, unknown>) {
        if (subscribers.size === 0) {
            return
        }
        const payload = JSON.stringify(notificationMessage('runtime.event', event))
        subscribers.forEach((subscriber) => {
            if (matchesRuntime(subscriber.filter, event)) {
                deliver(subscriber, payload)
            }
        })
    }

    /** Fan out a daemon.event notification to all matching subscribers. */
    function publishDaemon(event: DaemonEvent) {
        if (subscribers.size === 0) {
            return
        }
        const payload = JSON.stringify(
            notificationMessage('daemon.event', event as unknown as Record<string, unknown>),
        )
        subscribers.forEach((subscriber) => {
            if (subscriber.filter.channels.includes('daemon')) {
                deliver(subscriber, payload)
            }
        })
    }

    return {
        /** Register a newly connected WebSocket subscriber. */
        add: (subscriber) => {
            subscribers.set(subscriber.id, subscriber)
        },
        /** Remove a disconnected subscriber by ID. */
        remove: (id) => {
            subscribers.delete(id)
        },
        /** Replace a connected subscriber's push filter. */
        setFilter: (id, filter) => {
            const entry = subscribers.get(id)
            if (entry) {
                entry.filter = filter
            }
        },
        /** Return the number of currently connected WebSocket subscribers. */
        count: () => subscribers.size,
        publishRuntime,
        publishDaemon,
    }
}
