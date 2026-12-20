import type { IncomingMessage, ServerResponse } from 'node:http'

/** Write a JSON HTTP response with strict non-caching and content-type security headers. */
export function writeJson(res: ServerResponse, status: number, payload: unknown) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    })
    res.end(body)
}

/** Read a bounded UTF-8 HTTP request body, rejecting oversized or prematurely aborted payloads. */
export function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = []
        let size = 0
        let settled = false

        /** Detach all request listeners once the body promise resolves or rejects. */
        function cleanup() {
            req.off('data', onData)
            req.off('end', onEnd)
            req.off('error', onError)
            req.off('close', onClose)
        }

        /** Resolve the body read exactly once. */
        function finish(body: string) {
            if (settled) {
                return
            }
            settled = true
            cleanup()
            resolve(body)
        }

        /** Reject the body read exactly once. */
        function fail(error: Error) {
            if (settled) {
                return
            }
            settled = true
            cleanup()
            reject(error)
        }

        /** Accumulate body chunks while enforcing maxBytes. */
        function onData(chunk: Buffer) {
            if (settled) {
                return
            }
            size += chunk.length
            if (size > maxBytes) {
                req.destroy()
                fail(Object.assign(new Error('Payload too large'), { httpStatus: 413 }))
                return
            }
            chunks.push(chunk)
        }

        /** Assemble the UTF-8 request body once the stream completes. */
        function onEnd() {
            finish(Buffer.concat(chunks, size).toString('utf8'))
        }

        /** Reject if the incoming stream errors. */
        function onError(error: Error) {
            fail(error)
        }

        /** Reject if the client disconnects before transmitting the complete request body. */
        function onClose() {
            if (req.complete) {
                return
            }
            fail(
                Object.assign(new Error('Client disconnected while sending request body'), {
                    httpStatus: 400,
                }),
            )
        }

        req.on('data', onData)
        req.once('end', onEnd)
        req.once('error', onError)
        req.once('close', onClose)
    })
}
