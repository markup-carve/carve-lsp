import { parse } from './engine.js'
import type { Position } from 'vscode-languageserver-types'

export interface AnalysisTextEdit {
  fromVersion: number
  toVersion: number
  start: number
  end: number
  text: string
  startPosition: Position
  endPosition: Position
}

export interface AppliedByteEdit {
  firstByte: number
  lastByte: number
  byteDelta: number
  endPosition: Position
  newEndPosition: Position
}

/**
 * Converts between the units Carve positions and LSP positions count.
 *
 * A Carve AST position counts UNICODE CODEPOINTS (spec PART 12 §4, chosen so
 * an index always lands on a character boundary). An LSP position counts
 * UTF-16 code units unless the client and server negotiate `positionEncoding`,
 * which this server does not do, so UTF-16 is what every client here expects.
 *
 * The two units agree on the entire BMP and diverge on every astral character:
 * one emoji earlier in the line shifts every LSP column after it by one. So a
 * position read off the AST cannot be handed to a client, nor a position from
 * a client compared against the AST, without passing through here.
 */

/**
 * A 1-based codepoint column, as an AST position reports it, to the 0-based
 * UTF-16 character an LSP range carries.
 */
export function codepointColumnToUtf16(lineText: string, column: number): number {
  if (column <= 1) return 0
  const { starts } = lineIndex(lineText)
  if (!starts) return column - 1

  // A column past the line's last character is normal: end columns are
  // exclusive, so a construct ending the line reports length + 1. Anything
  // further past the end keeps its distance rather than collapsing onto it,
  // so a range can never come back inverted.
  const codepoint = column - 1
  const last = starts.length - 1
  return codepoint <= last ? starts[codepoint]! : starts[last]! + codepoint - last
}

/**
 * The 0-based UTF-16 character an LSP request carries, to the 1-based codepoint
 * column an AST position can be compared against.
 *
 * A character index pointing into the middle of a surrogate pair resolves to
 * the column after that pair. There is no column for half a character, and a
 * client only produces one by placing a cursor inside one.
 */
export function utf16CharToCodepointColumn(lineText: string, character: number): number {
  const { columns } = lineIndex(lineText)
  if (!columns) return Math.max(0, character) + 1
  const last = columns.length - 1
  return character <= last ? columns[Math.max(0, character)]! : columns[last]! + character - last
}

interface LineIndex {
  /** UTF-16 index of each codepoint, then the line length. Absent on a line without astral characters. */
  starts?: Uint32Array
  /** 1-based codepoint column for each UTF-16 index up to the line length. Absent likewise. */
  columns?: Uint32Array
}

// One entry is enough: callers convert many columns on one line before moving on.
let indexedLine: string | undefined
let indexed: LineIndex = {}

function lineIndex(lineText: string): LineIndex {
  if (lineText === indexedLine) {
    // An equal line from another split compares in full; the same string compares by reference.
    indexedLine = lineText
    return indexed
  }
  indexedLine = lineText
  indexed = {}
  if (!/[\uD800-\uDFFF]/.test(lineText)) return indexed

  const starts: number[] = []
  const columns = new Uint32Array(lineText.length + 1)
  columns[0] = 1
  let index = 0
  while (index < lineText.length) {
    starts.push(index)
    const width = (lineText.codePointAt(index) ?? 0) > 0xffff ? 2 : 1
    // An index inside a surrogate pair resolves to the column after the pair.
    for (let step = 1; step <= width && index + step <= lineText.length; step++) columns[index + step] = starts.length + 1
    index += width
  }
  starts.push(lineText.length)
  indexed = { starts: Uint32Array.from(starts), columns }
  return indexed
}

/**
 * The document's lines, line endings normalized, indexed 0-based - the form
 * both conversions above need to see a line's characters.
 */
export function sourceLines(source: string): string[] {
  return source.replace(/\r\n?/g, '\n').split('\n')
}

/**
 * Which unit the installed parser's columns are in.
 *
 * This is not a constant, because the dependency range spans both answers.
 * Positions arrived in @markup-carve/carve counting UTF-16 code units, which
 * is what a JavaScript string is indexed by; carve-js#447 then made them count
 * codepoints, to conform to the spec. Both satisfy `^0.1.2`, so a build of this
 * server installed today and the same build installed after that release are
 * handed different numbers for the same document, and nothing in the package
 * metadata distinguishes them.
 *
 * Rather than guess, ask: one astral character is two UTF-16 code units and one
 * codepoint, so a two-character probe reports a different end column under each
 * unit. The answer is cached - it cannot change within a process.
 */
