import * as fs from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { createHash } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import { check, runtimeError, uuid } from '../common.js'
import { revisions, versionOf } from './revision-cache.js'

/** Compute the SHA-256 revision of content already available to the caller. */
export const contentRevision = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

/** Decode a document and derive its revision from the same bytes. */
export async function documentAt(file: string) {
    const data = await fs.readFile(file)
    return { content: data.toString('utf8'), revision: contentRevision(data) }
}

/** Hash a file in bounded blocks without changing the handle's current offset. */
async function digest(fd: FileHandle) {
    const hash = createHash('sha256')
    const block = Buffer.allocUnsafe(64 * 1024)
    let position = 0
    let count = (await fd.read(block, 0, block.length, position)).bytesRead
    while (count) {
        hash.update(block.subarray(0, count))
        position += count
        count = (await fd.read(block, 0, block.length, position)).bytesRead
    }
    return hash.digest('hex')
}

/** Always read the bytes for integrity verification, configuration updates and merge decisions. */
export async function revision(file: string) {
    const fd = await fs.open(file, 'r')
    try {
        return await digest(fd)
    } finally {
        await fd.close()
    }
}

/** Read only the requested bytes and handle short reads without exposing uninitialized memory. */
export async function windowAt(fd: FileHandle, offset: number, length: number) {
    const data = Buffer.allocUnsafe(length)
    let total = 0
    while (total < length) {
        const { bytesRead } = await fd.read(data, total, length - total, offset + total)
        check(bytesRead > 0, 'File changed during read', 'CONFLICT')
        total += bytesRead
    }
    return data
}

/** Reject in-place changes while a digest or byte range is being read. */
async function unchanged(fd: FileHandle, version: string) {
    check(versionOf(await fd.stat({ bigint: true })) === version, 'File changed during read', 'CONFLICT')
}

/** Open a file handle for reading, turning missing entries into a version conflict. */
async function openReadable(file: string) {
    try {
        return await fs.open(file, 'r')
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            throw runtimeError('CONFLICT', 'File changed since view was created')
        }
        throw error
    }
}

/** Open a single-link file only if its stat version matches, and recheck after access. */
export async function withVersionedFile<T>(
    file: string,
    expectedVersion: string,
    run: (fd: FileHandle, size: number) => Promise<T>,
) {
    const fd = await openReadable(file)
    try {
        const stat = await fd.stat({ bigint: true })
        check(!stat.isDirectory(), 'File changed since view was created', 'CONFLICT')
        check(stat.isFile() && stat.nlink === 1n, 'Expected a single-link file', 'PATH')
        check(versionOf(stat) === expectedVersion, 'File changed since view was created', 'CONFLICT')
        const result = await run(fd, Number(stat.size))
        await unchanged(fd, expectedVersion)
        return result
    } finally {
        await fd.close()
    }
}

/**
 * Return the requested window and file size in bytes from a single open handle.
 * Automatic mode hashes a complete buffer directly. For partial reads it only
 * reports an already available whole-file digest. Explicit requests may scan
 * the file, including a zero-length metadata request from fs.stat.
 */
export async function scanFile(
    file: string,
    offset: number,
    length: number,
    includeRevision: boolean | 'auto' = length === 0 ? true : 'auto',
) {
    const fd = await fs.open(file, 'r')
    try {
        const stat = await fd.stat({ bigint: true })
        check(stat.isFile() && stat.nlink === 1n, 'Expected a single-link file', 'PATH')
        const size = Number(stat.size)
        check(Number.isSafeInteger(offset) && offset >= 0 && offset <= size, 'Invalid byte offset')
        check(Number.isSafeInteger(length) && length >= 0, 'Invalid byte count')
        const version = versionOf(stat)
        const data = await windowAt(fd, offset, Math.min(length, size - offset))
        await unchanged(fd, version)

        /** Hash only when requested or when the entire file is already in memory. */
        async function resolveRevision() {
            if (includeRevision === false) {
                return undefined
            }
            if (data.length === size) {
                return revisions.get(file, version, async () => contentRevision(data))
            }
            if (includeRevision === 'auto') {
                return revisions.peek(file, version)
            }
            return revisions.get(file, version, async () => {
                const result = await digest(fd)
                await unchanged(fd, version)
                return result
            })
        }

        return { revision: await resolveRevision(), data, size, version }
    } finally {
        await fd.close()
    }
}

/** Replace a file with a private sibling temporary file and clean up after failure. */
export async function atomic(file: string, content: string | Buffer, signal?: AbortSignal) {
    const temp = join(dirname(file), '.' + uuid())
    await fs.writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    try {
        signal?.throwIfAborted()
        await fs.rename(temp, file)
        revisions.invalidate(file)
    } finally {
        await fs.rm(temp, { force: true })
    }
}
