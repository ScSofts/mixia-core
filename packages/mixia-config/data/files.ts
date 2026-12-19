import { readFile, readdir } from 'node:fs/promises'
import { check, identifier, inspect, resolvePath } from 'mixia-core'
import { validate } from '../settings/toml.js'

/** Raise a configuration error when a required filesystem condition fails. */
export function valid(value: unknown, message: string): asserts value {
    check(value, message, 'CONFIG')
}

/** Read a verified file as UTF-8 and remove a leading byte order mark. */
export async function text(file: string) {
    valid((await inspect(file))?.isFile(), 'Expected file ' + file)
    return (await readFile(file, 'utf8')).replace(/^\uFEFF/, '')
}

/** Discover visible resource directories in deterministic order and validate their names. */
export async function folders(directory: string) {
    if (!(await inspect(directory))) {
        return []
    }
    const names = (await readdir(directory)).sort().filter((name) => !name.startsWith('.'))
    const entries = await Promise.all(
        names.map(async (name) => {
            const folder = await resolvePath(directory, name)
            if (!(await inspect(folder))?.isDirectory()) {
                return undefined
            }
            return validate(identifier, name, 'directory name')
        }),
    )
    return entries.filter((entry) => entry !== undefined)
}
