/**
 * Table editing code actions (insert, delete, move, align, sort) on the pipe
 * table under the caret. Each action edits the raw cells, then lets the
 * engine's `format` with `alignTables` (what `carve fmt --align-tables` runs)
 * re-align the table. A table this module cannot edit safely gets no action,
 * and an edit whose result does not parse to the expected table is dropped.
 */
import { format, parse } from './engine.js'
import { CodeAction, CodeActionKind, Range, TextEdit } from 'vscode-languageserver-types'
import { walkNodes, type AstNode } from './ast-walk.js'
import { resolvedDocument } from './parse-cache.js'
import { splitRow } from './table-alignment.js'
import { tableDisplayWidth } from './table-display-width.js'
import { ownStartLine } from './tree.js'
import { citationPlainText, type CitationTextNode } from './workspace-index.js'

type Alignment = 'left' | 'center' | 'right'

/**
 * `tail` is the row attribute and `comment` the trailing `%%` comment with the blanks before it. The formatter moves
 * a trailing comment onto its own line, so it stays out of what is formatted and goes back in as written (#756).
 */
interface RawRow { cells: string[]; tail: string; comment: string }

interface PipeTable {
  /** 0-based lines: the table's span, attribute line included, and its own first row. */
  startLine: number
  endLine: number
  firstRow: number
  rows: RawRow[]
  headCount: number
  before: string[]
  after: string[]
  eol: string
  endCharacter: number
  fingerprint: string
  /** The table in the resolved document, where reference links already show their text. */
  node: AstNode
  /** The document's definitions, which decide how a cell's text must be escaped (`\\[z]` beside a `[z]` definition). */
  context: string
}

/** The parsed table: each row's group and its cells as JSON without positions, and each column's resolved alignment. */
/** `lines` is how many source lines the table spans, attribute lines and caption included. */
interface Shape { rows: { group: string; cells: string[] }[]; aligns: (string | null)[]; lines: number }

/** A cell the result must hold: its exact JSON, any cell (`null`), or one the predicate accepts. */
type CellExpectation = string | null | ((actual: string) => boolean)

interface Expected { rows: { group: string; cells: CellExpectation[] }[]; aligns: (string | null)[] | null }

interface Edit { title: string; rows: RawRow[]; head: number; expected: (shape: Shape) => Expected }

