import type { AbilityPack } from 'mixia-core'
import type { SandboxManager } from '../runtime/manager.js'
import { SANDBOX_ABILITIES } from './abilities.js'
import { createBashTool } from './bash.js'
import { createScriptTool } from './script.js'

/**
 * Construct the trusted sandbox ability pack exposing Bash, Python and Node.js tools
 * backed by the injected host SandboxManager. Tools are invoked through call/call-batch.
 */
export function createSandboxPack(manager: SandboxManager): AbilityPack {
    return {
        id: 'sandbox',
        description: 'Isolated Docker execution for Bash, Python and Node.js with explicit write scopes.',
        abilities: SANDBOX_ABILITIES,
        tools: [
            createBashTool(manager),
            createScriptTool(manager, 'python'),
            createScriptTool(manager, 'node'),
        ],
    }
}
