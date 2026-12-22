import type { AbilityDefinition } from 'mixia-core'
import type { ToolchainName } from '../config/schema.js'

/** Build the dotted ability leaf identifiers for one sandbox toolchain. */
export function toolchainAbilityIds(toolchain: ToolchainName) {
    return {
        exec: `sandbox.exec.${toolchain}`,
        write: `sandbox.write.${toolchain}`,
        network: `sandbox.network.${toolchain}`,
    } as const
}

/** Return the allowed grant conjunctions for one sandbox toolchain tool. */
export function toolchainGrants(toolchain: ToolchainName): readonly (readonly string[])[] {
    const { exec, write, network } = toolchainAbilityIds(toolchain)
    return [[exec], [exec, write], [exec, network], [exec, write, network]]
}

/** Resolve the exact leaf grants required by one validated sandbox tool invocation. */
export function requiredToolchainGrants(
    toolchain: ToolchainName,
    lockScopes: readonly string[],
    network: boolean,
): readonly string[] {
    const { exec, write, network: net } = toolchainAbilityIds(toolchain)
    return [exec, ...(lockScopes.length > 0 ? [write] : []), ...(network ? [net] : [])]
}

/** Complete catalog of fine-grained sandbox abilities separating execution, writes and network. */
export const SANDBOX_ABILITIES: readonly AbilityDefinition[] = [
    { id: 'sandbox.exec.bash', description: 'Run read-only Bash commands inside a worker or kernel sandbox' },
    {
        id: 'sandbox.write.bash',
        description: 'Mount authorized workspace lock_scopes writable during worker Bash sandbox execution',
    },
    {
        id: 'sandbox.network.bash',
        description: 'Enable container network access during Bash sandbox execution when host policy allows',
    },
    {
        id: 'sandbox.exec.python',
        description: 'Run read-only Python scripts inside a worker or kernel sandbox',
    },
    {
        id: 'sandbox.write.python',
        description: 'Mount authorized workspace lock_scopes writable during worker Python sandbox execution',
    },
    {
        id: 'sandbox.network.python',
        description:
            'Enable container network access during Python sandbox execution when host policy allows',
    },
    {
        id: 'sandbox.exec.node',
        description: 'Run read-only Node.js scripts inside a worker or kernel sandbox',
    },
    {
        id: 'sandbox.write.node',
        description:
            'Mount authorized workspace lock_scopes writable during worker Node.js sandbox execution',
    },
    {
        id: 'sandbox.network.node',
        description:
            'Enable container network access during Node.js sandbox execution when host policy allows',
    },
]
