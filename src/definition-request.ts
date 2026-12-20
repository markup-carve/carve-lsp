import { type Location, type Position } from 'vscode-languageserver-types'
import { definitionLookup } from './definition.js'
import { type WorkspaceIndex } from './workspace-index.js'
import { type IncludeOptions } from './includes.js'

/**
 * `textDocument/definition`: the open document answers, and the workspace index answers what it misses, unless the
 * miss is final - a crossref a merge that ran left unresolved renders as literal text, whatever another file declares.
 */
export function definitionRequest(
  index: WorkspaceIndex,
  uri: string,
  source: string,
  position: Position,
  includes?: IncludeOptions,
): Location | null {
  const local = definitionLookup(uri, source, position, includes)
  if (local.location || local.final) return local.location
  // A usage is looked up by its own id, not as the heading whose line holds it, and only in other files: the open
  // document's resolution already found nothing here that it reaches.
  if (local.usage !== undefined) {
    const target = index.definitions('heading', local.usage, uri).find((found) => found.uri !== uri && !found.localDrop)
    return target ? { uri: target.uri, range: target.range } : null
  }
  const token = index.tokenAt(uri, position)
  // Unmerged, a usage never reaches a declaration its own document's render drops; on a declaration, a merge may.
  const target = token ? index.definitions(token.kind, token.key, uri)
    .find((found) => token.declaration || !found.localDrop) : undefined
  return target ? { uri: target.uri, range: target.range } : null
}
