import { copyFileSync, constants, mkdirSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, inspect, nonempty, resolvePath, validate } from 'mixia-core'
const template = fileURLToPath(new URL('../../template/', import.meta.url))

/** Copy a missing template file without replacing a user's edits. */
function installFile(from: string, to: string) {
    const existing = inspect(to)
    check(!existing || existing.isFile(), 'Expected file ' + to, 'CONFIG')
    if (!existing) {
        copyFileSync(from, to, constants.COPYFILE_EXCL)
    }
}

/** Recursively install missing entries and write each configuration entry point last. */
function installDirectory(from: string, to: string) {
    const existing = inspect(to)
    check(!existing || existing.isDirectory(), 'Expected directory ' + to, 'CONFIG')
    if (!existing) {
        mkdirSync(to, { mode: 0o700 })
    }
    // Install the entry point last so failed initialization can be retried.
    const names = readdirSync(from).sort((a, b) => Number(a === 'config.toml') - Number(b === 'config.toml'))
    names.forEach((name) => {
        const source = join(from, name)
        const install = inspect(source)?.isDirectory() ? installDirectory : installFile
        install(source, resolvePath(to, name))
    })
}

/** Prepare the data directory and return its absolute path after template installation. */
export function initializeData(directory: string) {
    const root = resolve(validate(nonempty, directory, 'data directory', 'CONFIG'))
    mkdirSync(root, { recursive: true, mode: 0o700 })
    installDirectory(template, root)
    return root
}
