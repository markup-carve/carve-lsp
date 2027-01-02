import type { TextEdit } from 'vscode-languageserver-types'
import type { CrossrefModel } from './crossref-model.js'
import { crossrefScopeNodes } from './crossref-scope.js'
import { portableIncludePaths } from './include-paths.js'
import type { IncludeOptions } from './includes.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { normalizeLabel, referenceModel } from './reference-sites.js'
import { ResolverRecord, withResolver } from './resolver-record.js'
import { labelTargets } from './label-bindings.js'
import { utf8Length, type Position as SourcePosition } from './engine.js'

/** Apply disjoint source edits in one pass. Positions count UTF-16 code units. */
export function edited(source: string, edits?: TextEdit[]): string {
  if (!edits) return source
  const lines = [0]
  for (const match of source.matchAll(/\r\n?|\n/g)) lines.push(match.index + match[0].length)
  const changes = edits.map(({ range, newText }) => ({
    from: lines[range.start.line]! + range.start.character,
    to: lines[range.end.line]! + range.end.character,
    newText,
  })).sort((a, b) => a.from - b.from)
  const parts: string[] = []
  let offset = 0
  for (const change of changes) {
    parts.push(source.slice(offset, change.from), change.newText)
    offset = change.to
  }
  return parts.join('') + source.slice(offset)
}

/** The same anchor can change id and line. Its place in the rendered document must stay the same. */
function bindings(tree: CrossrefModel, uri: string, source: string, lines: ReadonlyMap<string, (line: number) => number>,
  canonical: (uri: string) => string): string[] {
  const wholeListings = new Set<AstNode>()
  const incidental = new Set<AstNode>()
  walkNodes(tree.targets, (node, ancestors) => {
    const parent = ancestors.at(-1)
    if (node.type === 'code_block' && parent?.type === 'include') {
      const options = parent.options as { code?: boolean, lines?: string, region?: string } | undefined
      if (options?.code && !options.lines && !options.region && !parent.section) wholeListings.add(node)
    }
    if ((node.type === 'text' || node.type === 'soft_break') &&
      ancestors.some(parent => parent.type === 'inline_extension' && parent.name === 'cite')) incidental.add(node)
  })
  const nodes = crossrefScopeNodes(tree.targets).filter(node => !incidental.has(node))
  const implicit = implicitReference(tree)
  const order = new Map<object, number>()
  nodes.forEach((node, at) => { if (node.pos) order.set(node.pos, at) })
  return nodes.map(node => {
    const file = node.pos && 'file' in node.pos ? node.pos.file : ''
    const at = node.pos && tree.locate(uri, node.pos as SourcePosition, source)
    const line = at?.range.start.line ?? -1
    const original = at && lines.size ? lines.get(canonical(at.uri))?.(line) ?? line : line
    const kind = `${file}\0${node.type}\0${original}`
    if (node.type === 'code_block' && file && !wholeListings.has(node) && typeof node.value === 'string') return kind + '\0' + node.value
    if (node.type !== 'xref' && node.type !== 'link' && node.type !== 'image') return kind
    const href = tree.resolvedTarget(node).href
    if (typeof href === 'string' && !href.startsWith('#')) return kind + '\0href\0' + href
    const id = typeof href === 'string' && href.startsWith('#') ? tree.hrefId(node, href)
      : node.type === 'xref' && node.namespace === 'heading' && typeof node.key === 'string' ? node.key : undefined
    const host = id && tree.target(id, node.type === 'xref', implicit(node))
    if (host) return `${kind}\0${order.get(host.pos)}`
    return typeof href === 'string' && href.startsWith('#') ? kind + '\0href\0' + href : kind
  })
}

/** Re-evaluate only affected merges, using the original reads so no file is reopened. */
export class AnchorReplay {
  constructor(private readonly file: string, private readonly source: string, private readonly options: IncludeOptions,
    private readonly reads: ResolverRecord, private readonly children: string[],
    private readonly canonical: (uri: string) => string) {}

  /** The merge before and after the changes: undefined where they touch none of its files, null where one is missing. */
  private trees(changes: ReadonlyMap<string, TextEdit[]>): { original: CrossrefModel, after: CrossrefModel, source: string } | null | undefined {
    if (!changes.has(this.file) && !this.children.some(uri => changes.has(this.canonical(uri)))) return undefined
    this.reads.rewind()
    const original = referenceModel(this.source, withResolver(this.options, this.reads.replay)).crossref
    if (!original?.merged) return null
    this.reads.rewind()
    const paths = this.options.paths ?? portableIncludePaths
    const replay = withResolver(this.options, (path, context) => {
      const result = this.reads.replay(path, context)
      if (!result.ok || !result.watch) return result
      const edits = changes.get(this.canonical(paths.toUri(result.watch)))
      if (!edits) return result
      const source = edited(result.source, edits)
      return { ...result, source, bytes: utf8Length(source) }
    })
    const source = edited(this.source, changes.get(this.file))
    const after = referenceModel(source, replay).crossref
    return after?.merged ? { original, after, source } : null
  }

