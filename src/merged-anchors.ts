import type { Position, TextEdit } from 'vscode-languageserver-types'
import { walkNodes } from './ast-walk.js'
import { diskIncludes } from './disk-includes.js'
import { AnchorReplay } from './anchor-replay.js'
import { ResolverRecord, withResolver } from './snippet-gate.js'
import type { CrossrefModel } from './crossref-model.js'
import type { Position as SourcePosition } from './engine.js'
import type { IncludeOptions } from './includes.js'
import { referenceModel } from './reference-sites.js'
import type { IndexedToken, WorkspaceIndex } from './workspace-index.js'

function place(uri: string, position: Position): string {
  return `${uri}\0${position.line}:${position.character}`
}

/** One request's merged resolutions, including the usages contributed by children. */
export class MergedAnchors {
  readonly #hosts = new Map<string, IndexedToken | null>()
  readonly #usages = new Map<string, IndexedToken>()
  readonly #answers = new Map<IndexedToken, Set<IndexedToken | null>>()
  readonly #ignored = new Set<string>()
  readonly #generated = new Map<string, IndexedToken>()
  readonly #children = new Set<IndexedToken>()
  readonly #own = new Map<IndexedToken, IndexedToken | null>()
  readonly #replays: AnchorReplay[] = []
  readonly #local = new Map<string, IndexedToken>()
  readonly #files = new Map<string, string>()
  readonly #unsafe = new Set<IndexedToken>()
  #built = false

  constructor(private readonly index: WorkspaceIndex,
    private readonly includesFor: (uri: string) => IncludeOptions | undefined,
    private readonly canonical: (uri: string) => string = uri => uri, private readonly editing = false,
    private readonly openUris?: readonly string[], private readonly buffer?: (file: string) => { uri: string } | undefined) {}

