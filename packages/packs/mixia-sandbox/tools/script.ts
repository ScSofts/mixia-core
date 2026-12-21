import { z } from 'zod'
import { check, type ToolDefinition } from 'mixia-core'
import type { SandboxManager } from '../runtime/manager.js'
import { requiredToolchainGrants, toolchainGrants } from './abilities.js'
import { runSandboxTool, sharedSandboxFields } from './common.js'

const scriptParameters = z.strictObject({
    code: z
        .string()
        .min(1)
        .max(262_144)
        .optional()
        .describe('Inline source code passed over stdin (mutually exclusive with file).'),
    file: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe('Workspace-relative script path to run (mutually exclusive with code).'),
    args: z
        .array(z.string().max(4096))
        .max(64)
        .default([])
        .describe('Optional CLI arguments passed to the script.'),
    ...sharedSandboxFields,
})

type ScriptArgs = z.infer<typeof scriptParameters>

const DESCRIPTIONS: Readonly<Record<'python' | 'node', string>> = {
    python: 'Run inline Python code or a workspace Python file inside an isolated Docker container.',
    node: 'Run inline Node.js code or a workspace JavaScript file inside an isolated Docker container.',
}

/** Create the sandbox.python or sandbox.node tool with independent policy and grants. */
export function createScriptTool(manager: SandboxManager, toolchain: 'python' | 'node'): ToolDefinition {
    return {
        name: `sandbox.${toolchain}`,
        description:
            DESCRIPTIONS[toolchain] +
            ' Workspace files are read-only unless authorized lock_scopes are supplied by a worker.',
        parameters: scriptParameters,
        parkable: false,
        grants: toolchainGrants(toolchain),
        /** Require toolchain exec grant plus write/network leaves when requested by arguments. */
        requires: (raw) => {
            const args = raw as ScriptArgs
            return requiredToolchainGrants(toolchain, args.lock_scopes, args.network)
        },
        /** Validate XOR code/file input and run the script inside the isolated container. */
        execute: (raw, context) => {
            const args = raw as ScriptArgs
            check(
                (args.code !== undefined) !== (args.file !== undefined),
                'Provide exactly one of code or file',
            )
            return runSandboxTool(manager, toolchain, args, context)
        },
    }
}
