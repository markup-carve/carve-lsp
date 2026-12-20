import { type Location, type Position, type ReferenceContext } from 'vscode-languageserver-types'
import { documentReferences, referencesAt } from './references.js'
import { collapsedReferenceAt, referenceModel } from './reference-sites.js'
import { type WorkspaceIndex } from './workspace-index.js'
import { type IncludeOptions } from './includes.js'

/**
 * `textDocument/references`: the workspace index groups an id across files, and inside the open document that
 * document's own resolution decides, since a crossref and a fragment link spelling one id can reach different hosts.
 * With includes merged, the merged document decides across files too.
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
  const crossrefToken = token.kind === 'heading' || token.kind === 'caption'
  // The standalone index reads a collapsed reference only a merge resolves as a link reference.
  const collapsed = token.kind === 'linkref' && includes?.resolver !== undefined &&
    collapsedReferenceAt(referenceModel(source), position)
  if (!crossrefToken && !collapsed) return index.references(token.kind, token.key, context.includeDeclaration, uri)
  // A usage is looked up as a usage, so a heading line around it does not take over. A usage that resolves in this
  // document always reaches itself; none reaching it means the id is declared elsewhere - unless a merge ran, whose
  // answer, a miss or a declaration another host shadows included, is the render's: no file is matched by spelling.
  const local = documentReferences(uri, source, position, context, includes, !token.declaration)
  if (local.merged && (crossrefToken || local.usage !== undefined)) {
    // A usage inside a heading line is no declaration of the heading's id.
    const declaration = crossrefToken && token.declaration && local.usage === undefined
    if (!declaration || token.localDrop || local.locations === null) return local.locations ?? []
    // The merge answers for this file and what it includes; a file that includes this one may still reach the
    // declaration, and only the index sees that file (#757).
    const answered = new Set([uri, ...local.mergedUris])
    const incoming = index.references(token.kind, token.key, false, uri).filter((found) => !answered.has(found.uri))
    return [...local.locations, ...incoming]
  }
  // Unmerged, an id this document's render drops has no usages here; files that include it may still reach it.
  if (token.localDrop) {
    const elsewhere = index.references(token.kind, token.key, context.includeDeclaration, uri).filter((found) => found.uri !== uri)
    return context.includeDeclaration ? [{ uri, range: token.range }, ...elsewhere] : elsewhere
  }
  if (!crossrefToken) return index.references(token.kind, token.key, context.includeDeclaration, uri)
  // A declaration an earlier host shadows has no usages, here or in a file whose merge puts the earlier host first.
  if (token.declaration && local.unanchored) return []
  // A usage inside a heading groups other files by its own id, not by the heading the index found around it.
  const inner = token.declaration && local.usage !== undefined
  // Grouped by spelling, but in this document only usages the render writes.
  const workspace = (inner
    ? index.references('heading', local.usage!, context.includeDeclaration, uri)
    : index.references(token.kind, token.key, context.includeDeclaration, uri))
    .filter((found) => found.uri !== uri || !local.unrendered.has(`${found.range.start.line}:${found.range.start.character}`))
  const declaration = token.declaration && !inner
  if (local.locations === null || (!declaration && local.locations.length === 0)) return workspace
  return [...local.locations, ...workspace.filter((location) => location.uri !== uri)]
}

