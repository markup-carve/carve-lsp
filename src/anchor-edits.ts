import type { TextEdit } from 'vscode-languageserver-types'
import { edited } from './anchor-replay.js'
import { referenceModel } from './reference-sites.js'
import type { IndexedToken, WorkspaceIndex } from './workspace-index.js'

/** A materialized id must not silently renumber a different declaration used by workspace fallback. */
export function preservesStandalone(index: WorkspaceIndex, edits: Map<string, TextEdit[]>, matches: IndexedToken[], newName: string): boolean {
  const declaration = matches.find(token => token.declaration)
  if (!declaration) return true
  const { uri } = declaration
  const source = index.source(uri)
  if (source === undefined) return false
  const next = referenceModel(edited(source, edits.get(uri)))
  const expected = index.tokens(uri).filter(token => token.declaration && (token.kind === 'heading' || token.kind === 'caption'))
  const actual = next.sites.filter(site => site.declaration && (site.kind === 'heading' || site.kind === 'caption') &&
    (site.generated || site.keyRange))
  if (expected.length !== actual.length) return false
  const ordered = actual.sort((left, right) => {
    const a = (left.keyRange ?? left.range).start
    const b = (right.keyRange ?? right.range).start
    return a.line - b.line || a.character - b.character
  })
  return expected.every((host, i) => host.kind === ordered[i]?.kind &&
    (host === declaration ? newName : host.key) === ordered[i]?.key)
}
