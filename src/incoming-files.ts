import { TextDocument } from 'vscode-languageserver-textdocument'
import type { Range } from 'vscode-languageserver-types'
import { astColumnToCharacter, ByteOffsetIndex } from './position.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { parse } from './engine.js'
import { resolveIncludes, type IncludeOptions } from './includes.js'
import type { WorkspaceIndex } from './workspace-index.js'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ActiveFiles } from './active-files.js'
import type { WorkspaceGraphEdge, WorkspaceEdgeKind } from './workspace-graph.js'

export interface Dependency { path: string, range: Range }
interface Directive extends Dependency {
  code: boolean, dependencyOnly?: boolean, partial?: boolean, invalid?: boolean
  /** The block declares an ID or has a caption, which only render when the include resolves. */
  labeled?: boolean
}
interface Inventory { assets: Dependency[], links: Dependency[], includes: Directive[] }

const inventories = new WeakMap<WorkspaceIndex, { generation: number, sources: Map<string, Inventory> }>()

/** Every authored directive. An invalid one makes its document a merge root but reads no file, so no edge follows it. */
export function directives(index: WorkspaceIndex, source: string): Directive[] {
  return source.includes('{{') ? inventory(index, source).includes : []
}

/** Keep paths and source ranges, never syntax trees, for the current inventory. */
function inventory(index: WorkspaceIndex, source: string): Inventory {
  let cache = inventories.get(index)
  if (!cache) {
    cache = { generation: index.generation, sources: new Map() }
    inventories.set(index, cache)
  } else if (cache.generation !== index.generation) {
    const current = new Set(index.sources().map(doc => doc.source))
    for (const previous of cache.sources.keys()) if (!current.has(previous)) cache.sources.delete(previous)
    cache.generation = index.generation
  }
  const known = cache.sources.get(source)
  if (known) return known
  const result: Inventory = { assets: [], links: [], includes: [] }
  if (source.includes('](') || source.includes('{{') || DEFINITION.test(source)) collectDependencies(source, result)
  // Table continuations are visited by cell, which can cross source lines.
  const bySource = (a: Dependency, b: Dependency) =>
    a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character
  result.assets.sort(bySource)
  result.links.sort(bySource)
  cache.sources.set(source, result)
  return result
}

/** A link definition, without which no reference reaches a file. */
const DEFINITION = /^\uFEFF?\[(?!\^)[^\n\r]*\]:/m

