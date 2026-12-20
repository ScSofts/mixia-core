import { serveKernel } from 'mixia-core'
import { createProviderModel } from './provider.js'

/** Run a dedicated kernel agent process with its own loop, conversation state and model adapter. */
serveKernel((settings) => createProviderModel(settings))
