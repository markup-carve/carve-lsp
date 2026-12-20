import { type Position, type Range } from 'vscode-languageserver-types'
import { parse, type Document, type Position as SourcePosition } from './engine.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { CrossrefModel, declaresBlockId, rendersOwnId, VERBATIM, type CrossrefTarget } from './crossref-model.js'
import { isPanel } from './captions.js'
import { type IncludeOptions } from './includes.js'
import { astColumnToCharacter, astOffsetToIndex } from './position.js'
import { ownStartLine } from './tree.js'
import { attributeTokens, lastId, openerAttributesStart, openerFence, type AttributeToken } from './attribute-tokens.js'

export type SiteKind = 'heading' | 'caption' | 'footnote' | 'linkref' | 'snippet'

/**
 * One navigable construct, read off the parsed document rather than the raw
 * text, so nothing inside code, raw blocks or comments counts.
 */
export interface ReferenceSite {
  kind: SiteKind
  /** Heading/caption id, footnote label, normalized link-reference label, or snippet name without `$`. */
  key: string
  declaration: boolean
  /** The whole construct: `</#id>`, `[text](#id)`, `[^n]`, a heading line. */
  range: Range
  /** The identifier as written, or null when it is not written (a generated id, an implicit `[Heading][]`). */
  keyRange: Range | null
  /** A parser-derived heading id with no authored identifier. */
  generated?: boolean
  /** An unbound `[Heading][]` or `[text][Heading]` the engine resolved to a heading; `label` holds the label as written. */
  implicit?: boolean
  /** Text before a heading's `#` on its line, for inserting an attribute line inside a container. */
  prefix?: string
  label?: string
  node?: AstNode
  /** An id this document's own render drops, which a file including it may still render. */
  localDrop?: boolean
  /** A block id a `</#id>` reaches: a numbered caption host. Any other block id is a fragment anchor only. */
  xref?: boolean
  /** A block id whose host a fragment link to it reaches: the first element the render gives the id. */
  fragment?: boolean
  /** A caption that spells a number (`^ Table #: ...`): a document including this one may number it. */
  numberable?: boolean
}

export interface ReferenceModel {
  text: string
  lines: string[]
  doc: Document | null
  /** The tree crossrefs resolve in: the merged document when includes merged, else `doc`. */
  crossref: CrossrefModel | null
  sites: ReferenceSite[]
  /** String index ranges of code, raw, math and comment content. */
  verbatim: Array<{ start: number; end: number }>
  positionAt(index: number): Position
  offsetAt(position: Position): number
}


/** A label as the engine folds it: runs of space, tab and line feed are one space, at the ends none (a no-break space stays). */
export function normalizeLabel(label: string): string {
  return label.replace(/[ \t\n]+/g, ' ').replace(/^ | $/g, '')
}

/** The key a collapsed `[Heading][]` matches heading text by: NFC, collapsed whitespace, case kept (PART 9R R1). */
export function implicitKey(text: string): string {
  return normalizeLabel(text.normalize('NFC'))
}

