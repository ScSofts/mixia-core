import type { AssignmentIdentity, Model } from '../contracts.js'
import { check, isRuntimeError } from '../common.js'
import { decode, encode, request, reply } from './protocol.js'

/**
 * Run the private decision loop in a forked process. Initialize a trusted model
 * once per assignment. Only the model-facing conversation and available tools
 * cross the channel. All authorization and syscall dispatch remain in core.
 */
export function serveAgent(create: (settings: unknown, identity: AssignmentIdentity) => Model) {
    check(process.send, 'Agent IPC is unavailable')
    const controller = new AbortController()
    let model: Model | undefined
    let assignment: string | undefined
    let busy = false

    /** Terminate orphaned assignments even when provider sockets are still open. */
    function stop() {
        controller.abort()
        process.exit(1)
    }

    /** Bind the initial configuration to one immutable assignment generation. */
    function initialize(init: { identity: AssignmentIdentity; settings?: unknown }) {
        check(!model, 'Agent already assigned')
        assignment = init.identity.assignment
        model = create(init.settings, init.identity)
    }

    /** Produce a single decision without forwarding private exceptions or stack traces. */
    async function decide(value: unknown) {
        const message = request.parse(decode(value))
        const { init, input, turn } = message
        if (init) {
            initialize(init)
        }
        check(model && assignment === message.assignment, 'Wrong assignment')
        try {
            const response = await model({ ...input, signal: controller.signal })
            return encode(reply.parse({ assignment, turn, outcome: { response } }))
        } catch (error) {
            const code =
                isRuntimeError(error) && ['PROVIDER', 'LIMIT'].includes(error.code)
                    ? error.code
                    : 'AGENT_FAILED'
            return encode({ assignment, turn, outcome: { error: code } })
        }
    }

    /** Reject overlapping turns and terminate on channel or protocol failure. */
    function receive(value: unknown) {
        if (busy) {
            return stop()
        }
        busy = true
        void decide(value)
            .then((data) => {
                busy = false
                process.send!(data)
            })
            .catch(stop)
    }

    process.once('disconnect', stop)
    process.on('message', receive)
}
