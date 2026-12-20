import { walkNodes } from './ast-walk.js'
import { parse } from './engine.js'
import { resolveIncludes, type IncludeOptions } from './includes.js'
import type { WorkspaceIndex } from './workspace-index.js'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ActiveFiles } from './active-files.js'
import type { WorkspaceGraphEdge, WorkspaceEdgeKind } from './workspace-graph.js'

interface Directive { path: string, code: boolean }

const inventories = new WeakMap<WorkspaceIndex, { generation: number, sources: Map<string, Directive[]> }>()

/** Keep paths, never syntax trees, for the current inventory. */
export function directives(index: WorkspaceIndex, source: string): Directive[] {
  if (!source.includes('{{')) return []
  let cache = inventories.get(index)
  if (cache?.generation !== index.generation) {
    cache = { generation: index.generation, sources: new Map() }
    inventories.set(index, cache)
  }
  const known = cache.sources.get(source)
  if (known) return known
  const result: Directive[] = []
  try {
    walkNodes(parse(source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')), node => {
      if (node.type !== 'include' || typeof node.path !== 'string') return
      const options = node.options as { code?: boolean } | undefined
      result.push({ path: node.path, code: !!options?.code })
    })
  } catch {
    // An unparseable root cannot merge.
  }
  cache.sources.set(source, result)
  return result
}

/** Only candidate parents need a full merge for a single definition request. */
export function incomingFiles(index: WorkspaceIndex, active: ActiveFiles, focus: string, canonical: (uri: string) => string,
  options: (uri: string) => IncludeOptions | undefined): Set<string> {
  const uncertain = new Set<string>()
  const parents = new Map<string, Set<string>>()
  for (const [file, doc] of active.chosen) {
    if (!doc.source.includes('{{')) continue
    const bases = new Set([file, doc.uri, ...active.aliases.get(file) ?? []])
    for (const base of bases) {
      for (const edge of scanFileDependencies(index, base, doc.source, true)) {
        if (!edge.to) continue
        const child = canonical(edge.to)
        if (!active.chosen.has(child)) uncertain.add(file)
        parents.set(child, (parents.get(child) ?? new Set()).add(file))
      }
    }
  }
  const roots = new Set<string>()
  const target = canonical(focus)
  for (const file of uncertain) roots.add(file)
  pruneLeafReads(active, parents.get(target), roots, options)
  const pending = [target, ...roots]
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
    if (!file.startsWith('file:') || doc.disk || direct.has(file)) continue
    const key = new URL('.', file).href + '\0' + doc.source
    const group = groups.get(key) ?? []
    group.push(file)
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const first = group[0]!
    const parent = [...direct].find(uri => uri.startsWith('file:') && new URL('.', uri).href === new URL('.', first).href)
    if (!parent) continue
    const config = options(active.chosen.get(parent)!.uri)
    if (!config?.resolver) continue
    const source = active.chosen.get(first)!.source
    const result = resolveIncludes(source, { ...config, sourcePath: fileURLToPath(first) })
    if (!result.warnings.length && result.documents.length === 1 && !result.documents[0]!.source.includes('{{')) {
      for (const file of group) uncertain.delete(file)
    }
  }
}

export function scanFileDependencies(index: WorkspaceIndex, uri: string, source: string, includesOnly = false): WorkspaceGraphEdge[] {
  let directory: string
  try { directory = path.dirname(fileURLToPath(uri)) } catch { return [] }
  const edges: WorkspaceGraphEdge[] = []
  const add = (kind: WorkspaceEdgeKind, target: string): void => {
    if (/^[a-z][a-z\d+.-]*:/i.test(target)) return
    const clean = kind === 'include' ? target : target.split('#', 1)[0]!
    if (clean.length === 0) return
    edges.push({ kind, from: uri, to: pathToFileURL(path.resolve(directory, clean)).toString(), key: target })
  }
  if (!includesOnly) for (const match of source.matchAll(/!\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) add('asset', match[1]!)
  if (!includesOnly) for (const match of source.matchAll(/(?<!!)\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) add('document-link', match[1]!)
  if (source.includes('{{')) {
    for (const directive of directives(index, source)) if (!includesOnly || !directive.code) add('include', directive.path)
  }
  return edges
}
