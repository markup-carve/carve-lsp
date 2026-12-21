import type { DocumentHighlight, Position } from 'vscode-languageserver-types'
import { documentHighlights as highlights } from './local-highlights.js'
import { MergedAnchors } from './merged-anchors.js'
import type { GraphOptions } from './workspace-graph.js'
import type { WorkspaceIndex } from './workspace-index.js'

/** Only the server has workspace resolvers. Browser callers use the local implementation directly. */
export function documentHighlights(uri: string, source: string, position: Position, index?: WorkspaceIndex, options?: GraphOptions): DocumentHighlight[] {
  const merged = index?.mayInclude && options?.includesFor
    ? new MergedAnchors(index, options.includesFor, options.canonical, false, options.openUris, undefined, uri)
    : undefined
  return highlights(uri, source, position, index, merged)
}
