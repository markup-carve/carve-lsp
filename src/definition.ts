import { type Location, type Position } from 'vscode-languageserver-types'
import { citationNodes } from './workspace-index.js'
import { parse, type Document, type InlineNode } from './engine.js'
import { ownStartLine } from './tree.js'
import { astColumnToCharacter, sourceLines } from './position.js'
import { smartPunctuationText } from './inline-text.js'
import { includeDefinitionAt } from './include-definition.js'
import { resolveIncludes, v2IncludeConfig, type IncludeOptions } from './includes.js'
import { portableIncludePaths } from './include-paths.js'
import { walkNodes } from './ast-walk.js'
import { crossrefScopeNodes } from './crossref-scope.js'
import { holdsInclude } from './crossref-model.js'
import { citationInUsage, collapsedReferenceAt, crossrefUsageAt, inVerbatim, referenceModel, siteAt, type ReferenceModel, type ReferenceSite } from './reference-sites.js'

/**
 * Go-to-definition for Carve constructs:
 *
 * - Cross-reference  `</#id>`         -> the heading whose generated id is `id`,
 *                                       or the captioned host carrying it
 * - Fragment link    `[text](#id)`     -> same (href starts with `#`)
 * - Footnote ref     `[^name]`         -> the `[^name]:` definition line
 * - Link reference   `[text][ref]`     -> the `[ref]:` definition line
 * - Collapsed ref    `[Heading][]`     -> the heading, when no `[Heading]:` is defined
 * - Citation         `[@key]`          -> the `[@key]:` definition line
 * - Wikilink         `[[Page]]`        -> heading whose text matches Page (best-effort)
 * - Snippet use      `{{ $name }}`     -> the winning `{$name}:` definition, here or in an include
 */
export function definitionAt(
  uri: string,
  source: string,
  position: Position,
  includes?: IncludeOptions,
): Location | null {
  return definitionLookup(uri, source, position, includes).location
}

/**
 * The definition, and whether it is final: a crossref resolved through a merge that ran is the render's answer, a
 * miss included, so no other source (the workspace index) may answer it instead. `usage` is the crossref or fragment link
 * under the cursor.
 */
export function definitionLookup(
  uri: string,
  source: string,
  position: Position,
  includes?: IncludeOptions,
): DefinitionLookup {
  const model = modelAt(source, position, includes)
  const crossref = crossrefUsageAt(model, position)
  // The directive's path opens the included file; a reference in a code include's caption is still a reference.
  const included = crossref ? null : includeDefinitionAt(source, position, includes)
  if (included) return { location: included, final: true }
  const lines = model.lines
  const line = lines[position.line] ?? ''
  if (inVerbatim(model, model.offsetAt(position))) return { location: null, final: false, verbatim: true }

  // 1. Citation [@key] - check before link-ref so `[@foo]` doesn't match as link-ref
  const citationTarget = resolveCitationAt(model, line, position)
  if (citationTarget !== null && !(crossref?.implicit && crossref.key && crossref.labelStart &&
    model.text.lastIndexOf('[', model.offsetAt(position)) + 1 === model.offsetAt(crossref.labelStart))) {
    return { location: locationAtLine(uri, citationTarget), final: true, citation: true }
  }

  // 2. Cross-reference </#id>, fragment link [text](#id), or a collapsed
  //    [Heading][] with no matching definition
  if (crossref) {
    // A usage the render drops (an unreferenced footnote, a shadowed snippet body) reaches nothing anywhere.
    // A citation in its text is no part of the link: the workspace index answers it.
    if (citationInUsage(model, crossref, position)) return { location: null, final: false }
    if (model.crossref && crossref.node && !model.crossref.anchored(crossref.node)) {
      return { location: null, final: true, hiddenStart: model.crossref.merged ? undefined : crossref.range.start }
    }
    const location = crossrefDefinition(uri, source, model, crossref)
    // The column right after the link is the text that follows it.
    const end = crossref.range.end
    const inside = position.line < end.line || position.character < end.character
    const usage = !crossref.implicit && inside ? { usage: { start: crossref.range.start, key: crossref.key, xref: crossref.node?.type === 'xref' } } : {}
    return { location, final: model.crossref?.merged ?? false, ...usage }
  }

  const location = otherDefinition(uri, source, model, line, position, includes)
  if (!location && source.includes(':cite[')) {
    const offset = model.offsetAt(position)
    const nested = siteAt(model, position, site => !site.declaration && site.kind === 'linkref')
    if (citationNodes(model).some(node => node.role === 'use' && node.start <= offset && offset < node.end &&
      (!nested || model.offsetAt(nested.range.start) < node.start || model.offsetAt(nested.range.end) > node.end))) {
      return { location: null, final: false, inCitation: true }
    }
  }
  return { location, final: false }
}

