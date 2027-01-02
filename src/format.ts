/*
 * Conservative Carve formatter.
 *
 * Carve source does not have a canonical serializer, and whitespace that looks
 * cosmetic can be structural: a second blank line detaches captions, trailing
 * blank lines can belong to an unclosed fence, and trailing spaces are content
 * in line blocks. Preserve every source byte except for adding a missing final
 * line ending, and only when the render confirms it changes nothing.
 */

import { render, lint, parse } from './engine.js'
import { colonFenceStructure, type FenceSite } from './colon-fences.js'
import { astColumnToCharacter, astOffsetToIndex, sourceLines } from './position.js'
import { walkNodes } from './ast-walk.js'
import { parsedSource, resolvedDocument } from './parse-cache.js'
import { keepsLevels, keepsOtherLevels, listContent } from './list-move-content.js'
import { attachedBlocks, bareMarkerItem, completedItem, listItems, listTree, markerAttachments, type ItemSite, type TreeItem } from './list-items.js'

export function formatDocument(source: string): string {
  if (source === '' || source.endsWith('\n')) return source
  const formatted = source + (source.includes('\r\n') ? '\r\n' : '\n')
  // An unclosed code block at the end takes the line ending into its content.
  try {
    return render(formatted) === render(source) ? formatted : source
  } catch {
    return source
  }
}

export function formatRange(source: string, startLine: number, endLine: number): string {
  // The capture keeps the endings between the lines, at the odd places; a file with CRLF gets no lone line feed.
  const text = source.split(/(\r\n|\r|\n)/).slice(startLine * 2, endLine * 2 + 1).join('')
  return source.includes('\r\n') ? text.replace(/(?<!\r)\n/g, '\r\n') : text
}

/**
 * Text inserted at the cursor after Enter on a container-shaped line. The part
 * before the first `\n` goes before the cursor and the rest after it: a closer
 * comes back as `\n:::` (cursor line empty), and a colon fence opened in a
 * quote, list item or footnote as `> \n> :::` or `  \n  :::`, so the cursor
 * line already carries the prefix that keeps the body inside the container.
 */
