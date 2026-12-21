import { findDirectives } from './include-directive.js'
import { walkNodes } from './ast-walk.js'
import { parse } from './engine.js'
import { resolveIncludes, type IncludeOptions } from './includes.js'
import type { WorkspaceIndex } from './workspace-index.js'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ActiveFiles } from './active-files.js'
import type { WorkspaceGraphEdge, WorkspaceEdgeKind } from './workspace-graph.js'

interface Directive { path: string, code: boolean, dependencyOnly?: boolean, partial?: boolean }

const inventories = new WeakMap<WorkspaceIndex, { generation: number, sources: Map<string, Directive[]> }>()

/** Keep paths, never syntax trees, for the current inventory. */
export function directives(index: WorkspaceIndex, source: string): Directive[] {
  if (!source.includes('{{')) return []
  let cache = inventories.get(index)
  if (cache?.generation !== index.generation) {
    const sources = cache?.sources ?? new Map<string, Directive[]>()
    if (sources.size) {
      const current = new Set(index.sources().map(doc => doc.source))
      for (const text of sources.keys()) if (!current.has(text)) sources.delete(text)
    }
    cache = { generation: index.generation, sources }
    inventories.set(index, cache)
  }
  const known = cache.sources.get(source)
  if (known) return known
  const result: Directive[] = []
  try {
    const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    const lines = normalized.split('\n')
    walkNodes(parse(normalized), node => {
      // The dependency graph also reports directives on paragraph continuation lines.
      // These paths cannot contribute markup to a merge.
      if (node.type === 'paragraph' && node.pos?.startLine && node.pos.endLine) {
        const text = lines.slice(node.pos.startLine - 1, node.pos.endLine).join('\n')
        if (text.includes('{{')) {
          for (const item of findDirectives(text)) result.push({ path: item.path, code: false, dependencyOnly: true })
        }
      }
      if (node.type !== 'include' || typeof node.path !== 'string') return
      const options = node.options as { code?: boolean } | undefined
      result.push({ path: node.path, code: !!options?.code, partial: !!node.section || !!options && ('lines' in options || 'region' in options) })
    })
  } catch {
    // An unparseable root cannot merge.
  }
  cache.sources.set(source, result)
  return result
}

/** Only candidate parents need a full merge for a single definition request. */
export function incomingFiles(index: WorkspaceIndex, active: ActiveFiles, focus: string | ReadonlySet<string>, canonical: (uri: string) => string,
  options: (uri: string) => IncludeOptions | undefined, sharedChildren = false): Set<string> {
  const uncertain = new Set<string>()
  const parents = new Map<string, Set<string>>()
  for (const [file, doc] of active.chosen) {
    if (!doc.source.includes('{{')) continue
    if (directives(index, doc.source).some(d => d.partial && !d.code)) uncertain.add(file)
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

export function scanFileDependencies(index: WorkspaceIndex, uri: string, source: string, includesOnly = false, includeBase?: string, linkBase = uri): WorkspaceGraphEdge[] {
  let directory: string
  try { directory = path.dirname(fileURLToPath(linkBase)) } catch { return [] }
  const edges: WorkspaceGraphEdge[] = []
  const add = (kind: WorkspaceEdgeKind, target: string): void => {
    if (/^[a-z][a-z\d+.-]*:/i.test(target)) return
    const clean = kind === 'include' ? target : target.split('#', 1)[0]!
    if (clean.length === 0) return
    const base = kind === 'include' && includeBase?.startsWith('file:') ? path.dirname(fileURLToPath(includeBase)) : directory
    edges.push({ kind, from: uri, to: pathToFileURL(path.resolve(base, clean)).toString(), key: target })
  }
  if (!includesOnly) for (const match of source.matchAll(/!\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) add('asset', match[1]!)
  if (!includesOnly) for (const match of source.matchAll(/(?<!!)\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) add('document-link', match[1]!)
  if (source.includes('{{')) {
    for (const directive of directives(index, source)) if (!includesOnly || (!directive.code && !directive.dependencyOnly)) add('include', directive.path)
  }
  return edges
}
