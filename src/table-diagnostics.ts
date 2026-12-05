import { DiagnosticSeverity, type Diagnostic } from 'vscode-languageserver-types'
import { walkNodes, type AstNode } from './ast-walk.js'
import { ownStartLine, tableRows } from './tree.js'
import { resolvedDocument } from './parse-cache.js'
import type { Document } from './engine.js'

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
    for (let attrLine = node.pos.startLine - 1; attrLine < ownStartLine(node.pos, this.lines); attrLine += 1) {
      for (const attr of positionalAttributes(this.lines[attrLine] ?? '')) {
        if (attr.values.length > columns) {
          this.diagnostics.push(diagnostic('table-column-arity', DiagnosticSeverity.Error, attrLine,
            attr.start, attr.end, `${attr.name} has ${attr.values.length} entries for a ${columns}-column table.`))
        }
      }
    }
  }
}

function positionalAttributes(line: string): Array<{ name: string; values: string[]; start: number; end: number }> {
  const attrs: Array<{ name: string; values: string[]; start: number; end: number }> = []
  for (const match of line.matchAll(/\b(aligns|valigns|widths)=(?:"([^"]*)"|'([^']*)'|([^\s}]+))/g)) {
    const raw = match[2] ?? match[3] ?? match[4] ?? ''
    attrs.push({ name: match[1]!, values: raw.split(','), start: match.index!, end: match.index! + match[0].length })
  }
  return attrs
}

function diagnostic(
  code: string, severity: DiagnosticSeverity, line: number, start: number, end: number, message: string,
): Diagnostic {
  return { code, severity, source: 'carve', message, range: {
    start: { line, character: start },
    end: { line, character: end },
  } }
}
