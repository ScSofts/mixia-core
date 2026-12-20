import { serveRole, type ModelFactory } from './agent.js'

/**
 * Run a dedicated kernel agent process with its own agent loop and conversation state.
 * A kernel process serves exactly one root kernel task for its entire lifetime.
 */
export function serveKernel(createModel: ModelFactory) {
    serveRole('kernel', createModel, false)
}