/** With `includes`, crossref sites (ids, scope, collapsed targets) read the merged document the render uses. */
export function referenceModel(source: string, includes?: IncludeOptions): ReferenceModel {
  const text = source.replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  const lineStarts = [0]
  for (let index = 0; index < text.length; index += 1) if (text[index] === '\n') lineStarts.push(index + 1)
  const positionAt = (index: number): Position => {
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (lineStarts[mid]! <= index) low = mid
      else high = mid - 1
    }
    return { line: low, character: index - lineStarts[low]! }
  }
  const offsetAt = (position: Position): number =>
    Math.min(text.length, (lineStarts[position.line] ?? text.length) + position.character)
  const model: ReferenceModel = { text, lines, doc: null, crossref: null, sites: [], verbatim: [], positionAt, offsetAt }

  let doc: Document
  try {
    doc = parse(text)
  } catch {
    return model
  }
  model.doc = doc
  const crossref = CrossrefModel.of(doc, text, includes)
  model.crossref = crossref
  const index = (offset: number): number => astOffsetToIndex(text, offset)
  const range = (start: number, end: number): Range => ({ start: positionAt(start), end: positionAt(end) })
  const span = (node: AstNode): { start: number; end: number } | null => {
    const pos = node.pos
    if (pos?.startOffset === undefined || pos.endOffset === undefined) return null
    return { start: index(pos.startOffset), end: index(pos.endOffset) }
  }

  // An included file's definitions do not bind the file that includes it.
  const definedLabels = new Set<string>()
  walkNodes(doc, (node) => {
    if (node.type === 'link_reference_definition' && typeof node.key === 'string') definedLabels.add(normalizeLabel(node.key))
  })

  const sites = model.sites
  // Hosts spelling a number, by id. Where a code include claims an id only an including file can number, the host
  // first in crossref scope order is the crossref's target.
  const numberedHosts = new Map<string, Array<{ host: SourcePosition, site?: ReferenceSite }>>()
  const claimedIds = new Set<string>()
  const visit = (node: AstNode, ancestors: readonly AstNode[]): boolean | void => {
    const at = span(node)
    // An unreferenced footnote renders nothing, so nothing in it declares an id.
    const anchored = crossref.anchored(node)
    const attrId = anchored ? (node.attrs as { id?: string } | undefined)?.id : undefined
    // A file including this one may still render an id this document's own render drops (a partial include, a
    // snippet it defines first), so the declaration stays, marked for this document's requests to skip.
    if (at && attrId && declaresBlockId(node, ancestors)) {
      const authored = blockIdRange(lines, node, attrId, positionAt(at.start))
      const localDrop = !rendersOwnId(crossref.resolved(node))
      // Only a captioned host, a panel or a code include can draw a number, and a crossref reaches the first numbered one.
      const numberable = node.caption !== undefined || node.type === 'include' || ancestors.some((ancestor) => ancestor.type === 'figure_group')
      const host = crossref.twin(node)?.pos as SourcePosition | undefined
      // An unresolved numbered code include may draw the number in an including file, unless a heading or an earlier
      // numbered host wins the id. A host in an unreferenced footnote is only a fallback: a rendered include beats it.
      const xrefTarget = crossref.target(attrId, true)
      const winner = xrefTarget !== null && (crossref.reaches(xrefTarget) || !crossref.reachesPos(host)) &&
        (xrefTarget.kind === 'heading' || crossref.precedes(xrefTarget.pos, host))
      const resolved = host !== undefined && xrefTarget?.pos === crossref.hostPos(host)
      const claimed = !resolved && !winner && numberedInclude(node)
      const xref = numberable && (resolved || claimed)
      const fragment = host !== undefined && crossref.target(attrId, false)?.pos === crossref.hostPos(host)
      // A panel draws its number from its group's caption, any other host (a code include's listing too) from its own.
      const parent = ancestors.at(-1)
      const panel = parent?.type === 'figure_group' && node.type !== 'include' && isPanel(node as Parameters<typeof isPanel>[0])
      const spellsNumber = numberable && numberedCaption(panel ? parent : node)
      const numbered = spellsNumber && host ? { host } as { host: SourcePosition, site?: ReferenceSite } : undefined
      // A crossref matches by NFC form, so hosts compete by it.
      const form = attrId.normalize('NFC')
      if (numbered) {
        const hosts = numberedHosts.get(form)
        if (hosts) hosts.push(numbered)
        else numberedHosts.set(form, [numbered])
      }
      if (claimed) claimedIds.add(form)
      if (authored) {
        const site: ReferenceSite = {
          kind: 'caption', key: attrId, declaration: true, node, range: range(at.start, at.end), keyRange: authored,
          ...(localDrop ? { localDrop } : {}), ...(xref ? { xref } : {}), ...(fragment ? { fragment } : {}),
          ...(spellsNumber ? { numberable: true } : {}),
        }
        sites.push(site)
        if (numbered) numbered.site = site
      }
    }
    if (VERBATIM.has(node.type!)) {
      // A listing's caption is markup: only the code above it is verbatim.
      const caption = node.type === 'code_block' ? node.caption as AstNode | undefined : undefined
      const captionAt = caption ? span(caption) : null
      if (at) model.verbatim.push(captionAt ? { start: at.start, end: captionAt.start } : at)
      if (caption) walkNodes(caption, visit)
      return false
    }
    if (!at) return
    switch (node.type) {
      case 'heading': {
        const id = crossref.headingId(node as { attrs?: { id?: string }; generatedId?: string })
        if (!id || !anchored) return
        const children = Array.isArray(node.children) ? node.children as AstNode[] : []
        const first = children.find((child) => child.pos?.startOffset !== undefined)
        const lineIndex = node.pos ? ownStartLine(node.pos, lines) : positionAt(at.start).line
        const lineText = lines[lineIndex] ?? ''
        const prefix = lineText.slice(0, positionAt(at.start).character)
        const authored = authoredId(lines, firstLine(node, lineIndex), lineIndex, id)
        const textStart = first ? index(first.pos!.startOffset!) : at.end
        // Whether the render gives this heading the id a crossref or a fragment link reaches, or an earlier host takes it.
        const own = crossref.twin(node)?.pos
        const owns = (target: CrossrefTarget | null): boolean => own !== undefined && target?.pos === own && crossref.reaches(target)
        const xref = owns(crossref.target(id, true))
        const fragment = owns(crossref.target(id, false))
        sites.push({
          kind: 'heading', key: id, declaration: true, node, prefix,
          label: inlineText(children) || id,
          range: range(textStart, at.end),
          keyRange: authored,
          ...(authored ? {} : { generated: true }), ...(xref ? { xref } : {}), ...(fragment ? { fragment } : {}),
        })
        return
      }
      case 'xref': {
        if (node.namespace !== 'heading') return
        const target = node.key
        if (typeof target !== 'string') return
        const keyStart = at.start + 3
        const written = text.startsWith('</#', at.start) && text.slice(keyStart, keyStart + target.length) === target
        // The engine matches the NFC form and links the anchor's own id (carve-js `resolveXrefs`). An authored copy the
        // render does not resolve (a snippet body) is matched the same way against the target tree.
        const href = crossref.resolved(node).href
        const key = typeof href === 'string' && href.startsWith('#') ? href.slice(1) : crossref.xrefId(target) ?? target
        sites.push({ kind: 'heading', key, declaration: false, node, range: range(at.start, at.end), keyRange: written ? range(keyStart, keyStart + target.length) : null })
        return
      }
      case 'footnote_ref': {
        const id = node.key
        if (typeof id !== 'string') return
        const keyStart = at.start + 2
        const written = text.slice(keyStart, keyStart + id.length) === id
        sites.push({ kind: 'footnote', key: id, declaration: false, node, range: range(at.start, at.end), keyRange: written ? range(keyStart, keyStart + id.length) : null })
        return
      }
      case 'snippet_definition': {
        const name = node.name
        if (typeof name !== 'string') return
        // The marker is the last line of the span; an attribute line above it is part of the node (C2-B-236).
        const lineIndex = positionAt(at.end).line
        const lineStart = lineStarts[lineIndex]!
        if (!text.startsWith(`{$${name}`, lineStart)) return
        const keyStart = lineStart + 2
        sites.push({ kind: 'snippet', key: name, declaration: true, node, range: range(lineStart, at.end), keyRange: range(keyStart, keyStart + name.length) })
        return
      }
      case 'snippet_use': {
        const name = node.name
        if (typeof name !== 'string') return
        const keyStart = text.indexOf('$', at.start) + 1
        const written = keyStart > at.start && text.startsWith(name, keyStart)
        sites.push({ kind: 'snippet', key: name, declaration: false, node, range: range(at.start, at.end), keyRange: written ? range(keyStart, keyStart + name.length) : null })
        return
      }
      case 'link_reference_definition': {
        const label = node.key
        if (typeof label !== 'string') return
        const lineIndex = node.pos ? ownStartLine(node.pos, lines) : positionAt(at.start).line
        const lineText = lines[lineIndex] ?? ''
        const column = lineText.indexOf(`[${label}]:`)
        if (column < 0) return
        const keyStart = lineStarts[lineIndex]! + column + 1
        sites.push({ kind: 'linkref', key: normalizeLabel(label), declaration: true, node, range: range(at.start, at.end), keyRange: range(keyStart, keyStart + label.length) })
        return
      }
      case 'link':
      case 'image': {
        const href = typeof node.href === 'string' ? node.href : ''
        const ref = typeof node.key === 'string' && node.namespace === 'link' ? node.key : undefined
        const rawRef = ref === undefined ? undefined : text.slice(at.start, at.end)
        if (rawRef !== undefined && ref !== undefined) {
          const key = normalizeLabel(ref)
          // Which form it is comes from the parser (attributes may follow a collapsed `[label][]`).
          const label = referenceLabel(text, lines, positionAt, node, at.start, at.end)
          const rawLabel = label ? text.slice(label.start, label.end) : ref
          const keyRange = label ? range(label.start, label.end) : null
          // The heading an unbound reference reaches is the one a render links: a snippet in a heading moves ids. Every
          // form but the shortcut falls back to a heading (PART 9R R1).
          const resolvedHref = crossref.resolved(node).href
          const target = typeof resolvedHref === 'string' ? resolvedHref : ''
          if (!definedLabels.has(key) && node.refForm !== 'shortcut' && target.startsWith('#')) {
            sites.push({ kind: 'heading', key: target.slice(1), declaration: false, implicit: true, label: rawLabel, node, range: range(at.start, at.end), keyRange: null })
          } else if (!definedLabels.has(key) && node.refForm !== 'shortcut' && node.type === 'link' && target === '' && crossref.merged) {
            // The merged render leaves it literal: an implicit heading reference that reaches nothing (empty key).
            sites.push({ kind: 'heading', key: '', declaration: false, implicit: true, label: rawLabel, node, range: range(at.start, at.end), keyRange: null })
          } else {
            sites.push({ kind: 'linkref', key, declaration: false, node, range: range(at.start, at.end), keyRange })
          }
          return
        }
        if (href.startsWith('#') && href.length > 1) {
          const id = href.slice(1)
          const keyStart = text.lastIndexOf(`#${id}`, at.end) + 1
          const keyRange = keyStart > at.start ? range(keyStart, keyStart + id.length) : null
          sites.push({ kind: 'heading', key: id, declaration: false, node, range: range(at.start, at.end), keyRange })
        }
        return
      }
    }
  }
  walkNodes(doc, visit)
  for (const id of claimedIds) {
    const hosts = numberedHosts.get(id) ?? []
    const first = hosts.reduce<typeof hosts[number] | undefined>((best, next) => !best || crossref.precedes(next.host, best.host) ? next : best, undefined)
    for (const { site } of hosts) {
      if (site && site === first?.site) site.xref = true
      else if (site) delete site.xref
    }
  }

  for (const node of doc.children) {
    if (node.type !== 'footnote' || node.pos === undefined) continue
    const label = node.key
    const pos = node.pos
    const start = index(pos.startOffset)
    const column = text.indexOf(`[^${label}]:`, start)
    const lineEnd = text.indexOf('\n', start)
    if (column < 0 || (lineEnd >= 0 && column > lineEnd)) continue
    const keyStart = column + 2
    sites.push({ kind: 'footnote', key: label, declaration: true, range: range(column, keyStart + label.length + 1), keyRange: range(keyStart, keyStart + label.length) })
  }

  sites.sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character)
  return model
}

