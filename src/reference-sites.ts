import { type Position, type Range } from 'vscode-languageserver-types'
import { parse, parseWithLayout, utf8Length, type Document, type Position as SourcePosition } from './engine.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { CrossrefModel, declaresBlockId, rendersOwnId, VERBATIM, type CrossrefTarget, type XrefCandidate } from './crossref-model.js'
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
  fragmentRange?: Range
  /** A parser-derived heading id with no authored identifier. */
  generated?: boolean
  /** An unbound `[Heading][]` or `[text][Heading]` the engine resolved to a heading; `label` holds the label as written. */
  implicit?: boolean
  /** Authored label position for matching an implicit reference to its standalone token. */
  labelStart?: Position
  /** An unbound label an including render may resolve to a heading. */
  unbound?: boolean
  /** Text before a heading's `#` on its line, for inserting an attribute line inside a container. */
  prefix?: string
  label?: string
  node?: AstNode
  /** An id this document's own render drops, which a file including it may still render. */
  localDrop?: boolean
  /** A block id a `</#id>` reaches: a numbered caption host. Any other block id is a fragment anchor only. */
  xref?: boolean
  localXref?: boolean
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

let lastPlain: ReferenceModel | undefined
let lastSource: string | undefined
let built = 0

/** Test seam: how many models were built so far. */
export function modelsBuilt(): number {
  return built
}

/**
 * The model of `source` without includes, kept for the last source, so the index scan and a rename share one parse.
 * Callers must treat it as read-only.
 */
export function plainModel(source: string): ReferenceModel {
  if (!lastPlain || lastSource !== source) {
    lastPlain = referenceModel(source)
    lastSource = source
  }
  return lastPlain
}

