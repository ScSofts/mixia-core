/** Expose sandbox configuration schemas, toolchain defaults and types. */
export {
    bashToolchainSchema,
    DEFAULT_TOOLCHAIN_IMAGES,
    defaultSandboxConfig,
    nodeToolchainSchema,
    pythonToolchainSchema,
    SANDBOX_MOUNT_MODES,
    SANDBOX_TRANSPORTS,
    sandboxConfigSchema,
    TOOLCHAIN_NAMES,
    toolchainsSchema,
    type SandboxConfig,
    type SandboxMountMode,
    type SandboxTransport,
    type ToolchainName,
    type ToolchainPolicy,
} from './config/schema.js'
/** Expose scope validation and container compatibility fingerprinting helpers. */
export {
    collapseScopes,
    isProtectedSandboxPath,
    PROTECTED_SANDBOX_ENTRIES,
    scopeCovers,
    validateContainerCwd,
    validateLockScopes,
    validateWorkspaceScript,
    type ResolvedScope,
} from './policy/scopes.js'
/** Expose container user resolution and writable scope ownership helpers. */
export {
    DEFAULT_UNPRIVILEGED_USER,
    ensureWritableScopeOwnership,
    parseNumericUser,
    resolveContainerUser,
    type HostIdentity,
    type NumericUser,
} from './policy/user.js'
/** Expose container specification and compatibility fingerprinting helpers. */
export {
    buildContainerSpec,
    fingerprintContainer,
    fingerprintContainerBase,
    fingerprintWithScopes,
    formatOwnerKey,
    hashHomeDirectory,
    type ContainerSpec,
    type SandboxNetworkMode,
} from './policy/fingerprint.js'
/** Expose Docker CLI transport contracts, default client factory and pure argument builders. */
export {
    buildContainerLabels,
    buildCreateArgs,
    buildExecArgs,
    buildExecCommand,
    buildLabelFilterArgs,
    LABEL_HOME_HASH,
    LABEL_INSTANCE_ID,
    LABEL_MANAGED,
    LABEL_OWNER,
    LABEL_TOOLCHAIN,
    LABEL_WORKSPACE,
    type ExecCommandPlan,
    type WorkspaceMountOverride,
} from './docker/args.js'
/** Expose Docker Engine JSON container payload builders. */
export { buildCreatePayload, type DockerCreatePayload, type DockerMountPayload } from './docker/payload.js'
/** Expose shared bounded output buffers and Docker stream demultiplexing helpers. */
export { createBoundedBuffer, createDockerStreamDemuxer, type BoundedBuffer } from './docker/mux.js'
/** Expose the Docker CLI transport interface and default client factory. */
export {
    createDockerCliClient,
    type DockerClient,
    type DockerExecOptions,
    type DockerExecResult,
    type ListedContainer,
} from './docker/client.js'
/** Expose the direct Docker Engine Unix-socket transport and automatic transport factory. */
export { createDockerSocketClient } from './docker/socket.js'
/** Expose automatic Docker Engine transport selection across Unix sockets and CLI. */
export { createDockerClient, resolveDockerSocketPath } from './docker/factory.js'
/** Expose live Linux rslave mount controller contracts and path mapping helpers. */
export {
    mapHostPath,
    stageDirForOwner,
    stageRootDir,
    type MountController,
    type PreparedStage,
} from './mount/controller.js'
/** Expose Linux host rslave bind-mount implementation and capability probing. */
export {
    createLinuxRslaveMountController,
    isBusyMountError,
    listActiveMountsUnder,
    probeLinuxRslaveSupport,
    resolveMountController,
    type LinuxRslaveMountOptions,
} from './mount/rslave.js'
/** Expose quarantine tracking, container lifecycle management and the host SandboxManager. */
export {
    createQuarantineLedger,
    type QuarantineEntry,
    type QuarantineLedger,
    type QuarantineRecordInput,
} from './runtime/quarantine.js'
/** Expose the host sandbox manager, status snapshots and home reconciler helper. */
export {
    createSandboxManager,
    reconcileHomeContainers,
    type SandboxManager,
    type SandboxManagerOptions,
    type SandboxReconcileSummary,
    type SandboxRunRequest,
    type SandboxRunResult,
    type SandboxStatusSnapshot,
} from './runtime/manager.js'
/** Expose the trusted sandbox ability pack and fine-grained ability catalog. */
export {
    requiredToolchainGrants,
    SANDBOX_ABILITIES,
    toolchainAbilityIds,
    toolchainGrants,
} from './tools/abilities.js'
/** Expose the trusted sandbox ability pack factory. */
export { createSandboxPack } from './tools/pack.js'
/** Expose the pre-spawn daemon reconciler for orphaned Docker containers. */
export {
    createSandboxReconciler,
    type SandboxReconcileContext,
    type SandboxReconcilerOptions,
} from './reconcile.js'