/**
 * The crossref usage under the cursor. A reference gives way to any construct inside its label, such as a footnote
 * reference, which renders and navigates on its own.
 */
export function crossrefUsageAt(model: ReferenceModel, position: Position): ReferenceSite | null {
  // An implicit reference ends before its end position, which belongs to the text after it.
  const usage = siteAt(model, position, (site) => site.kind === 'heading' && !site.declaration &&
    !(site.implicit === true && samePosition(site.range.end, position)))
  // A construct that ends at the cursor leaves the next character, which is the usage's, under it.
  if (usage && siteAt(model, position, (site) => site !== usage && site.kind !== 'heading' && within(site.range, usage.range) &&
    !samePosition(site.range.end, position)) !== null) return null
  if (usage?.implicit && usage.node && inExtension(model, usage.node, model.offsetAt(position))) return null
  // On the boundary, a construct that starts there wins over the usage that ends there.
  const next = usage && samePosition(usage.range.end, position)
    ? siteAt(model, position, (site) => site !== usage && samePosition(site.range.start, position))
    : null
  if (next) return next.kind === 'heading' && !next.declaration ? next : null
  return usage
}

/** Whether the cursor is on a citation (`:cite[...]`) inside a usage's link text, which navigates on its own. */
export function citationInUsage(model: ReferenceModel, usage: ReferenceSite, position: Position): boolean {
  return usage.node !== undefined && inExtension(model, usage.node, model.offsetAt(position))
}

