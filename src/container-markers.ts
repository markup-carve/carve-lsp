import { walkNodes, type AstNode } from './ast-walk.js'
import { resolvedDocument } from './parse-cache.js'
import { delimitedTableFormat } from './tree.js'

/** A list marker or a quote's `>` (`operator`), or a task box (`keyword`). */
export interface ContainerMarker {
  line: number
  character: number
  length: number
  type: 'operator' | 'keyword'
}

/** Where the engine read the markers of the containers, in 0-based lines and UTF-16 offsets. */
export interface ContainerMarkers {
  /** In source order. */
  markers: ContainerMarker[]
  /** Where the content of a line starts, behind the container prefix; a line without content is missing. */
  content: ReadonlyMap<number, number>
  /** Whether the tree tells which `>` before the content of a line are markers. */
  placed(line: number): boolean
}

const LIST_MARKER = /(?:[-*]|\.(?= |$)|\(?[0-9A-Za-z]+[.)])/y
const TASK_BOX = /\[[^\]]\](?=[ \t]*$)/
const QUOTE_SIGNS = /^[ \t>]*/
const ONLY_QUOTE_SIGNS = /^[ \t]*>[ \t>]*$/
const LEADING = /^(?:[ \t]|\\?>)*/
/** Inline nodes that keep the text of each of their lines. */
const INLINE_VERBATIM = new Set(['code', 'comment', 'critic_comment', 'literal_inline', 'math', 'raw_inline'])
/** Nodes that start on a marker, or before their first line, say nothing about the content of that line. */
const CONTAINERS = new Set(['document', 'list', 'list_item', 'block_quote', 'footnote', 'definition_list'])

type Character = (line: number, column: number) => number

/** Where the content starts behind at most `depth` quote markers. */
function prefixEnd(text: string, depth: number): number {
  let at = 0
  for (let left = depth; at < text.length; at++) {
    if (text[at] === '>' ? left-- <= 0 : !/[ \t]/.test(text[at]!)) break
  }
  return at
}

/** Whether a quote is a `::: >` block, whose lines have no marker; attribute and comment lines may precede its opener. */
function isFenced({ pos, children }: AstNode, lines: readonly string[], character: Character, depth: number): boolean {
  if (pos?.startLine === undefined) return false
  const child = (children as AstNode[] | undefined)?.[0]?.pos?.startLine ?? pos.endLine ?? pos.startLine
  for (let line = pos.startLine - 1; line < child; line++) {
    const text = lines[line] ?? ''
    const own = text.slice(line === pos.startLine - 1 ? character(line, pos.startColumn ?? 1) : prefixEnd(text, depth))
    if (/^[>:]/.test(own)) return own.startsWith(':')
  }
  return false
}

/** How many `>` a text starts with, escaped ones included. */
const leadingCount = (text: string) => LEADING.exec(text)![0].split('>').length - 1

/** Each line may start with `>` of its own, which the node keeps in `values`; the others are markers. */
const beyondValues = (lines: readonly string[], values: readonly string[], depth: number) =>
  lines.map((text, at) => Math.min(depth, Math.max(0, leadingCount(text) - leadingCount(values[at]!))))

/** How many quote markers precede each line of a node below its first, undefined where its children tell; `depth` quotes hold the node. */
function markersOfFurtherLines(node: AstNode, lines: readonly string[], depth: number): (number | undefined)[] {
  const { type, value, pos } = node
  if (Array.isArray(node.children) && !delimitedTableFormat(node as never, lines)) return []
  // No line of a fenced block is lazy, so each has the markers of all quotes.
  if (typeof value !== 'string' && type !== 'table') return []
  const further = lines.slice(pos!.startLine, pos!.endLine)
  const values = INLINE_VERBATIM.has(type!) && !(type === 'comment' && node.form !== 'braced') ? (value as string).split('\n').slice(1) : []
  return values.length === further.length ? beyondValues(further, values, depth) : further.map(() => depth)
}

/** Nodes whose value does not keep the text of their lines: a label has its lines joined, an image text its escapes read. */
const REWRITTEN = new Set(['footnote_ref', 'image', 'link'])

