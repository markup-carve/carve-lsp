import type { Position, TextEdit } from 'vscode-languageserver-types'
import { scanDocument } from './workspace-index.js'

/** A citation edit is offered only when the reparsed key inventory is exactly the intended one. */
export function citationRenamePreservesKeys(
  documents: ReadonlyMap<string, { source: string }>, edits: Map<string, TextEdit[]>, oldKey: string, newKey: string,
): boolean {
  for (const [uri, changes] of edits) {
    const source = documents.get(uri)?.source.replace(/\r\n?/g, '\n')
    if (source === undefined) return false
    const expected = citationCounts(uri, source)
    changeCount(expected, oldKey, -changes.length)
    changeCount(expected, newKey, changes.length)
    const actual = citationCounts(uri, applyCitationEdits(source, changes))
    if (expected.size !== actual.size || [...expected].some(([key, count]) => actual.get(key) !== count)) return false
  }
  return true
}

function citationCounts(uri: string, source: string): Map<string, number> {
  const counts = new Map<string, number>()
  for (const token of scanDocument(uri, source)) if (token.kind === 'citation') changeCount(counts, token.key, 1)
  return counts
}

function changeCount(counts: Map<string, number>, key: string, delta: number): void {
  const count = (counts.get(key) ?? 0) + delta
  if (count === 0) counts.delete(key)
  else counts.set(key, count)
}

function applyCitationEdits(source: string, changes: TextEdit[]): string {
  const starts = [0]
  for (let at = 0; at < source.length; at += 1) if (source[at] === '\n') starts.push(at + 1)
  const at = (position: Position): number => starts[position.line]! + position.character
  const ordered = changes.map((edit) => ({ edit, start: at(edit.range.start), end: at(edit.range.end) }))
    .sort((a, b) => b.start - a.start)
  for (const { edit, start, end } of ordered) source = source.slice(0, start) + edit.newText + source.slice(end)
  return source
}
