import { randomUUID } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createSerializer } from '../shared/serialize.js'

/** Replace a private JSON file in one rename and clean up failed writes in its directory. */
export async function writeJsonAtomic(filePath: string, payload: unknown, mode = 0o600): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
    const temp = `${filePath}.${randomUUID()}.tmp`
    try {
        await writeFile(temp, JSON.stringify(payload, null, 2) + '\n', { mode, flag: 'wx' })
        await rename(temp, filePath)
    } catch (error) {
        await unlink(temp).catch(() => undefined)
        throw error
    }
}

/** A replacement snapshot and the result to return once it commits. Reuse the input for a no-op. */
interface Change<State, Result> {
    state: State
    result: Result
}

/**
 * Own one daemon state file. Transactions derive a fresh snapshot from the latest commit
 * without mutating the input. Reads during a write see the prior snapshot. A rejected
 * transaction leaves that snapshot intact and subsequent operations can still run.
 */
export function createJsonStore<State>(file: string, initial: State) {
    const serialize = createSerializer()
    let committed = initial

    /** Publish a replacement only after its rename succeeds. */
    async function commit(next: State) {
        if (next === committed) {
            return
        }
        await writeJsonAtomic(file, next)
        committed = next
    }

    /** Serialize the entire read-modify-write operation, including any asynchronous checks. */
    function update<Result>(
        change: (state: State) => Change<State, Result> | Promise<Change<State, Result>>,
    ) {
        return serialize(async () => {
            const { state, result } = await change(committed)
            await commit(state)
            return result
        })
    }

    return {
        update,
        /** Read the last committed snapshot without waiting for pending writes. */
        read: () => committed,
        /** Wait for previously submitted transactions to settle before shutdown or reconciliation. */
        flush: () => serialize(() => Promise.resolve()),
    }
}
