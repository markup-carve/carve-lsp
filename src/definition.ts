import { type Location, type Position } from 'vscode-languageserver-types'
import { parse, type Document, type InlineNode } from './engine.js'
import { ownStartLine } from './tree.js'
import { astColumnToCharacter, sourceLines } from './position.js'
import { smartPunctuationText } from './inline-text.js'
import { captionTargetById, crossrefTargetById } from './captions.js'
import { includeDefinitionAt } from './include-definition.js'
import { resolveIncludes, v2IncludeConfig, type IncludeOptions } from './includes.js'
import { portableIncludePaths } from './include-paths.js'
import { walkNodes } from './ast-walk.js'
import { anchorHeadingId, crossrefScopeNodes, resolvedNode } from './crossref-scope.js'
import { implicitKey, inVerbatim, referenceModel, siteAt, type ReferenceModel } from './reference-sites.js'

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
  const included = includeDefinitionAt(source, position, includes)
  if (included) return included
  const model = referenceModel(source)
  const lines = model.lines
  const line = lines[position.line] ?? ''
  if (inVerbatim(model, model.offsetAt(position))) return null

  // 1. Citation [@key] - check before link-ref so `[@foo]` doesn't match as link-ref
  const citationTarget = resolveCitationAt(model, line, position)
  if (citationTarget !== null) return locationAtLine(uri, citationTarget)

  // 2. Cross-reference </#id>, fragment link [text](#id), or a collapsed
  //    [Heading][] with no matching definition
  const crossref = siteAt(model, position, (site) => site.kind === 'heading' && !site.declaration)
  if (crossref) {
    const xref = crossref.node?.type === 'xref'
    // With a resolver the merged tree decides: an include can contribute the reference that numbers a root footnote first.
    // A merge that ran answers misses as well as hits; the standalone document answers only when none ran.
    if (!crossref.implicit) {
      const merged = resolveCrossrefAcrossSeam(uri, source, crossref.key, includes, xref)
      if (merged !== undefined) return merged
    }
    const local = crossref.implicit ? headingLocation(uri, source, model, crossref.key, crossref.label) : findHeadingById(uri, source, model, crossref.key, xref)
    if (local) return local
    // 2b. The same reference, satisfied by a heading an include contributed.
    return crossref.implicit ? resolveCrossrefAcrossSeam(uri, source, crossref.key, includes, xref) ?? null : null
  }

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
    const keyRe = /-?@([\p{L}\p{N}_.:+-]+)/gu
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
 * A crossref resolved through the merged document: its target may sit in an
 * INCLUDE, or in the root at a place the includes' references decide.
 *
 * Resolved through the merged document rather than by searching each child's
 * own source, because the id the author writes is the id the MERGE produced: a
 * child heading whose explicit id the parent had already claimed is renamed
 * (§19 I5), and a child pulled in by `#section` contributes only part of
 * itself. Searching child sources would answer for the file on disk and miss
 * both.
 *
 * The location is the child's `watch` path, never its id. An id is whatever
 * the resolver chose, and a virtual-filesystem resolver can return one that
 * looks like a path and opens nothing.
 */
function resolveCrossrefAcrossSeam(
  uri: string,
  source: string,
  targetId: string,
  includes: IncludeOptions | undefined,
  xref: boolean,
): Location | null | undefined {
  if (!includes?.resolver) return undefined

  // One resolution pass: the merged tree and the child sources its positions point into come from the same reads.
  // Resolved after the merge, so a heading carries the id the whole document
  // gives it: a slug is generated against the merged content, and an explicit
  // id the merge renamed is already renamed here.
  const resolution = resolveIncludes(source, includes)
  const merged = resolution.expanded
  if (!merged) return undefined
  // A crossref reaches a CAPTIONED HOST as well - a figure, a table, a
  // composite figure or one of its panels (PART 9R R4) - and reaches it in the
  // open document already. An include seam that resolved only headings would
  // make the target model depend on which file the host sits in.
  const pos =
    findHeadingWithId(merged, targetId)?.pos ??
    (xref ? crossrefTargetById(merged, targetId) : captionTargetById(merged, targetId))?.pos
  if (!pos) return null
  // A target in the root itself sits in the open document.
  const child = pos.file === undefined ? { source, watch: undefined } : resolution.documents.find((document) => document.id === pos.file)
  if (!child || (pos.file !== undefined && child.watch === undefined)) return null

  const childLine = ownStartLine(pos, sourceLines(child.source))
  return {
    uri: child.watch === undefined ? uri : (includes.paths ?? portableIncludePaths).toUri(child.watch),
    range: {
      start: { line: childLine, character: 0 },
      end: {
        line: childLine,
        character:
          pos.endColumn === undefined
            ? 199
            : astColumnToCharacter(sourceLines(child.source)[childLine] ?? '', pos.endColumn),
      },
    },
  }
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

function findHeadingById(uri: string, source: string, model: ReferenceModel, targetId: string, xref: boolean): Location | null {
  const doc = model.doc
  if (!doc) return null
  const heading = headingLocation(uri, source, model, targetId)
  if (!heading) {
    // A crossref reaches a CAPTIONED HOST as well - a figure, a table, a
    // composite figure or one of its panels (PART 9R R4). Only headings were
    // searched here, so `</#fig>` jumped nowhere on a construct that predates
    // composite figures entirely.
    return findCaptionById(uri, source, doc, targetId, xref)
  }
  return heading
}

/** `text`, when given, is a collapsed reference's label, which must spell the heading's text exactly. */
function headingLocation(uri: string, source: string, model: ReferenceModel, targetId: string, text?: string): Location | null {
  const heading = model.doc ? findHeadingWithId(model.doc, targetId) : null
  if (!heading?.pos) return null
  if (text !== undefined && implicitKey(headingPlainText(resolvedNode(model.doc!, heading).children)) !== implicitKey(text)) return null
  const line = ownStartLine(heading.pos, sourceLines(source))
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

/**
 * The host's own first line. A captioned host has no single "definition line"
 * the way a heading does - its id sits on a block-attribute line above it, its
 * caption below it - so the jump lands on the host itself, which is the line an
 * author is looking for.
 */
function findCaptionById(uri: string, source: string, doc: Document, targetId: string, xref: boolean): Location | null {
  const target = xref ? crossrefTargetById(doc, targetId) : captionTargetById(doc, targetId)
  if (!target?.pos) return null
  return locationAtLine(uri, ownStartLine(target.pos, sourceLines(source)))
}

type Heading = import('./engine.js').Heading

/** The first heading the engine anchors - list items and referenced footnote bodies included - that matches. */
function findHeading(doc: Document, matches: (heading: Heading) => boolean): Heading | null {
  for (const node of crossrefScopeNodes(doc)) {
    if (node.type === 'heading' && matches(node as unknown as Heading)) return node as unknown as Heading
  }
  return null
}

function findHeadingWithId(doc: Document, targetId: string): Heading | null {
  return findHeading(doc, (heading) => anchorHeadingId(doc, heading) === targetId)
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
