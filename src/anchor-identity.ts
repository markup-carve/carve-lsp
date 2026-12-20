import type { MergedAnchors } from './merged-anchors.js'
import type { IndexedToken, ReferenceOrigin } from './workspace-index.js'

type Anchor = Pick<IndexedToken, 'uri' | 'key' | 'crossref'>

function rank(host: IndexedToken, key: string): number {
  const heading = host.kind === 'heading'
  const order = host.xref ? (heading ? 0 : 1) : heading ? 2 : 3
  return order * 2 + Number(host.key !== key)
}

/** The candidates for one NFC form. Only crossrefs fold, and only after local resolution. */
export class AnchorIdentity {
  readonly #hosts: IndexedToken[]
  readonly #form: string

  constructor(tokens: IndexedToken[], key: string, private readonly merged?: MergedAnchors) {
    this.#form = key.normalize()
    this.#hosts = tokens.filter(token => token.declaration && !token.localDrop && this.related(token) && (!merged || merged.active(token)))
  }

  related(token: IndexedToken): boolean {
    return (token.kind === 'heading' || token.kind === 'caption') && token.key.normalize() === this.#form
  }

  fallback(uri: string, key: string): IndexedToken | undefined {
    let best: IndexedToken | undefined
    for (const host of this.#hosts) {
      if (host.uri === uri || !(host.xref || host.kind === 'heading' || host.numberable)) continue
      if (!best || rank(host, key) < rank(best, key)) best = host
    }
    return best
  }

  resolve(usage: Anchor): IndexedToken | string {
    if (usage.crossref) {
      return this.#hosts.find(host => host.uri === usage.uri && host.localXref)
        ?? this.#hosts.find(host => host.uri === usage.uri && host.kind === 'heading' && host.key === usage.key)
        ?? this.fallback(usage.uri, usage.key)
        ?? this.#hosts.find(host => host.uri === usage.uri && host.xref) ?? '\0' + this.#form
    }
    const exact = this.#hosts.filter(host => host.key === usage.key)
    return exact.find(host => host.uri === usage.uri && host.fragment)
      ?? exact.find(host => host.uri === usage.uri && host.kind === 'heading')
      ?? exact.find(host => host.fragment) ?? exact.find(host => host.kind === 'heading') ?? usage.key
  }

  private identity(token: IndexedToken): IndexedToken | string | null {
    if (token.declaration) return this.merged && !this.merged.active(token) ? null : token
    const merged = this.merged?.target(token)
    return merged === undefined ? token.locallyHidden ? null : this.resolve(token) : merged
  }

  matches(tokens: IndexedToken[], uri: string, key: string, origin: ReferenceOrigin): IndexedToken[] {
    const target = 'range' in origin ? this.identity(origin as IndexedToken) : this.resolve({ uri, key, crossref: origin.crossref })
    if (target === null) {
      const possible = 'range' in origin ? this.merged?.alternatives(origin as IndexedToken) : undefined
      if (!possible?.size) return []
      const found = new Set<IndexedToken>()
      for (const host of possible) {
        if (!host) continue
        for (const token of this.forHost(tokens, host)) found.add(token)
      }
      return [...found]
    }
    return this.forHost(tokens, target)
  }

  private forHost(tokens: IndexedToken[], target: IndexedToken | string): IndexedToken[] {
    // A merge can disambiguate a generated id. The authored declaration still owns every mapped usage.
    const group = typeof target !== 'string' && !this.related(target)
      ? new AnchorIdentity(tokens, target.key, this.merged) : this
    const matches = tokens.filter(token => {
      if (token.kind === 'linkref') return typeof target !== 'string' && this.merged?.implicitReaches(token, target)
      if (token.kind !== 'heading' && token.kind !== 'caption') return false
      if (token.declaration) return token === target
      const answer = this.merged?.target(token)
      if (answer !== undefined) return typeof target !== 'string' && this.merged!.reaches(token, target)
      return !token.locallyHidden && group.related(token) && group.resolve(token) === target
    })
    if (typeof target !== 'string' && !matches.includes(target)) matches.unshift(target)
    return matches
  }
}
