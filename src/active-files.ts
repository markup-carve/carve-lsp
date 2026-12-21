import type { IndexedToken, WorkspaceIndex } from './workspace-index.js'

/** One authoritative snapshot per canonical file, with open buffers ahead of disk reads. */
export class ActiveFiles {
  readonly chosen = new Map<string, ReturnType<WorkspaceIndex['sources']>[number]>()
  readonly aliases = new Map<string, Set<string>>()
  readonly #ignored = new Set<string>()

  constructor(index: WorkspaceIndex, resolve: (uri: string) => string, openUris?: readonly string[],
    buffer?: (file: string) => { uri: string } | undefined) {
    const identities = new Map<string, string>()
    const canonical = (uri: string): string => {
      if (!identities.has(uri)) identities.set(uri, resolve(uri))
      return identities.get(uri)!
    }
    const sources = index.sources()
    const open = new Map(openUris?.map(uri => [canonical(uri), uri]))
    const aliases = this.aliases
    const chosen = this.chosen
    for (const doc of sources) {
      const file = canonical(doc.uri)
      if (doc.disk) aliases.set(file, (aliases.get(file) ?? new Set()).add(doc.uri))
      const prior = chosen.get(file)
      const active = open.get(file) ?? buffer?.(file)?.uri
      if (active ? active === doc.uri : !prior || (doc.disk ? prior.disk && prior.read < doc.read : true)) chosen.set(file, doc)
    }
    for (const doc of sources) if (chosen.get(canonical(doc.uri)) !== doc) this.#ignored.add(doc.uri)
  }

  /** Open buffers resolve relative to their editor URI, disk reads to the canonical path. */
  linkBase(file: string): string {
    const doc = this.chosen.get(file)
    return doc && !doc.disk ? doc.uri : file
  }

  active(token: IndexedToken): boolean {
    return !this.#ignored.has(token.uri)
  }
}
