import process from 'node:process'
import { serveWorker } from 'mixia-core'
import { decide } from './agent-behavior.mjs'

if (process.send) {
    serveWorker(() => decide)
}
