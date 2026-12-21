import type { MergedAnchors } from './merged-anchors.js'
import type { IndexedToken, ReferenceOrigin } from './workspace-index.js'

type Anchor = Pick<IndexedToken, 'uri' | 'key' | 'crossref' | 'opaque' | 'decoded'>

/** A fallback can exclude one file. Keep the first two distinct files at each priority. */
class Winners {
  readonly headings = new Map<string, IndexedToken>()
  readonly fragments = new Map<string, IndexedToken>()
  heading?: IndexedToken
  fragment?: IndexedToken
  readonly #ranked: IndexedToken[][] = [[], [], [], []]

  add(host: IndexedToken): void {
    const heading = host.kind === 'heading'
    if (heading) {
      this.heading ??= host
      if (!this.headings.has(host.uri)) this.headings.set(host.uri, host)
    }
    if (host.fragment) {
      this.fragment ??= host
      if (!this.fragments.has(host.uri)) this.fragments.set(host.uri, host)
    }
    if (!host.xref && !heading && !host.numberable) return
    const rank = host.xref ? (heading ? 0 : 1) : heading ? 2 : 3
    const pair = this.#ranked[rank]!
    if (pair.length < 2 && pair[0]?.uri !== host.uri) pair.push(host)
  }

  fallback(uri: string, exact?: Winners): IndexedToken | undefined {
    for (const [rank, pair] of this.#ranked.entries()) {
      const preferred = exact ? exact.#ranked[rank] : undefined
      const winner = preferred?.find(host => host.uri !== uri) ?? pair.find(host => host.uri !== uri)
      if (winner) return winner
    }
    return undefined
  }
}

/** The candidates for one NFC form. Only crossrefs fold, and only after local resolution. */
export class AnchorIdentity {
  readonly #all = new Winners()
  readonly #exact = new Map<string, Winners>()
  readonly #local = new Map<string, IndexedToken>()
  readonly #xref = new Map<string, IndexedToken>()
  readonly #form: string

  constructor(tokens: IndexedToken[], key: string, private readonly merged?: MergedAnchors) {
    this.#form = key.normalize()
    for (const host of tokens) {
      if (!host.declaration || host.localDrop || !this.related(host) || merged && !merged.active(host)) continue
      this.#all.add(host)
      const exact = this.#exact.get(host.key) ?? new Winners()
      exact.add(host)
      this.#exact.set(host.key, exact)
      if (host.localXref && !this.#local.has(host.uri)) this.#local.set(host.uri, host)
      if (host.xref && !this.#xref.has(host.uri)) this.#xref.set(host.uri, host)
    }
  }

  related(token: IndexedToken): boolean {
    return (token.kind === 'heading' || token.kind === 'caption') && token.key.normalize() === this.#form
  }

  fallback(uri: string, key: string): IndexedToken | undefined {
    return this.#all.fallback(uri, this.#exact.get(key))
  }

  local(usage: Anchor): IndexedToken | undefined {
    const exact = this.#exact.get(usage.key)
    const winner = usage.crossref ? this.#local.get(usage.uri) : exact?.fragments.get(usage.uri)
    return winner ?? exact?.headings.get(usage.uri)
  }

  resolve(usage: Anchor): IndexedToken | string {
    const exact = this.#exact.get(usage.key)
    if (usage.opaque && !usage.decoded) return exact?.headings.get(usage.uri) ?? usage.key
    const local = this.local(usage)
    if (local) return local
    if (usage.crossref) {
      return this.#all.fallback(usage.uri, exact) ?? this.#xref.get(usage.uri) ?? '\0' + this.#form
    }
    return exact?.fragment ?? exact?.heading ?? usage.key
  }

  private identity(token: IndexedToken): IndexedToken | string | null {
    if (token.declaration) return this.merged && !this.merged.active(token) ? null : token
    const merged = this.merged?.target(token)
    return merged === undefined ? token.locallyHidden ? null : this.resolve(token) : merged
  }

  matches(tokens: IndexedToken[], uri: string, key: string, origin: ReferenceOrigin): IndexedToken[] {
    const target = origin.range ? this.identity(origin) : this.resolve({ uri, key, crossref: origin.crossref })
    if (target === null) {
      const possible = origin.range ? this.merged?.alternatives(origin) : undefined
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