  active(token: IndexedToken): boolean {
    if (!this.#built) this.build()
    return !this.#ignored.has(token.uri)
  }

  target(token: IndexedToken): IndexedToken | null | undefined {
    if (!this.active(token)) return null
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

  alternatives(usage: IndexedToken): ReadonlySet<IndexedToken | null> | undefined {
    return this.#own.has(usage) || this.editing ? undefined : this.#answers.get(usage)
  }

  reaches(usage: IndexedToken, target: IndexedToken): boolean {
    if (this.#own.has(usage)) return this.#own.get(usage) === target
    return this.#answers.get(usage)?.has(target) ?? false
  }

  unsafe(token: IndexedToken): boolean {
    return this.#unsafe.has(token)
  }

  preserves(edits: Map<string, TextEdit[]>): boolean {
    const changes = new Map<string, TextEdit[]>()
    for (const [uri, entries] of edits) changes.set(this.file(uri), entries)
    return this.#replays.every(replay => replay.preserves(changes))
  }

  private file(uri: string): string {
    let file = this.#files.get(uri)
    if (!file) this.#files.set(uri, file = this.canonical(uri))
    return file
  }

  private build(): void {
    this.#built = true
    const sources = this.index.sources()
    const open = new Map(this.openUris?.map(uri => [this.file(uri), uri]))
    const aliases = new Map<string, Set<string>>()
    const chosen = new Map<string, typeof sources[number]>()
    for (const doc of sources) {
      const file = this.file(doc.uri)
      if (doc.disk) aliases.set(file, (aliases.get(file) ?? new Set()).add(doc.uri))
      const prior = chosen.get(file)
      const active = open.get(file) ?? this.buffer?.(file)?.uri
      if (active ? active === doc.uri : !prior || (doc.disk ? prior.disk && prior.read < doc.read : true)) chosen.set(file, doc)
    }
    for (const doc of sources) if (chosen.get(this.file(doc.uri)) !== doc) this.#ignored.add(doc.uri)
    if (!sources.some(doc => doc.source.includes('{{'))) return
    for (const token of this.index.tokens()) if (!this.#ignored.has(token.uri)) this.add(token)
    for (const [file, { uri, source, disk }] of chosen) {
      if (!source.includes('{{')) continue
      const roots = disk ? diskIncludes(file, aliases.get(file)!, this.includesFor) : [{ uri, includes: this.includesFor(uri) }]
      for (const root of roots) if (root.includes?.resolver) this.read(root.uri, source, root.includes)
    }
    this.finish()
  }

  private finish(): void {
    // A child's own merge is authoritative. Otherwise preserve a real local resolution
    // even if a parent shadows the snippet containing the usage.
    for (const usage of this.#children) {
      const file = this.file(usage.uri)
      if (this.#own.has(usage) || usage.locallyHidden) continue
      const local = this.#local.get(`${file}\0${!!usage.crossref}\0${usage.key}`)
      if (local) this.answer(usage, local)
    }
    for (const [usage, answers] of this.#answers) {
      if (answers.size < 2) continue
      this.#unsafe.add(usage)
      for (const target of answers) if (target) this.#unsafe.add(target)
    }
  }

  private add(token: IndexedToken): void {
    const uri = this.file(token.uri)
    if (token.usageStart) this.#usages.set(place(uri, token.usageStart), token)
    if (token.hostLine === undefined) return
    const line = `${uri}\0${token.hostLine}`
    const key = `${line}\0${token.kind}\0${token.key}`
    const previous = this.#hosts.get(key)
    if (previous !== undefined) {
      if (previous) this.#unsafe.add(previous)
      this.#unsafe.add(token)
    }
    this.#hosts.set(key, previous === undefined ? token : null)
    if (token.generated) this.#generated.set(line, token)
    if (token.xref) this.#local.set(`${uri}\0true\0${token.key}`, token)
    if (token.fragment) this.#local.set(`${uri}\0false\0${token.key}`, token)
  }

  private read(uri: string, source: string, options: IncludeOptions): void {
    const reads = this.editing ? new ResolverRecord(options.resolver!) : undefined
    const model = referenceModel(source, reads ? withResolver(options, reads.recording) : options)
    const tree = model.crossref
    if (!tree?.merged) return
    const file = this.file(uri)
    if (reads) this.#replays.push(new AnchorReplay(file, source, options, reads, tree.mergedUris(), uri => this.file(uri)))
    for (const site of model.sites) {
      if (site.kind !== 'heading' || site.declaration || site.implicit) continue
      const usage = this.#usages.get(place(file, site.range.start))
      const id = site.node && tree.anchored(site.node) ? site.key : undefined
      if (usage) this.#own.set(usage, this.record(usage, tree, uri, source, id))
    }
    walkNodes(tree.targets, (node, ancestors) => {
      if (!node.pos || !('file' in node.pos) || !['xref', 'link', 'image'].includes(node.type!)) return
      const at = tree.span(node.pos as SourcePosition)
      if (!at) return
      const usage = this.#usages.get(place(this.file(at.uri), at.range.start))
      if (!usage) return
      this.#children.add(usage)
      if (!tree.rendered(node)) return
      const href = tree.resolvedTarget(node).href
      const authored = usage.crossref && ancestors.some(parent => parent.type === 'snippet_definition')
      const id = typeof href === 'string' && href.startsWith('#') ? href.slice(1) : authored ? usage.key : undefined
      this.record(usage, tree, uri, source, id)
    })
  }

  private record(usage: IndexedToken, tree: CrossrefModel, uri: string, source: string, id?: string): IndexedToken | null {
    const key = id && usage.crossref ? tree.xrefId(id) ?? id : id
    const host = key ? tree.target(key, !!usage.crossref) : null
    const at = host && tree.locate(uri, host.pos, source)
    if (!at) return this.answer(usage, null)
    const line = `${this.file(at.uri)}\0${at.range.start.line}`
    const kind = host.kind === 'heading' ? 'heading' : 'caption'
    const target = this.#hosts.get(`${line}\0${kind}\0${key}`) ??
      (host.kind === 'heading' ? this.#generated.get(line) : undefined)
    return this.answer(usage, target ?? null)
  }

  private answer(usage: IndexedToken, target: IndexedToken | null): IndexedToken | null {
    let answers = this.#answers.get(usage)
    if (!answers) this.#answers.set(usage, answers = new Set())
    answers.add(target)
    return target
  }
}
