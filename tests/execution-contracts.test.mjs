import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { createRuntime } from 'mixia-core'
import { temporaryDirectory } from './fixture.mjs'

/** Build a fake non-parkable execution pack recording context, signal aborts and ordering. */
function fakeExecutionPack(events, gate) {
    return {
        id: 'fake-exec',
        description: 'Fake execution pack for verifying core contracts',
        abilities: [{ id: 'exec.run', description: 'Run fake execution' }],
        tools: [
            {
                name: 'exec.run',
                description: 'Run a cancellable non-parkable operation',
                parameters: z.strictObject({ label: z.string() }),
                parkable: false,
                grants: [['exec.run']],
                /** Always require the single fake execution leaf. */
                requires: () => ['exec.run'],
                /** Record execution ownership and wait until released or aborted. */
                execute: async (args, context) => {
                    events.push({
                        event: 'exec_start',
                        label: args.label,
                        role: context.execution?.role,
                        ownerKind: context.execution?.owner.kind,
                    })
                    await gate.wait(context.signal)
                    events.push({ event: 'exec_end', label: args.label })
                    return { ok: true, label: args.label }
                },
            },
        ],
    }
}

/** Create a controllable deferred gate that settles on manual release or abort signal. */
function createGate() {
    /** Placeholder release handler replaced synchronously by the done promise. */
    let release = () => undefined
    /** Placeholder start handler replaced synchronously by the ready promise. */
    let started = () => undefined
    const ready = new Promise((resolve) => {
        started = resolve
    })
    const done = new Promise((resolve) => {
        release = resolve
    })

    /** Pause execution until release() is invoked or signal aborts. */
    function wait(signal) {
        started()
        return new Promise((resolve, reject) => {
            /** Reject cleanly with the cancellation signal when revoked or cancelled. */
            const onAbort = () => reject(signal.reason ?? new Error('aborted'))
            if (signal.aborted) {
                onAbort()
                return
            }
            signal.addEventListener('abort', onAbort, { once: true })
            void done.then(() => {
                signal.removeEventListener('abort', onAbort)
                resolve()
            })
        })
    }

    return {
        ready,
        /** Release any waiter currently paused on this gate. */
        release: () => release(),
        wait,
    }
}

test('execution lifecycle hooks receive ownership, enforce stop-before-unlock and merge invalidation', async (t) => {
    const dir = temporaryDirectory(t)
    const events = []
    const gate = createGate()
    const runtime = await createRuntime({
        directory: dir,
        execution: {
            /** Record task teardown ordering before task locks release. */
            onTaskStop: async (tid, owner) => {
                events.push({ event: 'task_stop', tid, ownerKind: owner?.kind })
            },
            /** Record workspace mount invalidation immediately before merge replacement. */
            onWorkspaceReplace: async (workspaceId) => {
                events.push({ event: 'workspace_replace', workspaceId })
            },
            /** Record runtime shutdown cleanup of external environments. */
            close: async () => {
                events.push({ event: 'execution_close' })
            },
        },
        /** Invoke the fake non-parkable tool once and finish cleanly on the next turn. */
        executor: async ({ task }) => {
            if (task.rounds === 1) {
                return { calls: [{ name: 'call', args: { name: 'exec.run', args: { label: 'one' } } }] }
            }
            return { content: 'done' }
        },
    })
    runtime.catalog.register(fakeExecutionPack(events, gate))
    await runtime.storage.create('main')

    const tid = await runtime.start('main', 'run fake tool', ['exec.run'])
    await gate.ready
    runtime.revoke(tid, ['exec.run'])
    const outcome = await runtime.wait(tid)
    assert.equal(outcome.status, 'accepted')
    assert.equal(events[0].event, 'exec_start')
    assert.equal(events[0].role, 'kernel')
    assert.equal(events[0].ownerKind, 'kernel')
    assert(!events.some((item) => item.event === 'exec_end'))

    await runtime.storage.fork('main', 'branch')
    await mkdir(await runtime.storage.file('branch', 'src'), { recursive: true })
    await writeFile(await runtime.storage.file('branch', 'src/a.txt'), 'hello')
    const merged = await runtime.storage.merge('branch', 'main', 'user')
    assert.deepEqual(merged.conflicts, [])
    assert(events.some((item) => item.event === 'workspace_replace' && item.workspaceId === 'main'))

    await runtime.close()
    assert(events.some((item) => item.event === 'execution_close'))
})

test('cancellation awaits task stop hook before releasing workspace locks', async (t) => {
    const dir = temporaryDirectory(t)
    const events = []
    const gate = createGate()
    const runtime = await createRuntime({
        directory: dir,
        execution: {
            /** Verify lock is still held while onTaskStop tears down external execution state. */
            onTaskStop: async () => {
                events.push({ event: 'task_stop', locksHeld: runtime.storage.locks.list('main').length })
            },
        },
        /** Acquire a task lock and enter the blocked non-parkable execution. */
        executor: async ({ task }) => {
            if (task.rounds === 1) {
                await runtime.storage.locks.acquire(
                    'main',
                    'src',
                    task.tid,
                    5_000,
                    new globalThis.AbortController().signal,
                )
                return { calls: [{ name: 'call', args: { name: 'exec.run', args: { label: 'hold' } } }] }
            }
            return { content: 'done' }
        },
    })
    runtime.catalog.register(fakeExecutionPack(events, gate))
    await runtime.storage.create('main')

    const tid = await runtime.start('main', 'cancel test', ['exec.run'])
    await gate.ready
    await runtime.cancel(tid)
    assert.equal(runtime.storage.locks.list('main').length, 0)
    const stopRecord = events.find((item) => item.event === 'task_stop')
    assert(stopRecord)
    assert.equal(stopRecord.locksHeld, 1)
    await runtime.close()
})
