import { copyFile, constants, mkdir, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, inspect, nonempty, resolvePath, validate } from 'mixia-core'
const template = fileURLToPath(new URL('../../template/', import.meta.url))

/** Copy a missing template file without replacing a user's edits. */
async function installFile(from: string, to: string) {
    const existing = await inspect(to)
    check(!existing || existing.isFile(), 'Expected file ' + to, 'CONFIG')
    if (!existing) {
        await copyFile(from, to, constants.COPYFILE_EXCL)
    }
}

/** Recursively install missing entries and write each configuration entry point last. */
async function installDirectory(from: string, to: string) {
    const existing = await inspect(to)
    check(!existing || existing.isDirectory(), 'Expected directory ' + to, 'CONFIG')
    if (!existing) {
        await mkdir(to, { mode: 0o700 })
    }
    // Install the entry point last so failed initialization can be retried.
    const names = (await readdir(from)).sort(
        (a, b) => Number(a === 'config.toml') - Number(b === 'config.toml'),
    )
    for (const name of names) {
        const source = join(from, name)
        const install = (await inspect(source))?.isDirectory() ? installDirectory : installFile
        await install(source, await resolvePath(to, name))
    }
}

/** Prepare the data directory and return its absolute path after template installation. */
export async function initializeData(directory: string) {
    const root = resolve(validate(nonempty, directory, 'data directory', 'CONFIG'))
    await mkdir(root, { recursive: true, mode: 0o700 })
    await installDirectory(template, root)
    return root
}
