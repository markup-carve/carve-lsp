import type { Diagnostic } from 'vscode-languageserver-types'
import { walkNodes, type AstNode } from './ast-walk.js'
import { ColonFenceCollector } from './colon-fences.js'
import type { Document, Heading, PreparedLint } from './engine.js'
import type { HeadingSite } from './folding.js'
import { TableDiagnosticCollector } from './table-diagnostics.js'

export interface AnalysisTreeFacts {
  tables: Diagnostic[]
  fences: ReturnType<ColonFenceCollector['finish']>
  outline: AstNode[]
  headings: HeadingSite[]
}

const OUTLINE_TYPES = new Set(['heading', 'figure_group', 'snippet_definition'])
const INLINE_HOSTS = new Set(['heading', 'paragraph'])

/** Visit the prepared tree once for the LSP's three structural consumers. */
export function collectAnalysisTree(source: string, document: Document, prepared: PreparedLint, tableChecks = true): AnalysisTreeFacts {
  // The table checks run parser probes, so they are skipped when their rule is off.
  const tables = tableChecks ? new TableDiagnosticCollector(source) : undefined
  const fences = new ColonFenceCollector(source, prepared)
  const outline: AstNode[] = []
  const headings: HeadingSite[] = []
  walkNodes(document.children, (node, ancestors) => {
    tables?.visit(node, ancestors)
    fences.visit(node, ancestors)
    if (isHeading(node) && node.pos?.startLine !== undefined &&
      !ancestors.some((parent) => INLINE_HOSTS.has(parent.type ?? ''))) {
      headings.push({ heading: node, ancestors: [...ancestors] })
    }
    if (OUTLINE_TYPES.has(node.type ?? '') &&
      !ancestors.some((parent) => INLINE_HOSTS.has(parent.type ?? '') || parent.type === 'snippet_definition')) {
      outline.push(node)
    }
  })
  outline.sort((a, b) => (a.pos?.startLine ?? 0) - (b.pos?.startLine ?? 0))
  return { tables: tables?.diagnostics ?? [], fences: fences.finish(), outline, headings }
}

function isHeading(node: AstNode): node is AstNode & Heading {
  return node.type === 'heading' && typeof node.level === 'number'
}
