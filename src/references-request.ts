import { headingLabels, incomingCandidate } from './heading-labels.js'
import { anchorFiles, MergedAnchors } from './merged-anchors.js'
import { type Location, type Position, type Range, type ReferenceContext } from 'vscode-languageserver-types'
import { activeCitationInUsage, citationKeyAt, documentReferences, referencesFromIncluder, referencesIn, type DeclaredHost } from './references.js'
import { collapsedReferenceAt, crossrefUsageAt, inVerbatim, referenceModel, type ReferenceModel } from './reference-sites.js'
import { type IndexedToken, type WorkspaceIndex } from './workspace-index.js'
import { type IncludeOptions } from './includes.js'
import { diskIncludes } from './disk-includes.js'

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
  // One model serves the lookup and the document's own answer.
  let model: ReferenceModel | undefined
  const built = (): ReferenceModel => model ??= referenceModel(source, includes)
  const cursor = index.tokenAt(uri, position)
  const anchor = index.mayInclude && (cursor?.kind === 'heading' || cursor?.kind === 'caption') ? cursor : undefined
  const focused = anchor?.declaration ? usageToken(index, uri, built(), position) ?? anchor : anchor
  const focus = focused && anchorFiles(index, focused, focused.key)
  const merged = new MergedAnchors(index, incoming?.includesFor ?? sameResolver(includes), incoming?.canonical,
    false, undefined, incoming?.buffer, focus, !!focus)
  const candidate = incoming && incomingCandidate(index, uri, position, cursor)
  const labels = candidate?.kind === 'linkref' && incoming
    ? new MergedAnchors(index, incoming.includesFor, incoming.canonical, false, undefined, incoming.buffer, uri) : merged
  if (candidate?.nestedSpan && candidate !== cursor) return localReferences(index, uri, candidate, context, labels)
  const ownLabel = candidate && includes?.resolver && source.includes('{{') &&
    (candidate.kind === 'linkref' || candidate.kind === 'citation') && crossrefUsageAt(built(), position)?.implicit
  const implicit = candidate && !ownLabel && labels.implicitUsage(candidate)
  const innerUsage = implicit && !labels.own(implicit) ? usageToken(index, uri, built(), position) : null
  if (implicit && !labels.own(implicit) && !innerUsage) {
    if (inVerbatim(built(), built().offsetAt(position))) return []
    const nested = citationKeyAt(built(), position)
    if (nested === undefined || cursor?.kind === 'citation' || cursor?.kind === 'linkref' && !rangeSource(source, cursor.range).includes(':cite[')) {
      labels.expand()
      return index.references('heading', labels.target(implicit)?.key ?? implicit.key, context.includeDeclaration, uri, implicit, labels)
    }
  }
  const indexed = cursor?.kind === 'citation' && !cursor.declaration && cursor.citeStart === undefined &&
    includes?.resolver && source.includes('{{') && headingLabels(built())(cursor) ? null : cursor
  // A citation answers its own group from anywhere on it, inside a link or a heading line too (#776).
  // Only where the document's model is built anyway, or inline markup wraps or crosses a citation key (a nested
  // `:cite[`, a link in a references term): a footnote, a plain link reference or a plain key answers by itself.
  const text = indexed?.kind === 'linkref' ? rangeSource(source, indexed.range) : ''
  // A link label `@key` is the legacy citation's own bracket: `[@doe]: Entry` declares both.
  const nests = (indexed?.kind === 'citation' && indexed.marked === true) || (indexed?.kind === 'linkref' && /:cite\[|@/.test(text))
  const key = indexed === null || indexed.kind === 'heading' || indexed.kind === 'caption' || nests ? citationKeyAt(built(), position) : undefined
  if (key === null) return []
  if (key !== undefined || indexed?.kind === 'citation' && !nests) {
    return citationLocations(index, key ?? indexed!.key, context.includeDeclaration, uri, built, incoming?.includesFor ?? sameResolver(includes), incoming && merged)
  }
  // A usage inside a citation's text answers its own id, not the citation around it.
  const token = innerUsage ?? (nests && indexed?.kind === 'citation' ? null : indexed) ?? usageToken(index, uri, built(), position)
  if (!token) return referencesIn(uri, built(), position, context)
  // A usage the render does not write (an unreferenced footnote, a shadowed snippet body) reaches nothing, from any
  // column of it.
  if (token.kind === 'heading' && !token.declaration && !rendersUsageAt(built(), position)) {
    if (!incoming || built().crossref?.merged || merged.target(token) === undefined) return []
    return index.references(token.kind, token.key, context.includeDeclaration, uri, token, merged)
  }
  const crossrefToken = token.kind === 'heading' || token.kind === 'caption'
  // The standalone index reads a collapsed reference only a merge resolves as a link reference.
  const collapsed = token.kind === 'linkref' && includes?.resolver !== undefined &&
    collapsedReferenceAt(referenceModel(source), position)
  if (!crossrefToken && !collapsed) return localReferences(index, uri, token, context, labels)
  // A usage is looked up as a usage, so a heading line around it does not take over. A usage that resolves in this
  // document always reaches itself; none reaching it means the id is declared elsewhere - unless a merge ran, whose
  // answer, a miss or a declaration another host shadows included, is the render's: no file is matched by spelling.
  const local = documentReferences(uri, source, position, context, includes, !token.declaration, built())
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
    const elsewhere = index.references(token.kind, token.key, context.includeDeclaration, uri, token, merged).filter((found) => found.uri !== uri)
    return context.includeDeclaration ? [{ uri, range: token.range }, ...elsewhere] : elsewhere
  }
  if (!crossrefToken) return localReferences(index, uri, token, context, labels)
  // A usage inside a heading groups other files by its own id, not by the heading the index found around it.
  const inner = token.declaration && local.usage !== undefined
  // The standalone render can hide a usage that a line selection renders in a parent.
  const exposed = new Map(incoming && index.mayInclude ? index.tokens(uri, true)
    .filter(item => item.usageStart && (merged.target(item) || merged.alternatives(item)?.size))
    .map(item => [item.range, item.usageStart!] as const) : [])
  const workspace = (inner
    ? index.references('heading', local.usage!, context.includeDeclaration, uri,
      usageToken(index, uri, built(), position) ?? { kind: 'heading', declaration: false, crossref: local.crossref }, merged)
    : index.references(token.kind, token.key, context.includeDeclaration, uri, token, merged))
    .filter((found) => found.uri !== uri || exposed.has(found.range) || !local.unrendered.has(`${found.range.start.line}:${found.range.start.character}`))
  const declaration = token.declaration && !inner
  if (local.locations === null || (!declaration && local.locations.length === 0)) return workspace
  const reported = new Set(local.locations.filter(item => item.uri === uri)
    .map(({ range }) => `${range.start.line}:${range.start.character}`))
  return [...local.locations, ...workspace.filter(item => {
    if (item.uri !== uri) return true
    const start = exposed.get(item.range)
    return start && !reported.has(`${start.line}:${start.character}`) &&
      !reported.has(`${item.range.start.line}:${item.range.start.character}`)
  })]
}


