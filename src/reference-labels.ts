import { headingLabels, incomingCandidate } from './heading-labels.js'
import { anchorFiles, MergedAnchors } from './merged-anchors.js'
import { type Location, type Position, type Range, type ReferenceContext } from 'vscode-languageserver-types'
import { activeCitationInUsage, captionIdDeclaredAt, listingDeclaredAt, wikilinkAt, citationKeyAt } from './references.js'
import { siteAt, crossrefUsageAt, inVerbatim, referenceModel, type ReferenceModel } from './reference-sites.js'
import type { IndexedToken, WorkspaceIndex } from './workspace-index.js'
import type { IncludeOptions } from './includes.js'
import { sameResolver } from './reference-includes.js'
import { type IncomingOptions } from './references-request.js'

export function labelContext(index: WorkspaceIndex, uri: string, source: string, position: Position, context: ReferenceContext,
  built: () => ReferenceModel, includes?: IncludeOptions, incoming?: IncomingOptions) {
  const cursor = index.tokenAt(uri, position)
  const anchor = index.mayInclude && (cursor?.kind === 'heading' || cursor?.kind === 'caption') ? cursor : undefined
  const focused = anchor?.declaration ? usageToken(index, uri, built(), position) ?? anchor : anchor
  const focus = focused && anchorFiles(index, focused, focused.key)
  const merged = new MergedAnchors(index, incoming?.includesFor ?? sameResolver(includes), incoming?.canonical,
    false, undefined, incoming?.buffer, focus, !!focus)
  const candidate = incoming && incomingCandidate(index, uri, position, cursor)
  const labels = candidate?.kind === 'linkref' && incoming
    ? new MergedAnchors(index, incoming.includesFor, incoming.canonical, false, undefined, incoming.buffer, uri) : merged
  if (candidate?.nestedSpan && candidate !== cursor) return { answer: localReferences(index, uri, candidate, context, labels) }
  const ownLabel = candidate && includes?.resolver && source.includes('{{') &&
    (candidate.kind === 'linkref' || candidate.kind === 'citation') && crossrefUsageAt(built(), position)?.implicit
  const implicit = candidate && !ownLabel && labels.implicitUsage(candidate)
  const innerUsage = implicit && !labels.own(implicit) ? usageToken(index, uri, built(), position) : null
  if (implicit && !labels.own(implicit) && !innerUsage) {
    if (inVerbatim(built(), built().offsetAt(position))) return { answer: [] }
    const nested = citationKeyAt(built(), position)
    if (nested === undefined || cursor?.kind === 'citation' || cursor?.kind === 'linkref' && !rangeSource(source, cursor.range).includes(':cite[')) {
      labels.expand()
      return { answer: index.references('heading', labels.target(implicit)?.key ?? implicit.key, context.includeDeclaration, uri, implicit, labels) }
    }
  }
  const indexed = cursor?.kind === 'citation' && !cursor.declaration && cursor.citeStart === undefined &&
    includes?.resolver && source.includes('{{') && headingLabels(built())(cursor) ? null : cursor
  return { indexed, innerUsage, merged }
}

function localReferences(index: WorkspaceIndex, uri: string, token: IndexedToken, context: ReferenceContext,
  merged: MergedAnchors): Location[] {
  if (token.kind !== 'linkref') return index.references(token.kind, token.key, context.includeDeclaration, uri)
  return index.tokens(uri).filter(item => item.kind === 'linkref' && item.key === token.key &&
    (context.includeDeclaration || !item.declaration) && !merged.implicitUsage(item)).map(item => ({ uri, range: item.range }))
}

export function citationLocations(index: WorkspaceIndex, key: string, declarations: boolean, uri: string,
  current: () => ReferenceModel, includesFor: IncomingOptions['includesFor'], merged?: MergedAnchors): Location[] {
  const labels = new Map<string, (token: IndexedToken) => boolean>()
  const locations: Location[] = []
  for (const token of index.tokens()) {
    if (token.kind !== 'citation' || token.key !== key || (token.declaration && !declarations)) continue
    if (merged?.headingLabel(token)) continue
    const source = index.source(token.uri)
    if (!token.declaration && token.citeStart === undefined && source?.includes('{{')) {
      if (!labels.has(token.uri)) {
        const model = token.uri === uri ? current() : referenceModel(source, includesFor(token.uri))
        labels.set(token.uri, headingLabels(model))
      }
      if (labels.get(token.uri)!(token)) continue
    }
    locations.push({ uri: token.uri, range: token.range })
  }
  return locations
}

// The index holds a usage by its id only: anywhere else inside the usage (`</#`, a link's text) asks for that id (#774).
// Lines break as the index reads them: a lone carriage return is a line break too.
export function rangeSource(source: string, range: Range): string {
  const lines = source.split(/\r\n|\r|\n/, range.end.line + 1).slice(range.start.line)
  if (lines.length === 0) return ''
  lines[lines.length - 1] = lines.at(-1)!.slice(0, range.end.character)
  lines[0] = lines[0]!.slice(range.start.character)
  return lines.join('\n')
}

// A merge may resolve the usage to another id than the standalone index reads; the authored key range is the same.
export function usageToken(index: WorkspaceIndex, uri: string, model: ReferenceModel, position: Position): IndexedToken | null {
  // Verbatim text inside the link text answers nothing, as in the document's own lookup.
  const verbatim = inVerbatim(model, model.offsetAt(position))
  const usage = verbatim ? null : crossrefUsageAt(model, position)
  if (!usage) {
    const heading = model.sites.find((site) => site.kind === 'heading' && site.declaration && site.range.start.line === position.line)
    if (heading && !verbatim) return index.tokens(uri).find((token) => token.kind === 'heading' && token.declaration &&
      token.hostLine === position.line && token.key === heading.key) ?? { uri, kind: 'heading', declaration: true, key: heading.key, range: heading.keyRange ?? heading.range, localDrop: heading.localDrop }
    if (siteAt(model, position, (item) => !item.declaration && item.kind !== 'heading')) return null
    if (!verbatim && wikilinkAt(model.lines[position.line] ?? '', position) !== null) return null
    const host = verbatim ? listingDeclaredAt(model, position.line) : captionIdDeclaredAt(model, position)
    if (!host) return null
    const site = model.sites.find((item) => item.kind === 'caption' && item.declaration && item.key === host.id &&
      item.node && model.crossref?.twin(item.node)?.pos === host.host)
    return site?.keyRange ? index.tokenAt(uri, site.keyRange.start) : null
  }
  if (activeCitationInUsage(model, usage, position)) return null
  if (!usage.keyRange) return { uri, kind: 'heading', declaration: false, key: usage.key, range: usage.range }
  const start = usage.keyRange.start
  const token = index.tokenAt(uri, start)
  return token?.kind === 'heading' && !token.declaration && token.range.start.line === start.line &&
    token.range.start.character === start.character ? token : null
}
