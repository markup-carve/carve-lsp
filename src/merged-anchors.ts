import { directives, incomingFiles, scanFileDependencies } from './incoming-files.js'
import { portableIncludePaths } from './include-paths.js'
import { ActiveFiles } from './active-files.js'
import { hostShape } from './host-shape.js'
import type { Position, Range, TextEdit } from 'vscode-languageserver-types'
import { walkNodes } from './ast-walk.js'
import { diskIncludes } from './disk-includes.js'
import { AnchorReplay, implicitReference } from './anchor-replay.js'
import { ResolverRecord, withResolver } from './resolver-record.js'
import type { CrossrefModel } from './crossref-model.js'
import type { Position as SourcePosition } from './engine.js'
import type { IncludeOptions } from './includes.js'
import { referenceModel } from './reference-sites.js'
import type { IndexedToken, WorkspaceIndex } from './workspace-index.js'

type MergeVisitor = (uri: string, source: string, model: ReturnType<typeof referenceModel> | null, options: IncludeOptions,
  stale?: ReadonlySet<string>) => void

function normalized(source: string): string {
  return source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

function place(uri: string, position: Position): string {
  return `${uri}\0${position.line}:${position.character}`
}

/** One request's merged resolutions, including the usages contributed by children. */
export class MergedAnchors {
  readonly #reached = new Set<IndexedToken>()
  readonly #external = new Map<string, IndexedToken>()
  readonly #hosts = new Map<string, IndexedToken | null>()
  readonly #literal = new Set<IndexedToken>()
  readonly #implicit = new Set<IndexedToken>()
  readonly #labels = new Map<string, IndexedToken>()
  readonly #possibleLabels = new Map<string, Set<string>>()
  readonly #localLabels = new Map<string, Set<string>>()
  readonly #loaded = new Set<string>()
  readonly #bound = new Set<string>()
  readonly #usages = new Map<string, IndexedToken>()
  readonly #answers = new Map<IndexedToken, Set<IndexedToken | null>>()
  #active?: ActiveFiles
  readonly #reads = new Map<string, Set<string>>()
  readonly #generated = new Map<string, IndexedToken>()
  readonly #children = new Set<IndexedToken>()
  readonly #own = new Map<IndexedToken, IndexedToken | null>()
  readonly #replays: AnchorReplay[] = []
  readonly #local = new Map<string, IndexedToken>()
  readonly #files = new Map<string, string>()
  readonly #stale = new Set<string>()
  readonly #unsafe = new Set<IndexedToken>()
  #built = false

  constructor(private readonly index: WorkspaceIndex,
    private readonly includesFor: (uri: string) => IncludeOptions | undefined,
    private readonly canonical: (uri: string) => string = uri => uri, private readonly editing = false,
    private readonly openUris?: readonly string[], private readonly buffer?: (file: string) => { uri: string } | undefined,
    private readonly focus?: string | ReadonlySet<string>, private readonly sharedChildren = false) {}

  active(token: IndexedToken): boolean {
    this.#active ??= new ActiveFiles(this.index, uri => this.file(uri), this.openUris, this.buffer)
    return this.#active.active(token)
  }

  linkBase(uri: string): string {
    return this.#active?.linkBase(this.file(uri)) ?? uri
  }

  /** Resolver coordinates omit a leading BOM and only apply to the snapshot read. */
  indexedRange(uri: string, range: Range, stale: ReadonlySet<string> = this.#stale): Range | undefined {
    const child = this.file(uri)
    if (stale.has(child)) return undefined
    if (range.start.line !== 0 || !this.#active?.chosen.get(child)?.source.startsWith('\uFEFF')) return range
    const shift = (pos: Position) => pos.line === 0 ? { line: 0, character: pos.character + 1 } : pos
    return { start: shift(range.start), end: shift(range.end) }
  }

  target(token: IndexedToken): IndexedToken | null | undefined {
    if (!this.#built) this.build()
    if (!this.active(token)) return null
    if (this.#stale.has(this.file(token.uri))) return undefined
    if (this.#own.has(token)) return this.#own.get(token)
    const answers = this.#answers.get(token)
    if (!answers) return this.#children.has(token) ? null : undefined
    let winner: IndexedToken | null = null
    for (const host of answers) {
      if (!host) continue
      if (winner) return null
      winner = host
    }
    return winner
  }

  implicitReaches(usage: IndexedToken, target: IndexedToken): boolean {
    if (!this.#built && !this.editing) this.build()
    return !this.editing && this.#implicit.has(usage) && this.reaches(usage, target)
  }

  alternatives(usage: IndexedToken): ReadonlySet<IndexedToken | null> | undefined {
    return this.#own.has(usage) || this.editing ? undefined : this.#answers.get(usage)
  }

  reaches(usage: IndexedToken, target: IndexedToken): boolean {
    const file = this.file(usage.uri)
    if (this.#reads.get(file)?.has(this.file(target.uri))) return this.#own.get(usage) === target
    return this.#answers.get(usage)?.has(target) ?? false
  }

  own(usage: IndexedToken): boolean {
    return this.#own.has(usage)
  }

  included(uri: string): boolean {
    if (!this.#built) this.build()
    const file = this.file(uri)
    for (const [root, reads] of this.#reads) if (root !== file && reads.has(file)) return true
    return false
  }

  headingLabel(token: IndexedToken): boolean {
    if (token.kind !== 'citation') return false
    if (this.implicitUsage(token)) return true
    return !!token.standaloneLabel && !this.#reads.has(this.file(token.uri))
  }

  private possibleLabel(token: IndexedToken): boolean {
    if (token.standaloneLabel) return true
    if (!token.bracketStart) return false
    let starts = this.#possibleLabels.get(token.uri)
    if (!starts) {
      starts = new Set(this.index.tokens(token.uri).filter(item => item.kind === 'linkref' && item.usageStart)
        .map(item => place(token.uri, item.range.start)))
      this.#possibleLabels.set(token.uri, starts)
    }
    return starts.has(place(token.uri, token.bracketStart))
  }

  implicitUsage(token: IndexedToken): IndexedToken | undefined {
    if (token.declaration || token.citeStart !== undefined) return undefined
    if (token.kind !== 'citation' && !(token.kind === 'linkref' && token.usageStart)) return undefined
    if (!this.index.mayInclude) return undefined
    if (!this.#built && token.kind === 'citation' && !this.possibleLabel(token)) return undefined
    if (!this.#built && token.kind === 'linkref') {
      let keys = this.#localLabels.get(token.uri)
      if (!keys) {
        keys = new Set(this.index.tokens(token.uri).filter(item => item.kind === 'linkref' && item.declaration).map(item => item.key))
        this.#localLabels.set(token.uri, keys)
      }
      if (keys.has(token.key)) return undefined
    }
    if (!this.#built) this.build()
    const file = this.file(token.uri)
    if (token.kind === 'linkref') return this.#implicit.has(token) ? token : undefined
    const label = token.bracketStart && this.#labels.get(place(file, token.bracketStart))
    if (!label || !this.#implicit.has(label)) return undefined
    if (!this.#literal.has(label)) return label
    this.#unsafe.add(token)
    return undefined
  }

  reached(token: IndexedToken): boolean {
    return this.#reached.has(token)
  }

  unsafe(token: IndexedToken): boolean {
    if (!this.#built && (token.kind === 'heading' || token.kind === 'caption' || token.kind === 'citation')) this.build()
    return this.#unsafe.has(token) || this.#stale.has(this.file(token.uri))
  }

  preserves(edits: Map<string, TextEdit[]>): boolean {
    const changes = this.changes(edits)
    return this.#replays.every(replay => replay.preserves(changes))
  }

  /** Whether a label edit leaves every label of the including and included files on its definition. */
  preservesLabels(edits: Map<string, TextEdit[]>, defined: boolean): boolean {
    const changes = this.changes(edits)
    return this.#replays.every(replay => replay.preservesLabels(changes, defined))
  }

  private changes(edits: Map<string, TextEdit[]>): Map<string, TextEdit[]> {
    if (!this.#built) this.build()
    return new Map([...edits].map(([uri, entries]) => [this.file(uri), entries]))
  }

  private file(uri: string): string {
    let file = this.#files.get(uri)
    if (!file) this.#files.set(uri, file = this.canonical(uri))
    return file
  }

  collect(visit: MergeVisitor): void {
    this.build(visit)
  }

  /** Expand a focused lookup without reopening a root already evaluated in this request. */
  expand(): void {
    if (this.focus) this.build(undefined, true)
  }

  private build(visit?: MergeVisitor, expand = false): void {
    this.#built = true
    this.#active ??= new ActiveFiles(this.index, uri => this.file(uri), this.openUris, this.buffer)
    const { chosen, aliases } = this.#active
    const sources = [...chosen.values()]
    if (!sources.some(doc => doc.source.includes('{{'))) return
    const configs = new Map<string, IncludeOptions | undefined>()
    const options = (uri: string) => {
      if (!configs.has(uri)) configs.set(uri, this.includesFor(uri))
      return configs.get(uri)
    }
    const candidates = !expand && this.focus && incomingFiles(this.index, this.#active, this.focus, uri => this.file(uri), options, this.sharedChildren)
    if (candidates && !candidates.size) return
    for (const [file, { uri, source, disk }] of chosen) {
      if (expand && this.#reads.has(file)) continue
      if (!source.includes('{{') || (candidates && !candidates.has(file))) continue
      const includes = directives(this.index, source).filter(item => !item.dependencyOnly)
      if (!includes.length) continue
      const roots = disk ? diskIncludes(file, aliases.get(file)!, options) : [{ uri, includes: options(uri) }]
      const listings = includes.every(item => item.code || item.invalid) && !this.index.tokens(uri).some(t => t.usageStart || t.hostLine !== undefined)
      for (const root of roots) {
        if (!root.includes?.resolver) continue
        if (listings && !this.editsListing(root.uri, source, root.includes)) {
          visit?.(root.uri, source, null, root.includes)
          continue
        }
        this.read(root.uri, source, root.includes, visit)
      }
    }
    this.finish()
  }

  private editsListing(uri: string, source: string, config: IncludeOptions): boolean {
    if (!this.editing) return false
    const base = config.sourcePath && (config.paths ?? portableIncludePaths).toUri(config.sourcePath)
    return scanFileDependencies(this.index, uri, source, false, base).some(edge =>
      edge.kind === 'include' && edge.to && this.#active!.chosen.has(this.file(edge.to)))
  }

  private finish(): void {
    // A child's own merge is authoritative. Otherwise preserve a real local resolution
    // even if a parent shadows the snippet containing the usage.
    for (const usage of this.#children) {
      const file = this.file(usage.uri)
      if (usage.kind === 'linkref' || this.#own.has(usage) || usage.locallyHidden) continue
      const local = this.#local.get(`${file}\0${usage.opaque ? 'heading' : !!usage.crossref}\0${usage.key}`)
      if (local) this.answer(usage, local)
    }
    for (const [usage, answers] of this.#answers) {
      if (answers.size < 2) continue
      this.#unsafe.add(usage)
      for (const target of answers) if (target) this.#unsafe.add(target)
    }
  }

  private load(file: string): void {
    const doc = this.#active!.chosen.get(file)
    if (!doc || this.#loaded.has(file)) return
    this.#loaded.add(file)
    for (const token of this.index.tokens(doc.uri, true)) this.add(token)
  }

  private add(token: IndexedToken): void {
    const uri = this.file(token.uri)
    if (token.kind === 'linkref' && token.declaration) this.#bound.add(uri + '\0' + token.key)
    if (token.usageStart) this.#usages.set(place(uri, token.usageStart), token)
    if (token.kind === 'linkref' && token.usageStart) {
      this.#labels.set(place(uri, token.range.start), token)
    }
    if (token.hostLine === undefined) return
    const line = `${uri}\0${token.hostLine}`
    const key = `${line}\0${token.hostShape ?? token.kind}\0${token.key}`
    const previous = this.#hosts.get(key)
    if (previous !== undefined) {
      if (previous) this.#unsafe.add(previous)
      this.#unsafe.add(token)
    }
    this.#hosts.set(key, previous === undefined ? token : null)
    if (token.generated) this.#generated.set(line, token)
    if (token.kind === 'heading' && !token.localDrop) {
      const key = uri + '\0heading\0' + token.key
      if (!this.#local.has(key)) this.#local.set(key, token)
    }
    if (token.localXref) this.#local.set(`${uri}\0true\0${token.key}`, token)
    if (token.fragment) this.#local.set(`${uri}\0false\0${token.key}`, token)
  }

  private read(uri: string, source: string, options: IncludeOptions,
    visit?: MergeVisitor): void {
    const paths = options.paths ?? portableIncludePaths
    const opened = new Set<string>()
    const stale = new Set<string>()
    const check: NonNullable<IncludeOptions['resolver']> = (path, context) => {
      const result = options.resolver!(path, context)
      if (result.ok && result.watch) {
        const address = paths.toUri(result.watch)
        opened.add(address)
        const child = this.file(address)
        const indexed = this.#active!.chosen.get(child)
        if (indexed && normalized(indexed.source) !== normalized(result.source)) {
          stale.add(child)
          this.#stale.add(child)
        }
      }
      return result
    }
    const reads = this.editing ? new ResolverRecord(check) : undefined
    const model = referenceModel(source, withResolver(options, reads?.recording ?? check))
    visit?.(uri, source, model, options, stale)
    const tree = model.crossref
    if (!tree?.merged) return
    const file = this.file(uri)
    const participants = new Set([file, ...tree.mergedUris().map(child => this.file(child))])
    for (const participant of participants) this.load(participant)
    this.#reads.set(file, participants)
    if (reads) this.#replays.push(new AnchorReplay(file, source, options, reads, [...opened], uri => this.file(uri)))
    for (const site of model.sites) {
      if (site.kind !== 'heading' || site.declaration) continue
      const usage = this.#usages.get(place(file, site.range.start))
      if (usage && site.implicit) {
        if (site.key) this.#implicit.add(usage)
        else this.#literal.add(usage)
      }
      const id = site.node && tree.anchored(site.node) ? site.key : undefined
      if (usage) this.#own.set(usage, this.record(usage, tree, uri, source, id))
    }
    const implicit = implicitReference(tree)
    walkNodes(tree.targets, (node, ancestors) => {
      if (!node.pos || !('file' in node.pos) || !['xref', 'link', 'image'].includes(node.type!)) return
      const at = tree.span(node.pos as SourcePosition)
      if (!at) return
      const child = this.file(at.uri)
      const range = this.indexedRange(at.uri, at.range)
      if (!range) return
      const usage = this.#usages.get(place(child, range.start))
      if (!usage) return
      if (usage.kind === 'linkref') {
        if (!implicit(node) || this.#bound.has(child + '\0' + usage.key) || !tree.rendered(node)) return
        const destination = tree.resolvedTarget(node).href
        if (typeof destination !== 'string' || !destination.startsWith('#')) {
          this.#literal.add(usage)
          return
        }
        this.#implicit.add(usage)
      }
      this.#children.add(usage)
      if (!tree.rendered(node)) return
      const href = tree.resolvedTarget(node).href
      const authored = usage.crossref && ancestors.some(parent => parent.type === 'snippet_definition')
      const id = typeof href === 'string' && href.startsWith('#') ? tree.hrefId(node, href) : authored ? usage.key : undefined
      this.record(usage, tree, uri, source, id)
    })
  }

  private record(usage: IndexedToken, tree: CrossrefModel, uri: string, source: string, id?: string): IndexedToken | null {
    const key = id && usage.crossref ? tree.xrefId(id) ?? id : id
    const host = key ? tree.target(key, !!usage.crossref, usage.kind === 'linkref' || !!usage.opaque) : null
    const at = host && tree.locate(uri, host.pos, source)
    if (!at || this.#stale.has(this.file(at.uri))) return this.answer(usage, null)
    const line = `${this.file(at.uri)}\0${at.range.start.line}`
    const kind = host.kind === 'heading' ? 'heading' : hostShape(tree, tree.rootLines(source), host.pos)
    const target = this.#hosts.get(`${line}\0${kind}\0${key}`) ??
      (host.kind === 'heading' ? this.#generated.get(line) : undefined)
    if (target || this.editing) return this.answer(usage, target ?? null)
    // A readable target outside the index supports navigation, never an edit.
    const address = place(this.file(at.uri), at.range.start) + '\0' + kind
    if (!this.#external.has(address)) this.#external.set(address, {
      ...at, key: key!, xref: tree.target(key!, true)?.pos === host.pos, kind: host.kind === 'heading' ? 'heading' : 'caption', declaration: true, unsafeRename: true,
    })
    return this.answer(usage, this.#external.get(address)!)
  }

  private answer(usage: IndexedToken, target: IndexedToken | null): IndexedToken | null {
    let answers = this.#answers.get(usage)
    if (!answers) this.#answers.set(usage, answers = new Set())
    if (target) this.#reached.add(target)
    answers.add(target)
    return target
  }
}

export function anchorFiles(index: WorkspaceIndex, cursor: IndexedToken, name: string): Set<string> {
  const keys = new Set([cursor.key.normalize(), name.normalize(), cursor.key.normalize().replace(/-\d+$/, '')])
  const files = new Set([cursor.uri])
  for (const token of index.tokens()) {
    if (token.kind !== 'heading' && token.kind !== 'caption') continue
    const key = token.key.normalize()
    if (keys.has(key) || keys.has(key.replace(/-\d+$/, ''))) files.add(token.uri)
  }
  return files
}
