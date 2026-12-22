import { check } from '../common.js'
import { restoreTurns } from '../context/history.js'
import { maintenance } from '../ability/maintenance.js'
import { services } from '../context/services.js'
import { createContextCalls } from '../syscall/context.js'
import { createViewCalls } from '../syscall/view.js'
import { terminal } from '../task/state.js'

import { z } from 'zod'
import {
    messageSchema,
    resolveViewPolicy,
    type CompactOptions,
    type ViewRecord,
    turnSchema,
    validate,
    viewRecordSchema,
} from '../schema.js'
import type { Turn, Message } from '../contracts.js'
import { createRegistry } from '../task/registry.js'
import { createStorage } from '../workspace/store.js'
import { createKnowledgeCalls } from '../syscall/knowledge.js'
import { createEvents } from '../event/stream.js'
import { createCatalog } from '../ability/catalog.js'
import { createAccess } from '../ability/access.js'
import { isNonParkableCall } from '../ability/execute.js'
import { createEngine, type SpawnOverrides } from './engine.js'
import { createModelSwitcher } from './model-switch.js'
import { createSessions } from './sessions.js'
import { createArchive } from './archive.js'
import { createAgents } from './assignment.js'
import { resolveOptions, createExecutor, type Options } from './options.js'

/** Expose host settings alongside the runtime factory. */
export type { Options } from './options.js'

/**
 * Assemble an independent scheduler, catalog, task registry and workspace store.
 * Register trusted packs before starting tasks. The returned control interface
 * manages grants, cancellation, recovery and manual compaction.
 */
export async function createRuntime(input: Options) {
    const options = resolveOptions(input)
    const { limits } = options
    const viewPolicy = resolveViewPolicy(options.context)
    const events = createEvents()
    const storage = await createStorage(
        options.directory,
        events.publish,
        viewPolicy,
        options.execution?.onWorkspaceReplace,
    )
    const archive = options.persist ? createArchive(options.directory, options.historyDirectory) : undefined
    const catalog = createCatalog()

    const reg = createRegistry(limits, (event) => publish(event), archive, viewPolicy.max_store_bytes)
    const { tree, session, publish, checkpoint } = createSessions(reg, archive, events.publish)
    catalog.register(maintenance())
    const {
        prepare,
        infer,
        compatible,
        listWorkers,
        listModels,
        manual,
        compactForModel,
        assertKnownModel,
        nextTaskGeneration,
        updateDefault,
        initTemplate,
        authority,
        assignMessage,
    } = createAgents(options, catalog, storage, () => access.requests())

    /** Forget an inactive kernel family after persistent deletion succeeds. */
    function removeHistory(id: string) {
        validate(z.uuid(), id, 'kernel ID')
        const family = reg.family(id)
        check(family.length || archive, 'Unknown session', 'NOT_FOUND')
        check(family.every(terminal), 'Session still active', 'BUSY')
        archive?.remove(id)
        reg.forget(id)
    }
    const access = createAccess(
        reg,
        catalog,
        limits,
        events.publish,
        compatible,
        services(options.context, manual, removeHistory),
        storage.locks.dependencies,
    )
    const call = createKnowledgeCalls(storage, access.call, viewPolicy)
    const execute = createExecutor(options)
    const engine = createEngine(
        reg,
        limits,
        publish,
        options.agentFactory ??
            (() => ({
                execute,
                /** Embedded executors own no child process handles. */
                close: async () => undefined,
            })),
        storage.locks.dependencies,
        {
            prepare: prepare(access),
            /** Confirm delegated leaves still belong to the parent just before registration. */
            authorize: (parent, assignment) =>
                access.delegate(parent, assignment.preset, assignment.abilities ?? []),
            infer,
            call: createViewCalls(options, storage, createContextCalls(options, manual, call)),
            /** Release every lock owned by a finishing task. */
            release: (s) => storage.locks.release(s.task.tid),
            execution: options.execution,
            /** Identify non-parkable execution tool calls so live workers do not park mid-command. */
            isNonParkable: (name, args) => isNonParkableCall(catalog, name, args),
            ...(options.processAgents
                ? {
                      process: {
                          config: options.processAgents,
                          init: initTemplate,
                          buildAuthority: authority,
                          buildAssign: assignMessage,
                          onLog: options.onLog,
                      },
                  }
                : {}),
        },
        viewPolicy,
    )

    /** Push fresh ability permissions to every active child process in the updated kernel tree. */
    function notifyTreeAuthority(tid: string) {
        const target = reg.get(tid)
        reg.family(target.task.kernel_tid).forEach((member) => engine.notifyAuthority(member.task.tid))
    }

    /** Await workspace settings and start a fresh kernel, resolving to its ID. Restored history conveys no grants. */
    async function start(
        workspace: string,
        prompt: string,
        abilities: string[] = [],
        history: readonly (Turn | Message)[] = [],
        through = 0,
        views: readonly ViewRecord[] = [],
        overrides?: SpawnOverrides,
    ) {
        const prior = restoreTurns(validate(z.union([turnSchema, messageSchema]).array(), history, 'history'))
        const priorViews = validate(viewRecordSchema.array(), views, 'views')
        const state = await engine.spawn(
            { preset: 'kernel', prompt, abilities },
            workspace,
            undefined,
            prior,
            validate(z.int().min(0).max(prior.length), through, 'history boundary'),
            priorViews,
            overrides,
        )
        return state.task.tid
    }

    const switchModel = createModelSwitcher({
        reg,
        checkpoint,
        assertKnownModel,
        nextTaskGeneration,
        compactForModel,
        updateDefault,
        switchModelLive: engine.switchModelLive,
    })

    return {
        start,
        close: engine.close,
        listModels,
        switchModel,
        /** Recompute a live task's context and persist an updated kernel boundary. */
        compact: (tid: string, input?: CompactOptions) => {
            const state = reg.get(tid)
            const live = engine.compactLive(tid, input ?? {})
            if (live) {
                return live.then((result) => {
                    if (!state.task.parent_tid) {
                        checkpoint(tid)
                    }
                    return result
                })
            }
            const result = manual(state, input)
            if (!state.task.parent_tid) {
                checkpoint(tid)
            }
            return result
        },
        removeHistory,
        listWorkers,
        workerPool: engine.workers,
        processes: engine.processes,
        tree,
        session,
        storage,
        catalog,
        archive,
        stream: events.stream,
        wait: engine.wait,
        /** Abort a task and wait for descendant cleanup. */
        cancel: (id: string) => engine.stop(reg.get(id)),
        /** Propagate missing authority along the validated parent path and push to live agents. */
        grant: (id: string, grants: string[]) => {
            access.change(reg.get(id), grants, true)
            notifyTreeAuthority(id)
        },
        /** Remove grants from the entire subtree, interrupt affected ops and push to live agents. */
        revoke: (id: string, grants: string[]) => {
            access.change(reg.get(id), grants, false)
            notifyTreeAuthority(id)
        },
        requests: access.requests,
        /** Resolve a pending permission request with a validated boolean and push to live agents. */
        decide: (id: string, approve: boolean) => {
            const target = access.requests().find((req) => req.id === id)
            access.decide(id, approve)
            if (target) {
                notifyTreeAuthority(target.tid)
            }
        },
    }
}

/** Owns a single runtime's host controls. Keep private snapshots within the trusted host. */
export type Runtime = Awaited<ReturnType<typeof createRuntime>>