  /**
   * Whether every label of the merge keeps its definition. Where no definition is edited, a label that reached
   * nothing may reach one afterwards.
   */
  preservesLabels(changes: ReadonlyMap<string, TextEdit[]>, defined: boolean): boolean {
    const trees = this.trees(changes)
    if (!trees) return trees === undefined
    const before = labelTargets(trees.original)
    const next = labelTargets(trees.after)
    // Only a file with edits can spell a use anew. Elsewhere another spelling is another use.
    const respelled = (node: AstNode): boolean => {
      const at = node.pos && trees.original.locate(this.file, node.pos as SourcePosition, this.source)
      return !!at && changes.has(this.canonical(at.uri))
    }
    return before.length === next.length && before.every(({ node, label, target }, at) => {
      const after = next[at]!
      return (target === after.target || !defined && target === null) && (label === after.label || respelled(node))
    })
  }

  preserves(changes: ReadonlyMap<string, TextEdit[]>): boolean {
    const trees = this.trees(changes)
    if (!trees) return trees === undefined
    const { original, after, source } = trees
    if (introducesDuplicate(original, after)) return false
    const inserted = new Map<string, (line: number) => number>()
    const removed = new Map<string, (line: number) => number>()
    for (const [file, edits] of changes) {
      const insertion = edits.find(edit => /[\r\n]/.test(edit.newText))
      if (insertion) inserted.set(file, line => line > insertion.range.start.line ? line - 1 : line)
      else removed.set(file, editedLines(edits))
    }
    const before = bindings(original, this.file, this.source, removed, this.canonical)
    const next = bindings(after, this.file, source, inserted, this.canonical)
    return before.length === next.length && before.every((entry, at) => entry === next[at])
  }
}

/** A defined label links to its destination like an inline link, including to a non-heading block. */
export function implicitReference(tree: CrossrefModel): (node: AstNode) => boolean {
  const labels = new Set<string>()
  const file = (node: AstNode) => node.pos && 'file' in node.pos ? node.pos.file : ''
  const links = new Set<AstNode>()
  walkNodes(tree.targets, node => {
    if (node.type === 'link_reference_definition') labels.add(file(node) + '\0' + normalizeLabel(String(node.key)))
  })
  walkNodes(tree.targets, (node, ancestors) => {
    if (node.namespace !== 'link' || node.refForm === 'shortcut') return
    const key = '\0' + normalizeLabel(String(node.key))
    if (labels.has(file(node) + key) || ancestors.some(parent => parent.type === 'include' && labels.has(file(parent) + key))) return
    links.add(node)
  })
  return node => links.has(node)
}

function editedLines(edits: TextEdit[]): (line: number) => number {
  let shift = 0
  const offsets = edits.filter(edit => edit.range.start.line !== edit.range.end.line || /[\r\n]/.test(edit.newText))
    .sort((a, b) => a.range.start.line - b.range.start.line).map(({ range, newText }) => {
      const start = Math.max(range.start.line, range.end.line - 1)
      shift += range.end.line - range.start.line - (newText.split(/\r\n?|\n/).length - 1)
      return { start, shift }
    })
  return line => {
    let low = 0
    let high = offsets.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (offsets[mid]!.start < line) low = mid + 1
      else high = mid
    }
    return line - (offsets[low - 1]?.shift ?? 0)
  }
}

function explicitIds(tree: CrossrefModel): Map<string, number> {
  const counts = new Map<string, number>()
  const seen = new Set<string>()
  for (const node of crossrefScopeNodes(tree.targets)) {
    const id = (node.attrs as { id?: string } | undefined)?.id
    if (!id || !node.pos || !tree.rendered(node)) continue
    const host = tree.hostPos(node.pos as SourcePosition)
    const identity = JSON.stringify(['file' in host ? host.file : '', host.startLine, host.startColumn,
      host.endLine, host.endColumn, host.startOffset, host.endOffset, id])
    if (seen.has(identity)) continue
    seen.add(identity)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

export function introducesDuplicate(before: CrossrefModel, after: CrossrefModel): boolean {
  const previous = explicitIds(before)
  for (const [id, count] of explicitIds(after)) if (count > 1 && count > (previous.get(id) ?? 0)) return true
  return false
}