// Whether the index lies in a citation (`:cite[...]`) inside the link text, which navigates on its own.
function inExtension(model: ReferenceModel, node: AstNode, index: number): boolean {
  let inside = false
  walkNodes(node, (child) => {
    const pos = child.pos
    if (inside || child.type !== 'inline_extension' || child.name !== 'cite' || pos?.startOffset === undefined || pos.endOffset === undefined) return
    inside = index >= astOffsetToIndex(model.text, pos.startOffset) && index < astOffsetToIndex(model.text, pos.endOffset)
  })
  return inside
}

function samePosition(a: Position, b: Position): boolean {
  return a.line === b.line && a.character === b.character
}

function within(inner: Range, outer: Range): boolean {
  return contains(outer, inner.start) && contains(outer, inner.end)
}

/**
 * Whether the cursor is on a collapsed or full link reference the standalone parse leaves unbound, which a merge may
 * resolve to a heading.
 */
export function collapsedReferenceAt(model: ReferenceModel, position: Position): boolean {
  const site = siteAt(model, position, (candidate) => candidate.kind === 'linkref' && !candidate.declaration)
  if (site?.node?.type !== 'link' || site.node.refForm === 'shortcut') return false
  // A label this file defines binds it whatever an include adds.
  return !model.sites.some((other) => other.kind === 'linkref' && other.declaration && other.key === site.key)
}