// Exported so the guard test drives THE PROBE rather than a copy of it. A test
// that retypes the probe string agrees with this function for every value the
// engine can return, including `undefined`, and goes on agreeing after the
// probe here is changed to something that cannot tell the two units apart -
// which is the whole failure it is supposed to report.
export const COLUMN_PROBE = '\u{1F600}x'
export const CODEPOINT_PROBE_END_COLUMN = 3
let cachedUnit: 'codepoint' | 'utf16' | undefined

/**
 * The raw reading the classification is made from: the probe's end column as
 * the installed parser reports it, or `undefined` when the parser cannot answer
 * at all.
 *
 * Split out and exported so the guard test can consume THE READING the
 * classifier uses, instead of computing its own copy of it. A test that reparses
 * the probe itself agrees with `engineColumnUnit` for every value including
 * `undefined`, so it cannot see the difference between a measurement and the
 * fallback below - which is the only thing worth checking here.
 */
export function probeEndColumn(): number | undefined {
  try {
    return parse(COLUMN_PROBE).children[0]?.pos?.endColumn
  } catch {
    return undefined
  }
}

export function engineColumnUnit(): 'codepoint' | 'utf16' {
  if (cachedUnit) return cachedUnit

  // A parser that cannot answer gets the reading that needs no conversion,
  // which is what every released version has done so far. That default is right
  // for a server that must not crash on an unexpected engine, and wrong to
  // accept silently in CI, so a test asserts the probe was actually answered.
  const endColumn = probeEndColumn()
  cachedUnit = endColumn === CODEPOINT_PROBE_END_COLUMN ? 'codepoint' : 'utf16'

  return cachedUnit
}

/**
 * Test seam: pin the unit, or pass `undefined` to probe again.
 *
 * The installed parser can only demonstrate one of the two readings, and it is
 * the one whose conversion is the identity - so without this the codepoint
 * branch would ship untested and unrun until a dependency bump made it live.
 */
export function setEngineColumnUnit(unit: 'codepoint' | 'utf16' | undefined): void {
  cachedUnit = unit
}

/**
 * A 1-based column as the installed parser reports it, to the 0-based UTF-16
 * character an LSP range carries. Use this rather than the raw conversion:
 * under a UTF-16 parser the columns already are LSP characters, and converting
 * them would introduce the very shift it is meant to remove.
 */
export function astColumnToCharacter(lineText: string, column: number): number {
  return engineColumnUnit() === 'codepoint' ? codepointColumnToUtf16(lineText, column) : column - 1
}

/**
 * The 0-based UTF-16 character an LSP request carries, to the 1-based column
 * the installed parser's positions can be compared against.
 */
export function characterToAstColumn(lineText: string, character: number): number {
  return engineColumnUnit() === 'codepoint' ? utf16CharToCodepointColumn(lineText, character) : character + 1
}

/**
 * A tree OFFSET, which counts UTF-8 bytes in Carve 0.2 (C2-A-140), to the index
 * a JavaScript string is sliced by. An offset past the end keeps its distance.
 */
export function astOffsetToIndex(source: string, offset: number): number {
  return indexBytes(source).indexAt(offset)
}

/** A UTF-16 string index to its UTF-8 byte offset, used to patch cached ranges. */
export function astIndexToOffset(source: string, index: number): number {
  return indexBytes(source).byteAt(index)
}

let indexedSource: string | undefined
let indexedBytes: ByteOffsetIndex | undefined

function indexBytes(source: string): ByteOffsetIndex {
  if (source !== indexedSource) {
    indexedBytes = indexedBytes?.patch(source) ?? new ByteOffsetIndex(source)
  }
  // An equal copy of the source compares in full, the same string by reference.
  indexedSource = source
  return indexedBytes!
}

export function activateByteIndex(index: ByteOffsetIndex): void {
  indexedSource = index.source
  indexedBytes = index
}

interface ByteSpan { byte: number; index: number; width: number; units: number }

/** Sparse UTF-8 boundaries. ASCII needs no entry; edits only decode the changed slice. */
export class ByteOffsetIndex {
  readonly source: string
  readonly spans: ByteSpan[]
  readonly bytes: number

  constructor(source: string, spans?: ByteSpan[], bytes?: number) {
    this.source = source
    const built = spans === undefined ? scanBytes(source, 0, 0) : undefined
    this.spans = spans ?? built!.spans
    this.bytes = bytes ?? built!.bytes
  }

  indexAt(offset: number): number {
    if (offset <= 0) return 0
    if (offset >= this.bytes) return this.source.length + offset - this.bytes
    const at = upperBound(this.spans, offset, 'byte') - 1
    if (at < 0) return offset
    const span = this.spans[at]!
    if (offset < span.byte + span.width) return span.index
    return offset - (span.byte + span.width - span.index - span.units)
  }

  byteAt(index: number): number {
    const at = upperBound(this.spans, index, 'index') - 1
    if (at < 0) return index
    const span = this.spans[at]!
    if (index < span.index + span.units) return span.byte
    return index + span.byte + span.width - span.index - span.units
  }

