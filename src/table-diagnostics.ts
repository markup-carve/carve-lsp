import { DiagnosticSeverity, type Diagnostic } from 'vscode-languageserver-types'
import { walkNodes, type AstNode } from './ast-walk.js'
import { ownStartLine, tableRows } from './tree.js'
import { resolvedDocument } from './parse-cache.js'
import { parse, type Document } from './engine.js'
import { attributeTokens, openerAttributesStart, openerRunAccepted } from './attribute-tokens.js'
import { astColumnToCharacter } from './position.js'

/**
 * The draft #1344 table check the engine lint does not run: a positional
 * attribute with more entries than the table has columns. Padding, short
 * arity, width totals and overlap come from the engine. Tables are read from
 * the AST, so fenced, commented and quoted text is handled as the parser reads it.
 */
export function tableDiagnostics(source: string, parsed?: Document): Diagnostic[] {
  let document: unknown
  try {
    document = parsed ?? resolvedDocument(source)
  } catch {
    return []
  }
  const collector = new TableDiagnosticCollector(source)
  walkNodes((document as Document).children, (node, ancestors) => collector.visit(node, ancestors))
  return collector.diagnostics
}

/** Collect table checks during the analysis tree walk. */
export class TableDiagnosticCollector {
  readonly diagnostics: Diagnostic[] = []
  private readonly lines: string[]

  constructor(source: string) {
    this.lines = source.replace(/\r\n?/g, '\n').split('\n')
  }

  visit(node: AstNode, ancestors: readonly AstNode[]): void {
    if (node.type !== 'table' || !node.pos?.startLine || ancestors.some((parent) => parent.type === 'table')) return
    const rows = tableRows(node)
    const columns = Math.max(0, ...rows.map((row) => row.cells?.length ?? 0))
    // A 0.2 table span starts at the attribute lines it took (C2-A-148), so those lines are its own.
    // A later line overrides an earlier one, and a fence opener's own block overrides them all.
    const effective = new Map<string, PositionalAttribute & { line: number }>()
    const ownLine = ownStartLine(node.pos, this.lines)
    for (let attrLine = node.pos.startLine - 1; attrLine < ownLine; attrLine += 1) {
      const text = this.lines[attrLine] ?? ''
      if (/^\s*(?:>\s*)*%%/.test(text)) continue
      // On the span's first line, attributes left of the table belong to a container marker.
      const from = attrLine === node.pos.startLine - 1 ? astColumnToCharacter(text, node.pos.startColumn ?? 1) : 0
      for (const attr of positionalAttributes(text, from)) merge(effective, { ...attr, line: attrLine })
    }
    const column = astColumnToCharacter(this.lines[ownLine] ?? '', node.pos.startColumn ?? 1)
    for (const attr of openerAttributes(this.lines[ownLine] ?? '', column)) merge(effective, { ...attr, line: ownLine })
    for (const attr of effective.values()) {
      // The table reads only the lowercase keys; another spelling is an ordinary attribute. A list
      // the table ignores as invalid has no entries to count (lint catalog, table-attribute-invalid).
      if (POSITIONAL.has(attr.name) && attr.values.length > columns && positionalListValid(attr)) {
        this.diagnostics.push(diagnostic('table-column-arity', DiagnosticSeverity.Error, attr.line,
          attr.start, attr.end, `${attr.name} has ${attr.values.length} entries for a ${columns}-column table.`))
      }
    }
  }
}

interface PositionalAttribute { name: string; values: string[]; start: number; end: number }

const POSITIONAL = new Set(['aligns', 'valigns', 'widths'])

// Keys merge case-insensitively: the last value wins, the first spelling stays.
function merge(effective: Map<string, PositionalAttribute & { line: number }>, attr: PositionalAttribute & { line: number }): void {
  const key = attr.name.toLowerCase()
  effective.set(key, { ...attr, name: effective.get(key)?.name ?? attr.name })
}

const COLUMN_FIELD: Record<string, 'align' | 'valign' | 'width'> = { aligns: 'align', valigns: 'valign', widths: 'width' }

// Whether the table takes the list: the parser sets a column field from it on a table as wide as the list.
function positionalListValid(attr: PositionalAttribute): boolean {
  const value = attr.values.join(',').replace(/["\\]/g, '\\$&')
  const [table] = parse(`{${attr.name}="${value}"}\n|${' x |'.repeat(attr.values.length)}\n`).children as AstNode[]
  const field = COLUMN_FIELD[attr.name]!
  return ((table?.columns ?? []) as Array<Record<string, unknown>>).some((column) => column[field] !== undefined)
}

function positionalAttributes(line: string, from = 0): PositionalAttribute[] {
  return attributeTokens(line, from)
    // A bare or empty key has no entries (C2-I-029), but it overrides and keeps its spelling like any key.
    .filter((token) => (token.kind === 'pair' || token.kind === 'word') && POSITIONAL.has(token.key.toLowerCase()))
    .map((token) => ({ name: token.key, values: token.kind === 'word' || token.value === '' ? [] : token.value.split(','), start: token.start, end: token.end }))
}

// The trailing attribute blocks of a code fence opener (a CSV or TSV table).
function openerAttributes(line: string, column: number): PositionalAttribute[] {
  const from = openerAttributesStart(line, column)
  // Attributes the parser rejects (a word before them, an invalid block) neither count nor override.
  return from === -1 || !openerRunAccepted(line, column) ? [] : positionalAttributes(line, from)
}

function diagnostic(
  code: string, severity: DiagnosticSeverity, line: number, start: number, end: number, message: string,
): Diagnostic {
  return { code, severity, source: 'carve', message, range: {
    start: { line, character: start },
    end: { line, character: end },
  } }
}