/** With `includes`, crossref sites (ids, scope, collapsed targets) read the merged document the render uses. */
export function referenceModel(source: string, includes?: IncludeOptions): ReferenceModel {
  built += 1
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
  // Headings and hosts spelling a number, by id. Where a code include claims an id only an including file can number,
  // the crossref's target is elected among them.
  type Candidate = XrefCandidate & { site?: ReferenceSite }
  const candidates = new Map<string, Candidate[]>()
  const claimedIds = new Set<string>()
  // A crossref matches by NFC form, so candidates compete by it.
  const compete = (entry: Candidate): void => {
    const form = entry.id.normalize('NFC')
    const known = candidates.get(form)
    if (known) known.push(entry)
    else candidates.set(form, [entry])
  }
  const rawRefs = new RawReferences(text, lineStarts, positionAt)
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
      const xrefTarget = crossref.target(attrId, true)
      const self = host && { id: attrId, pos: host, heading: false }
      const resolved = host !== undefined && xrefTarget?.pos === crossref.hostPos(host)
      // An unresolved numbered code include may draw the number in an including file, unless an earlier heading or
      // numbered host wins the id. A host in an unreferenced footnote is only a fallback: a rendered include beats it.
      const beaten = (): boolean => xrefTarget !== null && self !== undefined && crossref.elect([
        self, { id: crossref.xrefId(attrId) ?? attrId, pos: xrefTarget.pos, heading: xrefTarget.kind === 'heading' },
      ]) !== self
      const claimed = !resolved && numberedInclude(node) && !beaten()
      const xref = numberable && (resolved || claimed)
      const fragment = host !== undefined && crossref.target(attrId, false)?.pos === crossref.hostPos(host)
      // A panel draws its number from its group's caption, any other host (a code include's listing too) from its own.
      const parent = ancestors.at(-1)
      const panel = parent?.type === 'figure_group' && node.type !== 'include' && isPanel(node as Parameters<typeof isPanel>[0])
      const spellsNumber = numberable && numberedCaption(panel ? parent : node)
      const numbered: Candidate | undefined = spellsNumber ? self : undefined
      if (numbered) compete(numbered)
      if (claimed) claimedIds.add(attrId.normalize('NFC'))
      if (authored) {
        const site: ReferenceSite = {
          kind: 'caption', key: attrId, declaration: true, node, range: range(at.start, at.end), keyRange: authored,
          ...(numberable && resolved ? { localXref: true } : {}),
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
        const site: ReferenceSite = {
          kind: 'heading', key: id, declaration: true, node, prefix,
          label: inlineText(children) || id,
          range: range(textStart, at.end),
          keyRange: authored,
          ...(authored ? {} : { generated: true }), ...(xref ? { xref, localXref: true } : {}), ...(fragment ? { fragment } : {}),
        }
        sites.push(site)
        if (own) compete({ id, pos: own as SourcePosition, heading: true, site })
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
        const close = unescapedClose(text, keyStart, at.end)
        sites.push({ kind: 'footnote', key: id, declaration: false, node, range: range(at.start, at.end), keyRange: close < 0 ? null : range(keyStart, close) })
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
        // The key is folded, so the label is read off its own brackets: it closes at the first unescaped `]`.
        const lineStart = lineStarts[lineIndex]!
        const open = text.indexOf('[', positionAt(at.start).line === lineIndex ? at.start : lineStart)
        const close = open < 0 ? -1 : unescapedClose(text, open + 1, at.end)
        if (close < 0 || text[close + 1] !== ':' || positionAt(open).line !== lineIndex) return
        sites.push({ kind: 'linkref', key: normalizeLabel(label), declaration: true, node, range: range(at.start, at.end), keyRange: range(open + 1, close) })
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
          const label = referenceLabel(node, at.start, at.end, rawRefs)
          const rawLabel = label ? text.slice(label.start, label.end) : ref
          const keyRange = label ? range(label.start, label.end) : null
          // The heading an unbound reference reaches is the one a render links: a snippet in a heading moves ids. Every
          // form but the shortcut falls back to a heading (PART 9R R1).
          const resolvedHref = crossref.resolved(node).href
          const target = typeof resolvedHref === 'string' ? resolvedHref : ''
          if (!definedLabels.has(key) && node.refForm !== 'shortcut' && target.startsWith('#')) {
            sites.push({ kind: 'heading', key: target.slice(1), declaration: false, implicit: true, labelStart: keyRange?.start, label: rawLabel, node, range: range(at.start, at.end), keyRange: null })
          } else if (!definedLabels.has(key) && node.refForm !== 'shortcut' && node.type === 'link' && target === '' && crossref.merged) {
            // The merged render leaves it literal: an implicit heading reference that reaches nothing (empty key).
            sites.push({ kind: 'heading', key: '', declaration: false, implicit: true, labelStart: keyRange?.start, label: rawLabel, node, range: range(at.start, at.end), keyRange: null })
          } else {
            const unbound = !definedLabels.has(key) && node.refForm !== 'shortcut'
            sites.push({ kind: 'linkref', key, declaration: false, node, range: range(at.start, at.end), keyRange, unbound })
          }
          return
        }
        if (href.startsWith('#') && href.length > 1) {
          const id = href.slice(1)
          const close = linkTextClose(text, node, at.start + 1, at.end)
          const opener = close < 0 ? null : /^\]\(\s*<?/.exec(text.slice(close, at.end))
          const hash = close + (opener?.[0].length ?? 0)
          const boundary = text[hash + href.length] ?? ''
          const complete = opener?.[0].endsWith('<') ? boundary === '>' : /[\s)]/.test(boundary)
          const fragmentRange = opener && complete && hash + href.length < at.end && text.startsWith(href, hash)
            ? range(hash + 1, hash + href.length) : range(at.start, at.end)
          // Keep the existing rename safety checks independent of navigation.
          const keyStart = text.lastIndexOf(`#${id}`, at.end) + 1
          const keyRange = keyStart > at.start ? range(keyStart, keyStart + id.length) : null
          sites.push({ kind: 'heading', key: id, declaration: false, node, range: range(at.start, at.end), keyRange, fragmentRange })
        }
        return
      }
    }
  }
  walkNodes(doc, visit)
  for (const id of claimedIds) {
    const hosts = candidates.get(id) ?? []
    const first = crossref.elect(hosts)
    for (const { site } of hosts) {
      if (site && site === first?.site) site.xref = true
      else if (site) delete site.xref
    }
  }

  for (const node of doc.children) {
    if (node.type !== 'footnote' || node.pos === undefined) continue
    const label = node.key
    const pos = node.pos
    const start = lineStarts[ownStartLine(pos, lines)]!
    const column = text.indexOf('[^', start)
    const end = lineStarts[ownStartLine(pos, lines) + 1] ?? text.length
    if (column < 0 || column >= end) continue
    const close = unescapedClose(text, column + 2, end)
    if (close < 0 || text[close + 1] !== ':') continue
    sites.push({ kind: 'footnote', key: label, declaration: true, range: range(column, close + 1), keyRange: range(column + 2, close) })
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
 * Where the label of a reference is written, as the parser read it. A link's text closes after its last child. An
 * image has no child spans: its text closes where the source spells the parser's alt text, else the parser's layout
 * record (`rawRef`) gives the label. Null when the source does not hold the bracket the parser read.
 */
function referenceLabel(node: AstNode, start: number, end: number, raw: RawReferences): Span | null {
  const { text } = raw
  const from = start + (node.type === 'image' ? 2 : 1)
  const textClose = node.type === 'image' ? altClose(raw, from, typeof node.alt === 'string' ? node.alt : null, end) : linkTextClose(text, node, from, end)
  if (textClose < 0) return node.type === 'image' ? raw.label(node, start) : null
  if (node.refForm === 'shortcut') return { start: from, end: textClose }
  if (node.refForm === 'collapsed') return text.startsWith('[]', textClose + 1) ? { start: from, end: textClose } : null
  if (text[textClose + 1] !== '[') return null
  const labelClose = unescapedClose(text, textClose + 2, end)
  return labelClose < 0 ? null : { start: textClose + 2, end: labelClose }
}

function linkTextClose(text: string, node: AstNode, from: number, end: number): number {
  const children = Array.isArray(node.children) ? node.children as AstNode[] : []
  let last: number | undefined
  for (let at = children.length - 1; last === undefined && at >= 0; at -= 1) last = children[at]!.pos?.endOffset
  return unescapedClose(text, last === undefined ? from : astOffsetToIndex(text, last), end)
}

// The `]` closing an image's text: its alt text is the bracket content as written, a backslash before ASCII
// punctuation removed (C2-I-074). A line break drops the next line's container prefix (blanks and `>`), so the last
// alt line must follow such a prefix on the image's last text line, at exactly one place. Else -1: the parser decides.
function altClose(raw: RawReferences, from: number, alt: string | null, end: number): number {
  if (alt === null) return -1
  const { text } = raw
  const breakAt = alt.lastIndexOf('\n')
  if (breakAt < 0) return closeAfter(text, from, alt, end)
  const last = alt.slice(breakAt + 1)
  const lineStart = raw.lineStart(raw.positionAt(from).line + alt.split('\n').length - 1)
  if (lineStart === null || lineStart >= end) return -1
  let found = -1
  for (let at = lineStart; at <= lineStart + MAX_PREFIX; at += 1) {
    const close = closeAfter(text, at, last, end)
    if (close >= 0 && found >= 0) return -1
    if (close >= 0) found = close
    if (text[at] !== ' ' && text[at] !== '\t' && text[at] !== '>') return found
  }
  return -1
}

const MAX_PREFIX = 64

// The unescaped `]` right after `value` as the source spells it from `at` (and any blanks), or -1.
function closeAfter(text: string, at: number, value: string, end: number): number {
  for (const char of value) {
    if (text[at] === '\\' && ASCII_PUNCTUATION.test(text[at + 1] ?? '')) at += 1
    if (!text.startsWith(char, at)) return -1
    at += char.length
  }
  while (text[at] === ' ' || text[at] === '\t') at += 1
  return at < end && text[at] === ']' && !escaped(text, at) ? at : -1
}

const ASCII_PUNCTUATION = /^[!-/:-@[-`{-~]$/

interface Span { start: number; end: number }

// The first unescaped `]` in `[from, end)`: only blanks, breaks and container prefixes lie between a link's last child
// and the bracket closing its text, and a label holds no unescaped bracket.
function unescapedClose(text: string, from: number, end: number): number {
  for (let at = text.indexOf(']', from); at >= 0 && at < end; at = text.indexOf(']', at + 1)) if (!escaped(text, at)) return at
  return -1
}

/**
 * The `rawRef` of each image reference, from the parser's layout record. A layout parse costs more than `parse`, so it
 * reads only the lines an image spans, and the whole document only when those lines alone do not yield the image.
 */
class RawReferences {
  readonly #byLines = new Map<string, Map<number, string>>()
  #whole: Map<number, string> | undefined

  constructor(
    readonly text: string, private readonly lineStarts: readonly number[], readonly positionAt: (index: number) => Position,
  ) {}

  lineStart(line: number): number | null {
    return this.lineStarts[line] ?? null
  }

  /** The label span of an image reference, or for a collapsed or shortcut one the span of its text. */
  label(node: AstNode, start: number): Span | null {
    const raw = this.#rawRef(node, start)
    if (raw === undefined || !raw.startsWith('[') || !raw.endsWith(']')) return null
    const span = node.refForm === 'collapsed' ? raw.endsWith('][]') && !escaped(raw, raw.length - 3) ? { start: 1, end: raw.length - 3 } : null
      : node.refForm === 'shortcut' ? { start: 1, end: raw.length - 1 }
        : fullLabelSpan(raw)
    if (!span) return null
    const toSource = this.#mapper(raw, start + 1, this.positionAt(start).line)
    const begin = toSource(span.start)
    const close = toSource(span.end)
    return begin !== null && close !== null && this.text[close] === ']' ? { start: begin, end: close } : null
  }

  #lineEnd(line: number): number {
    const next = this.lineStarts[line + 1]
    return next === undefined ? this.text.length : next - 1
  }

  #rawRef(node: AstNode, start: number): string | undefined {
    const pos = node.pos
    if (pos?.startLine === undefined || pos.endLine === undefined || pos.startOffset === undefined) return undefined
    const first = pos.startLine - 1
    const sliceStart = this.lineStarts[first] ?? 0
    const key = `${first}:${pos.endLine - 1}`
    let refs = this.#byLines.get(key)
    if (!refs) {
      refs = rawRefsOf(this.text.slice(sliceStart, this.#lineEnd(pos.endLine - 1)))
      this.#byLines.set(key, refs)
    }
    const local = refs.get(utf8Length(this.text.slice(sliceStart, start)))
    if (local !== undefined) return local
    this.#whole ??= rawRefsOf(this.text)
    return this.#whole.get(pos.startOffset)
  }

  // A `rawRef` index to the source: a continuation line lost its container prefix at its start only, so an index maps
  // back from its line's end, and the last line ends at the label close. Null when the source does not hold that line.
  #mapper(raw: string, rawStart: number, firstLine: number): (index: number) => number | null {
    const rawLines = raw.split('\n')
    const lastLine = rawLines.length - 1
    let closeEnd = rawStart + raw.length
    if (lastLine > 0) {
      const tail = rawLines[lastLine]!.trimStart()
      const line = firstLine + lastLine
      const lineStart = this.lineStarts[line]
      const at = lineStart === undefined ? -1 : this.text.slice(lineStart, this.#lineEnd(line)).indexOf(tail)
      closeEnd = at < 0 ? -1 : lineStart! + at + tail.length
    }
    return (index) => {
      if (closeEnd < 0) return null
      let line = 0
      let lineStart = 0
      for (let next = raw.indexOf('\n'); next >= 0 && next < index; next = raw.indexOf('\n', next + 1)) {
        line += 1
        lineStart = next + 1
      }
      const anchor = line === lastLine ? closeEnd : this.#lineEnd(firstLine + line)
      return anchor - (rawLines[line]!.length - (index - lineStart))
    }
  }
}

function rawRefsOf(source: string): Map<number, string> {
  const refs = new Map<number, string>()
  try {
    for (const entry of parseWithLayout(source).layout.nodes) if (entry.rawRef !== undefined) refs.set(entry.startOffset, entry.rawRef)
  } catch {
    // A source the parser refuses yields no labels.
  }
  return refs
}

// The `[label]` closing `[text][label]`: a label holds no unescaped `]`, so the last one before it closes the text.
function fullLabelSpan(raw: string): Span | null {
  for (let at = raw.length - 2; at > 0; at -= 1) {
    if (raw[at] !== ']' || escaped(raw, at)) continue
    return raw[at + 1] === '[' ? { start: at + 2, end: raw.length - 1 } : null
  }
  return null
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
