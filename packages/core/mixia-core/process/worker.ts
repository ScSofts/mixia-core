import { serveRole, type ModelFactory } from './agent.js'

/**
 * Run a reusable worker agent process with its own agent loop and conversation state.
 * When a task arrives while idle, the worker replaces its context and ability permissions
 * and runs inference, wiping all private state again once it parks or submits.
 */
export function serveWorker(createModel: ModelFactory) {
    serveRole('worker', createModel, true)
}
