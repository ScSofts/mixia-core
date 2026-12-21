import { existsSync } from 'node:fs'
import type { SandboxConfig } from '../config/schema.js'
import { createDockerCliClient, type DockerClient } from './client.js'
import { createDockerSocketClient } from './socket.js'

/** Resolve the local Unix socket path from DOCKER_HOST (unix://...) or sandbox config. */
export function resolveDockerSocketPath(
    config: Pick<SandboxConfig, 'docker_socket'>,
    env: NodeJS.ProcessEnv = process.env,
): string | undefined {
    const dockerHost = env.DOCKER_HOST?.trim()
    if (dockerHost && dockerHost.startsWith('unix://')) {
        return dockerHost.slice('unix://'.length)
    }
    if (dockerHost) {
        return undefined
    }
    return config.docker_socket
}

/**
 * Construct the preferred DockerClient for a sandbox configuration.
 * Uses the direct Unix socket transport on POSIX hosts when available to avoid per-call
 * Docker CLI spawn overhead, and falls back to the portable CLI transport elsewhere.
 */
export function createDockerClient(
    config: Pick<SandboxConfig, 'transport' | 'docker_bin' | 'docker_socket'>,
    env: NodeJS.ProcessEnv = process.env,
): DockerClient {
    if (config.transport === 'cli') {
        return createDockerCliClient(config.docker_bin)
    }
    const socketPath = resolveDockerSocketPath(config, env)
    if (config.transport === 'socket') {
        return createDockerSocketClient(socketPath ?? config.docker_socket)
    }
    if (process.platform !== 'win32' && socketPath && existsSync(socketPath)) {
        return createDockerSocketClient(socketPath)
    }
    return createDockerCliClient(config.docker_bin)
}
