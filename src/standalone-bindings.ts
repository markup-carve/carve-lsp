import { includeDependencies } from './engine.js'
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

const dependencies = new WeakMap<WorkspaceIndex, Map<string, { source: string, paths: string[] }>>()

export function readerPaths(index: WorkspaceIndex, uri: string, source: string): string[] {
  let snapshots = dependencies.get(index)
  if (!snapshots) {
    snapshots = new Map()
    dependencies.set(index, snapshots)
    index.onceChanged(() => dependencies.delete(index))
  }
  const cached = snapshots.get(uri)
  if (cached?.source === source) return cached.paths
  const doc = referenceModel(source).doc
  const paths = doc ? includeDependencies(doc).map((entry) => entry.path) : []
  snapshots.set(uri, { source, paths })
  return paths
}
