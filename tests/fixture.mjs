import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Create an isolated temporary directory and remove it when the test finishes. */
export function temporaryDirectory(t) {
    const path = mkdtempSync(join(tmpdir(), 'mixia-'))
    t.after(() => rmSync(path, { recursive: true, force: true }))
    return path
}
