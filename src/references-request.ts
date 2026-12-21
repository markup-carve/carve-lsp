import { AnchorIdentity } from './anchor-identity.js'
import { rangeSource, usageToken, labelContext, citationLocations } from './reference-labels.js'
import { type Location, type Position, type Range, type ReferenceContext } from 'vscode-languageserver-types'
import { declaredHostAt, hostKind, unrenderedUsages, citationKeyAt, documentReferences, renderedReferences, referencesIn, type DeclaredHost, type RenderedReference } from './references.js'
import { collapsedReferenceAt, crossrefUsageAt, inVerbatim, referenceModel, siteAt, type ReferenceModel } from './reference-sites.js'
import { crossrefReaches, type IndexedToken, WorkspaceIndex } from './workspace-index.js'
import { ResolverRecord, withResolver } from './snippet-gate.js'
import { ENGINE_MAX_DEPTH, type IncludeOptions } from './includes.js'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { diskChanged, mayInclude, type Reader, diskIncludes, sameResolver, replayOptions, readerSnapshots, type ReaderSnapshot } from './reference-includes.js'
import { readerPaths, standaloneBindings } from './standalone-bindings.js'

// Keep each reader's permitted answers for completing unindexed children without fresh filesystem reads.
const recordings = new WeakMap<ReferenceModel, { record: ResolverRecord, depth: number }>()

function readerModel(source: string, includes?: IncludeOptions): ReferenceModel {
  if (!includes?.resolver || !mayInclude(source)) return referenceModel(source, includes)
  const record = new ResolverRecord(includes.resolver)
  const captured = withResolver(includes, record.recording)
  const model = referenceModel(source, captured)
  recordings.set(model, { record, depth: Math.min(captured.maxDepth ?? ENGINE_MAX_DEPTH, ENGINE_MAX_DEPTH) })
  return model
}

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
  const built = (): ReferenceModel => model ??= readerModel(source, includes)
  let standalone: ReferenceModel | undefined
  const local = (): ReferenceModel => standalone ??= includes?.resolver ? referenceModel(source) : built()
  const labels = labelContext(index, uri, source, position, context, built, includes, incoming)
  if (labels.answer) return labels.answer
  const { indexed, innerUsage, merged } = labels
  // A footnote label containing a citation marker owns the entire bracket, including its punctuation.
  if ((indexed?.kind !== 'footnote' || indexed.key.includes('@')) && source.includes('[^') && siteAt(local(), position, (site) => site.kind === 'footnote' &&
    (site.range.end.line !== position.line || site.range.end.character !== position.character))) return referencesIn(uri, local(), position, context)
  // A citation answers its own group from anywhere on it, inside a link or a heading line too (#776).
  // Only where the document's model is built anyway, or inline markup wraps or crosses a citation key (a nested
  // `:cite[`, a link in a references term): a footnote, a plain link reference or a plain key answers by itself.
  const text = indexed?.kind === 'linkref' ? rangeSource(source, indexed.range) : ''
  // A link label `@key` is the legacy citation's own bracket: `[@doe]: Entry` declares both.
  const nests = (indexed?.kind === 'citation' && indexed.marked === true) || (indexed?.kind === 'linkref' && /:cite\[|@/.test(text))
  const key = indexed === null || indexed.kind === 'heading' || indexed.kind === 'caption' || nests ? citationKeyAt(includes?.resolver && source.includes('{{') && indexed?.kind !== 'citation' ? built() : local(), position) : undefined
  if (key === null) return []
  if (key !== undefined || indexed?.kind === 'citation' && !nests) {
    return citationLocations(index, key ?? indexed!.key, context.includeDeclaration, uri, built, incoming?.includesFor ?? sameResolver(includes), incoming && merged)
  }
  if (incoming && !includes?.resolver && (!index.mayInclude || incoming.canonical && !index.sources().some((doc) =>
    mayInclude(doc.source) && incoming?.includesFor(doc.uri)?.resolver))) incoming = undefined
  // A usage inside a citation's text answers its own id, not the citation around it.
  if (indexed?.kind === 'linkref' && indexed.hiddenUsage && !incoming && !includes?.resolver) return []
  if (indexed?.kind === 'linkref' && !indexed.usageRange) return index.references('linkref', indexed.key, context.includeDeclaration, uri)
  const candidate = (incoming || includes?.resolver) && (!indexed || indexed.kind === 'linkref')
    && !inVerbatim(built(), built().offsetAt(position))
    ? unboundAt(built(), position) : null
  const token = innerUsage ?? (candidate ? { uri, kind: 'heading' as const, key: candidate.key, declaration: false, range: candidate.range } : (nests && indexed?.kind === 'citation' ? null : indexed) ?? usageToken(index, uri, built(), position))
  if (!token && built().crossref?.merged) {
    const authored = usageToken(index, uri, local(), position)
    if (authored?.declaration) return workspaceGroup(index, uri, source, position, context, authored, built, includes, incoming)
  }
  if (!token) return referencesIn(uri, built(), position, context)
  return workspaceGroup(index, uri, source, position, context, token, built, includes, incoming)
}

