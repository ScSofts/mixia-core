import * as fs from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { uuid } from '../common.js'

/** Compute the SHA-256 revision of content already available to the caller. */
export const contentRevision = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

/** Decode a document and derive its revision from the same bytes. */
export async function documentAt(file: string) {
    const data = await fs.readFile(file)
    return { content: data.toString('utf8'), revision: contentRevision(data) }
}

/** Collect a bounded window while computing the full revision in one sequential pass. */
export async function scanFile(file: string, offset: number, length: number) {
    const hash = createHash('sha256')
    const fd = await fs.open(file, 'r')
    const block = Buffer.allocUnsafe(65536)
    const window = Buffer.alloc(length)
    let position = 0

    /** Copy only bytes where the current input block overlaps the requested range. */
    function collect(count: number) {
        const start = Math.max(offset - position, 0)
        const end = Math.min(count, offset + length - position)
        if (end > start) {
            block.copy(window, position + start - offset, start, end)
        }
    }
    try {
        let { bytesRead: count } = await fd.read(block)
        while (count) {
            hash.update(block.subarray(0, count))
            collect(count)
            position += count
            count = (await fd.read(block)).bytesRead
        }
        return {
            revision: hash.digest('hex'),
            data: window.subarray(0, Math.max(position - offset, 0)),
            size: position,
        }
    } finally {
        await fd.close()
    }
}
/** Return the file revision without retaining a content window. */
export const revision = async (file: string) => (await scanFile(file, 0, 0)).revision

/** Replace a file with a private sibling temporary file and clean up after failure. */
export async function atomic(file: string, content: string | Buffer, signal?: AbortSignal) {
    const temp = join(dirname(file), '.' + uuid())
    await fs.writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    try {
        signal?.throwIfAborted()
        await fs.rename(temp, file)
    } finally {
        await fs.rm(temp, { force: true })
    }
}