/** Attributes that count rows or columns by position; an edit would shift what they select. Quoted values are removed first. */
const POSITIONAL_KEYS = /(?:^|[\s{])(?:header-rows|footer-rows|body-rows|body-header-rows|body-header-cols|header-cols|aligns|valigns|widths)(?=[\s}=])/
const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g
const ATTRIBUTE_LINE = /^\{.*\}[ \t]*$/
const ATTRIBUTE_BLOCKS = /^(?:\{(?:[^}"']|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')*\})+/
const SEPARATOR_CELL = /^\s*:?-+:?\s*$/

const NUMBER = /^([+-]?)(\d*)(?:\.(\d*))?$/
const MARK_KEY: Record<Alignment, string> = { left: '<', center: '~', right: '>' }
/** Building every edit formats the table once per action; clients that resolve lazily have no such bound. */
const MAX_EAGER_CELLS = 400
/** The aligned table pads every cell to its column's widest one; this bounds that size, in characters. */
const MAX_EAGER_SIZE = 16_000
/** Nodes whose shown text depends on the rest of the document; a column holding one is not sorted. */
const UNKNOWN_TEXT = new Set(['xref', 'snippet_use', 'symbol', 'raw_inline', 'inline_extension', 'footnote_ref'])
/** Containers whose body a table's raw lines stand in unchanged; a `+` can attach a column-1 table to a list item. */
const EDITABLE_PARENTS = new Set(['document', 'div', 'admonition'])
const DEFINITIONS = new Set(['link_reference_definition', 'footnote', 'abbreviation_def', 'snippet_definition', 'citation_definition'])
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** `|=` is the header mark where a space, a tab, `{`, an alignment mark or the cell end follows it (C2-B-171). */
function isHeaderCell(raw: string): boolean {
  return raw[0] === '=' && (raw.length === 1 || /[ \t{<>?~]/.test(raw[1]!))
}

/** A cell that holds only `<` or `^` after its prefix is a span mark (C2-B-172); spans make moves unsafe. */
function isSpanMark(raw: string): boolean {
  const content = (isHeaderCell(raw) ? raw.slice(1) : raw).replace(ATTRIBUTE_BLOCKS, '').trim()
  return content === '<' || content === '^'
}

/**
 * Where the trailing comment starts, its blanks included: the first `%%` after a blank outside a quoted value; -1 for
 * none, null when a quote before any comment is never closed, so where the row ends is unclear.
 */
function trailingComment(tail: string): number | null {
  let quote = ''
  for (let at = 0; at < tail.length; at++) {
    const char = tail[at]!
    if (quote !== '') {
      if (char === '\\') at++
      else if (char === quote) quote = ''
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '%' && tail[at + 1] === '%' && at > 0 && (tail[at - 1] === ' ' || tail[at - 1] === '\t')) {
      let start = at
      while (start > 0 && (tail[start - 1] === ' ' || tail[start - 1] === '\t')) start--
      return start
    }
  }
  return quote === '' ? -1 : null
}

function readRows(texts: readonly string[]): RawRow[] | null {
  const rows: RawRow[] = []
  for (const text of texts) {
    const row = splitRow(text)
    if (!row || row.marker !== '|') return null
    const at = trailingComment(row.attrs)
    if (at === null) return null
    const tail = at === -1 ? row.attrs : row.attrs.slice(0, at)
    rows.push({ cells: row.cells, tail, comment: row.attrs.slice(tail.length) })
  }
  return rows
}

function isSafe(rows: readonly RawRow[]): boolean {
  const width = rows[0]?.cells.length ?? 0
  if (width === 0) return false
  return rows.every(row => row.cells.length === width
    && !row.cells.every(cell => SEPARATOR_CELL.test(cell))
    && !row.cells.some(isSpanMark))
}

function lineTexts(source: string): { texts: string[]; eols: string[] } {
  const parts = source.split(/(\r\n|\n|\r)/)
  const texts: string[] = [], eols: string[] = []
  for (let index = 0; index < parts.length; index += 2) {
    texts.push(parts[index] ?? '')
    eols.push(parts[index + 1] ?? '')
  }
  return { texts, eols }
}

/** Splits the table's own lines into rows and the caption lines after them. */
function rowsAndCaption(lines: readonly string[]): { rows: string[]; after: string[] } | null {
  const end = lines.findIndex(line => !line.startsWith('|'))
  const rows = end === -1 ? [...lines] : lines.slice(0, end)
  const after = end === -1 ? [] : lines.slice(end)
  if (after.length > 0 && !after[0]!.startsWith('^ ')) return null
  return { rows, after }
}

function tableAt(source: string, line: number): PipeTable | null {
  // The engine counts lines at LF only, so a lone CR would shift the table's lines against the document's.
  if (/\r(?!\n)/.test(source)) return null
  let table: AstNode | null = null
  let editable = false
  const document = resolvedDocument(source)
  walkNodes(document, (node, ancestors) => {
    if (table || node.type !== 'table') return
    const pos = node.pos
    if (pos?.startLine !== undefined && pos.endLine !== undefined && pos.startLine - 1 <= line && line <= pos.endLine - 1) {
      table = node
      editable = ancestors.every(ancestor => EDITABLE_PARENTS.has(ancestor.type ?? ''))
    }
    return false
  })
  return table && editable ? readTable(source, table, document) : null
}

function definitionContext(texts: readonly string[], document: unknown): string {
  const lines: string[] = []
  walkNodes(document, node => {
    if (!DEFINITIONS.has(node.type ?? '')) return
    const pos = node.pos
    // Attribute lines and the line that declares the label; a body (a footnote's table, say) is left out.
    if (pos?.startColumn === 1 && pos.startLine !== undefined) {
      const label = ownStartLine(pos, texts)
      lines.push(...texts.slice(pos.startLine - 1, label + 1).map(line => line.replace(/^\uFEFF/, '')), '')
    }
    return false
  })
  return lines.join('\n')
}

function readTable(source: string, node: AstNode, document: unknown): PipeTable | null {
  const pos = node.pos!
  if (pos.startColumn !== 1) return null
  const { texts, eols } = lineTexts(source)
  const startLine = pos.startLine! - 1, endLine = pos.endLine! - 1
  const firstRow = ownStartLine(pos, texts)
  const before = texts.slice(startLine, firstRow)
  if (before.some(text => !ATTRIBUTE_LINE.test(text) || POSITIONAL_KEYS.test(text.replace(QUOTED, '""')))) return null
  const split = rowsAndCaption(texts.slice(firstRow, endLine + 1))
  if (!split || split.after.length > 0 && !node.caption) return null
  const rows = readRows(split.rows)
  if (!rows || !isSafe(rows)) return null
  return {
    startLine, endLine, firstRow, rows, headCount: countHead(rows), before, after: split.after,
    eol: eols[startLine] || eols.find(eol => eol !== '') || '\n', endCharacter: texts[endLine]!.length,
    fingerprint: `${startLine}:${fnv1a(texts.slice(startLine, endLine + 1).join('\n'))}`,
    node,
    context: definitionContext(texts, document),
  }
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193)
  return (hash >>> 0).toString(16) + ':' + text.length
}

/** The head is the leading rows whose cells are all header cells (C2-B-178). */
function countHead(rows: readonly RawRow[]): number {
  const index = rows.findIndex(row => !row.cells.every(isHeaderCell))
  return index === -1 ? rows.length : index
}

/** The column whose cell holds `character`; the pipe before a cell belongs to it. Null inside the row attribute or comment. */
function columnAt(row: RawRow, character: number): number | null {
  const tail = row.tail + row.comment
  if (tail !== '' && character > rowSource(row).length - tail.length - 1) return null
  let start = 0
  for (let column = 0; column < row.cells.length; column++) {
    start += 1 + (column === 0 ? 0 : row.cells[column - 1]!.length)
    if (character < start + row.cells[column]!.length) return column
  }
  return row.cells.length - 1
}

function emptyCell(header: boolean): string {
  return header ? '= ' : ' '
}

/** The row as the formatter sees it: its comments left out. */
function rowText(row: RawRow): string {
  return '|' + row.cells.join('|') + '|' + row.tail
}

/** The row's line as written. */
function rowSource(row: RawRow): string {
  return rowText(row) + row.comment
}

/** Drops positions and the footnote numbers the engine assigns, which a row move renumbers. */
function withoutPos(this: unknown, key: string, value: unknown): unknown {
  if (key === 'pos') return undefined
  return key === 'number' && /footnote/.test(String((this as { type?: unknown }).type)) ? undefined : value
}

/** The single table `source` parses to, or null; a cell that spans or is spanned also gives null. */
function shapeOf(source: string): Shape | null {
  const blocks = (parse(source).children ?? []) as unknown as AstNode[]
  // Blocks after the table come from the appended definitions; a comment or attribute line among them is harmless.
  const table = blocks[0]?.type === 'table' && blocks[0].pos?.startLine === 1 && blocks.slice(1).every(block => block.type !== 'table') ? blocks[0] : null
  if (!table?.pos?.endLine) return null
  const rows: Shape['rows'] = []
  for (const group of (table.children ?? []) as AstNode[]) {
    for (const row of (group.children ?? []) as AstNode[]) {
      if (row.type !== 'table_row') continue
      const cells = (row.children ?? []) as AstNode[]
      if (cells.some(cell => 'colspan' in cell || 'rowspan' in cell || 'span' in cell)) return null
      rows.push({ group: group.type ?? '', cells: cells.map(cell => JSON.stringify(cell, withoutPos)) })
    }
  }
  const aligns = ((table.columns ?? []) as { resolvedAlign?: string }[]).map(column => column.resolvedAlign ?? null)
  return { rows, aligns, lines: table.pos.endLine }
}

function matches(actual: Shape, expected: Expected): boolean {
  const cellMatches = (value: string, expectation: CellExpectation | undefined) =>
    expectation === null || (typeof expectation === 'function' ? expectation(value) : value === expectation)
  const alignsMatch = expected.aligns === null || actual.aligns.length === expected.aligns.length
    && actual.aligns.every((value, index) => expected.aligns![index] === null || value === expected.aligns![index])
  return alignsMatch && actual.rows.length === expected.rows.length && actual.rows.every((row, index) => {
    const want = expected.rows[index]!
    return row.group === want.group && row.cells.length === want.cells.length && row.cells.every((cell, column) => cellMatches(cell, want.cells[column]))
  })
}

const asExpected = (shape: Shape): Expected => ({ rows: shape.rows.map(row => ({ group: row.group, cells: [...row.cells] })), aligns: shape.aligns })

/** The text each cell of the resolved table shows, comments left out: the sort key. */
function cellTexts(table: AstNode, rows: number, width: number): (string | null)[][] | null {
  const texts: (string | null)[][] = []
  for (const group of (table.children ?? []) as AstNode[]) {
    for (const row of (group.children ?? []) as AstNode[]) {
      if (row.type === 'table_row') texts.push(((row.children ?? []) as AstNode[]).map(shownText))
    }
  }
  return texts.length === rows && texts.every(row => row.length === width) ? texts : null
}

function shownText(cell: AstNode): string | null {
  let known = true
  walkNodes(cell, node => {
    // An unresolved reference shows its source spelling, not its children.
    const unresolved = node.key !== undefined && (node.type === 'link' && node.href === undefined || node.type === 'image' && node.src === undefined)
    if (unresolved || UNKNOWN_TEXT.has(node.type ?? '')) known = false
  })
  return known ? citationPlainText(cell as unknown as CitationTextNode).trim() : null
}

/** Checked before the table is parsed again, so an oversized table costs eager clients nothing more. */
function fitsEager(table: PipeTable): boolean {
  return table.rows.length * table.rows[0]!.cells.length <= MAX_EAGER_CELLS && alignedSize(table) + table.context.length <= MAX_EAGER_SIZE
}

/** The size of the formatted table: padded cells, row tails, attribute and caption lines. */
function alignedSize(table: PipeTable): number {
  const { rows } = table
  const raw = rows.reduce((total, row) => total + rowSource(row).length, 0)
  if (raw > MAX_EAGER_SIZE) return raw
  // A cell's padded size is at least its length, also where combining marks make its display width small.
  const widths = rows[0]!.cells.map((_, column) => Math.max(...rows.map(row => Math.max(row.cells[column]!.length, tableDisplayWidth(row.cells[column]!)))))
  const tails = rows.reduce((total, row) => total + row.tail.length + row.comment.length, 0)
  const lines = [...table.before, ...table.after].reduce((total, line) => total + line.length + 1, 0)
  return rows.length * widths.reduce((total, width) => total + width + 1, 1) + tails + lines
}

/** Numbers compare by value and before text; text compares with the locale's collation. */
function compareKeys(a: string, b: string): number {
  const numberA = isNumber(a), numberB = isNumber(b)
  if (numberA && numberB) return compareDecimals(a, b)
  if (numberA !== numberB) return numberA ? -1 : 1
  return collator.compare(a, b)
}

function splitsBack(row: RawRow): boolean {
  const split = splitRow(rowText(row))
  return split !== null && split.attrs === row.tail && split.cells.length === row.cells.length && split.cells.every((cell, index) => cell === row.cells[index])
}

function withoutTrailingZeros(digits: string): string {
  let end = digits.length
  while (end > 0 && digits[end - 1] === '0') end--
  return digits.slice(0, end)
}

function isNumber(text: string): boolean {
  return NUMBER.test(text) && /\d/.test(text)
}

/** Compares two decimal spellings exactly, digit by digit, so no precision is lost. */
function compareDecimals(a: string, b: string): number {
  const [, signA, integerA, fractionA] = NUMBER.exec(a)!
  const [, signB, integerB, fractionB] = NUMBER.exec(b)!
  const magnitude = (integer = '', fraction = '') => ({ integer: integer.replace(/^0+/, ''), fraction: withoutTrailingZeros(fraction) })
  const left = magnitude(integerA, fractionA), right = magnitude(integerB, fractionB)
  const zero = (value: typeof left) => value.integer === '' && value.fraction === ''
  const negativeA = signA === '-' && !zero(left), negativeB = signB === '-' && !zero(right)
  if (negativeA !== negativeB) return negativeA ? -1 : 1
  const order = left.integer.length - right.integer.length || (left.integer < right.integer ? -1 : left.integer > right.integer ? 1 : 0)
    || (left.fraction < right.fraction ? -1 : left.fraction > right.fraction ? 1 : 0)
  return negativeA ? -order : order
}

function swap<T>(items: readonly T[], from: number, to: number): T[] {
  const result = [...items]
  result[from] = items[to]!
  result[to] = items[from]!
  return result
}

function withoutAlign(cell: string): string {
  const { align: _align, ...rest } = JSON.parse(cell) as { align?: unknown }
  return JSON.stringify(rest)
}

/**
 * The header cell with its horizontal mark set to `mark` (C2-B-182), or null
 * where the brace block is one whose meaning a new mark would change.
 */
export function withHorizontalMark(raw: string, mark: string): string | null {
  if (!isHeaderCell(raw)) return null
  const rest = raw.slice(1)
  if (!rest.startsWith('{')) return `={${mark}}` + (rest === '' || /^[ \t]/.test(rest) ? rest : ' ' + rest)
  const close = rest.indexOf('}')
  if (close <= 1 || /["']/.test(rest.slice(0, close))) return null
  const block = rest.slice(1, close), after = rest.slice(close)
  if (/^[<>~]/.test(block) || /^\?[\^~v]/.test(block)) return `={${mark}${block.slice(1)}${after}`
  if (/^[?^]/.test(block)) return null
  return `={${mark} ${block}${after}`
}

/** The formatted table's lines with each row's comments put back as written; null where the rows cannot be told apart. */
function withComments(lines: readonly string[], rows: readonly RawRow[]): string[] | null {
  const first = lines.findIndex(line => line.startsWith('|'))
  const end = first + rows.length
  if (first === -1 || end > lines.length || lines.slice(first, end).some(line => !line.startsWith('|')) || lines[end]?.startsWith('|')) return null
  return [...lines.slice(0, first), ...rows.map((row, index) => lines[first + index]! + row.comment), ...lines.slice(end)]
}

class TableEditor {
  private readonly shape: Shape | null

  /** With the caret in the row attribute or comment, `column` is null and only row actions are offered. */
  constructor(readonly uri: string, readonly table: PipeTable, readonly row: number, private readonly caretColumn: number | null) {
    const shape = shapeOf(this.text(table.rows))
    // The raw split must agree with the parse: a pipe inside a quoted row attribute is no separator for the engine.
    const agrees = shape !== null && shape.rows.length === table.rows.length
      && shape.rows.every((parsed, index) => parsed.cells.length === table.rows[index]!.cells.length)
    this.shape = agrees ? shape : null
  }

  /**
   * The candidate edits whose rows keep the head the edit means to keep
   * (C2-B-178) and split into the cells they were built from: moving a cell
   * with a lone backtick next to another can pair them into one code span (C2-B-169).
   */
  edits(): Edit[] {
    if (!this.shape) return []
    const columnEdits = this.caretColumn === null ? [] : [
      ...this.columnInsertions(), ...this.columnDeletion(), ...this.columnMoves(), ...this.alignments(), ...this.sorts(),
    ]
    const original = new Set(this.table.rows)
    return [...this.rowInsertions(), ...this.rowDeletion(), ...this.rowMoves(), ...columnEdits]
      .filter(edit => countHead(edit.rows) === edit.head && edit.rows.every(row => original.has(row) || splitsBack(row)))
  }

  private get column(): number {
    return this.caretColumn ?? -1
  }

  /** The table's lines, then the document's definitions, so the formatter keeps the escapes they make necessary. */
  private text(rows: readonly RawRow[]): string {
    const table = [...this.table.before, ...rows.map(rowText), ...this.table.after].join('\n') + '\n'
    return this.table.context === '' ? table : table + '\n' + this.table.context
  }

  action(edit: Edit): CodeAction | null {
    let formatted: string
    try { formatted = format(this.text(edit.rows), { alignTables: true }) } catch { return null }
    const actual = shapeOf(formatted)
    if (!actual || !matches(actual, edit.expected(this.shape!))) return null
    const lines = formatted.split('\n')
    if (lines[actual.lines] !== '') return null
    const formattedTable = lines.slice(0, actual.lines)
    const table = edit.rows.some(row => row.comment !== '') ? withComments(formattedTable, edit.rows) : formattedTable
    if (!table) return null
    // The comments put back must leave the table the edit meant.
    if (table !== formattedTable) {
      const restored = this.table.context === '' ? table.join('\n') + '\n' : table.join('\n') + '\n\n' + this.table.context
      const check = shapeOf(restored)
      if (!check || check.lines !== table.length || !matches(check, edit.expected(this.shape!))) return null
    }
    const newText = table.join(this.table.eol)
    const range = Range.create(this.table.startLine, 0, this.table.endLine, this.table.endCharacter)
    return { title: edit.title, kind: CodeActionKind.RefactorRewrite, edit: { changes: { [this.uri]: [TextEdit.replace(range, newText)] } } }
  }

  private rowInsertions(): Edit[] {
    const { rows, headCount } = this.table
    const width = rows[0]!.cells.length
    const insert = (at: number, title: string): Edit => {
      const header = at < headCount || at === rows.length && headCount === rows.length
      const added: RawRow = { cells: Array.from({ length: width }, () => emptyCell(header)), tail: '', comment: '' }
      return {
        title,
        rows: [...rows.slice(0, at), added, ...rows.slice(at)],
        head: headCount + (header ? 1 : 0),
        expected: shape => {
          const expected = asExpected(shape)
          expected.rows.splice(at, 0, { group: header ? 'table_head' : 'table_body', cells: Array(width).fill(null) })
          return expected
        },
      }
    }
    return [insert(this.row, 'Insert table row above'), insert(this.row + 1, 'Insert table row below')]
  }

  private columnInsertions(): Edit[] {
    const { rows, headCount } = this.table
    const insert = (at: number, title: string): Edit => ({
      title,
      rows: rows.map((row, index) => ({ ...row, cells: [...row.cells.slice(0, at), emptyCell(index < headCount), ...row.cells.slice(at)] })),
      head: headCount,
      expected: shape => ({
        aligns: [...shape.aligns.slice(0, at), null, ...shape.aligns.slice(at)],
        rows: shape.rows.map(row => ({ group: row.group, cells: [...row.cells.slice(0, at), null, ...row.cells.slice(at)] })),
      }),
    })
    return [insert(this.column, 'Insert table column left'), insert(this.column + 1, 'Insert table column right')]
  }

  private rowDeletion(): Edit[] {
    const { rows, headCount } = this.table
    return rows.length < 2 ? [] : [{
      title: 'Delete table row',
      rows: rows.filter((_, index) => index !== this.row),
      head: headCount - (this.row < headCount ? 1 : 0),
      // Deleting a head row may remove the mark that aligned a column (C2-B-213).
      expected: shape => ({ aligns: this.row < headCount ? null : shape.aligns, rows: asExpected(shape).rows.filter((_, index) => index !== this.row) }),
    }]
  }

  private columnDeletion(): Edit[] {
    const { rows, headCount } = this.table
    return rows[0]!.cells.length < 2 ? [] : [{
      title: 'Delete table column',
      rows: rows.map(row => ({ ...row, cells: row.cells.filter((_, index) => index !== this.column) })),
      head: headCount,
      expected: shape => ({
        aligns: shape.aligns.filter((_, index) => index !== this.column),
        rows: shape.rows.map(row => ({ group: row.group, cells: row.cells.filter((_, index) => index !== this.column) })),
      }),
    }]
  }

  /** A move stays inside the head or the body, so it never changes which rows form the head. */
  private rowMoves(): Edit[] {
    const { rows, headCount } = this.table
    const inHead = (index: number) => index < headCount
    const move = (to: number, title: string): Edit[] =>
      to < 0 || to >= rows.length || inHead(to) !== inHead(this.row) ? [] : [{
        title,
        rows: swap(rows, this.row, to),
        head: headCount,
        // Reordering head rows changes which mark is the last one (C2-B-213).
        expected: shape => ({ aligns: inHead(to) ? null : shape.aligns, rows: swap(asExpected(shape).rows, this.row, to) }),
      }]
    return [...move(this.row - 1, 'Move table row up'), ...move(this.row + 1, 'Move table row down')]
  }

  private columnMoves(): Edit[] {
    const { rows, headCount } = this.table
    const width = rows[0]!.cells.length
    const move = (to: number, title: string): Edit[] => to < 0 || to >= width ? [] : [{
      title,
      rows: rows.map(row => ({ ...row, cells: swap(row.cells, this.column, to) })),
      head: headCount,
      expected: shape => ({
        aligns: swap(shape.aligns, this.column, to),
        rows: shape.rows.map(row => ({ group: row.group, cells: swap(row.cells, this.column, to) })),
      }),
    }]
    return [...move(this.column - 1, 'Move table column left'), ...move(this.column + 1, 'Move table column right')]
  }

  /** The last head row's mark sets the column's alignment (C2-B-213); a table without a head gets no action. */
  private alignments(): Edit[] {
    const { rows, headCount } = this.table
    if (headCount === 0) return []
    const last = headCount - 1
    const current = this.shape!.aligns[this.column]
    const edits: Edit[] = []
    const raw = rows[last]!.cells[this.column]!
    const parsed = JSON.parse(this.shape!.rows[last]!.cells[this.column]!) as Record<string, unknown>
    // `|={1} a |` holds the text `{1} a`: a brace block the engine did not read as a prefix gets no mark.
    if (raw.startsWith('={') && !['attrs', 'lang', 'align', 'valign'].some(field => field in parsed)) return []
    for (const align of ['left', 'center', 'right'] as const) {
      const cell = withHorizontalMark(raw, MARK_KEY[align])
      if (align === current || cell === null) continue
      const changed = rows.map((row, index) => index !== last ? row : { ...row, cells: row.cells.map((raw, column) => column === this.column ? cell : raw) })
      edits.push({
        title: `Align table column ${align}`,
        rows: changed,
        head: headCount,
        expected: shape => {
          const expected = asExpected(shape)
          const original = withoutAlign(shape.rows[last]!.cells[this.column]!)
          // Only the mark may change: the cell keeps its text, attributes and vertical mark.
          expected.rows[last]!.cells[this.column] = actual => withoutAlign(actual) === original && (JSON.parse(actual) as { align?: unknown }).align === align
          expected.aligns = shape.aligns.map((value, column) => column === this.column ? align : value)
          return expected
        },
      })
    }
    return edits
  }

  /** Sorting reorders the body rows only; the head stays on top. */
  private sorts(): Edit[] {
    const { rows, headCount } = this.table
    if (this.row < headCount || rows.length - headCount < 2) return []
    const texts = cellTexts(this.table.node, rows.length, rows[0]!.cells.length)
    if (!texts) return []
    const keys = texts.map(cells => cells[this.column]!)
    if (keys.slice(headCount).some(key => key === null)) return []
    const edits: Edit[] = []
    for (const [direction, label] of [[1, 'ascending'], [-1, 'descending']] as const) {
      const indexes = rows.map((_, index) => index)
      const order = [...indexes.slice(0, headCount), ...indexes.slice(headCount).sort((a, b) => direction * compareKeys(keys[a]!, keys[b]!) || a - b)]
      if (order.every((value, index) => value === index)) continue
      edits.push({
        title: `Sort table rows by column (${label})`,
        rows: order.map(index => rows[index]!),
        head: headCount,
        expected: shape => {
          const expected = asExpected(shape)
          return { aligns: shape.aligns, rows: order.map(index => expected.rows[index]!) }
        },
      })
    }
    return edits
  }
}

interface TableEditData { carveTableEdit: { uri: string; line: number; character: number; title: string; fingerprint: string } }

function isTableEditData(data: unknown): data is TableEditData {
  const edit = (data as Partial<TableEditData> | null)?.carveTableEdit
  return typeof edit?.uri === 'string' && typeof edit.line === 'number' && typeof edit.character === 'number'
    && typeof edit.title === 'string' && typeof edit.fingerprint === 'string'
}

function editorAt(uri: string, source: string, position: { line: number; character: number }, eager = false): TableEditor | null {
  const table = tableAt(source, position.line)
  if (!table || eager && !fitsEager(table)) return null
  const row = position.line - table.firstRow
  if (row < 0 || row >= table.rows.length) return null
  return new TableEditor(uri, table, row, columnAt(table.rows[row]!, position.character))
}

/**
 * Table editing actions for the pipe table under `position`, or none where the
 * table cannot be edited safely. Each edit formats the table, so with `lazy`
 * the actions carry only `data` and `resolveTableEditingAction` adds the edit.
 */
export function tableEditingCodeActions(uri: string, source: string, position: { line: number; character: number }, lazy = false): CodeAction[] {
  try {
    const editor = editorAt(uri, source, position, !lazy)
    if (!editor) return []
    const edits = editor.edits()
    if (!lazy) return edits.map(edit => editor.action(edit)).filter(action => action !== null)
    const { fingerprint } = editor.table
    return edits.map(edit => ({
      title: edit.title,
      kind: CodeActionKind.RefactorRewrite,
      data: { carveTableEdit: { uri, line: position.line, character: position.character, title: edit.title, fingerprint } } satisfies TableEditData,
    }))
  } catch {
    return []
  }
}

/**
 * The lazy action with its edit, computed against `source`; null for an action
 * this module did not create. A table that changed since the action was
 * offered gets no edit, so a stale action never edits another row.
 */
export function resolveTableEditingAction(action: CodeAction, source: (uri: string) => string | null): CodeAction | null {
  if (!isTableEditData(action.data)) return null
  const { uri, line, character, title, fingerprint } = action.data.carveTableEdit
  try {
    const text = source(uri)
    const editor = text === null ? null : editorAt(uri, text, { line, character })
    if (!editor || editor.table.fingerprint !== fingerprint) return action
    const edit = editor.edits().find(candidate => candidate.title === title)
    const resolved = edit ? editor.action(edit) : null
    return resolved ? { ...action, edit: resolved.edit } : action
  } catch {
    return action
  }
}