function unboundAt(model: ReferenceModel, position: Position) {
  const inner = siteAt(model, position, (site) => !site.declaration &&
    (site.range.end.line !== position.line || site.range.end.character !== position.character))
  return inner?.unbound ? inner : null
}

function workspaceGroup(index: WorkspaceIndex, uri: string, source: string, position: Position, context: ReferenceContext,
  token: IndexedToken, built: () => ReferenceModel, includes?: IncludeOptions, incoming?: IncomingOptions): Location[] | null {
  const crossrefToken = token.kind === 'heading' || token.kind === 'caption'
  // The standalone index reads a collapsed reference only a merge resolves as a link reference.
  const collapsed = token.kind === 'linkref' && includes?.resolver !== undefined &&
    collapsedReferenceAt(referenceModel(source), position)
  if (!crossrefToken && !collapsed) return index.references(token.kind, token.key, context.includeDeclaration, uri)
  // A usage is looked up as a usage, so a heading line around it does not take over. A usage that resolves in this
  // document always reaches itself; none reaching it means the id is declared elsewhere - unless a merge ran, whose
  // answer, a miss or a declaration another host shadows included, is the render's: no file is matched by spelling.
  const model = built()
  if (token.kind !== 'caption' && inVerbatim(model, model.offsetAt(position))) return referencesIn(uri, model, position, context)
  const usage = crossrefUsageAt(model, position) ?? unboundAt(model, position)
  const emitted = usage?.node && model.crossref?.emits(usage.node)
  const dormant = usage && (!emitted || usage.unbound || usage.key === '') ? usage.range : undefined
  if (dormant && !incoming && !includes?.resolver) {
    if (!emitted) return []
    if (usage?.unbound) return index.references('linkref', usage.key, context.includeDeclaration, uri)
  }
  const local = documentReferences(uri, source, position, context, includes, !token.declaration || !!dormant, model)
  if (local.merged && usage?.implicit && local.declared && !dormant) return local.locations ?? []
  if (local.merged && !local.declared && token.declaration && !usage) {
    local.declared = declaredHostAt(referenceModel(source), position)
  }
  const unresolved = !dormant && usage && !local.declared && local.usage !== undefined ? usage.range : undefined
  const readers = (incoming || includes?.resolver) && (local.merged || index.sources().some((doc) => mayInclude(doc.source)))
  const canonical = identities(readers ? incoming?.canonical : undefined)
  const finish = (result: Location[], label?: string): Location[] => {
    if (!readers && !local.declared && !unresolved) return label ? index.references('linkref', label, context.includeDeclaration, uri) : result
    if (!local.declared && local.usage === undefined && !dormant) return result
    const query = new IncomingGroup(uri, canonical, index, model, local.declared, local.usage ?? token.key, dormant, context.includeDeclaration, local.crossref, unresolved)
    const includesFor = readers ? incoming?.includesFor ?? sameResolver(includes) : () => undefined
    readMerges(index, query, includesFor, readers && incoming?.buffer || (() => undefined))
    return query.combine(result, includesFor, label)
  }
  if (dormant && (incoming || includes?.resolver)) {
    return finish([], usage?.unbound && emitted ? usage.key : undefined)
  }
  if (local.merged && (crossrefToken || local.usage !== undefined)) {
    if (!local.declared && !unresolved) return local.locations ?? []
    return finish(local.locations ?? [])
  }
  if (token.hiddenDeclaration && !usage) return finish([])
  // Unmerged, an id this document's render drops, or one an earlier host takes, has no usages here; files that include
  // it (only part of it, say) may still reach it.
  if (local.usage === undefined && (token.localDrop || (token.declaration && (local.unanchored || !token.xref && !token.fragment)))) {
    const elsewhere = readers ? [] : index.references(token.kind, token.key, context.includeDeclaration, uri, token).filter((found) => found.uri !== uri)
    return finish(context.includeDeclaration ? [{ uri, range: token.range }, ...elsewhere] : elsewhere)
  }
  if (!crossrefToken) return index.references(token.kind, token.key, context.includeDeclaration, uri)
  // A usage inside a heading groups other files by its own id, not by the heading the index found around it.
  const inner = token.declaration && local.usage !== undefined
  // Grouped by spelling, but in this document only usages the render writes.
  const target = local.declared && usage && !local.crossref ? model.crossref?.target(usage.key, false, usage.implicit === true) : undefined
  const origin = usage?.implicit ? { uri, kind: 'heading' as const, key: usage.key, range: usage.range, declaration: false, opaque: true } : target && usage
    ? { kind: 'caption' as const, declaration: true, xref: model.crossref?.target(usage.key, true)?.pos === target.pos }
    : inner ? { kind: 'heading' as const, declaration: false, crossref: local.crossref } : token
  const workspace = index.references(inner ? 'heading' : token.kind, inner ? local.usage! : token.key, context.includeDeclaration, uri, origin)
    .filter((found) => found.uri !== uri || !local.unrendered.has(`${found.range.start.line}:${found.range.start.character}`))
  const declaration = token.declaration && !inner
  if (local.locations === null || (!declaration && local.locations.length === 0)) return finish(workspace)
  return finish([...local.locations, ...workspace.filter((location) => location.uri !== uri)])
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

// A server canonicalization can synchronously resolve a filesystem path. Do it once per distinct URI.
function identities(resolve: IncomingOptions['canonical']): (uri: string) => string {
  const paths = new Map<string, string>()
  return (uri) => {
    if (!resolve) return uri
    const cached = paths.get(uri)
    if (cached !== undefined) return cached
    const path = resolve(uri)
    paths.set(uri, path)
    return path
  }
}

function place(file: string, range: Range): string {
  return `${file}\u0000${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`
}

// A merged root reports the key, an included file the whole usage. Read only participating sources.
class HiddenUsages {
  private readonly ranges = new Map<string, Range>()
  private readonly scanned = new Set<string>()
  readonly keys = new Map<string, Range>()

  constructor(private readonly index: WorkspaceIndex, private readonly target: string) {}

  read(uri: string, file: string, inventory = this.index): void {
    if (this.scanned.has(uri)) return
    this.scanned.add(uri)
    for (const token of inventory.usageTokens(uri)) {
      if (!token.usageRange) continue
      this.keys.set(place(file, token.usageRange), token.range)

      if (!token.hiddenUsage) continue
      this.ranges.set(place(file, token.hiddenUsage), file === this.target ? token.hiddenUsage : token.range)
    }
  }

  get(at: string): Range | undefined {
    return this.ranges.get(at)
  }
}

interface Merge {
  reader: string
  files: Set<string>
  links: RenderedReference[]
}

class IncomingGroup {
  readonly target: string
  readonly answered: Set<string>
  readonly snapshots = new Map<string, string>()
  readonly sources = new Map<string, string>()
  readonly bom = new Set<string>()
  private readonly merges = new Map<string, Merge>()
  private readonly merged: boolean
  private readonly hidden: HiddenUsages
  private readonly fallbackKeys = new Map<string, Range>()

  constructor(private readonly uri: string, readonly canonical: (uri: string) => string, private readonly index: WorkspaceIndex,
    model: ReferenceModel, private readonly host: DeclaredHost | undefined, private readonly id: string | undefined,
    private readonly dormant: Range | undefined, private readonly includeDeclaration: boolean, private readonly crossref: boolean, private readonly unresolved?: Range) {
    this.target = canonical(uri)
    this.hidden = new HiddenUsages(index, this.target)
    this.merged = !!model.crossref?.merged
    this.answered = new Set([this.target, ...(model.crossref?.mergedUris() ?? []).map(canonical)])
    if (!this.merged) for (const site of model.sites) {
      if (!site.declaration && site.kind === 'heading' && site.keyRange && site.node && model.crossref?.emits(site.node) &&
        (!host || !model.crossref.target(site.key, site.node.type === 'xref'))) {
        this.fallbackKeys.set(place(this.target, site.range), site.keyRange)
      }
    }
    if (!this.merged) {
      this.merges.set(this.target, { reader: this.target, files: new Set(), links: renderedReferences(uri, model) })
    }
    this.root = model
  }

  // Follow both directions: the destination's readers can include siblings which own a competing occurrence.
  readonly buffers = new Set<string>()
  readonly disk = new Set<string>()
  private readonly stale = new Set<string>()
  private readonly refreshed = new WorkspaceIndex()
  private readonly declarations = new Map<string, IndexedToken[]>()
  private readonly usages = new Map<string, IndexedToken[]>()
  private readonly readersById = new Map<string, Set<string>>()
  private readonly edges = new Map<string, Set<string>>()
  private active?: Set<string>

  candidates(readers: Map<string, Reader[]>): Set<string> | undefined {
    const changed = new Map<string, boolean | undefined>()
    const edges = this.edges
    const active = new Set([this.target, ...this.answered])
    const add = (from: string, to: string) => {
      if (!edges.has(from)) edges.set(from, new Set())
      edges.get(from)!.add(to)
    }
    if (!this.merged) {
      for (const token of this.index.tokens()) {
        if (!token.declaration || (token.kind !== 'heading' && token.kind !== 'caption')) continue
        if (!this.declarations.has(token.key)) this.declarations.set(token.key, [])
        this.declarations.get(token.key)!.push(token)
        if (token.key === this.id) active.add(this.canonical(token.uri))
      }
      for (const token of this.index.usageTokens()) {
        const file = this.canonical(token.uri)
        if (token.kind === 'heading' && (!token.opaque || token.decoded) && !token.localDrop && !token.hiddenUsage) {
          if (!this.usages.has(token.key)) this.usages.set(token.key, [])
          this.usages.get(token.key)!.push(token)
        }
        if (!this.readersById.has(token.key)) this.readersById.set(token.key, new Set())
        this.readersById.get(token.key)!.add(file)
        if (token.key === this.id) active.add(file)
      }
    }
    for (const [file, text] of this.sources) {
      if (!mayInclude(text)) continue
      for (const { uri } of readers.get(file) ?? []) {
        if (!uri.startsWith('file:')) return undefined
        const directory = path.dirname(fileURLToPath(uri))
        for (const dependency of readerPaths(this.index, text)) {
          const child = this.canonical(pathToFileURL(path.resolve(directory, dependency)).href)
          if (this.disk.has(child) && !changed.has(child)) changed.set(child, diskChanged(child, this.index.diskVersion(this.snapshots.get(child)!)))
          const stale = changed.get(child) ?? (!this.host || !!this.id && text.includes(this.id))
          if (!this.sources.has(child) || ((this.host || (!this.merged && this.unresolved)) && this.disk.has(child) && stale)) {
            active.add(file)
          } else {
            add(child, file)
            add(file, child)
          }
        }
      }
    }
    for (const file of active) for (const next of edges.get(file) ?? []) active.add(next)
    this.active = active
    return active
  }

  private readonly root: ReferenceModel
  private readonly suppressed = new Map<string, Set<string>>()

  private recordSuppression(reader: string, model: ReferenceModel): void {
    const omitted = unrenderedUsages(model)
    const live = new Set<string>()
    for (const site of model.sites) {
      if (!site.declaration || !site.node || (site.kind !== 'heading' && site.kind !== 'caption')) continue
      if (!model.crossref?.emits(site.node)) continue
      const start = (site.keyRange ?? site.range).start
      live.add(`${start.line}:${start.character}\u0000${site.key}`)
    }
    const uri = this.snapshots.get(reader)
    const inventory = this.stale.has(reader) ? this.refreshed : this.index
    if (uri) for (const token of inventory.tokens(uri)) {
      if (!token.declaration || (token.kind !== 'heading' && token.kind !== 'caption')) continue
      const key = `${token.range.start.line}:${token.range.start.character}`
      if (!live.has(`${key}\u0000${token.key}`)) omitted.add(key)
    }
    this.suppressed.set(reader, omitted)
    this.standaloneHosts = undefined
  }

  private omitted(loc: Location): boolean {
    const start = loc.range.start
    const file = this.canonical(loc.uri)
    const snapshot = this.snapshots.get(file)
    if (snapshot && snapshot !== loc.uri) return true
    return this.suppressed.get(file)?.has(`${start.line}:${start.character}`) ?? false
  }

  private readonly replays = new Map<string, Map<string, ReaderSnapshot>>()
  private readonly deferred = new Map<string, { uri: string, files: Set<string>, build: () => ReferenceModel }>()

  private activate(files: Iterable<string>): void {
    if (!this.active) return
    const discovered = new Set(files)
    for (const file of discovered) {
      if (this.active.has(file)) continue
      this.active.add(file)
      for (const next of this.edges.get(file) ?? []) discovered.add(next)
    }
  }

  candidate(uri: string, source: string, includes: IncludeOptions): boolean {
    const model = readerModel(source, includes)
    const reader = this.canonical(uri)
    if (model.crossref?.merged) this.activate(model.crossref.mergedUris().map(this.canonical))
    if (model.crossref?.merged) this.recordSuppression(reader, model)
    const host = this.dormant || (this.merged && this.unresolved) ? this.target : this.host ? this.canonical(this.host.uri ?? this.uri) : undefined
    if (host && host !== reader && !model.crossref?.mergedUris().some((file) => this.canonical(file) === host)) {
      // Only a competing owner can matter. Do not retain trees or walk links in unrelated merges.
      const record = recordings.get(model)?.record
      if (model.crossref?.merged && record) this.deferred.set(reader, {
        uri, files: new Set(model.crossref.mergedUris().map(this.canonical)), build: () => readerModel(source, withResolver(includes, record.replay)),
      })
      return false
    }
    return this.add(uri, model)
  }

  private competitors(): void {
    if (this.dormant || this.unresolved || this.host) {
      const destinations = new Set<string>()
      if (this.id) for (const token of this.declarations.get(this.id) ?? []) destinations.add(this.canonical(token.uri))
      const spellings = new Set(this.id ? this.readersById.get(this.id) : undefined)
      for (const merge of this.merges.values()) for (const link of merge.links) {
        if (!this.selected(link)) continue
        destinations.add(this.canonical(link.declaration.uri))
        for (const file of this.readersById.get(link.id) ?? []) spellings.add(file)
      }
      for (const [file, candidate] of this.deferred) {
        if (spellings.has(file) || destinations.has(file) || [...candidate.files].some((child) => destinations.has(child) || spellings.has(child))) {
          this.add(candidate.uri, candidate.build())
        }
      }
    }
    const relevant = new Set<string>()
    for (const merge of this.merges.values()) for (const file of merge.files) relevant.add(file)
    for (const [file, candidate] of this.deferred) {
      if (relevant.has(file) && !this.merges.has(file)) this.add(candidate.uri, candidate.build())
    }
  }

  private adjusted(loc: Location, reader: string): Location {
    const file = this.canonical(loc.uri)
    if (file === reader || !this.bom.has(file) || loc.range.start.line !== 0) return loc
    const shift = (pos: Position) => pos.line ? pos : { line: 0, character: pos.character + 1 }
    return { uri: loc.uri, range: { start: shift(loc.range.start), end: shift(loc.range.end) } }
  }

  private activated?: Location

  private captureHost(uri: string, model: ReferenceModel): void {
    const scope = model.crossref
    if (!scope || !this.host || !this.id || !this.includeDeclaration || this.activated) return
    const owner = this.canonical(this.host.uri ?? this.uri)
    for (const target of [scope.target(this.id, false), scope.target(this.id, true), scope.target(this.id, false, true)]) {
      if (!scope.reaches(target) || hostKind(scope, model.lines, target) !== this.host.kind) continue
      const loc = scope.locate(uri, target.pos, model.text)
      if (loc && loc.range.start.line === this.host.line && this.canonical(loc.uri) === owner) {
        this.activated = this.adjusted(loc, this.canonical(uri))
        return
      }
    }
  }

  addRoot(): void {
    this.add(this.uri, this.root)
  }

  add(uri: string, model: ReferenceModel): boolean {
    if (!model.crossref?.merged) return false
    const reader = this.canonical(uri)
    const files = new Set(model.crossref.mergedUris().map(this.canonical))
    const capture = recordings.get(model)
    const snapshots = capture && readerSnapshots(model.crossref.targets, capture.record, capture.depth)
    for (const child of model.crossref.includedSources()) {
      const file = this.canonical(child.uri)
      // Without an editor snapshot the include resolver owns the BOM-free coordinates.
      const source = this.snapshots.has(file) ? child.source : child.source.replace(/^\uFEFF/, '')
      if (this.disk.has(file) && this.sources.get(file) !== source) {
        this.stale.add(file)
        this.refreshed.update(this.snapshots.get(file) ?? file, source, 1)
        this.sources.set(file, source)
        if (source.startsWith('\uFEFF')) this.bom.add(file)
        else this.bom.delete(file)
        this.suppressed.delete(file)
        this.deferred.delete(file)
        this.merges.delete(file)
      }
      const snapshot = snapshots?.get(child.id)
      if (snapshot && !this.snapshots.has(file)) {
        if (!this.replays.has(file)) this.replays.set(file, new Map())
        this.replays.get(file)!.set(reader, snapshot)
      }
      if (!this.sources.has(file)) this.sources.set(file, source)
    }
    this.captureHost(uri, model)
    const links = renderedReferences(uri, model)
    for (const link of links) {
      link.declaration = this.adjusted(link.declaration, reader)
      const source = this.adjusted(link.source, reader)
      if (source !== link.source) {
        link.source = source
        link.key = source.range
      }
    }
    if (this.active && !this.merged && (this.dormant || this.unresolved)) {
      const ids = new Set(links.filter((link) => this.selected(link)).map((link) => link.id))
      for (const id of ids) this.activate(this.readersById.get(id) ?? [])
    }
    const matches = links.some((link) => this.dormant ? this.selected(link) : this.matches(link))
    if (matches || !this.merges.has(reader)) this.merges.set(reader, { reader, files, links })
    return matches
  }

  private selected(link: RenderedReference): boolean {
    const range = this.dormant ?? this.unresolved
    return !!range && this.canonical(link.source.uri) === this.target && place('', link.source.range) === place('', range)
  }

  private matches(link: RenderedReference): boolean {
    if (!this.host) return (!this.crossref || link.crossrefTarget) && (this.unresolved && !this.merged
      ? this.standaloneDestinations().has(this.destination(link)) : link.id === this.id)
    return this.canonical(link.declaration.uri) === this.canonical(this.host.uri ?? this.uri) && link.declaration.range.start.line === this.host.line && link.kind === this.host.kind
  }

  private destination(link: RenderedReference): string {
    return `${this.canonical(link.declaration.uri)}\u0000${link.declaration.range.start.line}:${link.kind}`
  }

  // A nearer render owns the source usages it actually resolves, including those in its children.
  private bindings(): RenderedReference[] {
    const owners = new Map<string, Set<string>>()
    const result: RenderedReference[] = []
    const key = (link: RenderedReference) => place(this.canonical(link.source.uri), link.source.range)
    for (const { reader, links } of this.merges.values()) for (const link of links) {
      const file = this.canonical(link.source.uri)
      this.hidden.read(this.snapshots.get(file) ?? link.source.uri, file, this.stale.has(file) ? this.refreshed : this.index)
      const at = key(link)
      if (!owners.has(at)) owners.set(at, new Set())
      owners.get(at)!.add(reader)
    }
    for (const { reader, links } of this.merges.values()) for (const link of links) {
      const file = this.canonical(link.source.uri)
      const at = key(link)
      if (reader !== file && (owners.get(at)!.has(file) || link.ancestors.some((ancestor) => owners.get(at)!.has(this.canonical(ancestor))))) continue
      result.push(link)
    }
    return result
  }

  private standaloneHosts?: Set<string>

  private hostKey(token: IndexedToken): string {
    return this.canonical(token.uri) + '\u0000' + (token.hostLine ?? token.range.start.line) + ':' + (token.kind === 'heading' ? 'heading' : token.hostShape)
  }

  private standaloneDestinations(): Set<string> {
    if (!this.standaloneHosts) {
      this.standaloneHosts = new Set()
      const id = this.id ?? ''
      const candidates = (this.declarations.get(id) ?? []).filter(token => !token.hiddenDeclaration && !this.omitted(token))
      const owner = new AnchorIdentity(candidates, id).resolve({ uri: this.uri, key: id, crossref: this.crossref })
      for (const token of candidates) {
        if (typeof owner !== 'string' && token !== owner) continue
        if (token.localDrop || token.hiddenDeclaration || this.omitted(token) || (this.crossref && !crossrefReaches(token))) continue
        this.standaloneHosts.add(this.hostKey(token))
      }
    }
    return this.standaloneHosts
  }

  private eligible(id: string, crossref = this.crossref, destinations?: Set<string>): boolean {
    return (this.declarations.get(id) ?? []).some((token) =>
      (!destinations || destinations.has(this.hostKey(token))) &&
      !token.localDrop && !token.hiddenDeclaration && !this.omitted(token) && (!crossref || crossrefReaches(token)))
  }

  // Keep the live spelling matches of an unmerged group, but take declarations from the emitting render.
  private standaloneMatches(selected: RenderedReference[], links: RenderedReference[]): Location[] {
    if (this.merged || !selected.length) return []
    const result = new Map<string, Location>()
    const resolved = new Set<string>()
    for (const link of links) {
      const file = this.canonical(link.source.uri)
      resolved.add(place(file, this.hidden.keys.get(place(file, link.source.range)) ?? link.key))
    }
    const groups = new Map<string, Set<string>>()
    for (const link of selected) {
      const { id } = link
      if (!groups.has(id)) groups.set(id, new Set())
      groups.get(id)!.add(this.destination(link))
    }
    const eligible = new Set(selected.filter((link) => link.crossrefTarget).map((link) => link.id))
    for (const [id, destinations] of groups) {
      if (!this.eligible(id, this.crossref, destinations)) continue
      const xref = eligible.has(id) && this.eligible(id, true, destinations)
      for (const loc of this.usages.get(id) ?? []) {
        if (loc.crossref && !xref) continue
        const file = this.canonical(loc.uri)
        // A merged reader contributes only the bindings collected from its render.
        if (this.suppressed.has(file) || this.omitted(loc) || (file === this.target && this.host) || resolved.has(place(file, loc.range))) continue
        result.set(place(file, loc.range), { uri: loc.uri, range: loc.range })
      }
    }
    return [...result.values()]
  }

  // Every participating source owns the links its complete render resolves, including those outside a line cut.
  private completeSources(includesFor: IncomingOptions['includesFor']): void {
    const files = new Set<string>()
    const selected = new Set<string>()
    if (this.id && (this.host || this.unresolved)) for (const file of this.readersById.get(this.id) ?? []) files.add(file)
    for (const merge of this.merges.values()) for (const link of merge.links) {
      if (!this.selected(link)) continue
      selected.add(this.destination(link))
      for (const file of this.readersById.get(link.id) ?? []) files.add(file)
    }
    const discover = (merge: Merge) => {
      for (const link of merge.links) {
        if (!this.matches(link) && !selected.has(this.destination(link))) continue
        for (const ancestor of link.ancestors) files.add(this.canonical(ancestor))
        files.add(this.canonical(link.source.uri))
        files.add(this.canonical(link.declaration.uri))
      }
    }
    for (const merge of this.merges.values()) {
      discover(merge)
      for (const file of merge.files) if (this.snapshots.has(file)) files.add(file)
    }
    // A completed source cannot start another walk beyond the original readers' include graphs.
    const reached = new Set(this.sources.keys())
    for (const file of files) {
      if (!reached.has(file)) continue
      const source = this.sources.get(file)
      if (!source || this.merges.has(file)) continue
      const uri = this.snapshots.get(file) ?? file
      const options = this.snapshots.has(file) && !mayInclude(source) ? undefined : includesFor(uri)
      if (this.snapshots.has(file) && (!options?.resolver || !mayInclude(source))) {
        this.merges.set(file, { reader: file, files: new Set(), links: standaloneBindings(this.index, uri, source) })
      } else {
        const model = this.deferred.get(file)?.build() ?? (this.snapshots.has(file) ? readerModel(source, options)
          : referenceModel(source, replayOptions(source, this.replays.get(file), options)))
        if (model.crossref?.merged) {
          this.recordSuppression(file, model)
          this.add(uri, model)
        } else this.merges.set(file, { reader: file, files: new Set(), links: renderedReferences(uri, model) })
      }
      discover(this.merges.get(file)!)
    }
  }

  private retained(existing: Location[], links: RenderedReference[]): Location[] {
    if (!this.merged) {
      const other = new Set<string>()
      const declarations = new Set(this.includeDeclaration && this.id ? this.declarations.get(this.id)?.map((token) =>
        place(this.canonical(token.uri), token.range)) : undefined)
      if (this.host && this.id && this.includeDeclaration) {
        const owner = this.canonical(this.host.uri ?? this.uri)
        const competing = new Set<string>()
        for (const merge of this.merges.values()) if (merge.files.has(owner)) {
          competing.add(merge.reader)
          for (const sibling of merge.files) competing.add(sibling)
        }
        for (const token of this.declarations.get(this.id) ?? []) {
          const file = this.canonical(token.uri)
          if (file !== owner && competing.has(file)) other.add(place(file, token.range))
        }
      }
      for (const link of links) {
        if (this.matches(link)) continue
        const file = this.canonical(link.source.uri)
        const at = place(file, link.source.range)
        const key = place(file, this.hidden.keys.get(at) ?? link.key)
        if (!declarations.has(at)) other.add(at)
        if (!declarations.has(key)) other.add(key)
      }
      const mergedUsages = new Set<string>()
      for (const token of [...this.index.usageTokens(), ...this.refreshed.usageTokens()]) {
        const file = this.canonical(token.uri)
        if (this.suppressed.has(file) && !declarations.has(place(file, token.range))) mergedUsages.add(place(file, token.range))
      }
      return existing.filter((loc) => {
        const file = this.canonical(loc.uri)
        return !mergedUsages.has(place(file, loc.range)) && !this.omitted(loc) && !other.has(place(file, loc.range))
      })
    }
    const winners = new Set(links)
    const suppressed = new Set<string>()
    for (const link of this.merges.get(this.target)?.links ?? []) {
      if (!winners.has(link)) suppressed.add(place(this.canonical(link.source.uri), link.source.range))
    }
    return existing.map((loc) => this.inBuffer(this.adjusted(loc, this.target), true))
      .filter((loc) => !suppressed.has(place(this.canonical(loc.uri), loc.range)))
  }

  private refresh(existing: Location[]): Location[] {
    if (!this.stale.size) return existing
    for (const inventory of [this.usages, this.declarations]) {
      for (const [id, tokens] of inventory) inventory.set(id, tokens.filter((token) => !this.stale.has(this.canonical(token.uri))))
    }
    for (const token of this.refreshed.tokens()) {
      if (!token.declaration || (token.kind !== 'heading' && token.kind !== 'caption')) continue
      if (!this.declarations.has(token.key)) this.declarations.set(token.key, [])
      this.declarations.get(token.key)!.push(token)
    }
    for (const token of this.refreshed.usageTokens()) {
      if (token.kind !== 'heading' || (token.opaque && !token.decoded) || token.localDrop || token.hiddenUsage) continue
      if (!this.usages.has(token.key)) this.usages.set(token.key, [])
      this.usages.get(token.key)!.push(token)
    }
    this.standaloneHosts = undefined
    if (this.merged || !this.id) return existing
    if (this.unresolved) return existing
    const kept = existing.filter((loc) => !this.stale.has(this.canonical(loc.uri)))
    if (!this.eligible(this.id)) return kept
    const host = this.host
    const target = host ? new Set([this.canonical(host.uri ?? this.uri) + '\u0000' + host.line + ':' + host.kind]) : undefined
    const xref = this.eligible(this.id, true, target)
    return kept.concat(this.spellingGroup(this.id, xref).filter(loc => this.stale.has(this.canonical(loc.uri))))
  }

  private spellingGroup(id: string, reachable = this.eligible(id, true)): Location[] {
    if (this.crossref && !reachable) return []
    const declarations = this.includeDeclaration ? (this.declarations.get(id) ?? []).filter((entry) =>
      !entry.hiddenDeclaration && !entry.localDrop && (!this.crossref || crossrefReaches(entry)) &&
      (!this.unresolved || this.standaloneDestinations().has(this.hostKey(entry)))) : []
    const usages = (this.usages.get(id) ?? []).filter((token) => !token.crossref || reachable)
    return [...declarations, ...usages].map(({ uri, range }) => ({ uri, range }))
  }

  private localLabels(label: string, links: RenderedReference[]): Location[] {
    const bound = new Set(links.filter((link) => this.canonical(link.source.uri) === this.target)
      .map((link) => place('', link.source.range)))
    const result: Location[] = []
    for (const site of this.root.sites) {
      if (site.kind !== 'linkref' || site.key !== label || !site.keyRange || bound.has(place('', site.range))) continue
      if (site.declaration ? !this.includeDeclaration : site.node && !this.root.crossref?.emits(site.node)) continue
      result.push({ uri: this.uri, range: site.keyRange })
    }
    return result
  }

  private inBuffer(loc: Location, retained = false): Location {
    const file = this.canonical(loc.uri)
    if (retained && !this.buffers.has(file)) return loc
    const open = this.disk.has(file) ? undefined : this.snapshots.get(file)
    return { uri: file === this.target ? this.uri : open ?? loc.uri, range: loc.range }
  }

  combine(existing: Location[], includesFor: IncomingOptions['includesFor'], label?: string): Location[] {
    this.competitors()
    this.completeSources(includesFor)
    existing = this.refresh(existing)
    const links = this.bindings()
    const sources = links.filter((link) => this.selected(link))
    if (label && !sources.length) return this.localLabels(label, links)
    if (!this.merged && this.id && this.unresolved && !sources.length && (this.stale.size || this.suppressed.size)) {
      existing = this.spellingGroup(this.id)
    }
    if (this.unresolved && !sources.length && (this.merged || !this.id ||
      !this.eligible(this.id) && !existing.length)) return this.crossref && !this.merged ? [] : this.retained(existing, links)
    const selected = new Map(sources.map((link) => [this.destination(link), link.declaration]))
    const selectedUsage = !!this.dormant || sources.length > 0
    const result = selectedUsage ? this.standaloneMatches(sources, links) : this.retained(existing, links)
    const seen = new Set(result.map((loc) => place(this.canonical(loc.uri), loc.range)))
    const append = (loc: Location): void => {
      const file = this.canonical(loc.uri)
      const key = place(file, loc.range)
      if (seen.has(key)) return
      seen.add(key)
      result.push(this.inBuffer(loc))
    }
    if (!existing.length && !selectedUsage && this.activated) append(this.activated)
    if (this.includeDeclaration) for (const declaration of selected.values()) append(declaration)
    for (const link of links) {
      const file = this.canonical(link.source.uri)
      const hidden = this.hidden.get(place(file, link.source.range))
      if (selectedUsage) {
        if (!selected.has(this.destination(link))) continue
      } else {
        if (!this.matches(link)) continue
        if (this.host && this.includeDeclaration && !existing.length) append(link.declaration)
      }
      const at = place(file, link.source.range)
      if (seen.has(at) || seen.has(place(file, this.hidden.keys.get(at) ?? link.key))) continue
      const local = this.fallbackKeys.get(at) ?? link.source.range
      const key = selectedUsage && !this.merged && !link.implicit ? this.hidden.keys.get(at) : undefined
      append({ uri: link.source.uri, range: file === this.target ? local : this.snapshots.has(file) ? hidden ?? key ?? link.key : link.source.range })
    }
    return result
  }
}

function readMerges(index: WorkspaceIndex, query: IncomingGroup, includesFor: (uri: string) => IncludeOptions | undefined,
  buffer: (canonical: string) => { uri: string, source: string } | undefined): void {
  const { canonical } = query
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
      if (document.read > known.read!) files.set(file, document)
    }
  }
  for (const [file, document] of files) {
    if (document.disk) query.disk.add(file)
    if (document.read === undefined) query.buffers.add(file)
    query.snapshots.set(file, document.uri)
    query.sources.set(file, document.source)
    if (document.source.startsWith('\uFEFF')) query.bom.add(file)
  }
  query.addRoot()
  const readers = new Map<string, Reader[]>()
  for (const [file, document] of files) {
    if (!mayInclude(document.source) || file === query.target) continue
    const candidates = document.disk ? diskIncludes(file, aliases.get(file)!, includesFor)
      : [{ uri: document.uri, get includes() { return includesFor(document.uri) } }]
    readers.set(file, candidates)
  }
  const active = query.candidates(readers)
  for (const file of active ?? readers.keys()) {
    const candidates = readers.get(file)
    if (!candidates) continue
    // The first merge that reaches the target answers: a link whose root cannot resolve the include hides no other.
    for (const { uri: reader, includes } of candidates) {
      if (includes?.resolver && query.candidate(reader, query.sources.get(file)!, includes)) break
    }
  }
}
