import { directives } from './incoming-files.js'
import { referenceModel } from './reference-sites.js'
import { renderedReferences, type RenderedReference } from './references.js'
import type { WorkspaceIndex } from './workspace-index.js'

interface Snapshot {
  source: string
  links: RenderedReference[]
}

// Standalone links depend only on this text. Never cache a resolver's view of another file.
const bindings = new WeakMap<WorkspaceIndex, Map<string, Snapshot>>()

export function standaloneBindings(index: WorkspaceIndex, uri: string, source: string): RenderedReference[] {
  let snapshots = bindings.get(index)
  if (!snapshots) {
    snapshots = new Map()
    bindings.set(index, snapshots)
    index.onceChanged(() => bindings.delete(index))
  }
  const cached = snapshots.get(uri)
  if (cached?.source === source) return cached.links
  const links = renderedReferences(uri, referenceModel(source))
  snapshots.set(uri, { source, links })
  return links
}

export function readerPaths(index: WorkspaceIndex, source: string): string[] {
  return directives(index, source).filter(item => !item.code && !item.dependencyOnly && !item.invalid).map(item => item.path)
}
