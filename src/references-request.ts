import { type Location, type Position, type ReferenceContext } from 'vscode-languageserver-types'
import { referencesAt, usageReferencesAt } from './references.js'
import { type WorkspaceIndex } from './workspace-index.js'
import { type IncludeOptions } from './includes.js'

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
  includes?: IncludeOptions,
): Location[] | null {
  const token = index.tokenAt(uri, position)
  if (!token) return referencesAt(uri, source, position, context, includes)
  const workspace = index.references(token.kind, token.key, context.includeDeclaration, uri)
  if (token.kind !== 'heading' && token.kind !== 'caption') return workspace
  // A usage is looked up as a usage, so a heading line around it does not take over. A usage that resolves in this
  // document always reaches itself; none reaching it means the id is declared elsewhere.
  const local = token.declaration
    ? referencesAt(uri, source, position, context, includes)
    : usageReferencesAt(uri, source, position, context, includes)
  if (local === null || (!token.declaration && local.length === 0)) return workspace
  return [...local, ...workspace.filter((location) => location.uri !== uri)]
}
