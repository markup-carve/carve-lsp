import { walkNodes, type AstNode } from './ast-walk.js'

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
  /** Where the content of a line starts, behind the container prefix. A line without content, or one the tree does not place, is missing. */
  content: ReadonlyMap<number, number>
  /** Whether the tree tells which `>` before the content of a line are markers. */
  placed(line: number): boolean
}

const LIST_MARKER = /(?:[-*]|\.(?= |$)|\(?[0-9A-Za-z]+[.)])/y
const TASK_BOX = /\[[^\]]\](?=[ \t]*$)/
/** Only whitespace and quote markers: what may precede the content of a continuation line. */
const PREFIX = /^[ \t]*(?:>(?:[ \t]+|$))*$/
const INLINE_VERBATIM = new Set(['code', 'comment', 'math', 'raw_inline'])
/** Nodes that start on a marker, or before their first line, say nothing about the content of that line. */
const CONTAINERS = new Set(['document', 'list', 'list_item', 'block_quote', 'footnote', 'definition_list'])

/** `text` without the closer of a verbatim inline node. */
function withoutCloser(text: string, type: string): string {
  if (type === 'comment') return text.endsWith('%}') ? text.slice(0, -2) : text
  let end = type === 'raw_inline' ? text.lastIndexOf('`{=') + 1 : text.length
  while (end > 0 && text[end - 1] === '`') end--
  return text.slice(0, end)
}

/** Where `value`, one line of a verbatim node, starts in `text`; undefined where more than a container prefix precedes it. */
function verbatimStart(text: string, value: string): number | undefined {
  const [line, content] = [text.trimEnd(), value.trim()]
  const start = line.length - content.length
  return start >= 0 && line.endsWith(content) && PREFIX.test(line.slice(0, start)) ? start : undefined
}

type Character = (line: number, column: number) => number

/** Collects the content column of each line; a line that some node leaves open is `unplaced`. */
class ContentColumns {
  readonly content = new Map<number, number>()
  readonly unplaced = new Set<number>()

  constructor(private readonly lines: readonly string[], private readonly character: Character) {}

  add({ type, pos, value }: AstNode): void {
    if (pos?.startLine === undefined || pos.endLine === undefined) return
    if (type === 'soft_break' || type === 'hard_break') {
      this.set(pos.endLine - 1, this.character(pos.endLine - 1, pos.endColumn ?? 1))
      return
    }
    if (!CONTAINERS.has(type!)) this.set(pos.startLine - 1, this.character(pos.startLine - 1, pos.startColumn ?? 1))
    if (typeof value === 'string' && pos.endLine > pos.startLine) this.addVerbatim(type!, pos.startLine - 1, pos.endLine - 1, pos.endColumn ?? 1, value.split('\n'))
  }

  private addVerbatim(type: string, first: number, last: number, endColumn: number, values: string[]): void {
    const inline = INLINE_VERBATIM.has(type) && values.length === last - first + 1
    // The value of a fenced block starts below its fence, and its closer is no part of it.
    for (let line = first + 1; line < (inline ? last + 1 : last); line++) {
      const text = this.lines[line] ?? ''
      const own = inline && line === last ? withoutCloser(text.slice(0, this.character(line, endColumn)), type) : text
      const start = verbatimStart(own, values[line - first - (inline ? 0 : 1)] ?? '')
      if (start === undefined) this.unplaced.add(line)
      else this.set(line, start)
    }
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
  walkNodes(tree, (node) => {
    columns.add(node)
    if (node.type === 'list_item') for (const marker of itemMarkers(node, lines, character)) markers.push(marker)
    if (node.type === 'block_quote' && node.pos?.startLine !== undefined && node.pos.endLine !== undefined) {
      quotes.push({ first: node.pos.startLine - 1, start: character(node.pos.startLine - 1, node.pos.startColumn ?? 1), last: node.pos.endLine - 1 })
    }
  })
  const { content, unplaced } = columns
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
  for (const line of quoted) if (!unplaced.has(line)) for (const at of leadingMarkers(lines[line] ?? '', content.get(line))) add(line, at)
  // A quote that opens behind the marker of another container.
  for (const { first, start } of quotes) if (lines[first]?.[start] === '>' && start >= (behind.get(first) ?? 0)) add(first, start)
  markers.sort((a, b) => a.line - b.line || a.character - b.character)
  return { markers, content, placed: (line) => !unplaced.has(line) && (content.has(line) || quoted.has(line)) }
}

/** The `>` markers a line starts with, up to its content. */
function* leadingMarkers(text: string, content = text.length): Generator<number> {
  for (let at = 0; at < content && /[ \t\uFEFF>]/.test(text[at]!); at++) if (text[at] === '>') yield at
}
