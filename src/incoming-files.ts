import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ActiveFiles } from './active-files.js'
import type { WorkspaceGraphEdge, WorkspaceEdgeKind } from './workspace-graph.js'

/** Only candidate parents need a full merge for a single definition request. */
export function incomingFiles(active: ActiveFiles, focus: string, canonical: (uri: string) => string): Set<string> {
  const parents = new Map<string, Set<string>>()
  for (const [file, doc] of active.chosen) {
    if (!doc.source.includes('{{')) continue
    const bases = new Set([file, doc.uri, ...active.aliases.get(file) ?? []])
    for (const base of bases) {
      for (const edge of scanFileDependencies(base, doc.source, true)) {
        if (!edge.to) continue
        const child = canonical(edge.to)
        parents.set(child, (parents.get(child) ?? new Set()).add(file))
      }
    }
  }
  const roots = new Set<string>()
  const pending = [canonical(focus)]
  while (pending.length) {
    for (const parent of parents.get(pending.pop()!) ?? []) {
      if (roots.has(parent)) continue
      roots.add(parent)
      pending.push(parent)
    }
  }
  return roots
}

export function scanFileDependencies(uri: string, source: string, includesOnly = false): WorkspaceGraphEdge[] {
  let directory: string
  try { directory = path.dirname(fileURLToPath(uri)) } catch { return [] }
  const edges: WorkspaceGraphEdge[] = []
  const add = (kind: WorkspaceEdgeKind, target: string): void => {
    if (/^(?:[a-z][a-z\d+.-]*:|#)/i.test(target)) return
    const clean = target.split('#', 1)[0]!
    if (clean.length === 0) return
    edges.push({ kind, from: uri, to: pathToFileURL(path.resolve(directory, clean)).toString(), key: target })
  }
  if (!includesOnly) for (const match of source.matchAll(/!\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) add('asset', match[1]!)
  if (!includesOnly) for (const match of source.matchAll(/(?<!!)\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) add('document-link', match[1]!)
  for (const match of source.matchAll(/\{\{\s*(?:"([^"]+)"|'([^']+)'|([^\s}|]+))/g)) add('include', match[1] ?? match[2] ?? match[3]!)
  return edges
}
