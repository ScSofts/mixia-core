import { inspect, workspaceConfig, workspaceId, resolvePath } from 'mixia-core'
import { validate, decode } from '../settings/toml.js'
import { workspaceSchema } from '../settings/schema.js'
import { folders, text } from './files.js'

/** Validate regular workspace settings and expose their model resolver. */
export function loadWorkspaces(directory: string, model: string) {
    /** Read the current workspace override or fall back to the global model. */
    function workspaceModel(id: string) {
        validate(workspaceId, id, 'workspace ID')
        const file = resolvePath(directory, id + '/' + workspaceConfig)
        return inspect(file) ? (decode(workspaceSchema, text(file), file).model ?? model) : model
    }
    const workspaces = folders(directory).filter((id) => id !== 'global')
    workspaces.forEach(workspaceModel)

    return { workspaces, workspaceModel }
}
