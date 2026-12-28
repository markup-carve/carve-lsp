import { format, render } from './engine.js'
import { CodeAction, CodeActionKind, Range, TextEdit } from 'vscode-languageserver-types'
import { walkNodes } from './ast-walk.js'
import { tableDisplayWidth } from './table-display-width.js'
import { resolvedDocument } from './parse-cache.js'

interface Row { marker: string, cells: string[], attrs: string }

const ATTRIBUTES = /\{(?![%{}])(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^}"'|])*\}/.source
const COMMENT = /[ \t]*(?:(?<=[ \t])%%[^|]*)?$/.source
const ROW_TAIL = new RegExp(`^ ?(?:${ATTRIBUTES})*${COMMENT}`)
/** The first pipe with only attribute blocks and a comment behind it. A pipe in a quoted value ends no cell there. */
const CLOSING_PIPE = new RegExp(`(?<=.)\\| ?(?:${ATTRIBUTES})+${COMMENT}`)

export function splitRow(line: string): Row | null {
  const row = splitCells(line)
  // As in the engine, the last pipe closes the row if it can.
  if (row?.marker !== '|' || !/["']/.test(row.attrs) || ROW_TAIL.test(row.attrs)) return row
  const end = line.search(CLOSING_PIPE) + 1
  const closed = end > 0 ? splitCells(line.slice(0, end)) : null
  return closed ? { ...closed, attrs: closed.attrs + line.slice(end) } : row
}

function splitCells(line: string): Row | null {
  const marker = line[0]
  if (marker !== '|' && marker !== '+') return null
  const cells: string[] = []
  let start = 1
  let codeRun = 0
  let lastRuns: Map<number, number> | undefined
  for (let index = 1; index < line.length; index++) {
    if (line[index] === '`') {
      if (codeRun === 0) {
        let slashes = 0
        for (let previous = index - 1; previous >= start && line[previous] === '\\'; previous--) slashes++
        if (slashes % 2 !== 0) continue
      }
      let end = index + 1
      while (line[end] === '`') end++
      const length = end - index
      if (codeRun === 0 && ((lastRuns ??= lastRunStarts(line)).get(length) ?? -1) >= end) codeRun = length
      else if (codeRun === length) codeRun = 0
      index = end - 1
      continue
    }
    if (line[index] !== '|') continue
    if (codeRun !== 0) continue
    let slashes = 0
    for (let previous = index - 1; previous >= start && line[previous] === '\\'; previous--) slashes++
    if (slashes % 2 !== 0) continue
    cells.push(line.slice(start, index))
    start = index + 1
  }
  if (cells.length === 0) return null
  return { marker, cells, attrs: line.slice(start) }
}

/** The comment behind each row, with the space before it. A quoted attribute value may hold a pipe or `%%`, so a table with one gets none. */
function rowComments(rows: string[]): string[] {
  const quoted = rows.some(row => /\{[^}]*["']/.test(row))
  return rows.map(row => quoted ? '' :
    /^(?:[ \t]*(?:\{[^{}]*\})+(?=[ \t]))?([ \t]*%%(?!%).*)$/.exec(splitRow(row.trimStart())?.attrs ?? '')?.[1] ?? '')
}

/** The start of the last backtick run of each length, so a closing run is found without rescanning the line. */
function lastRunStarts(line: string): Map<number, number> {
  const starts = new Map<number, number>()
  for (let index = 0; index < line.length; index++) {
    if (line[index] !== '`') continue
    let end = index + 1
    while (line[end] === '`') end++
    starts.set(end - index, index)
    index = end - 1
  }
  return starts
}

export function alignCanonicalTable(source: string): string {
  const lines = source.replace(/\n$/, '').split('\n')
  const rows = lines.map(splitRow)
  const widths: number[] = []
  for (const row of rows) row?.cells.forEach((cell, index) => {
    widths[index] = Math.max(widths[index] ?? 0, tableDisplayWidth(cell))
  })
  const aligned = lines.map((line, index) => {
    const row = rows[index]
    return row ? row.marker + row.cells.map((cell, column) =>
      cell + ' '.repeat(widths[column]! - tableDisplayWidth(cell))).join('|') + '|' + row.attrs : line
  }).join('\n') + '\n'
  return render(source) === render(aligned) ? aligned : source
}

export interface TableAlignmentEdit {
  startLine: number
  endLine: number
  startOffset: number
  endOffset: number
  textEdit: TextEdit
}

export function tableAlignmentEdits(source: string, firstLine = 0, lastLine = Number.MAX_SAFE_INTEGER): TableAlignmentEdit[] {
  try {
    return findTableAlignmentEdits(source, firstLine, lastLine)
  } catch {
    return []
  }
}

function findTableAlignmentEdits(source: string, firstLine: number, lastLine: number): TableAlignmentEdit[] {
  const parts = source.split(/(\r\n|\n|\r)/)
  const lines: { text: string, eol: string, start: number }[] = []
  let offset = 0
  for (let index = 0; index < parts.length; index += 2) {
    const text = parts[index] ?? ''
    const eol = parts[index + 1] ?? ''
    lines.push({ text, eol, start: offset })
    offset += text.length + eol.length
  }
  const edits: TableAlignmentEdit[] = []
  walkNodes(resolvedDocument(source), node => {
    if (node.type !== 'table' || node.pos?.startLine === undefined || node.pos.endLine === undefined || node.pos.startColumn === undefined) return
    const startLine = node.pos.startLine - 1
    const endLine = node.pos.endLine - 1
    if (endLine < firstLine || startLine > lastLine) return false
    const original = lines.slice(startLine, endLine + 1)
    const prefixLength = node.pos.startColumn - 1
    const prefixes = original.map(line => line.text.slice(0, prefixLength))
    if (original.length === 0 || original.some(line => line.text.length < prefixLength)) return false
    const rows = original.map(line => line.text.slice(prefixLength))
    const written = rows.join('\n') + '\n'
    // The writer moves a comment behind a row to its own line, so it stays out until the cells are padded.
    const comments = rowComments(rows)
    const bare = rows.map((row, index) => row.slice(0, row.length - comments[index]!.length)).join('\n') + '\n'
    // Alignment pads cells; it does not rewrite a GFM separator row into `|=` cells (CARVE-P11-066).
    const canonical = format(bare)
    const formatted = render(bare) === render(canonical) ? alignCanonicalTable(canonical) : bare
    const renderedLines = formatted.replace(/\n$/, '').split('\n')
    if (renderedLines.length !== original.length) return false
    // Only rows are padded. An attribute line keeps values the writer drops as unused.
    const padded = renderedLines.map((line, index) => splitRow(rows[index]!.trimStart()) ? line + comments[index] : rows[index]!)
    const keeps = render(padded.join('\n') + '\n') === render(written)
    // The writer moved a line, so its own result stands, unless that lost a comment.
    if (!keeps && comments.some(Boolean)) return false
    const replaced = (keeps ? padded : renderedLines).map((line, index) => prefixes[index] + line +
      (index < renderedLines.length - 1 ? (original[index]?.eol ?? original[0]!.eol) || '\n' : '')).join('')
    const startOffset = original[0]!.start
    const endOffset = original.at(-1)!.start + original.at(-1)!.text.length
    if (replaced === source.slice(startOffset, endOffset)) return false
    edits.push({
      startLine,
      endLine,
      startOffset,
      endOffset,
      textEdit: TextEdit.replace(Range.create(startLine, 0, endLine, lines[endLine]!.text.length), replaced),
    })
    return false
  })
  return edits.sort((a, b) => a.startLine - b.startLine)
}

export function alignTablesInDocument(source: string): string {
  const edits = tableAlignmentEdits(source)
  if (edits.length === 0) return source
  let result = source
  for (const edit of edits.reverse()) {
    result = result.slice(0, edit.startOffset) + edit.textEdit.newText + result.slice(edit.endOffset)
  }
  return result
}

export function alignTableCodeAction(uri: string, source: string, line: number): CodeAction | null {
  const edit = tableAlignmentEdits(source, line, line)[0]
  if (!edit) return null
  return {
    title: 'Align table',
    kind: CodeActionKind.RefactorRewrite,
    edit: { changes: { [uri]: [edit.textEdit] } },
  }
}
