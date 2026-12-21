import type { DocumentHighlight, Position } from 'vscode-languageserver-types'
import { documentHighlights as highlights } from './local-highlights.js'
import { ActiveFiles } from './active-files.js'
import { directives } from './incoming-files.js'
import { MergedAnchors } from './merged-anchors.js'
import type { GraphOptions } from './workspace-graph.js'
import type { WorkspaceIndex } from './workspace-index.js'

/** Only the server has workspace resolvers. Browser callers use the local implementation directly. */
export function documentHighlights(uri: string, source: string, position: Position, index?: WorkspaceIndex, options?: GraphOptions): DocumentHighlight[] {
  const includesFor = options?.includesFor
  let merged: MergedAnchors | undefined
  // An invalid include reads no other file, so it only matters in the highlighted document.
  const resolve = () => merged = index?.mayInclude && includesFor && index.sources().some(doc =>
    directives(index, doc.source).some(item => !item.dependencyOnly && !item.code && (!item.invalid || doc.uri === uri)) && includesFor(doc.uri)?.resolver)
    ? new MergedAnchors(index, includesFor, options?.canonical, false, options?.openUris, undefined, uri)
    : undefined
  let active: ActiveFiles | undefined
  return highlights(uri, source, position, index, resolve, token => {
    if (merged) return merged.active(token)
    if (!index || !options?.canonical) return true
    active ??= new ActiveFiles(index, options.canonical, options.openUris)
    return active.active(token)
  })
}