/** True when the string index lies inside code, raw, math or comment content. */
export function inVerbatim(model: ReferenceModel, index: number): boolean {
  return model.verbatim.some((range) => index >= range.start && index < range.end)
}

/** The innermost site whose range holds the position. */
export function siteAt(model: ReferenceModel, position: Position, filter: (site: ReferenceSite) => boolean = () => true): ReferenceSite | null {
  const hits = model.sites.filter((site) => filter(site) && (contains(site.range, position) || (site.keyRange !== null && contains(site.keyRange, position))))
  hits.sort((a, b) => size(a.range) - size(b.range))
  return hits[0] ?? null
}

export function contains(range: Range, position: Position): boolean {
  if (position.line < range.start.line || position.line > range.end.line) return false
  if (position.line === range.start.line && position.character < range.start.character) return false
  if (position.line === range.end.line && position.character > range.end.character) return false
  return true
}

function size(range: Range): number {
  return (range.end.line - range.start.line) * 1_000_000 + range.end.character - range.start.character
}

// Where a block's authored id is written: its opener or an attribute line of its span.
// A code include becomes its listing only where a merge expands it; a numbered caption already says it is numbered.
function numberedInclude(node: AstNode): boolean {
  return node.type === 'include' && numberedCaption(node)
}

// Cached per host: every panel of a group asks about the group's one caption.
const captionNumbers = new WeakMap<AstNode, boolean>()

