import { findDirectives, type Directive } from './include-directive.js'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { ActiveFiles } from './active-files.js'
import type { WorkspaceGraphEdge, WorkspaceEdgeKind } from './workspace-graph.js'

function directives(source: string): Directive[] {
  return findDirectives(source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'))
}

/** Code cannot supply child markup. An edit to the source of a code selection still requires replay. */
export function codeOnly(source: string): boolean {
  const found = directives(source)
  return found.length > 0 && found.every(item => item.code)
}

/** Only candidate parents need a full merge for a single definition request. */
export function incomingFiles(active: ActiveFiles, focus: string, canonical: (uri: string) => string): Set<string> {
  const uncertain = new Set<string>()
  const parents = new Map<string, Set<string>>()
  for (const [file, doc] of active.chosen) {
    if (!doc.source.includes('{{')) continue
    const bases = new Set([file, doc.uri, ...active.aliases.get(file) ?? []])
    for (const base of bases) {
      for (const edge of scanFileDependencies(base, doc.source, true)) {
        if (!edge.to) continue
        const child = canonical(edge.to)
        if (!active.chosen.has(child) && !child.endsWith('.crv')) uncertain.add(file)
        parents.set(child, (parents.get(child) ?? new Set()).add(file))
      }
    }
  }
  const roots = new Set<string>()
  const target = canonical(focus)
  // The workspace inventory covers Carve documents. Other extensions may carry nested includes too.
  for (const file of uncertain) roots.add(file)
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

export function scanFileDependencies(uri: string, source: string, includesOnly = false): WorkspaceGraphEdge[] {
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
    for (const directive of directives(source)) if (!includesOnly || !directive.code) add('include', directive.path)
  }
  return edges
}
