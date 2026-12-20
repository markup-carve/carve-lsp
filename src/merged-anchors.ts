import type { Position } from 'vscode-languageserver-types'
import { walkNodes } from './ast-walk.js'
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
  readonly #answers = new Map<IndexedToken, IndexedToken | null>()
  readonly #files = new Map<string, string>()
  readonly #ambiguous = new Set<IndexedToken>()
  #built = false
  unsafe = false

  constructor(private readonly index: WorkspaceIndex,
    private readonly includesFor: (uri: string) => IncludeOptions | undefined,
    private readonly canonical: (uri: string) => string = uri => uri) {}

  target(token: IndexedToken): IndexedToken | null | undefined {
    if (!this.#built) this.build()
    if (this.#ambiguous.has(token)) this.unsafe = true
    return this.#answers.get(token)
  }

  private file(uri: string): string {
    let file = this.#files.get(uri)
    if (!file) this.#files.set(uri, file = this.canonical(uri))
    return file
  }

  private build(): void {
    this.#built = true
    const roots = this.index.sources().filter(doc => doc.source.includes('{{'))
    if (!roots.length) return
    for (const token of this.index.tokens()) {
      if (token.hostLine === undefined && !token.usageStart) continue
      const uri = this.file(token.uri)
      if (token.usageStart) this.#usages.set(place(uri, token.usageStart), token)
      else {
        const key = `${uri}\0${token.hostLine}\0${token.key}`
        this.#hosts.set(key, this.#hosts.has(key) ? null : token)
      }
    }
    for (const { uri, source } of roots) {
      const options = this.includesFor(uri)
      if (options?.resolver) this.read(uri, source, options)
    }
  }

  private read(uri: string, source: string, options: IncludeOptions): void {
    const model = referenceModel(source, options)
    const tree = model.crossref
    if (!tree?.merged) return
    const file = this.file(uri)
    for (const site of model.sites) {
      if (site.kind !== 'heading' || site.declaration || site.implicit) continue
      const usage = this.#usages.get(place(file, site.range.start))
      if (usage) this.record(usage, tree, uri, source, site.node && tree.anchored(site.node) ? site.key : undefined)
    }
    walkNodes(tree.targets, (node, ancestors) => {
      if (!node.pos || !('file' in node.pos) || !['xref', 'link', 'image'].includes(node.type!)) return
      const at = tree.span(node.pos as SourcePosition)
      if (!at) return
      const usage = this.#usages.get(place(this.file(at.uri), at.range.start))
      if (!usage || !tree.rendered(node)) return
      const href = tree.resolvedTarget(node).href
      const authored = usage.crossref && ancestors.some(parent => parent.type === 'snippet_definition')
      const id = typeof href === 'string' && href.startsWith('#') ? href.slice(1) : authored ? usage.key : undefined
      this.record(usage, tree, uri, source, id)
    })
  }

  private record(usage: IndexedToken, tree: CrossrefModel, uri: string, source: string, id?: string): void {
    const host = id ? tree.target(id, !!usage.crossref) : null
    const at = host && tree.locate(uri, host.pos, source)
    const mapped = at && this.#hosts.get(`${this.file(at.uri)}\0${at.range.start.line}\0${id}`)
    const target = mapped ?? null
    if (host && !target) this.#ambiguous.add(usage)
    if (this.#answers.has(usage) && this.#answers.get(usage) !== target) {
      this.#answers.set(usage, null)
      this.#ambiguous.add(usage)
    } else this.#answers.set(usage, target)
  }
}