function numberedCaption(node: AstNode): boolean {
  if (node.caption === undefined) return false
  let numbered = captionNumbers.get(node)
  if (numbered === undefined) {
    numbered = false
    walkNodes(node.caption as AstNode, (child) => {
      if (child.type === 'caption_number') numbered = true
    })
    captionNumbers.set(node, numbered)
  }
  return numbered
}

function blockIdRange(lines: string[], node: AstNode, id: string, start: Position): Range | null {
  const blockLine = node.pos ? ownStartLine(node.pos, lines) : start.line
  // A paragraph or quote has no opener of its own, whatever its first line looks like.
  const column = node.type === 'paragraph' || node.type === 'block_quote' ? undefined
    : node.pos?.startColumn ? astColumnToCharacter(lines[blockLine] ?? '', node.pos.startColumn) : start.character
  // Inside a quote's span, an attribute line behind its own `>` belongs to the quote's first child.
  // A fenced quote (`::: >`) has no marker of its own, so nothing above it is nested.
  const fenced = /^[\uFEFF \t>]*:{3,}[ \t]*>/.test(lines[blockLine] ?? '')
  const ownDepth = node.type === 'block_quote' && !fenced ? ownQuoteDepth(lines, node.pos) : 0
  const nested = (text: string) => ownDepth > 0 && quoteDepth(text) >= ownDepth
  return authoredId(lines, firstLine(node, blockLine), blockLine, id, column, nested)
}

// The first line of the block's span, its attribute lines included (C2-A-148).
function firstLine(node: AstNode, blockLine: number): number {
  return node.pos?.startLine ? Math.min(blockLine, node.pos.startLine - 1) : blockLine
}

/**
 * The id an author wrote for a block, on its opener or on the attribute lines
 * of its span above it. Null when the id is the parser's own.
 */
function authoredId(
  lines: string[], spanStart: number, blockLine: number, id: string, column?: number, nested: (text: string) => boolean = () => false,
): Range | null {
  // A fence or div opener's trailing attribute block overrides the lines above it.
  const from = column === undefined ? -1 : openerAttributesStart(lines[blockLine] ?? '', column)
  const own = from === -1 ? undefined : lastId(attributeTokens(lines[blockLine]!, from))
  // The parser decides whether the opener's run is valid; a run it rejects leaves the id to the lines above.
  if (own && openerId(lines[blockLine]!, column!) === own.value) return own.value === id ? idRange(blockLine, own) : null
  for (let line = blockLine - 1; line >= spanStart; line -= 1) {
    const text = lines[line]!
    if (COMMENT_LINE.test(text) || nested(text)) continue
    // Quoted values may hold braces, so only the line's end and an opening brace are checked.
    if (!/\}[ \t]*$/.test(text) || !text.includes('{')) return null
    const found = lastId(attributeTokens(text))
    // Another id may belong to a nested block's attribute line (a quote's first child), so keep looking.
    if (found?.value === id) return idRange(line, found)
  }
  return null
}

// The id the parser reads from an opener line alone, closed right below it.
function openerId(line: string, column: number): string | undefined {
  const opener = openerFence(line, column)
  if (!opener) return undefined
  const [block] = parse(`${line.slice(opener.start)}\n${opener.fence}\n`).children as AstNode[]
  return (block?.attrs as { id?: string } | undefined)?.id
}

// The number of quote marks in a line's container prefix.
function quoteDepth(text: string): number {
  return (/^[\uFEFF \t>]*/.exec(text)?.[0].match(/>/g) ?? []).length
}

// A quote's own depth: the marks in front of its start column, plus its own. Its first
// non-attribute line may belong to a nested first child, whose marker would count too.
function ownQuoteDepth(lines: string[], pos: AstNode['pos']): number {
  const line = lines[(pos?.startLine ?? 1) - 1] ?? ''
  const before = pos?.startColumn ? astColumnToCharacter(line, pos.startColumn) : 0
  return quoteMarkers(line.slice(0, before)) + 1
}

