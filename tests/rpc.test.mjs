import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PassThrough } from 'node:stream'
import { clearTimeout, setTimeout } from 'node:timers'
import { createRpcPeer, RPC_ERRORS, rpcError } from 'mixia-rpc'

const { AbortController } = globalThis

/** Connect two bidirectional RPC peers in-memory via paired PassThrough streams. */
function pairPeers(leftOptions = {}, rightOptions = {}) {
    const leftToRight = new PassThrough()
    const rightToLeft = new PassThrough()
    const left = createRpcPeer({
        input: rightToLeft,
        output: leftToRight,
        /** Reject unmapped methods on the default left test peer. */
        dispatch: () => {
            throw rpcError('UNKNOWN_METHOD', 'Unknown')
        },
        ...leftOptions,
    })
    const right = createRpcPeer({
        input: leftToRight,
        output: rightToLeft,
        /** Reject unmapped methods on the default right test peer. */
        dispatch: () => {
            throw rpcError('UNKNOWN_METHOD', 'Unknown')
        },
        ...rightOptions,
    })
    return { left, right, leftToRight, rightToLeft }
}

/** Delay for ms unless aborted early by signal. */
function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        /** Reject on cancellation signal. */
        function onAbort() {
            clearTimeout(timer)
            reject(rpcError('CANCELLED', 'Cancelled'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
    })
}

test('mixia-rpc negotiates capabilities, runs bidirectional out-of-order calls and cancels cooperatively', async () => {
    let remoteAborted = false
    const notifications = []
    const { left, right } = pairPeers(
        {
            localCapabilities: { peer: 'client', max_line_bytes: 4096, max_in_flight: 16 },
            /** Handle reverse callback pings sent from the server peer to the client peer. */
            dispatch: (method, params) => {
                if (method === 'client.ping') {
                    return { pong: params.value }
                }
                throw rpcError('UNKNOWN_METHOD', 'Unknown')
            },
            /** Capture incoming notifications sent from the remote peer. */
            onNotification: (method, params) => notifications.push({ method, params }),
        },
        {
            localCapabilities: { peer: 'server', max_line_bytes: 8192, max_in_flight: 8 },
            /** Handle delayed, abortable and bidirectional callback test RPC methods. */
            dispatch: async (method, params, context) => {
                if (method === 'work.delay') {
                    await sleep(Number(params.ms), context.signal)
                    return { name: params.name }
                }
                if (method === 'work.abortable') {
                    context.signal.addEventListener('abort', () => {
                        remoteAborted = true
                    })
                    await sleep(5_000, context.signal)
                    return { ok: true }
                }
                if (method === 'work.callback') {
                    const reply = await right.call('client.ping', { value: params.value })
                    return { echoed: reply.pong }
                }
                throw rpcError('UNKNOWN_METHOD', 'Unknown')
            },
        },
    )

    const negotiated = await left.hello({ timeoutMs: 2_000 })
    assert.equal(negotiated?.peer, 'server')
    assert.equal(negotiated?.max_line_bytes, 4096)
    assert.equal(negotiated?.max_in_flight, 8)

    const order = []
    const slow = left.call('work.delay', { ms: 60, name: 'slow' }).then((r) => {
        order.push(r.name)
        return r
    })
    const fast = left.call('work.delay', { ms: 5, name: 'fast' }).then((r) => {
        order.push(r.name)
        return r
    })
    const [slowRes, fastRes] = await Promise.all([slow, fast])
    assert.deepEqual(order, ['fast', 'slow'])
    assert.equal(slowRes.name, 'slow')
    assert.equal(fastRes.name, 'fast')

    const nested = await left.call('work.callback', { value: 42 })
    assert.deepEqual(nested, { echoed: 42 })

    right.notify('runtime.event', { type: 'ping', count: 1 })
    await sleep(20)
    assert.deepEqual(notifications, [{ method: 'runtime.event', params: { type: 'ping', count: 1 } }])

    const controller = new AbortController()
    const cancelled = left.call('work.abortable', {}, { signal: controller.signal })
    await sleep(20)
    controller.abort()
    await assert.rejects(cancelled, { code: 'CANCELLED', rpcCode: RPC_ERRORS.CANCELLED })
    await sleep(30)
    assert.equal(remoteAborted, true)

    await assert.rejects(left.call('work.delay', { ms: 500, name: 'late' }, { timeoutMs: 25 }), {
        code: 'TIMEOUT',
        rpcCode: RPC_ERRORS.TIMEOUT,
    })

    await left.drain(500)
    await right.close()
})

test('mixia-rpc enforces maxLineBytes and falls back gracefully on legacy servers without rpc.hello', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const replies = []
    output.on('data', (chunk) => {
        const lines = chunk.toString('utf8').split('\n').filter(Boolean)
        lines.forEach((line) => replies.push(JSON.parse(line)))
    })

    const peer = createRpcPeer({
        input,
        output,
        maxLineBytes: 64,
        /** Return an immediate ok payload for valid test frames. */
        dispatch: () => ({ ok: true }),
    })

    input.write('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"' + 'x'.repeat(120) + '"}}\n')
    input.write('{"jsonrpc":"2.0","id":2,"method":"ping"}\n')
    await sleep(30)

    assert.equal(replies.length, 2)
    assert.equal(replies[0].id, null)
    assert.equal(replies[0].error.code, RPC_ERRORS.LIMIT)
    assert.equal(replies[1].id, 2)
    assert.deepEqual(replies[1].result, { ok: true })
    await peer.close()

    const legacyIn = new PassThrough()
    const legacyOut = new PassThrough()
    legacyOut.on('data', (chunk) => {
        const req = JSON.parse(chunk.toString('utf8').trim())
        legacyIn.write(
            JSON.stringify({
                jsonrpc: '2.0',
                id: req.id,
                error: {
                    code: RPC_ERRORS.METHOD_NOT_FOUND,
                    message: 'Unknown method',
                    data: { code: 'UNKNOWN_METHOD' },
                },
            }) + '\n',
        )
    })
    const client = createRpcPeer({
        input: legacyIn,
        output: legacyOut,
        /** Ignore inbound calls on the legacy fallback test client. */
        dispatch: () => null,
    })
    assert.equal(await client.hello({ timeoutMs: 1_000 }), null)
    await client.close()
})