/** A definition and whether it is final; `usage` is the crossref or fragment link under the cursor. */
export interface DefinitionLookup {
  location: Location | null
  final: boolean
  hiddenStart?: Position
  inCitation?: boolean
  citation?: boolean
  verbatim?: boolean
  usage?: { key: string, xref: boolean, start?: Position }
}

/** A document's heading usage lookups, and whether its parse holds an include a resolver would merge. */
export interface UsageDefinitions {
  includes: boolean
  usages: Array<{ position: Position, lookup: DefinitionLookup }>
}

/**
 * The heading usages of a document, each with its lookup, from one model: the merged one when `includes` has a
 * resolver, as go to definition reads a crossref.
 */
export function usageDefinitions(uri: string, source: string, includes?: IncludeOptions): UsageDefinitions {
  return modelDefinitions(uri, source, referenceModel(source, includes?.resolver ? includes : undefined))
}

export function modelDefinitions(uri: string, source: string, model: ReferenceModel): UsageDefinitions {
  // Many usages share a target: each distinct one is located once.
  const located = new Map<string, Location | null>()
  const usages = model.sites.filter((site) => site.kind === 'heading' && !site.declaration && (site.keyRange || site.labelStart))
    .map((site) => {
      const position = site.keyRange?.start ?? site.labelStart!
      const xref = site.node?.type === 'xref'
      // A usage the render drops (an unreferenced footnote, a shadowed snippet body) reaches nothing anywhere.
      if (model.crossref && site.node && !model.crossref.anchored(site.node)) {
        return { position, lookup: { location: null, final: true, hiddenStart: model.crossref.merged ? undefined : site.range.start } }
      }
      const cacheKey = `${site.implicit === true}:${xref}\u0000${site.key}`
      let location = located.get(cacheKey)
      if (location === undefined) {
        location = crossrefDefinition(uri, source, model, site)
        located.set(cacheKey, location)
      }
      const lookup: DefinitionLookup = { location, final: model.crossref?.merged ?? false, usage: { key: site.key, xref } }
      return { position, lookup }
    })
  return { includes: model.doc !== null && holdsInclude(model.doc), usages }
}

/**
 * The reference model for this cursor. Only a reference that can name a heading or block id needs the merged document
 * (a collapsed `[label][]` may resolve only after the merge), so footnotes, citations and snippets skip the merge.
 */
function modelAt(source: string, position: Position, includes: IncludeOptions | undefined): ReferenceModel {
  const plain = referenceModel(source)
  if (!includes?.resolver) return plain
  const needsMerge = siteAt(plain, position, (site) => site.kind === 'heading' && !site.declaration) !== null ||
    collapsedReferenceAt(plain, position)
  return needsMerge ? referenceModel(source, includes) : plain
}

