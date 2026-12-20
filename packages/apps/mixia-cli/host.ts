/** Expose configured runtime creation and separate kernel/worker process entry URLs. */
export { createServer, kernelEntry, workerEntry, type ServerOptions } from './startup/server.js'
/** Expose exclusive home lease management shared with direct daemon hosting. */
export { acquireHome } from './startup/lease.js'
/** Expose JSON-RPC 2.0 runtime API wiring for both stdio CLI and direct daemon hosts. */
export { createApi, type ApiHooks } from './api/index.js'
/** Expose runtime event notification and structured error mapping helpers. */
export { eventNotification, failure } from './protocol/messages.js'
/** Expose the stdio JSON-RPC 2.0 server loop for standalone CLI operation. */
export { cli } from './cli.js'
