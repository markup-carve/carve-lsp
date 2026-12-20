import type { TextEdit } from 'vscode-languageserver-types'
import type { CrossrefModel } from './crossref-model.js'
import { crossrefScopeNodes } from './crossref-scope.js'
import { portableIncludePaths } from './include-paths.js'
import type { IncludeOptions } from './includes.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { normalizeLabel, referenceModel } from './reference-sites.js'
import { ResolverRecord, withResolver } from './snippet-gate.js'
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
function bindings(tree: CrossrefModel, uri: string, source: string, inserted: ReadonlyMap<string, number>,
  canonical: (uri: string) => string): string[] {
  const nodes = crossrefScopeNodes(tree.targets)
  const implicit = implicitReference(tree)
  const order = new Map<object, number>()
  nodes.forEach((node, at) => { if (node.pos) order.set(node.pos, at) })
  return nodes.map(node => {
    const file = node.pos && 'file' in node.pos ? node.pos.file : ''
    const at = node.pos && tree.locate(uri, node.pos as SourcePosition, source)
    const line = at?.range.start.line ?? -1
    const insertion = at && inserted.size ? inserted.get(canonical(at.uri)) : undefined
    const original = insertion !== undefined && line > insertion ? line - 1 : line
    const kind = `${file}\0${node.type}\0${original}`
    if (node.type === 'code_block' && file && typeof node.value === 'string') return kind + '\0' + node.value
    if (node.type !== 'xref' && node.type !== 'link' && node.type !== 'image') return kind
    const href = tree.resolvedTarget(node).href
    if (typeof href === 'string' && !href.startsWith('#')) return kind + '\0href\0' + href
    const id = typeof href === 'string' && href.startsWith('#') ? href.slice(1)
      : node.type === 'xref' && node.namespace === 'heading' && typeof node.key === 'string' ? node.key : undefined
    const host = id && tree.target(id, node.type === 'xref', implicit(node))
    return host ? `${kind}\0${order.get(host.pos)}` : kind
  })
}

/** Re-evaluate only affected merges, using the original reads so no file is reopened. */
export class AnchorReplay {
  constructor(private readonly file: string, private readonly source: string, private readonly options: IncludeOptions,
    private readonly reads: ResolverRecord, private readonly children: string[],
    private readonly canonical: (uri: string) => string) {}

  preserves(changes: ReadonlyMap<string, TextEdit[]>): boolean {
    if (!changes.has(this.file) && !this.children.some(uri => changes.has(this.canonical(uri)))) return true
    const original = referenceModel(this.source, withResolver(this.options, this.reads.replay)).crossref
    if (!original?.merged) return false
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
    if (!after?.merged || introducesDuplicate(original, after)) return false
    const inserted = new Map<string, number>()
    for (const [file, edits] of changes) {
      for (const edit of edits) if (edit.newText.includes('\n')) inserted.set(file, edit.range.start.line)
    }
    const before = bindings(original, this.file, this.source, new Map(), this.canonical)
    const next = bindings(after, this.file, source, inserted, this.canonical)
    return before.length === next.length && before.every((entry, at) => entry === next[at])
  }
}

/** A defined label links to its destination like an inline link, including to a non-heading block. */
function implicitReference(tree: CrossrefModel): (node: AstNode) => boolean {
  const labels = new Set<string>()
  const key = (node: AstNode) => {
    const file = node.pos && 'file' in node.pos ? node.pos.file : ''
    return file + '\0' + normalizeLabel(String(node.key))
  }
  walkNodes(tree.targets, node => {
    if (node.type === 'link_reference_definition') labels.add(key(node))
  })
  return node => node.namespace === 'link' && node.refForm !== 'shortcut' && !labels.has(key(node))
}

function explicitIds(tree: CrossrefModel): Map<string, number> {
  const counts = new Map<string, number>()
  const seen = new Set<object>()
  for (const node of crossrefScopeNodes(tree.targets)) {
    const id = (node.attrs as { id?: string } | undefined)?.id
    if (!id || !node.pos || !tree.rendered(node)) continue
    const host = tree.hostPos(node.pos as SourcePosition)
    if (seen.has(host)) continue
    seen.add(host)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

function introducesDuplicate(before: CrossrefModel, after: CrossrefModel): boolean {
  const previous = explicitIds(before)
  for (const [id, count] of explicitIds(after)) if (count > 1 && count > (previous.get(id) ?? 0)) return true
  return false
}
