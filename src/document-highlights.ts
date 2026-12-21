import { MergedAnchors } from './merged-anchors.js'
import type { GraphOptions } from './workspace-graph.js'
import { DocumentHighlightKind, type DocumentHighlight, type Position } from 'vscode-languageserver-types'
import { AnchorIdentity } from './anchor-identity.js'
import { scanDocument, type WorkspaceIndex } from './workspace-index.js'
import { colonFenceHighlights } from './colon-fences.js'

export function documentHighlights(uri: string, source: string, position: Position, index?: WorkspaceIndex, options?: GraphOptions): DocumentHighlight[] {
  const fences = colonFenceHighlights(source, position)
  if (fences.length) return fences
  const tokens = index?.source(uri) === source ? index.tokens(uri) : scanDocument(uri, source)
  const target = tokens.find((token) =>
    token.range.start.line === position.line &&
    position.character >= token.range.start.character &&
    position.character <= token.range.end.character)
  if (!target) return []
  const anchors = target.kind === 'heading' || target.kind === 'caption'
  const external = anchors && index && tokens.some(token => !token.declaration &&
    token.key.normalize() === target.key.normalize() && (token.key !== target.key || !!token.crossref !== !!target.crossref))
  const merged = anchors && index && options && new MergedAnchors(index, options.includesFor ?? (() => undefined),
    options.canonical, false, options.openUris, undefined, uri)
  const inventory = external ? [...tokens, ...index.tokens().filter(token => token.uri !== uri &&
    token.declaration && (!merged || merged.active(token)))] : tokens
  const group = anchors && new AnchorIdentity(inventory, target.key, merged || undefined)
  // Without a declaration, crossrefs share the NFC spelling and fragments keep their exact spelling.
  if (group && (!merged || merged.target(target) === undefined) && !inventory.some(token => token.declaration && group.related(token))) {
    const mixed = tokens.some(token => group.related(token) && token.key !== target.key)
    return tokens.filter(token => token.kind === target.kind && (mixed
      ? !!token.crossref === !!target.crossref && (target.crossref ? group.related(token) : token.key === target.key)
      : token.key === target.key))
      .map(token => ({ range: token.range, kind: DocumentHighlightKind.Read }))
  }
  const matches = group
    ? group.matches(tokens, uri, target.key, target).filter(token => token.uri === uri)
    : tokens.filter(token => token.kind === target.kind && token.key === target.key)
  return matches.map((token) => ({
    range: token.range,
    kind: token.declaration ? DocumentHighlightKind.Write : DocumentHighlightKind.Read,
  }))
}
