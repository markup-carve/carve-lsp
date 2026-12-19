/**
 * Table editing code actions (insert, delete, move, align, sort) on the pipe
 * table under the caret. Each action edits the raw cells, then lets the
 * engine's `format` with `alignTables` (what `carve fmt --align-tables` runs)
 * re-align the table. A table this module cannot edit safely gets no action.
 */
import { format, parse } from './engine.js'
import { CodeAction, CodeActionKind, Range, TextEdit } from 'vscode-languageserver-types'
import { walkNodes, type AstNode } from './ast-walk.js'
import { resolvedDocument } from './parse-cache.js'
import { splitRow } from './table-alignment.js'
import { ownStartLine, tableRows } from './tree.js'

type Alignment = 'left' | 'center' | 'right'

interface RawRow { cells: string[]; tail: string }

interface PipeTable {
  /** 0-based lines: the table's span, attribute line included, and its own rows. */
  startLine: number
  endLine: number
  firstRow: number
  rows: RawRow[]
  headCount: number
  before: string[]
  after: string[]
  eol: string
  endCharacter: number
}

interface Shape { cells: (string | null)[][]; aligns: (string | null)[] }

const POSITIONAL_KEYS = /(?:^|[\s{])(?:header-rows|footer-rows|aligns|valigns|widths)\s*=/
const ATTRIBUTE_LINE = /^\{.*\}[ \t]*$/
const SEPARATOR_CELL = /^\s*:?-+:?\s*$/
const MARK_KEY: Record<Alignment, string> = { left: '<', center: '~', right: '>' }
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** `|=` is the header mark where a space, a tab, `{`, an alignment mark or the cell end follows it (C2-B-171). */
function isHeaderCell(raw: string): boolean {
  return raw[0] === '=' && (raw.length === 1 || /[ \t{<>?~]/.test(raw[1]!))
}

/** A cell that holds only `<` or `^` after its prefix is a span mark (C2-B-172); spans make moves unsafe. */
function isSpanMark(raw: string): boolean {
  const content = (isHeaderCell(raw) ? raw.slice(1) : raw).replace(/^(?:\{[^{}]*\})+/, '').trim()
  return content === '<' || content === '^'
}

function readRows(texts: readonly string[]): RawRow[] | null {
  const rows: RawRow[] = []
  for (const text of texts) {
    const row = splitRow(text)
    if (!row || row.marker !== '|') return null
    rows.push({ cells: row.cells, tail: row.attrs })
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
  let table: AstNode | null = null
  walkNodes(resolvedDocument(source), node => {
    if (table || node.type !== 'table') return
    const pos = node.pos
    if (pos?.startLine !== undefined && pos.endLine !== undefined && pos.startLine - 1 <= line && line <= pos.endLine - 1) table = node
    return false
  })
  return table ? readTable(source, table) : null
}

function readTable(source: string, node: AstNode): PipeTable | null {
  const pos = node.pos!
  if (pos.startColumn !== 1) return null
  const { texts, eols } = lineTexts(source)
  const startLine = pos.startLine! - 1, endLine = pos.endLine! - 1
  const firstRow = ownStartLine(pos, texts)
  const before = texts.slice(startLine, firstRow)
  if (before.some(text => !ATTRIBUTE_LINE.test(text) || POSITIONAL_KEYS.test(text))) return null
  const split = rowsAndCaption(texts.slice(firstRow, endLine + 1))
  if (!split || split.after.length > 0 && !node.caption) return null
  const rows = readRows(split.rows)
  if (!rows || !isSafe(rows)) return null
  const headCount = countHead(rows)
  return {
    startLine, endLine, firstRow, rows, headCount, before, after: split.after,
    eol: eols[startLine] || '\n', endCharacter: texts[endLine]!.length,
  }
}

/** The head is the leading rows whose cells are all header cells (C2-B-178). */
function countHead(rows: readonly RawRow[]): number {
  const index = rows.findIndex(row => !row.cells.every(isHeaderCell))
  return index === -1 ? rows.length : index
}

/** The column whose cell holds `character`; the pipe before a cell belongs to it. */
function columnAt(row: RawRow, character: number): number {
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

function rowText(row: RawRow): string {
  return '|' + row.cells.join('|') + '|' + row.tail
}

/** The tree's view of each cell, positions dropped, and of each column's resolved alignment. */
function shapeOf(source: string): Shape | null {
  const blocks = (parse(source).children ?? []) as unknown as AstNode[]
  const tables = blocks.filter(block => block.type === 'table')
  if (blocks.length !== 1 || tables.length !== 1) return null
  const table = tables[0]!
  const cells = tableRows(table).map(row => row.cells.map(cell => JSON.stringify(cell, (key, value) => key === 'pos' ? undefined : value)))
  const aligns = ((table.columns ?? []) as { resolvedAlign?: string }[]).map(column => column.resolvedAlign ?? null)
  return { cells, aligns }
}

function sameShape(actual: Shape, expected: Shape): boolean {
  const same = (a: readonly (string | null)[], b: readonly (string | null)[]) =>
    a.length === b.length && a.every((value, index) => b[index] === null || value === b[index])
  return same(actual.aligns, expected.aligns)
    && actual.cells.length === expected.cells.length
    && actual.cells.every((row, index) => same(row, expected.cells[index]!))
}

interface Edit { title: string; rows: RawRow[]; expected: (shape: Shape) => Shape }

class TableEditor {
  private readonly shape: Shape | null
  private readonly bare: string

  constructor(readonly uri: string, readonly table: PipeTable, readonly row: number, readonly column: number) {
    this.bare = this.text(table.rows)
    this.shape = shapeOf(this.bare)
  }

  edits(): Edit[] {
    if (!this.shape) return []
    return [
      ...this.rowInsertions(), ...this.columnInsertions(), ...this.deletions(),
      ...this.rowMoves(), ...this.columnMoves(), ...this.alignments(), ...this.sorts(),
    ]
  }

  private text(rows: readonly RawRow[]): string {
    return [...this.table.before, ...rows.map(rowText), ...this.table.after].join('\n') + '\n'
  }

  action(edit: Edit): CodeAction | null {
    let formatted: string
    try { formatted = format(this.text(edit.rows), { alignTables: true }) } catch { return null }
    const actual = shapeOf(formatted)
    if (!actual || !sameShape(actual, edit.expected(this.shape!))) return null
    const newText = formatted.replace(/\n$/, '').split('\n').join(this.table.eol)
    const range = Range.create(this.table.startLine, 0, this.table.endLine, this.table.endCharacter)
    return { title: edit.title, kind: CodeActionKind.RefactorRewrite, edit: { changes: { [this.uri]: [TextEdit.replace(range, newText)] } } }
  }

  private rowInsertions(): Edit[] {
    const insert = (at: number, title: string): Edit => {
      const { rows, headCount } = this.table
      const header = at < headCount || at === rows.length && headCount === rows.length
      const width = rows[0]!.cells.length
      const added: RawRow = { cells: Array.from({ length: width }, () => emptyCell(header)), tail: '' }
      return {
        title,
        rows: [...rows.slice(0, at), added, ...rows.slice(at)],
        expected: shape => ({ ...shape, cells: [...shape.cells.slice(0, at), Array(width).fill(null), ...shape.cells.slice(at)] }),
      }
    }
    return [insert(this.row, 'Insert table row above'), insert(this.row + 1, 'Insert table row below')]
  }

  private columnInsertions(): Edit[] {
    const insert = (at: number, title: string): Edit => ({
      title,
      rows: this.table.rows.map((row, index) => ({ ...row, cells: [...row.cells.slice(0, at), emptyCell(index < this.table.headCount), ...row.cells.slice(at)] })),
      expected: shape => ({
        aligns: [...shape.aligns.slice(0, at), null, ...shape.aligns.slice(at)],
        cells: shape.cells.map(cells => [...cells.slice(0, at), null, ...cells.slice(at)]),
      }),
    })
    return [insert(this.column, 'Insert table column left'), insert(this.column + 1, 'Insert table column right')]
  }

  private deletions(): Edit[] {
    const { rows } = this.table
    const edits: Edit[] = []
    if (rows.length > 1) edits.push({
      title: 'Delete table row',
      rows: rows.filter((_, index) => index !== this.row),
      expected: shape => ({ ...shape, cells: shape.cells.filter((_, index) => index !== this.row) }),
    })
    if (rows[0]!.cells.length > 1) edits.push({
      title: 'Delete table column',
      rows: rows.map(row => ({ ...row, cells: row.cells.filter((_, index) => index !== this.column) })),
      expected: shape => ({
        aligns: shape.aligns.filter((_, index) => index !== this.column),
        cells: shape.cells.map(cells => cells.filter((_, index) => index !== this.column)),
      }),
    })
    return edits
  }

  /** A move stays inside the head or the body, so it never changes which rows form the head. */
  private rowMoves(): Edit[] {
    const { rows, headCount } = this.table
    const inHead = (index: number) => index < headCount
    const move = (to: number, title: string): Edit[] =>
      to < 0 || to >= rows.length || inHead(to) !== inHead(this.row) ? [] : [{
        title,
        rows: swap(rows, this.row, to),
        expected: shape => ({ ...shape, cells: swap(shape.cells, this.row, to) }),
      }]
    return [...move(this.row - 1, 'Move table row up'), ...move(this.row + 1, 'Move table row down')]
  }

  private columnMoves(): Edit[] {
    const width = this.table.rows[0]!.cells.length
    const move = (to: number, title: string): Edit[] => to < 0 || to >= width ? [] : [{
      title,
      rows: this.table.rows.map(row => ({ ...row, cells: swap(row.cells, this.column, to) })),
      expected: shape => ({ aligns: swap(shape.aligns, this.column, to), cells: shape.cells.map(cells => swap(cells, this.column, to)) }),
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
    for (const align of ['left', 'center', 'right'] as const) {
      const cell = withHorizontalMark(rows[last]!.cells[this.column]!, MARK_KEY[align])
      if (align === current || cell === null) continue
      const changed = rows.map((row, index) => index !== last ? row : { ...row, cells: row.cells.map((raw, column) => column === this.column ? cell : raw) })
      edits.push({
        title: `Align table column ${align}`,
        rows: changed,
        expected: shape => ({
          aligns: shape.aligns.map((value, column) => column === this.column ? align : value),
          cells: shape.cells.map((cells, index) => index !== last ? cells : cells.map((value, column) => column === this.column ? null : value)),
        }),
      })
    }
    return edits
  }

  /** Sorting reorders the body rows only; the head stays on top. */
  private sorts(): Edit[] {
    const { rows, headCount } = this.table
    if (this.row < headCount || rows.length - headCount < 2) return []
    const keys = this.shape!.cells.map(cells => plainText(cells[this.column] ?? null))
    const sorted = (direction: 1 | -1): number[] => {
      const body = rows.map((_, index) => index).slice(headCount)
      body.sort((a, b) => direction * collator.compare(keys[a]!, keys[b]!) || a - b)
      return [...rows.map((_, index) => index).slice(0, headCount), ...body]
    }
    const edits: Edit[] = []
    for (const [direction, label] of [[1, 'ascending'], [-1, 'descending']] as const) {
      const order = sorted(direction)
      if (order.every((value, index) => value === index)) continue
      edits.push({
        title: `Sort table rows by column (${label})`,
        rows: order.map(index => rows[index]!),
        expected: shape => ({ ...shape, cells: order.map(index => shape.cells[index]!) }),
      })
    }
    return edits
  }
}

function swap<T>(items: readonly T[], from: number, to: number): T[] {
  const result = [...items]
  result[from] = items[to]!
  result[to] = items[from]!
  return result
}

/** The text a cell shows, read from its serialized tree. */
function plainText(serialized: string | null): string {
  if (serialized === null) return ''
  const parts: string[] = []
  walkNodes(JSON.parse(serialized), node => {
    if (typeof node.value === 'string') parts.push(node.value)
  })
  return parts.join('')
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
  if (close === -1 || /["']/.test(rest.slice(0, close))) return null
  const block = rest.slice(1, close), after = rest.slice(close)
  if (/^[<>~]/.test(block)) return `={${mark}${block.slice(1)}${after}`
  if (/^\?[\^~v]/.test(block)) return `={${mark}${block.slice(1)}${after}`
  if (/^[?^]/.test(block)) return null
  return `={${mark}${block === '' ? '' : ' ' + block}${after}`
}

interface TableEditData { carveTableEdit: { uri: string; line: number; character: number; title: string } }

function isTableEditData(data: unknown): data is TableEditData {
  const edit = (data as Partial<TableEditData> | null)?.carveTableEdit
  return typeof edit?.uri === 'string' && typeof edit.line === 'number' && typeof edit.character === 'number' && typeof edit.title === 'string'
}

function editorAt(uri: string, source: string, position: { line: number; character: number }): TableEditor | null {
  const table = tableAt(source, position.line)
  if (!table) return null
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
    const editor = editorAt(uri, source, position)
    if (!editor) return []
    const edits = editor.edits()
    if (!lazy) return edits.map(edit => editor.action(edit)).filter(action => action !== null)
    return edits.map(edit => ({
      title: edit.title,
      kind: CodeActionKind.RefactorRewrite,
      data: { carveTableEdit: { uri, line: position.line, character: position.character, title: edit.title } } satisfies TableEditData,
    }))
  } catch {
    return []
  }
}

/** The lazy action with its edit, computed against `source`; null for an action this module did not create. */
export function resolveTableEditingAction(action: CodeAction, source: (uri: string) => string | null): CodeAction | null {
  if (!isTableEditData(action.data)) return null
  const { uri, line, character, title } = action.data.carveTableEdit
  try {
    const text = source(uri)
    const editor = text === null ? null : editorAt(uri, text, { line, character })
    const edit = editor?.edits().find(candidate => candidate.title === title)
    const resolved = edit ? editor!.action(edit) : null
    return resolved ? { ...action, edit: resolved.edit } : action
  } catch {
    return action
  }
}