// Standalone `>` marks in a container prefix, in one pass: a footnote label (`[^a > b]:`)
// or a marker's attributes (`-{title="x > y"}`) hold none.
function quoteMarkers(prefix: string): number {
  let count = 0
  for (let at = 0; at < prefix.length; at += 1) {
    const char = prefix[at]
    if (char === '{' || prefix.startsWith('[^', at)) {
      at = skipGroup(prefix, at, char === '{' ? '}' : ']')
      continue
    }
    if (char === '>' && /^[\s>]?$/.test(prefix[at - 1] ?? '') && /^[\s>]?$/.test(prefix[at + 1] ?? '')) count += 1
  }
  return count
}

// The index of the group's closing character, past escapes and quoted values; `limit` when unclosed before it.
function skipGroup(text: string, open: number, close: string, limit = text.length): number {
  let quote = ''
  for (let at = open + 1; at < limit; at += 1) {
    const char = text[at]
    if (char === '\\') at += 1
    else if (quote !== '') { if (char === quote) quote = '' }
    else if (close === '}' && (char === '"' || char === "'")) quote = char
    else if (char === close) return at
  }
  return limit
}

const COMMENT_LINE = /^\s*(?:>\s*)*%%/

function idRange(line: number, token: AttributeToken): Range {
  return { start: { line, character: token.valueStart }, end: { line, character: token.valueEnd } }
}

/**
 * Where the label of a reference is spelled: the bracket the parser's key reads, checked against that key, so an
 * attribute run after the reference or a bracket inside its text cannot move it. Null when no bracket spells the key.
 */
function referenceLabel(
  text: string, lines: string[], positionAt: (index: number) => Position, node: AstNode, start: number, end: number,
): { start: number; end: number } | null {
  const key = normalizeLabel(String(node.key))
  const from = start + (text[start] === '!' ? 2 : 1)
  // A continuation line repeats the quote markers of the reference's own line; any further `>` is label text.
  const depth = () => (CONTAINER_PREFIX.exec(lines[positionAt(start).line] ?? '')?.[0].match(/>/g) ?? []).length
  const spells = (spanStart: number, spanEnd: number) => spelledAs(text, spanStart, spanEnd, key, depth)
  if (node.refForm === 'shortcut') return spells(from, end - 1)
  const close = labelClose(text, from, end, textEnd(text, node, from, end, depth))
  if (close < 0) return null
  return node.refForm === 'collapsed'
    ? text.startsWith('][]', close - 2) ? spells(from, close - 2) : null
    : fullLabel(text, from, close, spells)
}

// The label closes right before the attribute run that ends the node. An unquoted attribute value may spell
// `][label]{...}` again, so the walk is forward from where the link text ends; only when that is unknown does it walk
// back from the node end. A long run of candidates is refused, not rescanned.
function labelClose(text: string, from: number, end: number, textEnd: number | null): number {
  const next = (close: number) => textEnd === null ? text.lastIndexOf(']', close - 1) : text.indexOf(']', close + 1)
  let checks = 0
  for (let close = textEnd === null ? text.lastIndexOf(']', end - 1) : text.indexOf(']', textEnd); close >= from && close < end && checks < MAX_RUN_CHECKS; close = next(close)) {
    if (escaped(text, close) || (close + 1 < end && text[close + 1] !== '{')) continue
    checks += 1
    if (attributeRunTo(text, close + 1, end)) return close
  }
  return -1
}

// Where the parser's link text ends: after its last child, or after the source an image's alt text reads from.
function textEnd(text: string, node: AstNode, from: number, end: number, depth: () => number): number | null {
  const children = Array.isArray(node.children) ? node.children as AstNode[] : []
  const last = children.at(-1)?.pos?.endOffset
  const at = last !== undefined ? astOffsetToIndex(text, last) : typeof node.alt === 'string' ? spelledEnd(text, from, node.alt, depth) : from
  return at !== null && at >= from && at < end ? at : null
}

