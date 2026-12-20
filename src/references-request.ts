import { type Location, type Position, type Range, type ReferenceContext } from 'vscode-languageserver-types'
import { documentReferences, referencesAt, referencesFromIncluder } from './references.js'
import { collapsedReferenceAt, referenceModel } from './reference-sites.js'
import { type WorkspaceIndex } from './workspace-index.js'
import { type IncludeOptions } from './includes.js'

/**
 * `textDocument/references`: the workspace index groups an id across files, and inside the open document that
 * document's own resolution decides, since a crossref and a fragment link spelling one id can reach different hosts.
 * With includes merged, the merged document decides across files too.
 */
export function referencesRequest(
  index: WorkspaceIndex,
  uri: string,
  source: string,
  position: Position,
  context: ReferenceContext,
  includes?: IncludeOptions,
  incoming?: IncomingOptions,
): Location[] | null {
  const token = index.tokenAt(uri, position)
  if (!token) return referencesAt(uri, source, position, context, includes)
  const crossrefToken = token.kind === 'heading' || token.kind === 'caption'
  // The standalone index reads a collapsed reference only a merge resolves as a link reference.
  const collapsed = token.kind === 'linkref' && includes?.resolver !== undefined &&
    collapsedReferenceAt(referenceModel(source), position)
  if (!crossrefToken && !collapsed) return index.references(token.kind, token.key, context.includeDeclaration, uri)
  // A usage is looked up as a usage, so a heading line around it does not take over. A usage that resolves in this
  // document always reaches itself; none reaching it means the id is declared elsewhere - unless a merge ran, whose
  // answer, a miss or a declaration another host shadows included, is the render's: no file is matched by spelling.
  const local = documentReferences(uri, source, position, context, includes, !token.declaration)
  if (local.merged && (crossrefToken || local.usage !== undefined)) {
    // A usage inside a heading line is no declaration of the heading's id.
    const declaration = crossrefToken && token.declaration && local.usage === undefined
    if (!declaration || token.localDrop || local.locations === null) return local.locations ?? []
    // The merge answers for this file and what it includes; a file that includes this one may still reach the
    // declaration, and only the index sees that file (#757). Its own merge decides which of its usages do.
    const canonical = incoming?.canonical ?? ((at: string) => at)
    const answered = new Set([uri, ...local.mergedUris].map(canonical))
    const including = local.declaredLine === undefined ? []
      : includingReferences(index, uri, local.declaredLine, answered, canonical, incoming?.includesFor ?? sameResolver(includes))
    return distinct([...local.locations, ...including], canonical)
  }
  // Unmerged, an id this document's render drops, or one an earlier host takes, has no usages here; files that include
  // it (only part of it, say) may still reach it.
  if (token.localDrop || (token.declaration && local.unanchored)) {
    const elsewhere = index.references(token.kind, token.key, context.includeDeclaration, uri).filter((found) => found.uri !== uri)
    return context.includeDeclaration ? [{ uri, range: token.range }, ...elsewhere] : elsewhere
  }
  if (!crossrefToken) return index.references(token.kind, token.key, context.includeDeclaration, uri)
  // A usage inside a heading groups other files by its own id, not by the heading the index found around it.
  const inner = token.declaration && local.usage !== undefined
  // Grouped by spelling, but in this document only usages the render writes.
  const workspace = (inner
    ? index.references('heading', local.usage!, context.includeDeclaration, uri)
    : index.references(token.kind, token.key, context.includeDeclaration, uri))
    .filter((found) => found.uri !== uri || !local.unrendered.has(`${found.range.start.line}:${found.range.start.character}`))
  const declaration = token.declaration && !inner
  if (local.locations === null || (!declaration && local.locations.length === 0)) return workspace
  return [...local.locations, ...workspace.filter((location) => location.uri !== uri)]
}


/** How a references request reaches the workspace files that include the open one. */
export interface IncomingOptions {
  /** The include options a workspace file merges with. */
  includesFor(uri: string): IncludeOptions | undefined
  /** One identity per file, so a file opened through a symlink is its real path. */
  canonical?(uri: string): string
}

// Only a file that names this one, or names a file that does, can include it; each of those resolves its own usages.
function includingReferences(index: WorkspaceIndex, uri: string, line: number, answered: Set<string>,
  canonical: (uri: string) => string, includesFor: (uri: string) => IncludeOptions | undefined): Location[] {
  const target = canonical(uri)
  let rest = index.sources().filter((document) => document.source.includes('{{') && !answered.has(canonical(document.uri)))
  const names = new Set([basename(target)])
  const found: Location[] = []
  for (let named = rest.filter((document) => mentions(document.source, names)); named.length > 0; named = rest.filter((document) => mentions(document.source, names))) {
    rest = rest.filter((document) => !named.includes(document))
    for (const document of named) {
      names.add(basename(canonical(document.uri)))
      const includes = includesFor(document.uri)
      if (includes?.resolver) found.push(...referencesFromIncluder(document.uri, document.source, includes, target, line, canonical))
    }
  }
  return found
}

function mentions(source: string, names: ReadonlySet<string>): boolean {
  for (const name of names) if (source.includes(name)) return true
  return false
}

function basename(uri: string): string {
  const last = uri.split('/').at(-1) ?? uri
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

// One location per usage: an including file's merge also reaches usages this merge already answered, under another
// range (the whole link) or another path to the same file.
function distinct(locations: Location[], canonical: (uri: string) => string): Location[] {
  const kept: Location[] = []
  // Keyed by file and start line: a usage spans one line, and a declaration starts its own.
  const seen = new Map<string, Range[]>()
  for (const location of locations) {
    const key = `${canonical(location.uri)}\u0000${location.range.start.line}`
    const ranges = seen.get(key) ?? []
    // Kept ranges never overlap, so sorted by start they are sorted by end: only the neighbors can overlap a new one.
    const at = insertionPoint(ranges, location.range)
    if ((at > 0 && overlaps(ranges[at - 1]!, location.range)) || (at < ranges.length && overlaps(ranges[at]!, location.range))) continue
    ranges.splice(at, 0, location.range)
    seen.set(key, ranges)
    kept.push(location)
  }
  return kept
}

function insertionPoint(ranges: readonly Range[], range: Range): number {
  let low = 0
  let high = ranges.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (before(ranges[mid]!.start, range.start)) low = mid + 1
    else high = mid
  }
  return low
}

function before(x: Range['start'], y: Range['start']): boolean {
  return x.line < y.line || (x.line === y.line && x.character < y.character)
}

function overlaps(a: Range, b: Range): boolean {
  return before(a.start, b.end) && before(b.start, a.end)
}

// Without a host's per-file options, the open document's resolver serves every file, each merged as its own root.
function sameResolver(includes: IncludeOptions | undefined): (uri: string) => IncludeOptions | undefined {
  return (uri) => {
    if (!includes) return undefined
    const url = URL.canParse(uri) ? new URL(uri) : undefined
    return url?.protocol === 'file:' ? { ...includes, sourcePath: decodeURIComponent(url.pathname) } : includes
  }
}
