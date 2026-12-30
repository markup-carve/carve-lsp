import { walkNodes, type AstNode } from './ast-walk.js'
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

/** How many quotes hold a node; the caption of a quote stands outside it. */
const quoteDepth = (ancestors: readonly AstNode[]) =>
  ancestors.filter(({ type }, at) => type === 'block_quote' && ancestors[at + 1]?.type !== 'caption').length

/** How many `>` a text starts with, escaped ones included. */
const leadingCount = (text: string) => LEADING.exec(text)![0].split('>').length - 1

/** Each line may start with `>` of its own, which the node keeps in `values`; the others are markers. */
const beyondValues = (lines: readonly string[], values: readonly string[], depth: number) =>
  lines.map((text, at) => Math.min(depth, Math.max(0, leadingCount(text) - leadingCount(values[at]!))))

const words = (text: string) => text.split(/\s+/).filter(Boolean)

/** As `beyondValues`, for the label in brackets that opens last on the first of `lines`; the node joins its lines with a space. */
function beyondLabel([opening, ...further]: readonly string[], opener: string, label: string, depth: number): number[] {
  const own = words(label)
  let next = words(opening!.slice(opening!.lastIndexOf(opener) + opener.length)).length
  return further.map((text) => {
    const line = words(text.split(']', 1)[0]!)
    let leading = line.findIndex((word) => word !== '>')
    if (leading < 0) leading = line.length
    let kept = 0
    while (kept < leading && own[next + kept] === '>') kept++
    next += line.length - leading + kept
    return Math.min(depth, leading - kept)
  })
}

/** The lines of a link or an image, whose reference label may go on below its text. */
function markersOfReference({ type, pos, key, alt, children }: AstNode, lines: readonly string[], depth: number): (number | undefined)[] {
  const further = lines.slice(pos!.startLine, pos!.endLine)
  const values = typeof alt === 'string' ? alt.split('\n').slice(1) : []
  const textEnd = type === 'image' ? pos!.startLine! + values.length : (children as AstNode[] | undefined)?.at(-1)?.pos?.endLine ?? pos!.startLine!
  // The breaks in the text of a link tell its lines.
  const text = further.slice(0, textEnd - pos!.startLine!).map((line, at) => type === 'image' ? beyondValues([line], [values[at]!], depth)[0] : undefined)
  if (textEnd >= pos!.endLine!) return text
  const label = lines.slice(textEnd - 1, pos!.endLine)
  return [...text, ...typeof key === 'string' ? beyondLabel(label, '][', key, depth) : label.slice(1).map(() => depth)]
}

/** How many quote markers precede each line of a node below its first, undefined where its children tell; `depth` quotes hold the node. */
function markersOfFurtherLines(node: AstNode, lines: readonly string[], depth: number): (number | undefined)[] {
  const { type, value, pos } = node
  if (type === 'link' || type === 'image') return markersOfReference(node, lines, depth)
  if (Array.isArray(node.children) && !delimitedTableFormat(node as never, lines)) return []
  if (type === 'footnote_ref' && typeof node.key === 'string') return beyondLabel(lines.slice(pos!.startLine! - 1, pos!.endLine), '[^', node.key, depth)
  // No line of a fenced block is lazy, so each has the markers of all quotes.
  if (typeof value !== 'string' && type !== 'table') return []
  const further = lines.slice(pos!.startLine, pos!.endLine)
  const values = INLINE_VERBATIM.has(type!) && !(type === 'comment' && node.form !== 'braced') ? (value as string).split('\n').slice(1) : []
  return values.length === further.length ? beyondValues(further, values, depth) : further.map(() => depth)
}

/** Collects the content column of each line. */
class ContentColumns {
  readonly content = new Map<number, number>()

  constructor(private readonly lines: readonly string[], private readonly character: Character) {}

  add(node: AstNode, ancestors: readonly AstNode[]): void {
    const { type, pos } = node
    if (pos?.startLine === undefined || pos.endLine === undefined) return
    if (type === 'soft_break' || type === 'hard_break') {
      this.set(pos.endLine - 1, this.character(pos.endLine - 1, pos.endColumn ?? 1))
      return
    }
    if (!CONTAINERS.has(type!)) this.set(pos.startLine - 1, this.character(pos.startLine - 1, pos.startColumn ?? 1))
    if (pos.endLine === pos.startLine) return
    markersOfFurtherLines(node, this.lines, quoteDepth(ancestors)).forEach((count, at) => {
      if (count === undefined) return
      const line = pos.startLine! + at
      this.set(line, prefixEnd(this.lines[line] ?? '', count))
    })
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
    if (node.type === 'block_quote' && node.pos?.startLine !== undefined && node.pos.endLine !== undefined) {
      quotes.push({ first: node.pos.startLine - 1, start: character(node.pos.startLine - 1, node.pos.startColumn ?? 1), last: node.pos.endLine - 1 })
    }
  })
  const { content } = columns
  quotes.sort((a, b) => a.first - b.first || a.start - b.start)
  const quoted = new Set<number>()
  let done = -1
  for (const { first, last } of quotes) {
    for (let line = Math.max(first, done + 1); line <= last; line++) quoted.add(line)
    done = Math.max(done, last)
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