// Where `value` ends when the source from `from` spells it, an escaping backslash, whitespace the parser trims around
// a line break and a continuation line's quote markers (up to the reference line's `depth`, each followed by a blank)
// aside;
// null when it does not.
function spelledEnd(text: string, from: number, value: string, depth: () => number): number | null {
  const blank = (at: number) => text[at] === ' ' || text[at] === '\t'
  let at = from
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char === '\n') while (blank(at)) at += 1
    if (text[at] !== char && text[at] === '\\') at += 1
    if (text[at] !== char) return null
    at += 1
    if (char !== '\n') continue
    for (let markers = depth(); markers > 0; markers -= 1) {
      let marker = at
      while (blank(marker)) marker += 1
      // A `>` the next character does not separate from the text is text.
      if (text[marker] !== '>' || !blank(marker + 1)) break
      at = marker + 1
    }
    while (blank(at) && text[at] !== value[index + 1]) at += 1
  }
  return at
}

const MAX_RUN_CHECKS = 64

// The `[label]` closing at `close` of `[text][label]`: a label holds no unescaped bracket.
function fullLabel(
  text: string, from: number, close: number, spells: (start: number, end: number) => { start: number; end: number } | null,
): { start: number; end: number } | null {
  for (let at = close - 1; at > from; at -= 1) {
    const char = text[at]
    if ((char !== '[' && char !== ']') || escaped(text, at)) continue
    return char === '[' && text[at - 1] === ']' ? spells(at + 1, close) : null
  }
  return null
}

// Whether `[from, end)` is empty or a run of attribute blocks.
function attributeRunTo(text: string, from: number, end: number): boolean {
  let at = from
  while (at < end && text[at] === '{') at = skipGroup(text, at, '}', end) + 1
  return at === end
}

// The span when its text reads as `key`: as written, as a table cell reads it, or without the container prefix (the
// quote markers of `depth` and indentation) of a continuation line.
function spelledAs(
  text: string, start: number, end: number, key: string, depth: () => number,
): { start: number; end: number } | null {
  if (start > end) return null
  const raw = text.slice(start, end)
  const reads = (reading: string) => normalizeLabel(reading) === key
  if (reads(raw)) return { start, end }
  if (raw.includes('\\|') && reads(cellText(raw))) return { start, end }
  if (raw.includes('\n') && reads(raw.replace(new RegExp(`\\n(?:[ \\t]*>){0,${depth()}}[ \\t]*`, 'g'), '\n'))) return { start, end }
  return null
}

// A container prefix: quote markers and list markers, each with its spacing.
const CONTAINER_PREFIX = /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*/

// A table cell's text as its parser reads it: `\|` unescaped outside code spans.
function cellText(raw: string): string {
  let out = ''
  for (let at = 0; at < raw.length;) {
    if (raw[at] === '\\') {
      out += raw[at + 1] === '|' ? '|' : raw.slice(at, at + 2)
      at += 2
    } else if (raw[at] === '`') {
      const after = codeSpanEnd(raw, at, raw.length)
      out += raw.slice(at, after)
      at = after
    } else {
      out += raw[at]
      at += 1
    }
  }
  return out
}

// Past the code span opened by the backtick run at `at`, or past that run when no run of its length closes it.
function codeSpanEnd(text: string, at: number, end: number): number {
  const runEnd = backtickRunEnd(text, at, end)
  for (let scan = text.indexOf('`', runEnd); scan >= 0 && scan < end; scan = text.indexOf('`', scan)) {
    const close = backtickRunEnd(text, scan, end)
    if (close - scan === runEnd - at) return close
    scan = close
  }
  return runEnd
}

function backtickRunEnd(text: string, at: number, end: number): number {
  while (at < end && text[at] === '`') at += 1
  return at
}

function escaped(text: string, at: number): boolean {
  let backslashes = 0
  while (text[at - 1 - backslashes] === '\\') backslashes += 1
  return backslashes % 2 === 1
}

function inlineText(nodes: AstNode[]): string {
  return nodes.map((node) => {
    if (typeof node.value === 'string') return node.value
    if (node.type === 'soft_break') return ' '
    if (Array.isArray(node.children)) return inlineText(node.children as AstNode[])
    return ''
  }).join('').trim()
}
