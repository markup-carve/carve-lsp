import type { DocumentHighlight, Position } from 'vscode-languageserver-types'
import { documentHighlights as highlights } from './local-highlights.js'
import { ActiveFiles } from './active-files.js'
import { AnchorIdentity } from './anchor-identity.js'
import { directives } from './incoming-files.js'
import { MergedAnchors } from './merged-anchors.js'
import type { GraphOptions } from './workspace-graph.js'
import type { IndexedToken, WorkspaceIndex } from './workspace-index.js'

/**
 * Whether the rendered headings of this document answer every usage of the anchor under the cursor. Only a merge knows
 * implicit links and tokens that do not render. A failed code include also drops its caption, and one that resolves
 * can take a heading's generated ID with its own.
 */
function settledLocally(tokens: IndexedToken[], cursor: IndexedToken, source: string): boolean {
  if (cursor.kind !== 'heading' || tokens.some(token => token.kind === 'linkref')) return false
  if (/@code\b/.test(source) && /^[ \t>]*\^(?:[ \t]|$)|(?:^|[^/(])#[^\s#]|\bid\s*=/m.test(source)) return false
  const local = new AnchorIdentity(tokens, cursor.key)
  return tokens.every(token => {
    if (!local.related(token)) return true
    if (token.kind !== 'heading' || token.hiddenUsage || token.locallyHidden || token.localDrop || token.hiddenDeclaration) return false
    const host = token.declaration ? token : local.resolve(token)
    return typeof host !== 'string' && !!(host.xref || host.fragment)
  })
}

/** Only the server has workspace resolvers. Browser callers use the local implementation directly. */
export function documentHighlights(uri: string, source: string, position: Position, index?: WorkspaceIndex, options?: GraphOptions): DocumentHighlight[] {
  const includesFor = options?.includesFor
  let merged: MergedAnchors | undefined
  const resolve = (tokens: IndexedToken[], cursor: IndexedToken) => {
    if (!index?.mayInclude || !includesFor) return undefined
    const included = (doc: { uri: string, source: string }, invalid: boolean) => directives(index, doc.source).some(item =>
      !item.dependencyOnly && !item.code && !!item.invalid === invalid) && !!includesFor(doc.uri)?.resolver
    // An invalid include reads no other file, so it only matters for a reference the highlighted document leaves open.
    if (!index.sources().some(doc => included(doc, false)) &&
      (settledLocally(tokens, cursor, source) || !index.sources().some(doc => doc.uri === uri && included(doc, true)))) return undefined
    return merged = new MergedAnchors(index, includesFor, options?.canonical, false, options?.openUris, undefined, uri)
  }
  let active: ActiveFiles | undefined
  return highlights(uri, source, position, index, resolve, token => {
    if (merged) return merged.active(token)
    if (!index || !options?.canonical) return true
    active ??= new ActiveFiles(index, options.canonical, options.openUris)
    return active.active(token)
  })
}
