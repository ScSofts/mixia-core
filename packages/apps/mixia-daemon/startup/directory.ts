import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { writeJsonAtomic } from '../storage/json.js'

const selection = z.strictObject({ home: z.string().refine(isAbsolute) })

/** Scope the last successful selection to this user and launch directory without writing into the checkout. */
function selectionFile() {
    const cwd = process.cwd()
    const key = createHash('sha256')
        .update(process.platform === 'win32' ? cwd.toLowerCase() : cwd)
        .digest('hex')
    return join(homedir(), '.mixia', 'run', key + '.json')
}

/** Remember only the home path, never the private control credentials. */
export async function rememberHome(home: string) {
    await writeJsonAtomic(selectionFile(), selection.parse({ home }))
}

/** Use the last run only for management commands. Fresh init and run default to the local .mixia. */
export async function resolveHome(path: string | undefined, management: boolean) {
    const requested = path ?? process.env.MIXIA_HOME?.trim()
    if (requested || !management) {
        return resolve(requested || '.mixia')
    }
    try {
        return selection.parse(JSON.parse(await readFile(selectionFile(), 'utf8'))).home
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
        }
        return resolve('.mixia')
    }
}
