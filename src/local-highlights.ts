import type { MergedAnchors } from './merged-anchors.js'
import { DocumentHighlightKind, type DocumentHighlight, type Position } from 'vscode-languageserver-types'
import { AnchorIdentity } from './anchor-identity.js'
import { scanDocument, type IndexedToken, type WorkspaceIndex } from './workspace-index.js'
import { colonFenceHighlights } from './colon-fences.js'

export function documentHighlights(uri: string, source: string, position: Position, index?: WorkspaceIndex, resolve?: (tokens: IndexedToken[], cursor: IndexedToken) => MergedAnchors | undefined,
  active?: (token: IndexedToken) => boolean): DocumentHighlight[] {
  const fences = colonFenceHighlights(source, position)
  if (fences.length) return fences
  const tokens = index?.source(uri) === source ? index.tokens(uri) : scanDocument(uri, source)
  const cursor = tokens.find((token) =>
    token.range.start.line === position.line &&
    position.character >= token.range.start.character &&
    position.character <= token.range.end.character)
  if (!cursor) return []
  const merged = cursor.kind === 'footnote' || cursor.kind === 'snippet' ? undefined : resolve?.(tokens, cursor)
  const target = merged?.implicitUsage(cursor) ?? cursor
  const anchors = target.kind === 'heading' || target.kind === 'caption' || !!merged?.implicitUsage(target)
  const owner = (anchors && merged?.target(target)) || target
  const local = anchors && new AnchorIdentity(tokens, owner.key)
  const hasOwner = local && merged && tokens.some(token => !token.declaration &&
    (local.related(token) || !!merged.implicitUsage(token)) && merged.target(token) !== undefined)
  const external = local && index && tokens.some(token => !token.declaration && local.related(token) &&
    (token.key !== target.key || !!token.crossref !== !!target.crossref || hasOwner) &&
    typeof local.resolve(token) === 'string' && merged?.target(token) === undefined)
  const inventory = external ? [...tokens, ...index.tokens().filter(token => token.uri !== uri &&
    token.declaration && (!active || active(token)))] : tokens
  const group = anchors && new AnchorIdentity(inventory, owner.key, merged)
  // Without a declaration, crossrefs share the NFC spelling and fragments keep their exact spelling.
  if (group && (!merged || merged.target(target) === undefined) && !inventory.some(token => token.declaration && group.related(token))) {
    const mixed = tokens.some(token => group.related(token) && token.key !== target.key)
    return tokens.filter(token => token.kind === target.kind && !token.locallyHidden &&
      merged?.target(token) === undefined && (mixed
      ? !!token.crossref === !!target.crossref && (target.crossref ? group.related(token) : token.key === target.key)
      : token.key === target.key))
      .map(token => ({ range: token.range, kind: DocumentHighlightKind.Read }))
  }
  const matches = group
    ? group.matches(tokens, uri, owner.key, target).filter(token => token.uri === uri)
    : tokens.filter(token => token.kind === target.kind && token.key === target.key && !merged?.implicitUsage(token))
  return matches.map((token) => ({
    range: token.range,
    kind: token.declaration ? DocumentHighlightKind.Write : DocumentHighlightKind.Read,
  }))
}