function otherDefinition(
  uri: string,
  source: string,
  model: ReferenceModel,
  line: string,
  position: Position,
  includes: IncludeOptions | undefined,
): Location | null {
  // 3. Footnote reference [^name]
  const footnote = siteAt(model, position, (site) => site.kind === 'footnote')
  if (footnote) {
    const target = model.sites.find((site) => site.kind === 'footnote' && site.declaration && site.key === footnote.key)
    return target ? locationAtLine(uri, target.range.start.line) : null
  }

  // 4. Link reference [text][ref] or collapsed [ref][]
  const linkref = siteAt(model, position, (site) => site.kind === 'linkref' && !site.declaration)
  if (linkref) {
    const target = model.sites.find((site) => site.kind === 'linkref' && site.declaration && site.key === linkref.key)
    return target ? locationAtLine(uri, target.range.start.line) : null
  }

  // 5. Snippet use {{ $name }}: the first definition of the expanded tree wins (C2-N-090).
  const snippet = siteAt(model, position, (site) => site.kind === 'snippet' && !site.declaration)
  if (snippet) return snippetDefinition(uri, source, model, snippet.key, includes)

  // 6. Wikilink [[Page]] (the Wikilinks extension)
  const wikilinkTarget = resolveWikilinkAt(uri, source, model, line, position)
  if (wikilinkTarget !== null) return wikilinkTarget

  return null
}

// ---------------------------------------------------------------------------
// Citation: [@key] or [text; @key] -- navigate to the [@key]: definition line
// ---------------------------------------------------------------------------

function resolveCitationAt(model: ReferenceModel, line: string, position: Position): number | null {
  const lines = model.lines
  // Find all citation groups on the line: [...@key...]
  // A citation key appears after @ inside [...]
  const citationGroupRe = /\[([^\]]*@[^\]]*)\]/g
  for (const m of line.matchAll(citationGroupRe)) {
    const start = m.index!
    const end = start + m[0].length
    if (position.character < start || position.character >= end) continue
    // Extract the key that the cursor is on
    const inner = m[1]!
    // Keys: @key tokens separated by ; optionally prefixed with +/-
    const keyRe = /[+-]?@([\p{L}\p{N}_.:+-]+)/gu
    for (const km of inner.matchAll(keyRe)) {
      // offset of key label relative to full match
      const keyAbsStart = start + 1 + km.index! + 1 // skip '[' then '-?' then '@'
      const keyAbsEnd = keyAbsStart + km[1]!.length
      if (position.character < start + 1 + km.index! || position.character > keyAbsEnd) continue
      const key = km[1]!
      // Find [@key]: definition line
      return findCitationDef(model, lines, key)
    }
  }
  return null
}

function findCitationDef(model: ReferenceModel, lines: string[], key: string): number | null {
  const defRe = new RegExp(`^ {0,3}\\[@${escapeRegExp(key)}\\]:`)
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (defRe.test(line) && !inVerbatim(model, offset + line.indexOf('['))) return i
    offset += line.length + 1
  }
  return null
}

// ---------------------------------------------------------------------------
// Cross-reference: </#id> or [text](#id) -> heading
// ---------------------------------------------------------------------------

/**
 * A crossref, fragment link or collapsed reference, resolved in the crossref model: the merged document when includes
 * merged, so the id the author writes is the id the merge produced (a child heading whose id the parent claimed is
 * renamed, §19 I5; a `#section` include contributes only part of its file), and the target may sit in an included file.
 */
function crossrefDefinition(uri: string, source: string, model: ReferenceModel, site: ReferenceSite): Location | null {
  const crossref = model.crossref
  // A reference in a shadowed snippet body or an unreferenced footnote renders nothing.
  if (!crossref || (site.node && !crossref.anchored(site.node))) return null
  // A crossref reaches a CAPTIONED HOST as well - a figure, a table, a composite figure or one of its panels (PART 9R R4).
  const target = crossref.target(site.key, site.node?.type === 'xref', site.implicit === true)
  if (!target) return null
  // A collapsed reference's key is the heading the render linked by its text (PART 9R R1), formatted labels included.
  if (site.implicit && target.kind !== 'heading') return null
  // A captioned host in the open document has no single definition line (its id sits above it, its caption below):
  // the jump lands on the host's own first line.
  if (target.kind !== 'heading' && (target.pos as { file?: string }).file === undefined) {
    return locationAtLine(uri, ownStartLine(target.pos, crossref.rootLines(source)))
  }
  return crossref.locate(uri, target.pos, source)
}

