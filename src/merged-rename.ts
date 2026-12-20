import { usageDefinitions, type DefinitionLookup } from './definition.js'
import type { IncludeOptions } from './includes.js'
import type { IndexedToken, WorkspaceIndex } from './workspace-index.js'
import type { Position } from 'vscode-languageserver-types'

function start(position: Position): string {
  return `${position.line}:${position.character}`
}

/** Resolve every including document once per edit. A merged id is editable only at a unique authored host. */
export class MergedRename {
  readonly #lookups = new Map<string, Map<string, DefinitionLookup>>()

  constructor(private readonly index: WorkspaceIndex, private readonly includesFor: (uri: string) => IncludeOptions | undefined) {}

  target(token: IndexedToken): IndexedToken | null | undefined {
    const { uri } = token
    let lookups = this.#lookups.get(uri)
    if (!lookups) {
      lookups = new Map()
      this.#lookups.set(uri, lookups)
      const source = this.index.source(uri)
      const options = source?.includes('{{') ? this.includesFor(uri) : undefined
      if (source && options?.resolver) {
        for (const { position, lookup } of usageDefinitions(uri, source, options).usages) {
          if (lookup.final) lookups.set(start(position), lookup)
        }
      }
    }
    const lookup = lookups.get(start(token.range.start))
    if (!lookup) return undefined
    const location = lookup.location
    if (!location) return null
    const hosts = this.index.tokens(location.uri).filter(host => host.declaration &&
      host.hostLine === location.range.start.line && host.key === lookup.usage?.key &&
      (token.crossref ? host.key.normalize() === token.key.normalize() : host.key === token.key))
    return hosts.length === 1 ? hosts[0] : null
  }
}
