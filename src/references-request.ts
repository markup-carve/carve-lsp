import { type Location, type Position, type ReferenceContext } from 'vscode-languageserver-types'
import { documentReferences, referencesAt, referencesFromIncluder, type DeclaredHost } from './references.js'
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
    const including = local.declared === undefined ? []
      : includingReferences(index, uri, local.declared, answered, canonical, incoming?.includesFor ?? sameResolver(includes),
        incoming?.buffer ?? (() => undefined))
    return [...local.locations, ...including]
  }
  // Unmerged, an id this document's render drops, or one an earlier host takes, has no usages here; files that include
  // it (only part of it, say) may still reach it.
  if (token.localDrop || (token.declaration && local.unanchored)) {
    const elsewhere = index.references(token.kind, token.key, context.includeDeclaration, uri, token).filter((found) => found.uri !== uri)
    return context.includeDeclaration ? [{ uri, range: token.range }, ...elsewhere] : elsewhere
  }
  if (!crossrefToken) return index.references(token.kind, token.key, context.includeDeclaration, uri)
  // A usage inside a heading groups other files by its own id, not by the heading the index found around it.
  const inner = token.declaration && local.usage !== undefined
  // Grouped by spelling, but in this document only usages the render writes.
  const workspace = (inner
    ? index.references('heading', local.usage!, context.includeDeclaration, uri, { kind: 'heading', declaration: false, crossref: local.crossref })
    : index.references(token.kind, token.key, context.includeDeclaration, uri, token))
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
  /**
   * The buffer the editor holds open for a file (by its canonical uri), the same one the include resolver reads, under
   * the uri it was opened as: an unsaved edit opened through a link beats the disk snapshot under the real path.
   */
  buffer?(canonical: string): { uri: string, source: string } | undefined
}

// Each file that writes an include directive merges once; one whose merge reads this file resolves its own usages.
// A usage in a file that itself reads this one counts by that file's own merge, not by the merge of a file including
// it (which can renumber its ids); a usage in any other file counts by each merge that reads it.
function includingReferences(index: WorkspaceIndex, uri: string, host: DeclaredHost, answered: Set<string>,
  canonical: (uri: string) => string, includesFor: (uri: string) => IncludeOptions | undefined,
  buffer: (canonical: string) => { uri: string, source: string } | undefined): Location[] {
  const target = canonical(uri)
  // One source per file: the index can hold a disk snapshot under the real path beside a buffer open under a link.
  // Without an open buffer, of two disk reads of one file the later wins: a close refreshes only the alias it closed.
  const files = new Map<string, { uri: string, source: string, version?: number | string }>()
  for (const document of index.sources()) {
    const file = canonical(document.uri)
    const known = files.get(file)
    if (known !== undefined && !(diskTime(document.version) > diskTime(known.version))) continue
    files.set(file, buffer(file) ?? document)
  }
  const readers = new Map<string, Location[]>()
  for (const [file, document] of files) {
    if (!document.source.includes('{{') || answered.has(file)) continue
    const includes = includesFor(document.uri)
    const found = includes?.resolver ? referencesFromIncluder(document.uri, document.source, includes, target, host, canonical) : null
    if (found) readers.set(file, found)
  }
  const seen = new Set<string>()
  const kept: Location[] = []
  for (const [reader, found] of readers) {
    for (const location of found) {
      const file = canonical(location.uri)
      // The merge of this file already answered for it and the files it includes.
      if (answered.has(file) || (file !== reader && readers.has(file))) continue
      const key = `${file}\u0000${location.range.start.line}:${location.range.start.character}:${location.range.end.line}:${location.range.end.character}`
      if (seen.has(key)) continue
      seen.add(key)
      kept.push(location)
    }
  }
  return kept
}

// Without a host's per-file options, the open document's resolver serves every file, each merged as its own root.
function sameResolver(includes: IncludeOptions | undefined): (uri: string) => IncludeOptions | undefined {
  return (uri) => {
    if (!includes) return undefined
    const url = URL.canParse(uri) ? new URL(uri) : undefined
    return url?.protocol === 'file:' ? { ...includes, sourcePath: decodeURIComponent(url.pathname) } : includes
  }
}

// When the index read a file from disk (`disk:<mtime>`); an editor version or an open buffer never counts as later.
function diskTime(version: number | string | undefined): number {
  return typeof version === 'string' && version.startsWith('disk:') ? Number(version.slice(5)) : -Infinity
}