/** Whether a node itself, its children aside, keeps a `>`; without one, each `>` before its lines is a marker. */
const holdsQuoteSign = (node: AstNode) => JSON.stringify({ ...node, children: undefined }).includes('>')

/** `lines` with the punctuation of `nodes` escaped: it then opens no block and no inline, so each line break stays in its paragraph. */
function withEscapedText(nodes: readonly AstNode[], lines: readonly string[], character: Character): string[] {
  const escaped = [...lines]
  const ranges = nodes.map(({ pos }) => ({
    first: pos!.startLine! - 1, start: character(pos!.startLine! - 1, pos!.startColumn ?? 1),
    last: pos!.endLine! - 1, end: character(pos!.endLine! - 1, pos!.endColumn ?? 1),
  })).sort((a, b) => a.first - b.first || a.start - b.start || b.last - a.last || b.end - a.end)
  let done = { last: -1, end: 0 }
  for (const range of ranges) {
    // A label or an image inside another one is part of its range.
    if (range.last < done.last || (range.last === done.last && range.end <= done.end)) continue
    done = range
    for (let line = range.first; line <= range.last; line++) {
      const text = lines[line]!
      const from = line === range.first ? range.start : QUOTE_SIGNS.exec(text)![0].length
      const to = line === range.last ? range.end : text.length
      // A code span ignores escapes, so a backtick could still close an earlier one.
      // An earlier range on the line has made it longer.
      const before = escaped[line]!.slice(0, escaped[line]!.length - text.length + from)
      escaped[line] = before + text.slice(from, to).replace(/`/g, "'").replace(/[!-/:-@[-`{-~]/g, '\\$&') + text.slice(to)
    }
  }
  return escaped
}

/** Collects the content column of each line. */
class ContentColumns {
  readonly content = new Map<number, number>()
  /** The quotes written as a `::: >` block. */
  readonly fenced = new Set<AstNode>()
  private readonly rewritten: AstNode[] = []
  /** The lines whose start a break in the tree gives. */
  private readonly broken = new Set<number>()

  constructor(private readonly lines: readonly string[], private readonly character: Character) {}

  add(node: AstNode, ancestors: readonly AstNode[]): void {
    const { type, pos } = node
    if (pos?.startLine === undefined || pos.endLine === undefined) return
    if (type === 'soft_break' || type === 'hard_break') {
      // A backslash at the end of a paragraph is a break without a next line.
      if (pos.endLine === pos.startLine) return
      this.broken.add(pos.endLine - 1)
      this.set(pos.endLine - 1, this.character(pos.endLine - 1, pos.endColumn ?? 1))
      return
    }
    if (!CONTAINERS.has(type!)) this.set(pos.startLine - 1, this.character(pos.startLine - 1, pos.startColumn ?? 1))
    if (type === 'block_quote' && isFenced(node, this.lines, this.character, this.quoteDepth(ancestors))) this.fenced.add(node)
    if (pos.endLine === pos.startLine) return
    if (REWRITTEN.has(type!)) {
      this.rewritten.push(node)
      return
    }
    markersOfFurtherLines(node, this.lines, this.quoteDepth(ancestors)).forEach((count, at) => {
      if (count === undefined) return
      const line = pos.startLine! + at
      this.set(line, prefixEnd(this.lines[line] ?? '', count))
    })
  }

  /** Adds the lines of labels and image texts; where `>` may be their text, only a tree with that text escaped tells. */
  addRewritten(): void {
    const further = new Set<number>()
    for (const node of this.rewritten) {
      const ambiguous = holdsQuoteSign(node)
      for (let line = node.pos!.startLine!; line < node.pos!.endLine!; line++) {
        if (this.broken.has(line)) continue
        if (ambiguous && /^[ \t]*>/.test(this.lines[line]!)) further.add(line)
        else this.set(line, prefixEnd(this.lines[line]!, Infinity))
      }
    }
    if (further.size === 0) return
    walkNodes(resolvedDocument(withEscapedText(this.rewritten, this.lines, this.character).join('\n')), ({ type, pos }) => {
      if ((type !== 'soft_break' && type !== 'hard_break') || pos?.endLine === undefined || pos.endLine === pos.startLine || !further.has(pos.endLine - 1)) return
      this.set(pos.endLine - 1, this.character(pos.endLine - 1, pos.endColumn ?? 1))
    })
  }