function localReferences(index: WorkspaceIndex, uri: string, token: IndexedToken, context: ReferenceContext,
  merged: MergedAnchors): Location[] {
  if (token.kind !== 'linkref') return index.references(token.kind, token.key, context.includeDeclaration, uri)
  return index.tokens(uri).filter(item => item.kind === 'linkref' && item.key === token.key &&
    (context.includeDeclaration || !item.declaration) && !merged.implicitUsage(item)).map(item => ({ uri, range: item.range }))
}

// The index holds a usage by its id only: anywhere else inside the usage (`</#`, a link's text) asks for that id (#774).
// Lines break as the index reads them: a lone carriage return is a line break too.
function rangeSource(source: string, range: Range): string {
  const lines = source.split(/\r\n|\r|\n/, range.end.line + 1).slice(range.start.line)
  if (lines.length === 0) return ''
  lines[lines.length - 1] = lines.at(-1)!.slice(0, range.end.character)
  lines[0] = lines[0]!.slice(range.start.character)
  return lines.join('\n')
}

function rendersUsageAt(model: ReferenceModel, position: Position): boolean {
  const usage = crossrefUsageAt(model, position)
  return !usage?.node || !model.crossref || model.crossref.anchored(usage.node)
}

// A merge may resolve the usage to another id than the standalone index reads; the authored key range is the same.
function usageToken(index: WorkspaceIndex, uri: string, model: ReferenceModel, position: Position): IndexedToken | null {
  // Verbatim text inside the link text answers nothing, as in the document's own lookup.
  if (inVerbatim(model, model.offsetAt(position))) return null
  const usage = crossrefUsageAt(model, position)
  if (!usage?.keyRange || activeCitationInUsage(model, usage, position)) return null
  const start = usage.keyRange.start
  const token = index.tokenAt(uri, start)
  return token?.kind === 'heading' && !token.declaration && token.range.start.line === start.line &&
    token.range.start.character === start.character ? token : null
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
  const files = new Map<string, { uri: string, source: string, read?: number, disk?: boolean }>()
  const aliases = new Map<string, Set<string>>()
  for (const document of index.sources()) {
    const file = canonical(document.uri)
    const known = files.get(file)
    if (document.disk) aliases.set(file, (aliases.get(file) ?? new Set()).add(document.uri))
    if (known === undefined) files.set(file, buffer(file) ?? document)
    else if (known.disk && document.disk) {
      // Of two disk reads, the later's text, under the real path's uri whenever the index holds it.
      const text = document.read > known.read! ? document : known
      files.set(file, { ...text, uri: document.uri === file ? document.uri : known.uri })
    }
  }
  const readers = new Map<string, Location[]>()
  for (const [file, document] of files) {
    if (!document.source.includes('{{') || answered.has(file)) continue
    const candidates = document.disk ? diskIncludes(file, aliases.get(file)!, includesFor)
      : [{ uri: document.uri, includes: includesFor(document.uri) }]
    // The first merge that reaches the target answers: a link whose root cannot resolve the include hides no other.
    let found: Location[] | null = null
    for (const { uri: reader, includes } of candidates) {
      const reached = includes?.resolver ? referencesFromIncluder(reader, document.source, includes, target, host, canonical) : null
      found ??= reached
      if (reached && reached.length > 0) {
        found = reached
        break
      }
    }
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

function citationLocations(index: WorkspaceIndex, key: string, declarations: boolean, uri: string,
  current: () => ReferenceModel, includesFor: IncomingOptions['includesFor'], merged?: MergedAnchors): Location[] {
  const labels = new Map<string, (token: IndexedToken) => boolean>()
  const locations: Location[] = []
  for (const token of index.tokens()) {
    if (token.kind !== 'citation' || token.key !== key || (token.declaration && !declarations)) continue
    if (merged?.headingLabel(token)) continue
    const source = index.source(token.uri)
    if (!token.declaration && token.citeStart === undefined && source?.includes('{{')) {
      if (!labels.has(token.uri)) {
        const model = token.uri === uri ? current() : referenceModel(source, includesFor(token.uri))
        labels.set(token.uri, headingLabels(model))
      }
      if (labels.get(token.uri)!(token)) continue
    }
    locations.push({ uri: token.uri, range: token.range })
  }
  return locations
}
