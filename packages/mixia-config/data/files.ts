import { readFileSync, readdirSync } from 'node:fs'
import { check, identifier, inspect, resolvePath } from 'mixia-core'
import { validate } from '../settings/toml.js'

/** Raise a configuration error when a required filesystem condition fails. */
export function valid(value: unknown, message: string): asserts value {
    check(value, message, 'CONFIG')
}

/** Read a verified file as UTF-8 and remove a leading byte order mark. */
export function text(file: string) {
    valid(inspect(file)?.isFile(), 'Expected file ' + file)
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
}

/** Discover visible resource directories in deterministic order and validate their names. */
export function folders(directory: string) {
    if (!inspect(directory)) {
        return []
    }
    return readdirSync(directory)
        .sort()
        .filter((name) => {
            if (name.startsWith('.')) {
                return false
            }
            const folder = resolvePath(directory, name)
            if (!inspect(folder)?.isDirectory()) {
                return false
            }
            validate(identifier, name, 'directory name')
            return true
        })
}