/**
 * The winning definition: the expanded tree holds the root's definitions and
 * those its includes append, in document order, so the first one there wins.
 */
function snippetDefinition(uri: string, source: string, model: ReferenceModel, name: string, includes: IncludeOptions | undefined): Location | null {
  const local = model.sites.find((site) => site.kind === 'snippet' && site.declaration && site.key === name)
  const config = includes?.resolver ? v2IncludeConfig(includes) : undefined
  if (!config) return local ? { uri, range: local.keyRange! } : null
  let merged: Document
  try {
    merged = parse(source, { includes: config })
  } catch {
    return local ? { uri, range: local.keyRange! } : null
  }
  let pos: { file?: string; startLine?: number; endLine?: number } | undefined
  walkNodes(merged, (node) => {
    if (pos) return false
    if (node.type === 'snippet_definition' && node.name === name) pos = node.pos
  })
  if (pos?.file === undefined) return local ? { uri, range: local.keyRange! } : null
  const child = resolveIncludes(source, includes!).documents.find((document) => document.id === pos!.file)
  if (child?.watch === undefined) return local ? { uri, range: local.keyRange! } : null
  // The marker is the last line of the definition's span (C2-B-236).
  const line = (pos.endLine ?? pos.startLine ?? 1) - 1
  return {
    uri: (includes!.paths ?? portableIncludePaths).toUri(child.watch),
    range: { start: { line, character: 2 }, end: { line, character: 2 + name.length } },
  }
}

type Heading = import('./engine.js').Heading

/** The first heading the engine anchors - list items and referenced footnote bodies included - that matches. */
function findHeading(doc: Document, matches: (heading: Heading) => boolean): Heading | null {
  for (const node of crossrefScopeNodes(doc)) {
    if (node.type === 'heading' && matches(node as unknown as Heading)) return node as unknown as Heading
  }
  return null
}

// ---------------------------------------------------------------------------
// Wikilink [[Page]] -> heading whose text matches Page
// ---------------------------------------------------------------------------

function resolveWikilinkAt(uri: string, source: string, model: ReferenceModel, line: string, position: Position): Location | null {
  const wikilinkRe = /\[\[([^\]|#]+?)(?:[|#][^\]]*)?]]/g
  for (const m of line.matchAll(wikilinkRe)) {
    const start = m.index!
    const end = start + m[0].length
    if (position.character < start || position.character >= end) continue
    const page = m[1]!.trim()
    return findHeadingByText(uri, source, model, page)
  }
  return null
}

function findHeadingByText(uri: string, source: string, model: ReferenceModel, text: string): Location | null {
  if (!model.doc) return null
  const heading = findHeading(model.doc, (candidate) => headingPlainText(candidate.children) === text)
  if (!heading || !heading.pos) return null

  const line = heading.pos.startLine - 1
  return {
    uri,
    range: {
      start: { line, character: 0 },
      // The heading's end column counts codepoints; the range carries UTF-16
      // code units. Without a column at all, 200 stands in for "the whole
      // line", as it did before.
      end: {
        line,
        character:
          heading.pos.endColumn === undefined
            ? 199
            : astColumnToCharacter(sourceLines(source)[line] ?? '', heading.pos.endColumn),
      },
    },
  }
}

function headingPlainText(nodes: InlineNode[]): string {
  let out = ''
  for (const node of nodes) {
    if (node.type === 'text') out += node.value
    else if ('children' in node && Array.isArray(node.children)) {
      out += headingPlainText(node.children as InlineNode[])
    } else if (node.type === 'code') out += node.value
    // An inline literal (§27) renders as visible prose, so it must contribute
    // to the heading text a crossref resolves against.
    else if (node.type === 'literal_inline') out += node.value
    else out += smartPunctuationText(node)
  }
  return out.trim()
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function locationAtLine(uri: string, line: number): Location {
  return {
    uri,
    range: {
      start: { line, character: 0 },
      end: { line, character: 9999 },
    },
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
