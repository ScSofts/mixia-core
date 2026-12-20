import { lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { check, uuid } from '../common.js'
import { relativePath, validateEntry } from '../workspace/paths.js'

/** Check private journal paths at the synchronous history store boundary. */
export function inspect(path: string) {
    return validateEntry(lstatSync(path, { throwIfNoEntry: false }))
}

/** Resolve a private archive entry without accepting aliases or filesystem links. */
export function resolvePath(base: string, path: string) {
    check(inspect(base)?.isDirectory(), 'Missing history directory')
    return relativePath(path)
        .split('/')
        .reduce((parent, name) => {
            const next = join(parent, name)
            check(!inspect(next) || readdirSync(parent).includes(name), 'Use exact path casing', 'PATH')
            return next
        }, base)
}

/** Commit checkpoint metadata before returning from a synchronous task transition. */
export function checkpointFile(file: string, content: string) {
    const temp = join(dirname(file), '.' + uuid())
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    try {
        renameSync(temp, file)
    } finally {
        rmSync(temp, { force: true })
    }
}
