import { DocumentHighlightKind, type DocumentHighlight, type Position } from 'vscode-languageserver-types'
import { scanDocument } from './workspace-index.js'
import { colonFenceHighlights } from './colon-fences.js'

export function documentHighlights(uri: string, source: string, position: Position): DocumentHighlight[] {
  const fences = colonFenceHighlights(source, position)
  if (fences.length) return fences
  const tokens = scanDocument(uri, source)
  const target = tokens.find((token) =>
    token.range.start.line === position.line &&
    position.character >= token.range.start.character &&
    position.character <= token.range.end.character)
  if (!target) return []
  return tokens
    .filter((token) => token.kind === target.kind && (token.key === target.key ||
      (token.crossref && target.crossref && token.key.normalize() === target.key.normalize())))
    .map((token) => ({
      range: token.range,
      kind: token.declaration ? DocumentHighlightKind.Write : DocumentHighlightKind.Read,
    }))
}
