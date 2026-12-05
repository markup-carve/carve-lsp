import type { Position, Range } from 'vscode-languageserver-types'
import { astIndexToOffset, type AppliedByteEdit } from './position.js'

interface CachedRange { start: number; end: number; range: Range }
interface EditShift { endLine: number; endCharacter: number; newEndCharacter: number; lines: number }

/** Reuse root finding ranges outside the edited source span. */
export class FindingRangeCache {
  private source: string | undefined
  private current = new Map<string, CachedRange>()
  private reusable = new Map<string, CachedRange>()

  begin(source: string, applied?: AppliedByteEdit): void {
    const previous = this.source
    this.source = source
    this.reusable = new Map()
    if (previous === source) this.reusable = this.current
    else if (previous && applied) this.reuseAfterEdit(applied)
    else if (previous && !previous.includes('\r') && !source.includes('\r')) this.patch(previous, source)
    this.current = new Map()
  }

  range(start: number, end: number, convert: () => Range): Range {
    const key = `${start}:${end}`
    const range = this.reusable.get(key)?.range ?? convert()
    this.current.set(key, { start, end, range })
    return range
  }

  private patch(previous: string, source: string): void {
    let start = 0
    const limit = Math.min(previous.length, source.length)
    while (start < limit && previous.charCodeAt(start) === source.charCodeAt(start)) start++
    let oldEnd = previous.length
    let newEnd = source.length
    while (oldEnd > start && newEnd > start && previous.charCodeAt(oldEnd - 1) === source.charCodeAt(newEnd - 1)) {
      oldEnd--
      newEnd--
    }
    if (splitsSurrogate(previous, start) || splitsSurrogate(source, start) ||
      splitsSurrogate(previous, oldEnd) || splitsSurrogate(source, newEnd)) return
    const firstByte = astIndexToOffset(previous, start)
    const lastByte = astIndexToOffset(previous, oldEnd)
    const addedBytes = new TextEncoder().encode(source.slice(start, newEnd)).length
    const byteDelta = firstByte + addedBytes - lastByte
    const shift = editShift(previous, source, start, oldEnd, newEnd)
    this.reuseRanges(firstByte, lastByte, byteDelta, shift)
  }

  private reuseAfterEdit(edit: AppliedByteEdit): void {
    const shift: EditShift = { endLine: edit.endPosition.line, endCharacter: edit.endPosition.character,
      newEndCharacter: edit.newEndPosition.character, lines: edit.newEndPosition.line - edit.endPosition.line }
    this.reuseRanges(edit.firstByte, edit.lastByte, edit.byteDelta, shift)
  }

  private reuseRanges(firstByte: number, lastByte: number, byteDelta: number, shift: EditShift): void {
    for (const entry of this.current.values()) {
      if (entry.end <= firstByte && entry.start < firstByte) this.remember(entry)
      else if (entry.start >= lastByte) this.remember({ start: entry.start + byteDelta,
        end: entry.end + byteDelta, range: shiftedRange(entry.range, shift) })
    }
  }

  private remember(entry: CachedRange): void {
    this.reusable.set(`${entry.start}:${entry.end}`, entry)
  }
}

function splitsSurrogate(source: string, at: number): boolean {
  const unit = source.charCodeAt(at)
  return at > 0 && unit >= 0xdc00 && unit <= 0xdfff
}

function editShift(previous: string, source: string, start: number, oldEnd: number, newEnd: number): EditShift {
  const before = previous.slice(0, oldEnd)
  const removed = previous.slice(start, oldEnd)
  const added = source.slice(start, newEnd)
  return {
    endLine: newlineCount(before),
    endCharacter: oldEnd - before.lastIndexOf('\n') - 1,
    newEndCharacter: newEnd - source.lastIndexOf('\n', newEnd - 1) - 1,
    lines: newlineCount(added) - newlineCount(removed),
  }
}

function newlineCount(source: string): number {
  let count = 0
  for (let at = source.indexOf('\n'); at >= 0; at = source.indexOf('\n', at + 1)) count++
  return count
}

function shiftedRange(range: Range, shift: EditShift): Range {
  const move = (point: Position): Position => ({
    line: point.line + shift.lines,
    character: point.line === shift.endLine
      ? point.character - shift.endCharacter + shift.newEndCharacter : point.character,
  })
  return { start: move(range.start), end: move(range.end) }
}
