import type { AssignmentIdentity, Model } from '../contracts.js'
import { check, isRuntimeError } from '../common.js'
import { responseSchema, validate } from '../schema.js'
import { decode, encode, request } from './protocol.js'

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

    /** Produce a single decision without forwarding private exceptions or stack traces. */
    async function decide(value: unknown) {
        const message = request.parse(decode(value))
        const { init, input, turn } = message
        check((init?.identity.assignment ?? assignment) === message.assignment, 'Wrong assignment')
        check(init ? !model : model, 'Invalid initialization')
        try {
            if (init) {
                assignment = init.identity.assignment
                model = create(init.settings, init.identity)
            }
            check(model, 'Missing model')
            const response = validate(
                responseSchema,
                await model({ ...input, signal: controller.signal }),
                'model response',
                'PROVIDER',
            )
            return encode({ assignment, turn, outcome: { response } })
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
