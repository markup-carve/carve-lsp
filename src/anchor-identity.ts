import type { IndexedToken, ReferenceOrigin } from './workspace-index.js'

type Anchor = Pick<IndexedToken, 'uri' | 'key' | 'crossref'>

/** The merged lookup is final, even on a miss. Undefined means no merge ran. */
export type MergedTarget = (usage: IndexedToken) => IndexedToken | null | undefined

function rank(host: IndexedToken, key: string): number {
  const heading = host.kind === 'heading'
  const order = host.xref ? (heading ? 0 : 1) : heading ? 2 : 3
  return order * 2 + Number(host.key !== key)
}

/** The candidates for one NFC form. Only crossrefs fold, and only after local resolution. */
export class AnchorIdentity {
  readonly #hosts: IndexedToken[]
  readonly #form: string

  constructor(tokens: IndexedToken[], key: string, private readonly merged?: MergedTarget) {
    this.#form = key.normalize()
    this.#hosts = tokens.filter(token => token.declaration && !token.localDrop && this.related(token))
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

  private resolve(usage: Anchor): IndexedToken | string {
    if (usage.crossref) {
      return this.#hosts.find(host => host.uri === usage.uri && host.xref && host.key === usage.key)
        ?? this.fallback(usage.uri, usage.key) ?? '\0' + this.#form
    }
    const exact = this.#hosts.filter(host => host.key === usage.key)
    return exact.find(host => host.uri === usage.uri && host.fragment)
      ?? exact.find(host => host.fragment) ?? exact.find(host => host.kind === 'heading') ?? usage.key
  }

  private identity(token: IndexedToken): IndexedToken | string | null {
    if (token.declaration) return token
    const merged = this.merged?.(token)
    return merged === undefined ? this.resolve(token) : merged
  }

  matches(tokens: IndexedToken[], uri: string, key: string, origin: ReferenceOrigin): IndexedToken[] {
    const target = 'range' in origin ? this.identity(origin as IndexedToken) : this.resolve({ uri, key, crossref: origin.crossref })
    if (target === null) return []
    return tokens.filter(token => this.related(token) && this.identity(token) === target)
  }
}
