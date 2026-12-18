import { inspect, workspaceConfig, workspaceId, resolvePath } from 'mixia-core'
import { validate, decode } from '../settings/toml.js'
import { workspaceSchema } from '../settings/schema.js'
import { folders, text } from './files.js'

/** Validate regular workspace settings and expose their model resolver. */
export async function loadWorkspaces(directory: string, model: string) {
    /** Read the current workspace override or fall back to the global model. */
    async function workspaceModel(id: string) {
        validate(workspaceId, id, 'workspace ID')
        const file = await resolvePath(directory, id + '/' + workspaceConfig)
        return (await inspect(file))
            ? (decode(workspaceSchema, await text(file), file).model ?? model)
            : model
    }
    const workspaces = (await folders(directory)).filter((id) => id !== 'global')
    await Promise.all(workspaces.map(workspaceModel))

    return { workspaces, workspaceModel }
}
