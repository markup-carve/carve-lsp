import { type Position, type Range } from 'vscode-languageserver-types'
import { parse, type Document } from './engine.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { CrossrefModel, declaresBlockId, VERBATIM } from './crossref-model.js'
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
  /** A collapsed `[Heading][]` the engine resolved to a heading; `label` holds its text as written. */
  implicit?: boolean
  /** Text before a heading's `#` on its line, for inserting an attribute line inside a container. */
  prefix?: string
  label?: string
  node?: AstNode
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


export function normalizeLabel(label: string): string {
  return label.replace(/\s+/g, ' ').trim()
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
  const visit = (node: AstNode, ancestors: readonly AstNode[]): boolean | void => {
    const at = span(node)
    // An unreferenced footnote renders nothing, so nothing in it declares an id.
    const anchored = crossref.anchored(node)
    const attrId = anchored ? (node.attrs as { id?: string } | undefined)?.id : undefined
    if (at && attrId && declaresBlockId(node, ancestors)) {
      const authored = blockIdRange(lines, node, attrId, positionAt(at.start))
      if (authored) sites.push({ kind: 'caption', key: attrId, declaration: true, node, range: range(at.start, at.end), keyRange: authored })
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
        sites.push({
          kind: 'heading', key: id, declaration: true, node, prefix,
          label: inlineText(children) || id,
          range: range(textStart, at.end),
          keyRange: authored,
          ...(authored ? {} : { generated: true }),
        })
        return
      }
      case 'xref': {
        if (node.namespace !== 'heading') return
        const target = node.key
        if (typeof target !== 'string') return
        const keyStart = at.start + 3
        const written = text.startsWith('</#', at.start) && text.slice(keyStart, keyStart + target.length) === target
        sites.push({ kind: 'heading', key: target, declaration: false, node, range: range(at.start, at.end), keyRange: written ? range(keyStart, keyStart + target.length) : null })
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
          // The parser's form, not the source text: attributes may follow a collapsed `[label][]`.
          const collapsed = node.refForm === 'collapsed'
          const kids = Array.isArray(node.children) ? node.children as AstNode[] : []
          const lastEnd = kids[kids.length - 1]?.pos?.endOffset
          const label = labelSpan(rawRef, node.refForm, lastEnd === undefined ? undefined : index(lastEnd) - at.start, key)
          const labelStart = at.start + (label?.start ?? 0)
          const rawLabel = label === null ? '' : rawRef.slice(label.start, label.end)
          const written = label !== null && rawLabel !== ''
          const keyRange = written ? range(labelStart, labelStart + rawLabel.length) : null
          // The heading a collapsed reference reaches is the one a render links: a snippet in a heading moves ids.
          const resolvedHref = crossref.resolved(node).href
          const target = typeof resolvedHref === 'string' ? resolvedHref : ''
          if (!definedLabels.has(key) && collapsed && target.startsWith('#')) {
            sites.push({ kind: 'heading', key: target.slice(1), declaration: false, implicit: true, label: rawLabel, node, range: range(at.start, at.end), keyRange: null })
          } else if (!definedLabels.has(key) && collapsed && node.type === 'link' && target === '' && crossref.merged) {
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
 * Where a reference's label is written inside its own span `raw`, as authored (the parser's key folds whitespace).
 * `textEnd` is where the link text ends, when its children carry positions; attributes may follow the reference.
 */
function labelSpan(raw: string, form: unknown, textEnd: number | undefined, key: string): { start: number, end: number } | null {
  const open = raw.startsWith('!') ? 2 : 1
  // An image's alt has no positioned children: its text ends at the bracket matching the opening one.
  const close = textEnd ?? closingBracket(raw, open, true)
  let span: { start: number, end: number } | null = null
  if (close < raw.length && raw[close] === ']') {
    if (form === 'shortcut' && close > open) span = { start: open, end: close }
    else if (form === 'collapsed' && close > open && raw.startsWith('][]', close)) span = { start: open, end: close }
    else if (form === 'full' && raw.startsWith('][', close)) {
      const end = closingBracket(raw, close + 2, false)
      if (end > close + 2 && end < raw.length) span = { start: close + 2, end }
    }
  }
  // The scan cannot see code spans in alt text: a span is a label only when it spells the parsed key.
  if (span && normalizeLabel(raw.slice(span.start, span.end)) === key) return span
  return form === 'full' ? lastLabelSpelling(raw, key) : null
}

// The last `][label]` in the span whose label spells the key: the reference's own label follows its text.
function lastLabelSpelling(raw: string, key: string): { start: number, end: number } | null {
  for (let at = raw.lastIndexOf(']['); at >= 0; at = raw.lastIndexOf('][', at - 1)) {
    const end = closingBracket(raw, at + 2, false)
    if (end < raw.length && normalizeLabel(raw.slice(at + 2, end)) === key) return { start: at + 2, end }
    if (at === 0) break
  }
  return null
}

// The index of the `]` closing text that starts at `from`, skipping backslash escapes; it may span lines. Link text
// nests brackets; a label does not.
function closingBracket(text: string, from: number, nested: boolean): number {
  let depth = 0
  for (let at = from; at < text.length; at++) {
    if (text[at] === '\\') at++
    else if (text[at] === '[' && nested) depth++
    else if (text[at] === ']' && depth-- === 0) return at
  }
  return text.length
}

/**
 * The crossref usage under the cursor. A collapsed reference a merge left literal (empty key) gives way to any
 * construct inside its label, such as a footnote reference, which still renders.
 */
export function crossrefUsageAt(model: ReferenceModel, position: Position): ReferenceSite | null {
  const usage = siteAt(model, position, (site) => site.kind === 'heading' && !site.declaration)
  if (usage?.key === '' && siteAt(model, position, (site) => site !== usage && site.kind !== 'heading' && within(site.range, usage.range)) !== null) return null
  return usage
}

function within(inner: Range, outer: Range): boolean {
  return contains(outer, inner.start) && contains(outer, inner.end)
}

/** Whether the cursor is on a collapsed link reference the standalone parse leaves unbound, which a merge may resolve. */
export function collapsedReferenceAt(model: ReferenceModel, position: Position): boolean {
  const site = siteAt(model, position, (candidate) => candidate.kind === 'linkref' && !candidate.declaration)
  if (site?.node?.type !== 'link' || site.node.refForm !== 'collapsed') return false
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

// The index of the group's closing character, past escapes and quoted values; the end when unclosed.
function skipGroup(text: string, open: number, close: string): number {
  let quote = ''
  for (let at = open + 1; at < text.length; at += 1) {
    const char = text[at]
    if (char === '\\') at += 1
    else if (quote !== '') { if (char === quote) quote = '' }
    else if (close === '}' && (char === '"' || char === "'")) quote = char
    else if (char === close) return at
  }
  return text.length
}

const COMMENT_LINE = /^\s*(?:>\s*)*%%/

function idRange(line: number, token: AttributeToken): Range {
  return { start: { line, character: token.valueStart }, end: { line, character: token.valueEnd } }
}

function inlineText(nodes: AstNode[]): string {
  return nodes.map((node) => {
    if (typeof node.value === 'string') return node.value
    if (node.type === 'soft_break') return ' '
    if (Array.isArray(node.children)) return inlineText(node.children as AstNode[])
    return ''
  }).join('').trim()
}