/** Exclude attribute, comment and caption prefixes within an include block. */
export function directiveInBlock(block: string): RegExpExecArray | null {
  return /(?:^|\n)[^{%^\n]*(\{\{[^\n]*\}\})/.exec(block)
}

// A continuation may contain many text nodes. Cache misses as well as hits
// for the lifetime of the standalone or merged source lines.
const continuations = new WeakMap<string[], Map<number, Dependency | null>>()

export function continuation(node: AstNode, ancestors: readonly AstNode[], lines: string[]): Dependency | undefined {
  if (node.type !== 'text' || typeof node.value !== 'string' || !node.value.includes('{{')) return
  const pos = node.pos
  if (!pos?.startLine || !pos.startColumn || !pos.endColumn || ancestors.some(parent => parent.type === 'caption')) return
  const paragraph = ancestors.find(parent => parent.type === 'paragraph')
  if (!paragraph?.pos?.startLine || pos.startLine <= paragraph.pos.startLine) return
  const line = pos.startLine - 1
  const text = lines[line] ?? ''
  // Parsing this line alone would discard an ordinary mid-document character.
  if (text.startsWith('\uFEFF')) return
  let cache = continuations.get(lines)
  if (!cache) continuations.set(lines, cache = new Map())
  let item = cache.get(line)
  if (item === undefined) {
    item = parseContinuation(text, line) ?? null
    cache.set(line, item)
  }
  if (!item) return
  const start = item.range.start.character
  if (start >= astColumnToCharacter(text, pos.startColumn) && start < astColumnToCharacter(text, pos.endColumn)) return item
}

function parseContinuation(text: string, line: number): Dependency | undefined {
  let result: Dependency | undefined
  walkNodes(parse(text), candidate => {
    if (candidate.type !== 'include' || typeof candidate.path !== 'string' || !candidate.pos?.startColumn) return
    if (invalidInclude(candidate)) return
    const column = astColumnToCharacter(text, candidate.pos.startColumn)
    const directive = directiveInBlock(text.slice(column))
    if (!directive) return
    const end = column + directive[0].length
    const start = end - directive[1]!.length
    result = { path: candidate.path, range: { start: { line, character: start }, end: { line, character: end } } }
  })
  return result
}

function collectDependencies(source: string, result: Inventory): void {
  const text = source.replace(/\r\n?/g, '\n')
  const bom = text.startsWith('\uFEFF') ? 1 : 0
  const normalized = text.slice(bom)
  const document = TextDocument.create('', 'carve', 0, text)
  const rangeAt = (start: number, end: number): Range => ({
    start: document.positionAt(start + bom), end: document.positionAt(end + bom),
  })
  let root: ReturnType<typeof parse>
  try { root = parse(normalized) } catch { return }
  const bytes = new ByteOffsetIndex(normalized)
  const lines = normalized.split('\n')
  walkNodes(root, (node, ancestors) => {
    const pos = node.pos
    if (pos?.startOffset === undefined || pos.endOffset === undefined) return
    const start = bytes.indexAt(pos.startOffset)
    const end = bytes.indexAt(pos.endOffset)
    if (node.type === 'include' && typeof node.path === 'string') {
      const options = node.options as { code?: boolean } | undefined
      // A block position can also cover preceding attributes and a following caption.
      const block = normalized.slice(start, end)
      const directive = directiveInBlock(block)
      const after = directive ? start + directive.index + directive[0].length : end
      const range = rangeAt(directive ? after - directive[1]!.length : start, after)
      result.includes.push({ path: node.path, range, code: !!options?.code, invalid: invalidInclude(node),
        labeled: !!(node.attrs as { id?: string } | undefined)?.id || !!node.caption,
        partial: !!node.section || !!options && ('lines' in options || 'region' in options) })
    } else if (node.type === 'image' || node.type === 'link') {
      const target = fileTarget(node)
      if (target) {
        const group = node.type === 'image' ? result.assets : result.links
        group.push({ path: target, range: rangeAt(start, end) })
      }
    } else if (node.type === 'text') {
      const item = continuation(node, ancestors, lines)
      if (item) result.includes.push({ ...item, code: false, dependencyOnly: true })
    }
  })
}

/** Only candidate parents need a full merge for a single definition request. */
export function incomingFiles(index: WorkspaceIndex, active: ActiveFiles, focus: string | ReadonlySet<string>, canonical: (uri: string) => string,
  options: (uri: string) => IncludeOptions | undefined, sharedChildren = false): Set<string> {
  const uncertain = new Set<string>()
  const parents = new Map<string, Set<string>>()
  for (const [file, doc] of active.chosen) {
    if (!doc.source.includes('{{')) continue
    if (directives(index, doc.source).some(d => d.partial && !d.code && !d.invalid)) uncertain.add(file)
    const bases = new Set([file, doc.uri, ...active.aliases.get(file) ?? []])
    for (const base of bases) {
      for (const edge of scanFileDependencies(index, base, doc.source, typeof focus === 'string')) {
        if (edge.kind !== 'include' || !edge.to) continue
        const child = canonical(edge.to)
        if (!active.chosen.has(child)) uncertain.add(file)
        // Declaration safety also depends on other roots sharing a descendant usage.
        if (sharedChildren) parents.set(file, (parents.get(file) ?? new Set()).add(child))
        parents.set(child, (parents.get(child) ?? new Set()).add(file))
      }
    }
  }
  const roots = new Set<string>()
  const targets = typeof focus === 'string' ? [canonical(focus)] : [...focus].map(canonical)
  for (const file of uncertain) roots.add(file)
  if (typeof focus === 'string') pruneLeafReads(active, parents.get(targets[0]!), roots, options)
  for (const target of targets) if (active.chosen.get(target)?.source.includes('{{')) roots.add(target)
  const pending = [...targets, ...roots]
  while (pending.length) {
    for (const parent of parents.get(pending.pop()!) ?? []) {
      if (roots.has(parent)) continue
      roots.add(parent)
      pending.push(parent)
    }
  }
  return roots
}

// Repeated sibling includes can point to the same unindexed leaf. A probe through the
// directory's known resolver rules out a transitive path only when the leaf was read.
function pruneLeafReads(active: ActiveFiles, direct: Set<string> | undefined, uncertain: Set<string>,
  options: (uri: string) => IncludeOptions | undefined): void {
  if (!direct || uncertain.size < 2) return
  const groups = new Map<string, string[]>()
  for (const file of uncertain) {
    const doc = active.chosen.get(file)!
    if (doc.uri !== file || !file.startsWith('file:') || doc.disk || direct.has(file)) continue
    const key = new URL('.', file).href + '\0' + doc.source
    const group = groups.get(key) ?? []
    group.push(file)
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const first = group[0]!
    const parent = [...direct].find(uri => uri.startsWith('file:') && new URL('.', uri).href === new URL('.', first).href)
    if (!parent || active.chosen.get(parent)?.uri !== parent) continue
    const config = options(active.chosen.get(parent)!.uri)
    if (!config?.resolver || config.sourcePath !== fileURLToPath(parent)) continue
    const source = active.chosen.get(first)!.source
    const result = resolveIncludes(source, { ...config, sourcePath: fileURLToPath(first) })
    if (!result.warnings.length && result.documents.length === 1 && !result.documents[0]!.source.includes('{{')) {
      for (const file of group) uncertain.delete(file)
    }
  }
}

/** The destination of a link or image, written inline or taken from the definition its label names. */
export function fileTarget(node: AstNode): string | undefined {
  const target = node.type === 'image' ? node.src : node.href
  return typeof target === 'string' ? target : undefined
}

export function fileEdge(uri: string, kind: WorkspaceEdgeKind, { path: target, range }: Dependency,
  base: string): WorkspaceGraphEdge | undefined {
  if (/^[a-z][a-z\d+.-]*:/i.test(target) || kind !== 'include' && target.startsWith('//')) return
  const clean = kind === 'include' ? target : decodedPath(target)
  if (!clean) return
  const to = pathToFileURL(path.resolve(base, clean)).toString()
  return { kind, from: uri, to, key: target, range }
}

/** The file a link destination names: its path without query and fragment, percent-encoding read. */
function decodedPath(target: string): string {
  const pathname = target.split(/[?#]/, 1)[0]!
  try { return decodeURIComponent(pathname) } catch { return pathname }
}

export function fileDirectory(uri: string): string | undefined {
  try { return path.dirname(fileURLToPath(uri)) } catch { return undefined }
}

export function scanFileDependencies(index: WorkspaceIndex, uri: string, source: string, includesOnly = false, includeBase?: string, linkBase = uri, selected: readonly Dependency[] = []): WorkspaceGraphEdge[] {
  const directory = fileDirectory(linkBase)
  if (!directory) return []
  const edges: WorkspaceGraphEdge[] = []
  const add = (kind: WorkspaceEdgeKind, dependency: Dependency): void => {
    const base = kind === 'include' && includeBase?.startsWith('file:') ? path.dirname(fileURLToPath(includeBase)) : directory
    const edge = fileEdge(uri, kind, dependency, base)
    if (edge) edges.push(edge)
  }
  const files = inventory(index, source)
  if (!includesOnly) {
    for (const asset of files.assets) add('asset', asset)
    for (const link of files.links) add('document-link', link)
  }
  for (const dependency of selected) add('include', dependency)
  for (const directive of files.includes) {
    if (directive.invalid || (includesOnly && (directive.code || directive.dependencyOnly))) continue
    add('include', directive)
  }
  return edges
}

export function invalidInclude(node: AstNode): boolean {
  return Array.isArray(node.invalid) && node.invalid.length > 0
}