export function continuationPrefix(source: string, line: number): string {
  const lines = sourceLines(source)
  const previous = lines[line - 1] ?? ''
  const cursorBlank = (lines[line] ?? '').trim() === ''
  if (cursorBlank && /^[ \t]*[`~]/.test(previous)) {
    const closer = codeFenceCloser(source, lines, line)
    if (closer) return closer
  }
  if (cursorBlank && previous.includes(':::')) {
    // A bare run may be meant as a closer, so only an opener with a type or title gets one.
    const opener = colonFenceStructure(source).openers.find((site) => site.range.start.line === line - 1 &&
      /\S/.test(previous.slice(site.range.end.character)))
    if (opener) return colonFenceContinuation(source, lines, line, opener)
  }
  if (/^\s*:{3,} [^\s]/.test(previous)) return ''
  const body = cursorBlank ? verbatimBodyLead(source, lines, line) : null
  if (body !== null) return body
  // Only a quote, table or description line continues; skip the parse for anything else.
  if (!/^[ \t]*(?:> |\||: +)/.test(previous)) return ''
  // In a code, raw or comment block only the container prefix before the block continues.
  const verbatim = verbatimColumn(source, lines, line - 1)
  const quote = /^(\s*)((?:> )+)/.exec(verbatim === null ? previous : previous.slice(0, verbatim))
  // Markers past the real levels are text of a paragraph that a quote cannot interrupt (C2-B-024).
  const levels = quote ? Math.min(quote[2]!.length / 2, quoteLevels(lines, line - 1)) : 0
  if (quote) return levels > 0 ? quote[1]! + '> '.repeat(levels) : ''
  if (verbatim !== null && !/^[ \t]*: +/.test(previous.slice(0, verbatim))) return ''
  const table = /^(\s*)\|/.exec(previous)
  if (table) return `${table[1]}| `
  // A description marker is a colon, a run of SPACES, then something. PART 2
  // (MARKER REQUIRES CONTENT, carve#1830, corpus 439) makes a colon followed by
  // only whitespace a paragraph, so there is no description to continue - and a
  // tab separator is not a marker either. The separator run sets the body's
  // content column (corpus 424), so the continuation is as wide as it is rather
  // than always two.
  //
  // The lookahead asks whether the REST OF THE LINE is blank, not whether the
  // next character is non-blank, on purpose: `: ` followed by a tab is the case
  // carve#1836 rules and every engine is still wrong about, so this decides it
  // neither way and keeps the answer it already gave.
  const definition = /^([ \t]*)(: +)(?![ \t]*$)/.exec(previous)
  if (definition) return definition[1]! + ' '.repeat(definition[2]!.length)
  return ''
}

/**
 * The continuation for a colon fence opened on the line above the cursor: the
 * container lead for the cursor line, then the closer when the fence has none.
 * The lead repeats quote markers and turns a list marker or footnote label into
 * the indent its body needs; the parser confirms the body and closer land inside.
 */
function colonFenceContinuation(source: string, lines: string[], line: number, opener: FenceSite): string {
  const lead = containerLead((lines[line - 1] ?? '').slice(0, opener.range.start.character))
  // Judge closedness with the lead on the cursor line: a bare blank line would end a quote.
  const withLead = [...lines.slice(0, line), `${lead}${lines[line] ?? ''}`, ...lines.slice(line + 1)].join('\n')
  const closed = colonFenceStructure(withLead).pairs.some((pair) => pair.opener.range.start.line === line - 1)
  const after = closed ? '' : `\n${lead}${':'.repeat(opener.width)}`
  const completed = [...lines.slice(0, line), `${lead}x${after}${lines[line] ?? ''}`, ...lines.slice(line + 1)].join('\n')
  return bodyInsideFence(completed, line, closed ? null : line + 1) ? lead + after : ''
}

/** The prefix before an opener's `:::` as the lines below must write it: quote markers kept, list markers and labels as indent. */
function containerLead(prefix: string): string {
  return continuationLead(prefix).replace(/(?<=^|[ \t>])(?:[-*.]|[0-9]+[.)]|[A-Za-z]+[.)])(?:\{[^}\n]*\})?(?=[ \t])/g, (marker) => ' '.repeat(marker.length))
}

/** Line `line` opens a paragraph inside the container opened on the line above, closed on `closerLine` when given. */
function bodyInsideFence(completed: string, line: number, closerLine: number | null): boolean {
  const structure = colonFenceStructure(completed)
  if (closerLine !== null && !structure.pairs.some((pair) => pair.opener.range.start.line === line - 1 && pair.closer.range.start.line === closerLine)) return false
  let document: unknown
  try {
    document = parse(completed, { positions: true })
  } catch {
    return false
  }
  const openerLine = sourceLines(completed)[line - 1] ?? ''
  let inside = false
  walkNodes(document, (node, ancestors) => {
    if (node.type !== 'paragraph' || node.pos?.startLine !== line + 1) return
    inside ||= ancestors.some(({ pos }) => pos?.startLine === line && pos.startColumn !== undefined &&
      /^:{3,}/.test(openerLine.slice(astColumnToCharacter(openerLine, pos.startColumn))))
  })
  return inside
}

/** Where the code, raw or comment block holding a line opens: its first line, and the block's offset in it. */
interface CodeSite { line: number; character: number }

/** The lines from `from` to `to` in a code, raw or comment block whose text behind quote markers opens with a space or is blank. */
export function spacedCodeLines(lines: string[], from: number, to: number): ReadonlyMap<number, CodeSite> {
  const inside = new Map<number, CodeSite>()
  const spaced = new Set<number>()
  const tabs = lines.slice(from, to + 1).some((line) => TAB_LED.test(line))
  // Without tabs a line with text moves as far as its block.
  for (let line = from; line <= to; line++) if (/^[ >]*[ \t]+$/.test(lines[line]!) || (tabs && /^[ >]* [^ >\t]/.test(lines[line]!))) spaced.add(line)
  if (spaced.size === 0) return inside
  walkAst(lines.join('\n'), (node) => {
    if (!isVerbatim(node)) return
    const first = node.pos!.startLine! - 1
    const start = astColumnToCharacter(lines[first]!, node.pos!.startColumn ?? 1)
    const character = start + /^[ \t]*/.exec(lines[first]!.slice(start))![0].length
    for (let line = first + 1; line < node.pos!.endLine!; line++) if (spaced.has(line)) inside.set(line, { line: first, character })
  })
  return inside
}

interface AstNode { type?: string; pos?: { startLine?: number; endLine?: number; startColumn?: number }; [key: string]: unknown }

function walkAst(source: string, visit: (node: AstNode) => void): void {
  let document: unknown
  try {
    document = resolvedDocument(source)
  } catch {
    return
  }
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const child of value) walk(child); return }
    if (!value || typeof value !== 'object') return
    visit(value as AstNode)
    for (const [name, child] of Object.entries(value)) if (name !== 'pos' && name !== 'attrs') walk(child)
  }
  walk(document)
}

const VERBATIM_TYPES = new Set(['code_block', 'raw_block', 'comment'])

/** Only a `%%%` comment block is verbatim (C2-A-074); a `%%` or braced comment is inline. */
function isVerbatim(node: AstNode): boolean {
  return VERBATIM_TYPES.has(node.type ?? '') && (node.type !== 'comment' || node.form === 'block') &&
    node.pos?.startLine !== undefined && node.pos.endLine !== undefined
}

/** The UTF-16 column where the code, raw or comment block holding zero-based `line` starts, or null. */
function verbatimColumn(source: string, lines: string[], line: number): number | null {
  let column: number | null = null
  walkAst(source, (node) => {
    const { startLine, endLine, startColumn } = node.pos ?? {}
    // Only a `%%%` comment block is verbatim (C2-A-074); a `%%` or braced comment is inline.
    if (!VERBATIM_TYPES.has(node.type ?? '') || (node.type === 'comment' && node.form !== 'block') || startLine === undefined || endLine === undefined || startColumn === undefined) return
    if (line + 1 < startLine || line + 1 > endLine) return
    const at = astColumnToCharacter(lines[startLine - 1] ?? '', startColumn)
    column = column === null ? at : Math.min(column, at)
  })
  return column
}

/**
 * The text in front of a code, raw or comment block that opens on zero-based `line` behind a list marker or
 * footnote label, with everything but the quote markers as spaces: code loses its indent up to the column of the
 * fence. Null when no such block opens there.
 */
function verbatimOpener(source: string, lines: string[], line: number): string | null {
  const text = lines[line] ?? ''
  if (!text.includes('```') && !text.includes('%%%')) return null
  let lead: string | null = null
  walkNodes(documentOf(source), (node, ancestors) => {
    if (lead !== null || !isVerbatim(node as AstNode) || node.pos!.startLine !== line + 1) return
    const prefix = text.slice(0, astColumnToCharacter(text, node.pos!.startColumn ?? 1))
    const outer = /^[ \t>]*/.exec(prefix)![0].length
    if (outer === prefix.length) return
    const quotes = new Set(ancestors.filter(({ type, pos }) => type === 'block_quote' && pos?.startLine === line + 1)
      .map(({ pos }) => astColumnToCharacter(text, pos!.startColumn ?? 1)))
    let at = outer
    lead = prefix.slice(0, outer)
    // A column is a code point.
    for (const char of prefix.slice(outer)) {
      lead += quotes.has(at) ? '>' : char === '\t' ? '\t' : ' '
      at += char.length
    }
  })
  return lead
}

function documentOf(source: string): unknown {
  try {
    return resolvedDocument(source)
  } catch {
    return null
  }
}

/** The indent for the first line of a block that opens on the marker line above, or null when there is no such block. */
function verbatimBodyLead(source: string, lines: string[], line: number): string | null {
  const lead = verbatimOpener(source, lines, line - 1)
  if (lead === null) return null
  const completed = [...lines.slice(0, line), `${lead}x`, ...lines.slice(line + 1)].join('\n')
  let inside = false
  walkAst(completed, (node) => {
    if (isVerbatim(node) && node.pos!.startLine === line && node.pos!.endLine! > line) inside = true
  })
  return inside ? lead : ''
}

/** How many block quotes hold zero-based `line`, read with text behind its markers. */
function quoteLevels(lines: string[], line: number): number {
  let levels = 0
  walkAst(lines.map((text, index) => (index === line && /^[ \t>]*$/.test(text) ? `${text}x` : text)).join('\n'), (node) => {
    const { startLine, endLine } = node.pos ?? {}
    if (node.type === 'block_quote' && startLine !== undefined && endLine !== undefined && line + 1 >= startLine && line + 1 <= endLine) levels++
  })
  return levels
}

/** Zero-based `line` lies in a code, raw or comment block, fences included. */
function inVerbatim(source: string, line: number): boolean {
  let found = false
  walkAst(source, (node) => {
    const { startLine, endLine } = node.pos ?? {}
    if (VERBATIM_TYPES.has(node.type ?? '') && !(node.type === 'comment' && node.form !== 'block') && startLine !== undefined && endLine !== undefined && line + 1 >= startLine && line + 1 <= endLine) found = true
  })
  return found
}

// Only an indented fence: in a quote or list item the cursor line would need
// the container prefix above a closer, which a single insert cannot place.
const FENCE = /^([ \t]*)(`{3,}|~{3,})/

/**
 * The closer for a code fence opened on the line above the cursor, or ''. The
 * parser decides what the line is: a bare fence closing an open block starts
 * no block, and a block whose last line is already its closer needs none.
 */
function codeFenceCloser(source: string, lines: string[], line: number): string {
  const fence = FENCE.exec(lines[line - 1] ?? '')
  if (!fence) return ''
  const block = codeBlockAt(source, line - 1)
  if (!block) return ''
  const lead = fence[1]!
  const run = fence[2]!
  const closes = (text: string) => {
    const rest = text.trimStart()
    return rest.startsWith(run) && rest.trimEnd().split('').every((c) => c === run[0])
  }
  if (block.endLine > block.startLine && closes(lines[block.endLine - 1] ?? '')) return ''
  const closer = lead + run
  const after = [...lines.slice(0, line), '', closer + (lines[line] ?? ''), ...lines.slice(line + 1)].join('\n')
  return codeBlockAt(after, line - 1)?.endLine === line + 2 ? `\n${closer}` : ''
}

function codeBlockAt(source: string, line: number): { startLine: number; endLine: number } | null {
  let found: { startLine: number; endLine: number } | null = null
  walkAst(source, (node) => {
    const { startLine, endLine } = node.pos ?? {}
    if ((node.type === 'code_block' || node.type === 'raw_block') && startLine === line + 1 && endLine !== undefined) found ??= { startLine, endLine }
  })
  return found
}

/**
 * The edits Enter writes from a `continuationPrefix` result. LSP cannot place the
 * cursor, and clients move it past an insert made at its position, so only the
 * text before the first newline goes at the cursor and a closer goes at the start
 * of the next line. On the last line the whole prefix stays one insert at the cursor.
 */
export function continuationEdits(source: string, position: { line: number; character: number }): ContinuationEdit[] {
  const prefix = continuationPrefix(source, position.line)
  if (prefix === '') return []
  const at = { start: position, end: position }
  const newline = prefix.indexOf('\n')
  const lines = sourceLines(source)
  // The prefix has the indent of the line above, so it takes the place of the indent the editor wrote.
  const indented = newline !== 0 && position.character > 0 && (lines[position.line] ?? '').slice(0, position.character).trim() === ''
  const lead = indented ? { start: { line: position.line, character: 0 }, end: position } : at
  if (newline < 0) return [{ range: lead, newText: prefix }]
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  // On the last line nothing lies after the cursor, and LSP4IJ reverses two inserts at one offset.
  if (position.line + 1 >= lines.length) {
    return indented
      ? [{ range: lead, newText: prefix.slice(0, newline) }, { range: at, newText: prefix.slice(newline).replaceAll('\n', eol) }]
      : [{ range: at, newText: prefix.replaceAll('\n', eol) }]
  }
  const next = { line: position.line + 1, character: 0 }
  const closer: ContinuationEdit = { range: { start: next, end: next }, newText: `${prefix.slice(newline + 1).replaceAll('\n', eol)}${eol}` }
  return newline > 0 ? [{ range: lead, newText: prefix.slice(0, newline) }, closer] : [closer]
}

export interface ContinuationEdit {
  range: { start: { line: number; character: number }; end: { line: number; character: number } }
  newText: string
}

const BULLET = /^([ \t]*)([-*])([ \t]+)/
const BARE_DOT = /^([ \t]*)(\.)([ \t]+)/
const ORDERED = /^([ \t]*)([0-9]+|[A-Za-z]+)([.)])([ \t]+)/
const MARKER_ATTRS = /^([ \t]*(?:[-*.]|(?:[0-9]+|[A-Za-z]+)[.)]))\{[^}\n]*\}[ \t]*/
const TASK = /^\[[ xX_>\/!?-]\]( [ \t]*|$)/
// A marker and its separator alone on a line, as the continuation writes it. A
// lone `-` with no separator is left alone: it may be prose. The separator must
// open with a space and roman numerals are single-case, as the parser reads them;
// `-<tab>` or `iV.` is text and must not be deleted.
// An ordered task box needs one space before it, two after an uppercase `A.`; with any other gap it is text.
const BARE = String.raw`(?:[-*] [ \t]*(?:\[ \] [ \t]*)?|(?:\.|(?:[0-9]+|[a-z]|[ivxlcdm]+)[.)]|(?:[A-Z]|[IVXLCDM]+)\)) (?:\[ \] )?[ \t]*|(?:[A-Z]|[IVXLCDM]+)\. (?: \[ \] )?[ \t]*)`
export const BARE_MARKER = new RegExp(`^[ \\t]*${BARE}$`)

/**
 * A content-less marker as the continuation writes it (`- `, `- [ ] `, `2. `,
 * `2. [ ] `, `: `), tested on the text after the quote prefix and indent. For hosts that
 * remove it on Backspace or hide it from a preview until content lands.
 */
export const BARE_CONTINUATION_MARKER = new RegExp(`^(?:${BARE}|: +)$`)

/**
 * Enter after a list item writes the next marker; Enter after a content-less
 * marker removes it, which ends the list. Inside a container the marker comes
 * after the container's own prefix (`> - `), as one edit. Description lists
 * and quotes follow the same rule: `:: term` and `: def` continue with `: `,
 * and a content-less `: ` or `> ` line is removed. Returns null when the line
 * before the cursor is none of these, so other continuations can run.
 */
export function listContinuationEdits(source: string, position: { line: number; character: number }): ContinuationEdit[] | null {
  const lines = sourceLines(source)
  const current = lines[position.line] ?? ''
  if (current.trim() !== '' || position.line === 0) return null
  // A fence or comment block opened on a marker line is continued by `continuationPrefix`.
  if (verbatimOpener(source, lines, position.line - 1) !== null) return null
  if (colonFenceStructure(source).openers.some((site) => site.range.start.line === position.line - 1)) return null
  return listEdits(source, lines, position) ?? descriptionEdits(source, lines, position) ?? quoteEndEdits(source, lines, position)
}

function listEdits(source: string, lines: string[], position: { line: number; character: number }): ContinuationEdit[] | null {
  const prevLine = position.line - 1
  const previous = lines[prevLine] ?? ''
  const item = listItems(source)?.starts.get(prevLine)

  if (!item || BARE_MARKER.test(previous.slice(item.character))) {
    const bare = bareMarkerItem(source, prevLine, previous)
    if (!bare || !BARE_MARKER.test(previous.slice(bare.character))) return null
    return endContainerLine(previous, previous.slice(0, bare.character), position)
  }

  const marker = nextMarker(previous.slice(item.character), item)
  if (marker === null) return null
  const text = continuationLead(previous.slice(0, item.character)) + marker
  // The engine has the last word on whether the guess lands in the same list.
  if (completedItem(source, position.line, `${text}x`)?.list !== item.list) return null
  return [{ range: { start: { line: position.line, character: 0 }, end: position }, newText: text }]
}

/**
 * Clears a content-less marker line down to `lead`. Inside a quote the line
 * becomes a blank quote line (`> - ` becomes `>`) and the cursor line gets
 * `> `, so the next paragraph stays quoted.
 */
function endContainerLine(previous: string, lead: string, position: { line: number; character: number }): ContinuationEdit[] {
  const prevLine = position.line - 1
  const edits: ContinuationEdit[] = [{ range: { start: { line: prevLine, character: 0 }, end: { line: prevLine, character: previous.length } }, newText: lead.trimEnd() }]
  if (lead.includes('>')) edits.push({ range: { start: { line: position.line, character: 0 }, end: position }, newText: continuationLead(lead) })
  return edits
}

const QUOTE_LEAD = /^(?:[ \t]*>[ \t]?)*[ \t]*/
// A term or definition with content; the separator rules are the ones in
// `continuationPrefix`. A tab after the separator (carve#1836) is left to it too.
const DESCRIPTION = /^(::?)( +)(?=[^ \t])/
const BARE_DESCRIPTION = /^: +$/

/** Zero-based line -> the description list it is a term or definition line of. */
function descriptionLines(source: string): Map<number, AstNode> {
  const lines = new Map<number, AstNode>()
  walkAst(source, (node) => {
    // 0.2 C2-A-062: the list holds `definition_term` and `definition_description` nodes; each opens on its marker line.
    if (node.type !== 'definition_list' || !Array.isArray(node.children)) return
    for (const child of node.children as AstNode[]) {
      if ((child.type === 'definition_term' || child.type === 'definition_description') && child.pos?.startLine !== undefined) {
        lines.set(child.pos.startLine - 1, node)
      }
    }
  })
  return lines
}

/**
 * `:: term` and `: def` continue with a definition marker (the separator width
 * kept); a content-less `: ` is removed, ending the list. The engine confirms
 * the new line joins, or the cleared line belonged to, the same list.
 */
function descriptionEdits(source: string, lines: string[], position: { line: number; character: number }): ContinuationEdit[] | null {
  const prevLine = position.line - 1
  const previous = lines[prevLine] ?? ''
  const lead = QUOTE_LEAD.exec(previous)![0]
  const rest = previous.slice(lead.length)
  if (BARE_DESCRIPTION.test(rest)) {
    const completed = [...lines]
    completed[prevLine] = `${previous}x`
    const owners = descriptionLines(completed.join('\n'))
    const list = owners.get(prevLine)
    if (!list || ![...owners].some(([line, node]) => node === list && line < prevLine)) return null
    return endContainerLine(previous, lead, position)
  }
  const marker = DESCRIPTION.exec(rest)
  if (!marker) return null
  const list = descriptionLines(source).get(prevLine)
  if (!list) return null
  const text = continuationLead(lead) + ':' + (marker[1] === ':' ? marker[2]! : ' ')
  const completed = [...lines]
  completed[position.line] = `${text}x`
  const after = descriptionLines(completed.join('\n'))
  const joined = after.get(position.line)
  if (!joined || after.get(prevLine) !== joined) return null
  return [{ range: { start: { line: position.line, character: 0 }, end: position }, newText: text }]
}

// A quote line with nothing after its markers, as the continuation writes it (`> `, `> > `).
const BARE_QUOTE = /^([ \t]*(?:>[ \t]*)*)>[ \t]+$/

/**
 * Enter on a content-less quote line drops its innermost quote level: `> `
 * becomes an empty line, ending the quote, and `> > ` becomes `>` with `> `
 * on the cursor line, as a content-less list marker in a quote does.
 */
function quoteEndEdits(source: string, lines: string[], position: { line: number; character: number }): ContinuationEdit[] | null {
  const prevLine = position.line - 1
  const previous = lines[prevLine] ?? ''
  const quote = BARE_QUOTE.exec(previous)
  if (!quote || inVerbatim(source, prevLine)) return null
  // A `>` past the real levels is text of the paragraph above (C2-B-024).
  if (quoteLevels(lines, prevLine) < previous.replace(/[^>]/g, '').length) return null
  return endContainerLine(previous, quote[1]!, position)
}

/**
 * The prefix a new line needs to stay in the containers a marker sits in.
 * Quote markers repeat; a footnote label gives way to the two-space body
 * indent; a description colon gives way to spaces up to its body column.
 */
function continuationLead(lead: string): string {
  return lead
    .replace(/^((?:[ \t]*>)*[ \t]*)\[\^[^\]]*\]: +/, '$1  ')
    .replace(/(?<=^|[ \t>]):( +)/g, (_, gap: string) => ' ' + gap)
}

export type ListIndentDirection = 'indent' | 'outdent'

// A list marker and its separator, read at the column the parse puts the item.
export const ITEM_MARKER = /^([-*.]|(?:[0-9]+|[A-Za-z]+)[.)])((?:\{[^}\n]*\})?[ \t]+)/
// The part of a line's lead that belongs to containers (quotes, a footnote
// label, a description colon), which indenting never touches.
const CONTAINER_LEAD = /^(?:[ \t]*> ?)*(?:[ \t]*\[\^[^\]]*\]: +|[ \t]*: +)?/
const QUOTE_LEVEL = /^[ \t]*> ?/

/**
 * Tab and Shift+Tab on a list line. Indent nests the item under its previous
 * sibling, at that sibling's content column; outdent moves it to its parent's
 * level. The item's own lines and children move with it. Returns null when
 * there is nothing to nest under or out of, so the host keeps its own Tab.
 * `ordinal` is the number of the moved item in a selection that has counted it already.
 */
export function listIndentEdits(
  source: string, line: number, direction: ListIndentDirection, ordinal?: string,
): ContinuationEdit[] | null {
  const lines = sourceLines(source)
  const text = lines[line]
  if (text === undefined) return null
  let completed = lines
  let tree = listTree(source)
  let item = tree?.get(line)
  // A content-less marker is paragraph text; read it as the item it becomes.
  if (!item || BARE_MARKER.test(text.slice(item.character))) {
    completed = lines.map((entry, index) => (index === line ? `${entry}x` : entry))
    tree = listTree(completed.join('\n'))
    item = tree?.get(line)
    if (!tree || !item || !BARE_MARKER.test(text.slice(item.character))) return null
  }
  const shape = shapeOf(completed, item, spacedCodeLines(completed, line + 1, (item.parent ?? item.list.items.at(-1)!).endLine))
  if (!shape) return null
  const attached = attachedBlocks(completed.join('\n'))
  const markerAttached = markerAttachments(completed.join('\n'))
  const attachmentsKept = (text: string): boolean => sameAttachments(text, attached, markerAttached)
  if (plusHoldsItem(completed, item, shape, attached, markerAttached)) return null
  const content = listContent(completed.join('\n'))
  const bare = completed === lines ? undefined : new Set([line])
  const holds = (text: string): boolean => {
    if (!keepsLevels(tree!, listTree(text) ?? new Map(), new Set([line]), direction === 'indent' ? 1 : -1) || listContent(text) !== content) return false
    // Without the text that completes a bare marker, the lines around it can read differently.
    if (!bare) return true
    const [written, result] = [lines.join('\n'), text.split('\n').map((entry, index) => (index === line ? entry.slice(0, -1) : entry)).join('\n')]
    return listContent(result, bare) === listContent(written, bare) && keepsOtherLevels(written, result, bare)
  }

  if (direction === 'indent') {
    const index = item.list.items.indexOf(item)
    const previous = item.list.items[index - 1]
    if (!previous) return null
    const width = ITEM_MARKER.exec(completed[previous.line]!.slice(previous.character))?.[0].length
    if (!width) return null
    const marker = withOrdinal(shape.marker, ordinal ?? indentedOrdinal(completed, item, previous))
    for (const delta of unique([width, previous.character + width - item.character]).filter((value) => value > 0)) {
      const result = shiftItem(completed, item, shape, delta, marker, attached)
      const after = listTree(result.text)
      if (after?.get(line)?.parent?.key === previous.key && keepsDescendants(tree!, after, item) &&
        attachmentsKept(result.text) && holds(result.text)) return result.edits
    }
    return null
  }

  const parent = item.parent
  if (!parent) return null
  const parentMarker = ITEM_MARKER.exec(completed[parent.line]!.slice(parent.character))
  if (!parentMarker) return null
  const marker = ordinal === undefined ? outdentedMarker(completed, item, shape.marker) : withOrdinal(shape.marker, ordinal)
  const widths = [item.character - parent.character, parentMarker[0].length]
  for (let width = shape.indent.length; width > 0; width--) widths.push(width)
  for (const removed of unique(widths).filter((value) => value > 0 && value <= shape.indent.length)) {
    const result = shiftItem(completed, item, shape, -removed, marker, attached)
    const after = listTree(result.text)
    const moved = after?.get(line)
    if (moved && moved.parent?.key === parent.parent?.key && moved.container === parent.container && keepsDescendants(tree!, after!, item) &&
      attachmentsKept(result.text) && !markersOffColumn(result.text).has(line)) {
      const end = parent.endLine + 1
      const adopted = adoptSiblings(completed, tree!, item, shape, result, attached, end)
      const plain = { ...result, tree: after! }
      const move = adopted && attachmentsKept(adopted.text) ? adopted : plain
      if (holds(move.text)) return move.edits
      const changed = changedItem(tree!, move.tree, item, end)
      const further = [
        () => (changed === undefined ? null : adoptSiblings(completed, tree!, item, shape, result, attached, end, changed)),
        () => adoptSiblings(completed, tree!, item, shape, result, attached, end, changed, true),
        () => plain,
      ]
      for (const attempt of further) {
        const other = attempt()
        if (other && attachmentsKept(other.text) && holds(other.text)) return other.edits
      }
    }
  }
  return null
}

const TAB_LED = /^[ >]*\t/

/** The last line below `item` and above `end` that opens an item only before or only after the move. */
function changedItem(before: Map<number, TreeItem>, after: Map<number, TreeItem>, item: TreeItem, end: number): number | undefined {
  for (let line = end - 1; line > item.line; line--) if (before.has(line) !== after.has(line)) return line
  return undefined
}

/** The siblings below an un-nested item become its children. Returns null when nothing changes or the parser disagrees. */
function adoptSiblings(
  lines: string[], before: Map<number, TreeItem>, item: TreeItem, shape: Shape, moved: { edits: ContinuationEdit[]; text: string },
  attached: ReturnType<typeof attachedBlocks>, end: number, through = -1, front = false,
): { edits: ContinuationEdit[]; text: string; tree: Map<number, TreeItem> } | null {
  const own = listTree(moved.text)?.get(item.line)
  if (!own) return null
  const next = moved.text.split('\n')
  const edits = [...moved.edits]
  const siblings = shiftSiblings(lines, next, edits, item, shape, own.character, attached, end, through, front)
  if (!siblings || edits.length === moved.edits.length) return null
  const text = next.join('\n')
  const after = listTree(text)
  const parent = after?.get(item.line)
  return parent && keepsDescendants(before, after!, item) && siblings.every((sibling) =>
    after!.get(sibling.line)?.parent?.key === parent.key && keepsDescendants(before, after!, sibling)) ? { edits, text, tree: after! } : null
}

function tabLed(lines: string[], items: TreeItem[]): boolean {
  return items.some((item) => lines.slice(item.line, item.endLine + 1).some((line) => TAB_LED.test(line)))
}

/**
 * Moves the siblings below an un-nested item, now at `character`, to its content column, in place.
 * Ordered ones count from the start, since Carve reads `2.` below a paragraph line
 * as text. So do the items of the parent's further lists down to line `through`. It stops above
 * line `end`, which the next selected item opens. Lines with tabs get their spaces behind the tabs, or at the `front`.
 * Returns the siblings, or null when one of them cannot move.
 */
export function shiftSiblings(
  lines: string[], next: string[], edits: ContinuationEdit[], item: TreeItem, shape: Shape, character: number,
  attached: ReturnType<typeof attachedBlocks>, end: number, through = -1, front = false,
): TreeItem[] | null {
  const siblings = item.list.items.slice(item.list.items.indexOf(item) + 1)
  const further = item.parent!.lists.slice(item.parent!.lists.indexOf(item.list) + 1).filter((list) => list.items[0]!.line <= through)
  // Only the list right below the item's text has to count from the start.
  const counted = siblings.length > 0 ? item.list : further[0]
  for (const list of further) siblings.push(...list.items)
  while (siblings.length > 0 && siblings.at(-1)!.line >= end) siblings.pop()
  if (!counted || siblings.length === 0) return []
  const content = character + ITEM_MARKER.exec(next[item.line]!.slice(character))![0].length
  // Behind the container's prefix, though tabs stop at columns of the whole line.
  const width = (line: string, from: number, to: number) => columnAt(line, to) - columnAt(line, from)
  const column = width(next[item.line]!, shape.fixed, content)
  // Removing spaces around a tab does not move the text by as many columns, so nothing moves left.
  const tabbed = !front && tabLed(lines, siblings)
  const child = item.lists.at(-1)
  const joined = child?.ordered && child.delim === counted.delim && child.olType === counted.olType &&
    child.items.at(-1)!.endLine === item.endLine ? child.items.at(-1) : undefined
  let ordinal = joined && ordinalIn(lines, joined)
  const repeated = joined && repeatedNumber(lines, joined.list.items)
  // A list that repeats one number keeps doing so, unless that number cannot open the child list or joins one that counts.
  const repeats = !joined && through < 0 && repeatedNumber(lines, [item, siblings[0]!]) !== undefined
  for (const sibling of siblings) {
    const line = lines[sibling.line]!
    const parts = ITEM_MARKER.exec(line.slice(sibling.character))
    const fixed = CONTAINER_LEAD.exec(line.slice(0, sibling.character))![0].length
    const indent = line.slice(fixed, sibling.character)
    if (!parts || /[^ \t]/.test(indent)) return null
    let marker = parts[1]!
    if (!repeats && sibling.list === counted && counted.ordered) {
      const count: string | null = ordinal === undefined ? counted.olType ?? '1' : repeated ?? increment(ordinal, counted.olType)
      if (count === null) return null
      ordinal = count
      // A bare `.` counts too, but stays as written.
      const written = ordinalOf(marker)
      if (written) marker = count + written.delim
    }
    const distance = column - width(line, fixed, sibling.character)
    const delta = tabbed ? Math.max(0, distance) : distance
    if (delta === 0 && marker === parts[1]) continue
    // A tab behind the marker takes up the shift, so the text does not move as far as the lines below it.
    if (tabbed && parts[2]!.includes('\t') && (delta !== 0 || marker.length !== parts[1]!.length)) return null
    shiftLines(next, edits, sibling, { ...shape, line: sibling.line, fixed, indent, marker: parts[1]!, separator: parts[2]! }, delta, marker, attached, tabbed)
  }
  return siblings
}

export function ordinalAt(lines: string[], item: TreeItem): string | undefined {
  return ordinalOf(ITEM_MARKER.exec(lines[item.line]!.slice(item.character))?.[1] ?? '')?.ordinal
}

/** The number that the first two written ones share, as in a list that has `1.` everywhere. */
export function repeatedNumber(lines: string[], items: readonly TreeItem[]): string | undefined {
  let first: string | undefined
  for (const item of items) {
    const ordinal = ordinalAt(lines, item)
    if (ordinal !== undefined && first !== undefined) return ordinal === first ? first : undefined
    first ??= ordinal
  }
  return undefined
}

/** The item's number in its list: as written, or counted for a bare `.`. Undefined where the style ends. */
export function ordinalIn(lines: string[], item: TreeItem): string | undefined {
  const { items, olType } = item.list
  let from = items.indexOf(item)
  while (from > 0 && ordinalAt(lines, items[from]!) === undefined) from--
  let ordinal: string | null = ordinalAt(lines, items[from]!) ?? olType ?? '1'
  for (let at = from; items[at] !== item && ordinal !== null; at++) ordinal = increment(ordinal, olType)
  return ordinal ?? undefined
}

/** The item's marker line taken apart, or null when it cannot move. */
export function shapeOf(lines: string[], item: TreeItem, code: Shape['code']): Shape | null {
  const text = lines[item.line]!
  const own = ITEM_MARKER.exec(text.slice(item.character))
  if (!own) return null
  const lead = text.slice(0, item.character)
  const fixed = CONTAINER_LEAD.exec(lead)![0].length
  const indent = lead.slice(fixed)
  if (/[^ \t]/.test(indent)) return null
  return { line: item.line, fixed, indent, marker: own[1]!, separator: own[2]!, quotes: (lead.slice(0, fixed).match(/>/g) ?? []).length, code }
}

/** A `+` in the item would attach something else, or nothing, once the item moves. */
export function plusHoldsItem(
  lines: string[], item: TreeItem, shape: Shape, attached: ReturnType<typeof attachedBlocks>, markerAttached: number[],
): boolean {
  // A `+` on a marker line attaches a block at column zero, which moving the marker would detach.
  if (markerAttached.some((at) => at > item.line && at <= item.endLine)) return true
  if (!shape.indent) return false
  // Any other lone `+` left of the item's marker column is text whose role a move could change.
  const held = Math.max(item.line, ...[...attached].filter(([plus]) => plus <= item.line).map(([, { endLine }]) => endLine))
  for (let line = held + 1; line <= item.endLine; line++) {
    const block = attached.get(line)
    if (block) {
      line = block.endLine
      continue
    }
    const at = behindQuotes(lines[line]!, shape.quotes)
    const plus = at === null ? null : /^([ \t]*)\+[ \t]*$/.exec(lines[line]!.slice(at))
    if (plus && columns(plus[1]!) < columns(shape.indent)) return true
  }
  return false
}

/** Where a line's text starts behind `quotes` quote markers, or null for a lazy line with fewer. */
function behindQuotes(text: string, quotes: number): number | null {
  let at = 0
  for (let level = 0; level < quotes; level++) {
    const quote = QUOTE_LEVEL.exec(text.slice(at))
    if (!quote) return null
    at += quote[0].length
  }
  return at
}

export function sameAttachments(text: string, attached: ReturnType<typeof attachedBlocks>, markerAttached: number[]): boolean {
  // The line after an item that is a lone `+` could become its attached block.
  if (markerAttachments(text).join() !== markerAttached.join()) return false
  const after = attachedBlocks(text)
  return after.size === attached.size && [...attached].every(([plus, { endLine, host }]) =>
    after.get(plus)?.endLine === endLine && after.get(plus)?.host === host)
}

/** The marker lines between two columns, which the engine reads but lints (PART 9 §24). A partial outdent can land there. */
export function markersOffColumn(text: string): Set<number> {
  const entries = lint(parsedSource(text)).filter((entry) => entry.code === 'list-marker-below-content-column' && entry.range !== undefined)
  return new Set(entries.map((entry) => lineOfIndex(text, astOffsetToIndex(text, entry.range!.startOffset))))
}

/** Every item nested in `item` before the move is still nested in it, as deep as before. */
function keepsDescendants(before: Map<number, TreeItem>, after: Map<number, TreeItem>, item: TreeItem): boolean {
  const moved = after.get(item.line)
  if (!moved) return false
  for (let line = item.line + 1; line <= item.endLine; line++) {
    const old = before.get(line)
    if (!old) continue
    const depth = levelsBelow(old, item.key)
    if (depth === null) continue
    const now = after.get(line)
    if (!now || levelsBelow(now, moved.key) !== depth) return false
  }
  return true
}

function levelsBelow(item: TreeItem, ancestor: string): number | null {
  let levels = 0
  for (let current = item.parent; current; current = current.parent) {
    levels++
    if (current.key === ancestor) return levels
  }
  return null
}

export interface Shape { line: number; fixed: number; indent: string; marker: string; separator: string; quotes: number; code: ReturnType<typeof spacedCodeLines> }

function unique(values: number[]): number[] {
  return [...new Set(values)]
}

export function ordinalOf(marker: string): { ordinal: string; delim: string } | null {
  const match = /^([0-9]+|[A-Za-z]+)([.)])$/.exec(marker)
  return match ? { ordinal: match[1]!, delim: match[2]! } : null
}

/** An item outdented into an ordered parent list counts on from `parent`. */
export function outdentedMarker(lines: string[], item: TreeItem, marker: string): string {
  return withOrdinal(marker, joinsOnOutdent(item) ? nextOrdinal(lines, item.parent!) : null)
}

/** An outdented item becomes an item of its parent's list. */
function joinsOnOutdent({ list, parent }: TreeItem): boolean {
  return list.ordered && parent!.list.ordered && list.delim === parent!.list.delim
}

/** `marker` with another number; a bullet and a bare `.` stay as written. */
export function withOrdinal(marker: string, ordinal: string | null): string {
  const own = ordinalOf(marker)
  return own && ordinal !== null ? ordinal + own.delim : marker
}

/** The number of an item added after `last` to its list, or null when it has no successor. */
function nextOrdinal(lines: string[], last: TreeItem): string | null {
  const repeated = repeatedNumber(lines, last.list.items)
  if (repeated !== undefined) return repeated
  const ordinal = ordinalIn(lines, last)
  return ordinal === undefined ? null : increment(ordinal, last.list.olType)
}

/**
 * The number of an item nested under `parent`. One joining the child list its new
 * parent already ends with takes that list's next ordinal; one that starts a
 * child list restarts at the style's first ordinal.
 */
export function indentedOrdinal(lines: string[], item: TreeItem, parent: TreeItem): string {
  const last = joinedOnIndent(item, parent)
  return (last && nextOrdinal(lines, last)) ?? item.list.olType ?? '1'
}

/** The last item of the child list that an item nested under `parent` joins. */
function joinedOnIndent(item: TreeItem, parent: TreeItem): TreeItem | undefined {
  const tail = parent.lists.at(-1)
  const last = tail?.items.at(-1)
  return tail && last && last.endLine === parent.endLine && tail.ordered && tail.delim === item.list.delim ? last : undefined
}

/** The list an item joins has no further number, as behind `z.`. `host` is the item it nests under, none when outdented. */
export function joinsFullList(lines: string[], item: TreeItem, host?: TreeItem): boolean {
  const last = host ? joinedOnIndent(item, host) : joinsOnOutdent(item) ? item.parent : undefined
  return last !== undefined && nextOrdinal(lines, last) === null
}

/**
 * Moves the item line's marker by `delta` columns (negative removes indent)
 * and writes `marker`; every later line of the item moves with its content
 * column, so it stays in the item when the marker changes width. A `+` at column
 * zero and the block it attaches stay there, where the engine reads them.
 */
function shiftItem(
  lines: string[], item: TreeItem, shape: Shape, delta: number, marker: string, attached: ReturnType<typeof attachedBlocks>,
): { edits: ContinuationEdit[]; text: string } {
  const edits: ContinuationEdit[] = []
  const next = [...lines]
  shiftLines(next, edits, item, shape, delta, marker, attached)
  return { edits, text: next.join('\n') }
}

/** `shiftItem` in place, for several items of one document. `tabbed` lines only move right, by spaces behind their tabs. */
export function shiftLines(
  next: string[], edits: ContinuationEdit[], item: TreeItem, shape: Shape, delta: number, marker: string, attached: ReturnType<typeof attachedBlocks>,
  tabbed = false,
): void {
  const indent = delta > 0 ? shape.indent + ' '.repeat(delta) : shape.indent.slice(0, shape.indent.length + delta)
  const replacement = indent + marker + shape.separator
  const end = shape.fixed + shape.indent.length + shape.marker.length + shape.separator.length
  const written = next.slice(item.line, item.endLine + 1)
  edits.push({ range: { start: { line: shape.line, character: shape.fixed }, end: { line: shape.line, character: end } }, newText: replacement })
  next[shape.line] = next[shape.line]!.slice(0, shape.fixed) + replacement + next[shape.line]!.slice(end)
  const shift = delta + marker.length - shape.marker.length
  const content = columns(shape.indent) + shape.marker.length + shape.separator.length
  for (let line = item.line + 1; line <= item.endLine; line++) {
    const block = attached.get(line)
    if (block) {
      line = block.endLine
      continue
    }
    const text = next[line]!
    let at = behindQuotes(text, shape.quotes)
    // A lazy line (fewer quote markers) or a blank one outside code is left as written.
    if (at === null) continue
    // A tab can take up the shift, so a line in a block goes as far as the block did.
    const site = shape.code.get(line)
    const along = site ? movedColumns(written[site.line - item.line]!, next[site.line]!, site.character) : shift
    const blank = text.slice(at).trim() === ''
    if (blank && site && text.includes('\t', at) && columnAt(text, text.length) <= columnAt(written[site.line - item.line]!, site.character)) {
      // Left of its fence such a line holds no code, and must not once the fence moves left.
      if (along >= 0 || tabbed) continue
      edits.push({ range: { start: { line, character: at }, end: { line, character: text.length } }, newText: '' })
      next[line] = text.slice(0, at)
      continue
    }
    if (blank && !(site && text.includes('\t', at))) {
      // Spaces from the content column on move along; a shorter line is no code and stays so.
      const spaces = site ? text.length - at : 0
      const added = spaces >= content ? Math.max(0, along) : 0
      const removed = tabbed ? 0 : Math.max(0, Math.min(-along, spaces - content - along, spaces))
      if (added === 0 && removed === 0) continue
      edits.push({ range: { start: { line, character: at }, end: { line, character: at + removed } }, newText: ' '.repeat(added) })
      next[line] = text.slice(0, at) + ' '.repeat(spaces + added - removed)
      continue
    }
    // A lazy line left of the content column moves with the marker.
    const column = columns(/^[ \t]*/.exec(text.slice(at))![0])
    // Code stays right of the item's content column even where the block's fence did not move.
    const width = column < content ? delta : site ? Math.max(along, content + shift - column) : shift
    if (width === 0 || (tabbed && width < 0)) continue
    if (width > 0) {
      if (tabbed) at += /^[ \t]*/.exec(text.slice(at))![0].length
      edits.push({ range: { start: { line, character: at }, end: { line, character: at } }, newText: ' '.repeat(width) })
      next[line] = text.slice(0, at) + ' '.repeat(width) + text.slice(at)
    } else {
      const removable = Math.min(-width, /^[ \t]*/.exec(text.slice(at))![0].length)
      if (removable === 0) continue
      edits.push({ range: { start: { line, character: at }, end: { line, character: at + removable } }, newText: '' })
      next[line] = text.slice(0, at) + text.slice(at + removable)
    }
  }
}

function nextMarker(written: string, item: ItemSite): string | null {
  // Attributes on the marker belong to that item; the next one starts plain.
  const line = written.replace(MARKER_ATTRS, '$1 ')
  const bullet = BULLET.exec(line)
  if (bullet) return bullet[1]! + bullet[2]! + bullet[3]! + taskBox(line.slice(bullet[0].length))
  const dot = BARE_DOT.exec(line)
  if (dot) return dot[1]! + dot[2]! + dot[3]! + orderedTaskBox(written)
  const ordered = ORDERED.exec(line)
  if (!ordered || ordered[3] !== item.delim) return null
  const [, indent, ordinal, delim, separator] = ordered as unknown as [string, string, string, string, string]
  const next = increment(ordinal, item.olType)
  if (next === null) return null
  const box = orderedTaskBox(written)
  if (box) return indent + next + delim + (delim === '.' && /^[A-Z]/.test(next) ? '  ' : ' ') + box
  // Keep the content column when the marker changes width (9. -> 10., iii. -> iv.),
  // but never drop below the minimum: two spaces after an uppercase letter or roman
  // `.` marker (C2-B-040), after a lowercase one if the line has two, one otherwise.
  // A tab separator is copied as written.
  const width = ordinal.length + delim.length + separator.length
  const lettered = delim === '.' && !/^[0-9]+$/.test(next)
  const wide = separator.length > 1 || /\}[ \t]{2,}$/.test(MARKER_ATTRS.exec(written)?.[0] ?? '')
  const minimum = lettered && (/^[A-Z]/.test(next) || wide) ? 2 : 1
  const gap = /\t/.test(separator) ? separator : ' '.repeat(Math.max(minimum, width - next.length - delim.length))
  return indent + next + delim + gap
}

function orderedTaskBox(written: string): string {
  const marker = /^[ \t]*(?:\.|([0-9]+|[A-Za-z]+)[.)])(?:\{(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^}"'])*\})?( +)/.exec(written)
  if (!marker || marker[2]!.length !== (/^[ \t]*[A-Z]+\./.test(written) ? 2 : 1)) return ''
  return taskBox(written.slice(marker[0].length))
}

function taskBox(body: string): string {
  const task = TASK.exec(body)
  return task ? `[ ]${task[1] || ' '}` : ''
}

export function increment(ordinal: string, olType: string | undefined): string | null {
  if (/^[0-9]+$/.test(ordinal)) return (BigInt(ordinal) + 1n).toString().padStart(ordinal.length, '0')
  if (olType === 'i' || olType === 'I') {
    const value = fromRoman(ordinal.toLowerCase())
    if (value === null) return null
    const roman = toRoman(value + 1)
    return olType === 'I' ? roman.toUpperCase() : roman
  }
  if ((olType === 'a' || olType === 'A') && ordinal.length === 1) {
    if (ordinal === 'z' || ordinal === 'Z') return null
    return String.fromCharCode(ordinal.charCodeAt(0) + 1)
  }
  return null
}

const ROMAN: Array<[number, string]> = [
  [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
  [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
]

function toRoman(value: number): string {
  let out = ''
  for (const [amount, digits] of ROMAN) while (value >= amount) { out += digits; value -= amount }
  return out
}

function fromRoman(text: string): number | null {
  let value = 0
  let rest = text
  for (const [amount, digits] of ROMAN) while (rest.startsWith(digits)) { value += amount; rest = rest.slice(digits.length) }
  return rest === '' && value > 0 ? value : null
}

/** Width of a leading run, a tab advancing to the next multiple of 4 (PART 9 §24). */
function columns(run: string): number {
  let width = 0
  for (const char of run) width = char === '\t' ? width + 4 - (width % 4) : width + 1
  return width
}

/** How many columns the text at offset `character` of the line `before` moved to make it `after`. */
function movedColumns(before: string, after: string, character: number): number {
  return columnAt(after, character + after.length - before.length) - columnAt(before, character)
}

/** The column of a UTF-16 offset in its line, tabs included. */
function columnAt(line: string, character: number): number {
  return columns(line.slice(0, character).replace(/[^\t]/g, ' '))
}

function lineOfIndex(text: string, index: number): number {
  let line = 0
  for (let at = 0; at < index && at < text.length; at++) if (text[at] === '\n') line++
  return line
}
