import { type Location, type Position, type ReferenceContext } from 'vscode-languageserver-types'
import { referencesAt } from './references.js'
import { type WorkspaceIndex } from './workspace-index.js'

/**
 * `textDocument/references`: the workspace index groups an id across files, and inside the open document that
 * document's own resolution decides, since a crossref and a fragment link spelling one id can reach different hosts.
 */
export function referencesRequest(
  index: WorkspaceIndex,
  uri: string,
  source: string,
  position: Position,
  context: ReferenceContext,
): Location[] | null {
  const token = index.tokenAt(uri, position)
  if (!token) return referencesAt(uri, source, position, context)
  const workspace = index.references(token.kind, token.key, context.includeDeclaration, uri)
  if (token.kind !== 'heading' && token.kind !== 'caption') return workspace
  const local = referencesAt(uri, source, position, context)
  // No target in this document: the id is declared elsewhere, and the index answers for every file.
  if (!local?.length) return workspace
  return [...local, ...workspace.filter((location) => location.uri !== uri)]
}
