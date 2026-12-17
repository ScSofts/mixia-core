import * as fs from 'node:fs'
import { join, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { uuid } from '../common.js'

/** Compute the SHA-256 revision of content already available to the caller. */
export const contentRevision = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

/** Decode a document and derive its revision from the same bytes. */
export function documentAt(file: string) {
    const data = fs.readFileSync(file)
    return { content: data.toString('utf8'), revision: contentRevision(data) }
}

/** Collect a bounded window while computing the full revision in one sequential pass. */
export function scanFile(file: string, offset: number, length: number) {
    const hash = createHash('sha256')
    const fd = fs.openSync(file, 'r')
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
        for (let count = fs.readSync(fd, block); count; count = fs.readSync(fd, block)) {
            hash.update(block.subarray(0, count))
            collect(count)
            position += count
        }
        return {
            revision: hash.digest('hex'),
            data: window.subarray(0, Math.max(position - offset, 0)),
            size: position,
        }
    } finally {
        fs.closeSync(fd)
    }
}
/** Return the file revision without retaining a content window. */
export const revision = (file: string) => scanFile(file, 0, 0).revision

/** Replace a file with a private sibling temporary file and clean up after failure. */
export function atomic(file: string, content: string | Buffer) {
    const temp = join(dirname(file), '.' + uuid())
    fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    try {
        fs.renameSync(temp, file)
    } finally {
        if (fs.existsSync(temp)) {
            fs.unlinkSync(temp)
        }
    }
}
