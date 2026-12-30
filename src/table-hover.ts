import { attributeTokens, openerAttributesStart } from './attribute-tokens.js'
import type { AstNode } from './ast-walk.js'
import type { Position } from './engine.js'
import { astColumnToCharacter } from './position.js'
import { ownStartLine, tableRows, type FlatCell } from './tree.js'

export interface LineHelp { contents: string; start: number; end: number }

const ALIGNMENT = '**Table alignment**\n\n`{<}`, `{~}` and `{>}` align a cell left, center and right. A second mark sets the vertical axis: `^` top, `~` middle, `v` bottom, as in `{>^}`. `{?v}` sets the vertical axis alone. In the table head, the marks apply to the column.'
const SPAN = '**Table span**\n\nA cell that holds only `<` joins the cell to its left, and one that holds only `^` joins the cell above.'
const COLUMNS = '**Table columns**\n\nA list with one entry per column, separated by commas. An empty or malformed entry makes the whole list invalid. Marks on a cell win over `aligns` and `valigns`.'
const GROUPS = '**Table groups**\n\n`header-rows` and `footer-rows` count the rows of the head and the foot. `body-rows` splits the rest into bodies, and `body-header-rows` and `body-header-cols` count the header rows and columns of each body.'

// The keys a table reads (C2-B-227), in lowercase only.
const KEY_HELP = new Map([
  ...['aligns', 'valigns', 'widths'].map((key) => [key, COLUMNS] as const),
  ...['header-rows', 'footer-rows', 'body-rows', 'body-header-rows', 'body-header-cols'].map((key) => [key, GROUPS] as const),
])

/** Help for the table attribute key, alignment mark or span mark at a position inside `table`. */
export function tableHelpAt(table: AstNode, lines: readonly string[], line: number, character: number): LineHelp | undefined {
  const pos = table.pos as Position
  const own = ownStartLine(pos, lines)
  const text = lines[line] ?? ''
  if (line > own) return cellHelp(table, text, line, character)
  // On the span's first line, attributes left of the table belong to a container marker.
  const from = line === pos.startLine - 1 ? astColumnToCharacter(text, pos.startColumn) : 0
  if (line < own) return /^\s*(?:>\s*)*%%/.test(text) ? undefined : keyHelp(text, from, character)
  const opener = openerAttributesStart(text, from)
  return opener === -1 ? cellHelp(table, text, line, character) : keyHelp(text, opener, character)
}

function keyHelp(text: string, from: number, character: number): LineHelp | undefined {
  for (const { kind, key, start } of attributeTokens(text, from)) {
    const contents = kind === 'pair' || kind === 'word' ? KEY_HELP.get(key) : undefined
    const end = start + key.length
    if (contents && character >= start && character < end) return { contents, start, end }
  }
  return undefined
}

function cellHelp(table: AstNode, text: string, line: number, character: number): LineHelp | undefined {
  for (const row of tableRows(table)) {
    const rowPos = row.pos as Position | undefined
    if (rowPos && (rowPos.startLine > line + 1 || rowPos.endLine < line + 1)) continue
    for (const cell of row.cells) {
      const pos = cell.pos as Position | undefined
      if (pos?.startLine !== line + 1) continue
      const start = astColumnToCharacter(text, pos.startColumn)
      const end = pos.endLine === pos.startLine ? astColumnToCharacter(text, pos.endColumn) : text.length
      if (character < start || character >= end) continue
      const help = markHelp(cell, text.slice(start, end))
      return help && character >= start + help.start && character < start + help.end
        ? { ...help, start: start + help.start, end: start + help.end } : undefined
    }
  }
  return undefined
}

/** The span mark of a cell that joins another, else its alignment marks; offsets count from the cell's start. */
function markHelp(cell: FlatCell, text: string): LineHelp | undefined {
  if (cell.span !== undefined) {
    const at = text.trimEnd().length - 1
    return { contents: SPAN, start: at, end: at + 1 }
  }
  if (cell.align === undefined && cell.valign === undefined) return undefined
  // The parser took the marks, so they open the first block of the prefix (C2-B-182).
  const marks = /^=?\{([<>~?][\^~v]?)/.exec(text)
  return marks ? { contents: ALIGNMENT, start: marks[0].length - marks[1]!.length - 1, end: marks[0].length + (text[marks[0].length] === '}' ? 1 : 0) } : undefined
}
