import { z } from 'zod'
import type { ToolDefinition } from 'mixia-core'
import type { SandboxManager } from '../runtime/manager.js'
import { requiredToolchainGrants, toolchainGrants } from './abilities.js'
import { runSandboxTool, sharedSandboxFields } from './common.js'

const bashParameters = z.strictObject({
    command: z
        .string()
        .min(1)
        .max(262_144)
        .describe('Bash script or command line executed inside the container.'),
    ...sharedSandboxFields,
})

type BashArgs = z.infer<typeof bashParameters>

/** Create the sandbox.bash tool executing Bash commands in an isolated container. */
export function createBashTool(manager: SandboxManager): ToolDefinition {
    return {
        name: 'sandbox.bash',
        description:
            'Run a Bash command inside an isolated Docker container. Workspace files are read-only unless authorized lock_scopes are supplied by a worker.',
        parameters: bashParameters,
        parkable: false,
        grants: toolchainGrants('bash'),
        /** Require exec grant plus write/network leaves when requested by arguments. */
        requires: (raw) => {
            const args = raw as BashArgs
            return requiredToolchainGrants('bash', args.lock_scopes, args.network)
        },
        /** Execute the validated Bash command under workspace locks and container isolation. */
        execute: (raw, context) => runSandboxTool(manager, 'bash', raw as BashArgs, context),
    }
}