  patchEdit(source: string, edit: AnalysisTextEdit): { index: ByteOffsetIndex; applied: AppliedByteEdit } | undefined {
    if (edit.start > edit.end || edit.end > this.source.length ||
      !/^[\x00-\x7f]*$/.test(edit.text) || this.source.includes('\r') || edit.text.includes('\r') ||
      isLowSurrogate(this.source, edit.start) || isLowSurrogate(this.source, edit.end) ||
      joinsSurrogates(this.source, edit.start, edit.end)) return undefined
    const firstByte = this.byteAt(edit.start)
    const lastByte = this.byteAt(edit.end)
    const byteDelta = edit.text.length - (lastByte - firstByte)
    const indexDelta = edit.text.length - (edit.end - edit.start)
    if (this.source.length + indexDelta !== source.length) return undefined
    const before = this.spans.slice(0, upperBound(this.spans, edit.start - 1, 'index'))
    const after = this.spans.slice(upperBound(this.spans, edit.end - 1, 'index'))
      .map((span) => ({ ...span, byte: span.byte + byteDelta, index: span.index + indexDelta }))
    const newEndPosition = positionAfter(edit.startPosition, edit.text)
    return { index: new ByteOffsetIndex(source, [...before, ...after], this.bytes + byteDelta),
      applied: { firstByte, lastByte, byteDelta, endPosition: edit.endPosition, newEndPosition } }
  }

  patch(source: string): ByteOffsetIndex {
    let start = 0
    const limit = Math.min(this.source.length, source.length)
    while (start < limit && this.source.charCodeAt(start) === source.charCodeAt(start)) start++
    let oldEnd = this.source.length
    let newEnd = source.length
    while (oldEnd > start && newEnd > start && this.source.charCodeAt(oldEnd - 1) === source.charCodeAt(newEnd - 1)) {
      oldEnd--
      newEnd--
    }
    if (isLowSurrogate(this.source, start) || isLowSurrogate(source, start) ||
      isLowSurrogate(this.source, oldEnd) || isLowSurrogate(source, newEnd)) return new ByteOffsetIndex(source)
    const oldStartByte = this.byteAt(start)
    const oldEndByte = this.byteAt(oldEnd)
    const changed = scanBytes(source.slice(start, newEnd), start, oldStartByte)
    const byteDelta = changed.bytes - oldEndByte
    const indexDelta = newEnd - oldEnd
    const before = this.spans.slice(0, upperBound(this.spans, start - 1, 'index'))
    const after = this.spans.slice(upperBound(this.spans, oldEnd - 1, 'index'))
      .map((span) => ({ ...span, byte: span.byte + byteDelta, index: span.index + indexDelta }))
    return new ByteOffsetIndex(source, [...before, ...changed.spans, ...after], this.bytes + byteDelta)
  }
}

function joinsSurrogates(source: string, start: number, end: number): boolean {
  const left = source.charCodeAt(start - 1)
  const right = source.charCodeAt(end)
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff
}

function positionAfter(start: Position, text: string): Position {
  const lastBreak = text.lastIndexOf('\n')
  if (lastBreak < 0) return { line: start.line, character: start.character + text.length }
  let lines = 0
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) lines++
  return { line: start.line + lines, character: text.length - lastBreak - 1 }
}

function isLowSurrogate(source: string, at: number): boolean {
  const unit = source.charCodeAt(at)
  return unit >= 0xdc00 && unit <= 0xdfff && at > 0
}

function upperBound(spans: readonly ByteSpan[], offset: number, field: 'byte' | 'index'): number {
  let low = 0
  let high = spans.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (spans[middle]![field] <= offset) low = middle + 1
    else high = middle
  }
  return low
}

function scanBytes(source: string, startIndex: number, startByte: number): { spans: ByteSpan[]; bytes: number } {
  const spans: ByteSpan[] = []
  let byte = startByte
  for (let index = 0; index < source.length;) {
    const point = source.codePointAt(index)!
    const units = point > 0xffff ? 2 : 1
    const width = point < 0x80 ? 1 : point < 0x800 ? 2 : point > 0xffff ? 4 : 3
    if (width !== units) spans.push({ byte, index: startIndex + index, width, units })
    byte += width
    index += units
  }
  return { spans, bytes: byte }
}

/**
 * A CODEPOINT offset, as `IncludeWarning` reports it, to a string index.
 */
export function codepointOffsetToIndex(source: string, offset: number): number {
  let index = 0
  let counted = 0
  while (index < source.length && counted < offset) {
    index += (source.codePointAt(index) ?? 0) > 0xffff ? 2 : 1
    counted += 1
  }
  return index + Math.max(0, offset - counted)
}
