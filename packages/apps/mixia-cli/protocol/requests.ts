import { createDispatcher, type RpcWireMessage } from 'mixia-rpc'
import type { createApi } from '../api/index.js'
import { failure, type Outbound } from './messages.js'

/** Track JSON-RPC 2.0 requests, notifications and batches without blocking concurrent lines. */
export function createReceiver(
    api: Awaited<ReturnType<typeof createApi>>,
    send: (message: Outbound) => void,
) {
    const dispatcher = createDispatcher({
        /** Forward validated JSON-RPC 2.0 requests to the API method table. */
        dispatch: (method, params) => api.dispatch(method, params),
        /** Forward serialized JSON-RPC 2.0 wire replies to the caller callback. */
        send: (message: RpcWireMessage) => send(message),
        mapError: failure,
    })

    return {
        /** Decode and route one JSON-RPC 2.0 line while isolating errors from later requests. */
        receive: dispatcher.receive,
        /** Wait for every outstanding reply and notification task before closing stdout. */
        settle: dispatcher.settle,
    }
}
