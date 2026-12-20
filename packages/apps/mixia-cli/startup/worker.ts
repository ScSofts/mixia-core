import { serveWorker } from 'mixia-core'
import { createProviderModel } from './provider.js'

/** Run a reusable worker agent process whose context and ability permissions reset per task. */
serveWorker((settings) => createProviderModel(settings))
