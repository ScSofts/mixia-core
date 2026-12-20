import process from 'node:process'
import { serveKernel } from 'mixia-core'
import { decide } from './agent-behavior.mjs'

if (process.send) {
    serveKernel(() => decide)
}
