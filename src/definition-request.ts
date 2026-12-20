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
  const token = index.tokenAt(uri, position)
  // A usage here never reaches a declaration this document's render drops; on a declaration, a merge may render it.
  const target = token ? index.definitions(token.kind, token.key, uri)
    .find((found) => token.declaration || !(found.localDrop && found.uri === uri)) : undefined
  return target ? { uri: target.uri, range: target.range } : null
}
