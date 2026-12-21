import { incomingCandidate } from './heading-labels.js'
import { MergedAnchors } from './merged-anchors.js'
import { ActiveFiles } from './active-files.js'
import { type Location, type Position } from 'vscode-languageserver-types'
import { definitionLookup, type DefinitionLookup } from './definition.js'
import { AnchorIdentity } from './anchor-identity.js'
import { type IndexedToken, type WorkspaceIndex } from './workspace-index.js'
import { type IncludeOptions } from './includes.js'

/**
 * `textDocument/definition`: the open document answers, and the workspace index answers what it misses, unless the
 * miss is final - a crossref a merge that ran left unresolved renders as literal text, whatever another file declares.
 */
export function definitionRequest(
  index: WorkspaceIndex,
  uri: string,
  source: string,
  position: Position,
  includes?: IncludeOptions, canonical?: (uri: string) => string, openUris?: readonly string[],
  includesFor?: (uri: string) => IncludeOptions | undefined,
): Location | null {
  const local = definitionLookup(uri, source, position, includes)
  const merged = includesFor && index.mayInclude ? new MergedAnchors(index, includesFor, canonical, false, openUris, undefined, uri) : undefined
  if (local.verbatim && index.tokenAt(uri, position)?.kind !== 'citation') return null
  if (local.inCitation) {
    const nested = index.tokenAt(uri, position)
    if (!nested || nested.declaration || nested.kind === 'linkref') return null
  }
  if (merged && local.citation) {
    const candidate = incomingCandidate(index, uri, position)
    const implicit = candidate && merged.implicitUsage(candidate)
    if (implicit) {
      const host = merged.target(implicit)
      return host ? { uri: host.uri, range: host.range } : null
    }
  }
  const start = local.usage?.start ?? local.hiddenStart
  const token = () => {
    const cursor = includesFor ? incomingCandidate(index, uri, position) ?? null : index.tokenAt(uri, position)
    if (!start || cursor?.kind === 'citation' || cursor?.kind === 'footnote') return cursor
    return index.tokens(uri, true).find(item => item.usageStart?.line === start.line &&
      item.usageStart.character === start.character) ?? cursor
  }
  return workspaceDefinition(index, uri, local, token,
    canonical ? () => new ActiveFiles(index, canonical, openUris) : undefined,
    merged)
}

/**
 * Where a usage goes when its own document's lookup gives `local`: that answer, else the workspace index's. The index
 * token is read only on a miss, since reading it may rescan the document.
 */
export function workspaceDefinition(index: WorkspaceIndex, uri: string, local: DefinitionLookup, tokenAt: () => IndexedToken | null, active?: () => ActiveFiles, merged?: MergedAnchors, anchors?: WorkspaceAnchors): Location | null {
  if (local.hiddenStart && merged) {
    const usage = tokenAt()
    const host = usage?.locallyHidden && merged.target(usage)
    return host ? { uri: host.uri, range: host.range } : null
  }
  if (local.location || local.final) return local.location
  const token = tokenAt()
  // A usage is looked up by its own id, not as the heading whose line holds it, and only in other files: the open
  // document's resolution already found nothing here that it reaches. A citation or footnote written inside the link
  // text is its own token. A crossref reaches a heading or the numbered host, a fragment link the host the render gives the id first.
  if (token && merged && (token.usageStart || token.kind === 'citation' && merged.headingLabel(token))) {
    const host = merged.target(merged.implicitUsage(token) ?? token)
    if (host !== undefined) return host && { uri: host.uri, range: host.range }
  }
  const usage = local.usage
  if (usage !== undefined && (token === null || token.kind === 'heading' || token.kind === 'caption')) {
    if (usage.xref) return crossrefLocation(index, uri, usage.key, active?.(), anchors)
    const files = active?.()
    const candidates = index.definitions('heading', usage.key, uri).filter((found) => found.uri !== uri && !found.localDrop && (!files || files.active(found)))
    // The host its own render gives the id first wins over one that spells it later (a heading in a footnote).
    const target = candidates.find((found) => found.fragment === true) ?? candidates.find((found) => found.kind === 'heading')
    return target ? { uri: target.uri, range: target.range } : null
  }
  // Unmerged, a usage never reaches a declaration its own document's render drops; on a declaration, a merge may.
  if (token?.crossref) return crossrefLocation(index, uri, token.key, active?.(), anchors)
  const candidates = token ? index.definitions(token.kind, token.key, uri).filter((found) => token.declaration || !found.localDrop) : []
  const target = candidates[0]
  return target ? { uri: target.uri, range: target.range } : null
}

export class WorkspaceAnchors {
  readonly #groups = new Map<string, IndexedToken[]>()
  readonly #winners = new Map<string, AnchorIdentity>()

  constructor(tokens: IndexedToken[], files?: ActiveFiles) {
    for (const token of tokens) {
      if (!token.declaration || (token.kind !== 'heading' && token.kind !== 'caption') || files && !files.active(token)) continue
      const form = token.key.normalize()
      const group = this.#groups.get(form) ?? []
      group.push(token)
      this.#groups.set(form, group)
    }
  }

  fallback(uri: string, key: string): IndexedToken | undefined {
    const form = key.normalize()
    let winners = this.#winners.get(form)
    if (!winners) this.#winners.set(form, winners = new AnchorIdentity(this.#groups.get(form) ?? [], key))
    return winners.fallback(uri, key)
  }
}

function crossrefLocation(index: WorkspaceIndex, uri: string, key: string, files?: ActiveFiles, anchors?: WorkspaceAnchors): Location | null {
  const target = (anchors ?? new WorkspaceAnchors(index.tokens(), files)).fallback(uri, key)
  return target ? { uri: target.uri, range: target.range } : null
}
