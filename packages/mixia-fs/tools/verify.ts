import { z } from 'zod'
import { check, inspect, relativePath, revision, nonempty as str } from 'mixia-core'
import type { AbilityPack, Storage } from 'mixia-core'

const required = ['verify.asset', 'fs.read.workspace', 'fs.read.global']

/** Compare an authorized workspace artifact with a global reference without sending file bytes. */
export function verification(storage: Storage): AbilityPack {
    return {
        id: 'verify',
        description: 'Artifact verification',
        abilities: [
            { id: 'verify.asset', description: 'Compare a workspace file against a global reference' },
        ],
        tools: [
            {
                name: 'verify.asset',
                description: 'Compare the SHA-256 of current path with global reference.',
                parameters: z.strictObject({ path: str, reference: str }),
                grants: [required],
                /** Require both source reads and the verification grant. */
                requires: () => required,
                /** Return the workspace digest and whether it matches the reference. */
                async execute(args, { task }) {
                    /** Validate an ordinary file before computing its content revision. */
                    function digest(id: string, path: unknown) {
                        return storage.read(id, relativePath(path), async (file) => {
                            check((await inspect(file))?.isFile(), 'Expected a file')
                            return revision(file)
                        })
                    }
                    const hash = await digest(task.workspace_id, args.path)
                    return { hash, matches: hash === (await digest('global', args.reference)) }
                },
            },
        ],
    }
}