  /** How many quotes with a marker per line hold a node; the caption of a quote stands outside it. */
  private quoteDepth(ancestors: readonly AstNode[]): number {
    return ancestors.filter((node, at) => node.type === 'block_quote' && !this.fenced.has(node) && ancestors[at + 1]?.type !== 'caption').length
  }

  private set(line: number, start: number): void {
    const known = this.content.get(line)
    if (known === undefined || start < known) this.content.set(line, start)
  }
}

/** The marker and the task box of a list item. */
function itemMarkers(item: AstNode, lines: readonly string[], character: Character): ContainerMarker[] {
  if (item.pos?.startLine === undefined) return []
  const line = item.pos.startLine - 1
  const text = lines[line] ?? ''
  LIST_MARKER.lastIndex = character(line, item.pos.startColumn ?? 1)
  const marker = LIST_MARKER.exec(text)
  if (!marker) return []
  const found: ContainerMarker[] = [{ line, character: marker.index, length: marker[0].length, type: 'operator' }]
  const first = Array.isArray(item.children) ? (item.children as AstNode[])[0]?.pos : undefined
  if (item.task && first?.startLine === item.pos.startLine) {
    const from = marker.index + marker[0].length
    const box = TASK_BOX.exec(text.slice(from, character(line, first!.startColumn ?? 1)))
    if (box) found.push({ line, character: from + box.index, length: box[0].length, type: 'keyword' })
  }
  return found
}

/** Reads the container markers of `tree` from its positions; `character` turns a column of a 0-based line into a UTF-16 offset. */
export function containerMarkers(tree: unknown, lines: readonly string[], character: Character): ContainerMarkers {
  const columns = new ContentColumns(lines, character)
  const markers: ContainerMarker[] = []
  const quotes: { first: number; start: number; last: number }[] = []
  walkNodes(tree, (node, ancestors) => {
    columns.add(node, ancestors)
    if (node.type === 'list_item') for (const marker of itemMarkers(node, lines, character)) markers.push(marker)
    if (node.type === 'block_quote' && !columns.fenced.has(node) && node.pos?.startLine !== undefined && node.pos.endLine !== undefined) {
      quotes.push({ first: node.pos.startLine - 1, start: character(node.pos.startLine - 1, node.pos.startColumn ?? 1), last: node.pos.endLine - 1 })
    }
  })
  columns.addRewritten()
  const { content } = columns
  quotes.sort((a, b) => a.first - b.first || a.start - b.start)
  const quoted = new Set<number>()
  let done = -1
  for (const { first, last } of quotes) {
    if (last <= done) continue
    for (let line = Math.max(first, done + 1); line <= last; line++) quoted.add(line)
    done = last
    // The node of a quote ends at its last line with content; the lines with only markers below are part of it too.
    while (ONLY_QUOTE_SIGNS.test(lines[done + 1] ?? '')) quoted.add(++done)
  }
  const behind = new Map<number, number>()
  const add = (line: number, at: number) => {
    markers.push({ line, character: at, length: 1, type: 'operator' })
    behind.set(line, at + 1)
  }
  for (const line of quoted) for (const at of leadingMarkers(lines[line] ?? '', content.get(line))) add(line, at)
  // A quote that opens behind the marker of another container.
  for (const { first, start } of quotes) if (lines[first]?.[start] === '>' && start >= (behind.get(first) ?? 0)) add(first, start)
  markers.sort((a, b) => a.line - b.line || a.character - b.character)
  return { markers, content, placed: (line) => content.has(line) || quoted.has(line) }
}

/** The `>` markers a line starts with, up to its content. */
function* leadingMarkers(text: string, content = text.length): Generator<number> {
  for (let at = 0; at < content && /[ \t\uFEFF>]/.test(text[at]!); at++) if (text[at] === '>') yield at
}
