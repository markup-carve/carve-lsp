import type { ReferenceModel } from './reference-sites.js'
import type { Position } from 'vscode-languageserver-types'
import type { IndexedToken, WorkspaceIndex } from './workspace-index.js'

/** Only the heading label's own brackets suppress a legacy citation. Nested brackets remain independent. */
export function headingLabels(model: ReferenceModel): (token: IndexedToken) => boolean {
  const starts = new Set(model.sites.flatMap(site => site.implicit && site.key && site.labelStart
    ? [model.offsetAt(site.labelStart)] : []))
  return token => token.kind === 'citation' && !token.declaration && token.citeStart === undefined &&
    starts.has(model.text.lastIndexOf('[', model.offsetAt(token.range.start)) + 1)
}

/** Link text and label share an incoming target, except where an inner token owns the cursor. */
export function labelAt(index: WorkspaceIndex, uri: string, position: Position): IndexedToken | undefined {
  const tokens = index.tokens(uri)
  const nested = tokens.find(({ nestedSpan: span }) => span &&
    (span.start.line < position.line || span.start.line === position.line && span.start.character <= position.character) &&
    (span.end.line > position.line || span.end.line === position.line && span.end.character > position.character))
  return nested ?? tokens.find(item => {
    const start = item.usageStart
    const end = item.usageEnd
    return start && end && (start.line < position.line || start.line === position.line && start.character <= position.character) &&
      (end.line > position.line || end.line === position.line && end.character > position.character)
  })
}

export function incomingCandidate(index: WorkspaceIndex, uri: string, position: Position, cursor = index.tokenAt(uri, position)): IndexedToken | undefined {
  if (!cursor || cursor.kind === 'linkref' || cursor.kind === 'heading') {
    const citation = index.tokens(uri).find(item => item.kind === 'citation' && !item.declaration &&
      item.citeStart === undefined && item.range.start.line === position.line &&
      [1, 2].includes(item.range.start.character - position.character))
    if (citation) {
      const line = index.source(uri)?.split(/\r\n?|\n/, position.line + 1)[position.line]
      if (line && ['@', '+@', '-@'].includes(line.slice(position.character, citation.range.start.character))) return citation
    }
  }
  if (cursor?.kind === 'citation' && cursor.marked && cursor.citeStart !== undefined) {
    const inner = labelAt(index, uri, position)
    if (inner?.usageStart) {
      const prefix = index.source(uri)?.replace(/\r\n?/g, '\n').slice(0, cursor.citeStart).split('\n')
      if (prefix && (inner.usageStart.line >= prefix.length ||
        inner.usageStart.line === prefix.length - 1 && inner.usageStart.character > prefix.at(-1)!.length)) return inner
    }
  }
  if (cursor?.kind === 'linkref') {
    const inner = labelAt(index, uri, position)
    if (inner?.nestedSpan) return inner
  }
  if (!cursor || cursor.declaration && cursor.kind === 'heading') return labelAt(index, uri, position) ?? cursor ?? undefined
  return cursor
}
