import { render, type Document, type IncludeConfig } from './engine.js'
import { astOffsetToIndex } from './position.js'
import { type AstNode, walkNodes } from './ast-walk.js'
import { v2IncludeConfig, type IncludeOptions } from './includes.js'
import type { IncludeContext, IncludeResolved, IncludeResolver } from './include-path.js'

// A line holding only spaces or tabs right before an offset, the line before it ended.
const BLANK_LINE_BEFORE = /\n[ \t]*\n[ \t]*$/

type Recorded = { kind: 'answer', answer: IncludeResolved } | { kind: 'thrown', error: unknown }

/** Include options with another resolver: every declared option read once from `options`, so getters see their own object. */
export function withResolver(options: IncludeOptions, resolver: IncludeResolver): IncludeOptions {
  const { paths, sourcePath, includeRoot, maxDepth, maxBytes, maxResolverCalls, maxWarnings } = options
  return { paths, resolver, sourcePath, includeRoot, maxDepth, maxBytes, maxResolverCalls, maxWarnings }
}

// The declared fields, read once: a resolver may reuse its result object or serve a field from a getter.
function snapshot(answer: IncludeResolved): IncludeResolved {
  const optional = {
    ...(answer.watch === undefined ? {} : { watch: answer.watch }),
  }
  if (!answer.ok) return { ok: false, id: answer.id, denial: answer.denial, ...optional }
  return {
    ok: true, id: answer.id, source: answer.source, bytes: answer.bytes, ...optional,
    ...(answer.version === undefined ? {} : { version: answer.version }),
  }
}

/** Records what a resolver answered, so a second engine call sees exactly the reads the first one made. */
export class ResolverRecord {
  private readonly answers = new Map<string, Recorded[]>()
  // One copy per distinct text: a resolver may hand back a fresh string for every read of the same file.
  private readonly texts = new Map<string, string>()
  private readonly replayed = new Map<string, number>()

  constructor(private readonly resolver: IncludeResolver) {}

  readonly recording: IncludeResolver = (path, context) => {
    const key = replayKey(path, context)
    const list = this.answers.get(key) ?? []
    this.answers.set(key, list)
    try {
      const answer = snapshot(this.resolver(path, context))
      list.push({ kind: 'answer', answer: answer.ok ? { ...answer, source: this.shared(answer.id, answer.source) } : answer })
      return answer
    } catch (error) {
      list.push({ kind: 'thrown', error })
      throw error
    }
  }

  /** Lookup without advancing the replay used by the snippet probe. */
  occurrence(path: string, from: string, ordinal: number): Recorded | undefined {
    return this.answers.get(`${from}\u0000${path}`)?.[ordinal]
  }

  // Answers replay per occurrence, in call order; one the first call never made (a spent budget, a call limit)
  // stays unread.
  readonly replay: IncludeResolver = (path, context) => {
    const key = replayKey(path, context)
    const at = this.replayed.get(key) ?? 0
    this.replayed.set(key, at + 1)
    const recorded = this.answers.get(key)?.[at]
    if (recorded === undefined) return { ok: false, id: path, denial: 'not-found' }
    if (recorded.kind === 'thrown') throw recorded.error
    return recorded.answer
  }

  private shared(id: string, text: string): string {
    const known = this.texts.get(id)
    if (known === text) return known
    this.texts.set(id, text)
    return text
  }

  /** Starts the replay over, for one more engine call. */
  rewind(): void {
    this.replayed.clear()
  }

  /** Drops the recorded sources once no probe will replay them. */
  release(): void {
    this.answers.clear()
    this.texts.clear()
  }
}

function replayKey(path: string, context: IncludeContext): string {
  return `${context.stack?.at(-1) ?? ''}\u0000${path}`
}

/**
 * Whether carve-js render expands snippets in a merged document, for the cases its tree cannot answer.
 *
 * The render expands only when its parse facts saw a use outside every caption (carve-js 6674). The merged tree
 * shows those facts except under an included selection, which keeps facts from content the merge left out (a
 * section keeps its whole file's) and drops some of what it pulls in (carve-js `withOutsideSnippets`). With such a
 * selection the engine itself is asked: the render of the root with one probe caption in front of its content.
 */
export class SnippetGate {
  private answer: boolean | null | undefined

  constructor(
    private readonly tree: Document,
    private readonly source: string,
    private readonly includes: IncludeOptions,
    private readonly record: ResolverRecord,
  ) {
    // Without a selection, without any snippet use, or with a use that decides on its own, the tree answers.
    const shape = treeShape(tree)
    if (!shape.selection || !shape.use || shape.decisiveUse) this.settle(null)
  }

  /** The render's answer, or null when the tree answers it (no selection) or the probe did not land. */
  expands(): boolean | null {
    if (this.answer === undefined) this.settle(this.probe())
    return this.answer ?? null
  }

  private settle(answer: boolean | null): void {
    this.answer = answer
    this.record.release()
  }

  private probe(): boolean | null {
    for (const placed of this.placements()) {
      // A config counts its own resolver calls, and the replay its own answers: each render starts both afresh.
      const config = v2IncludeConfig({ ...this.includes, resolver: this.record.replay })
      if (!config) return null
      this.record.rewind()
      const answer = probeAt(placed, config)
      if (answer !== null) return answer
    }
    return null
  }

  // Before the root's content, where nothing the author leaves open can swallow it. Frontmatter must stay first and
  // shapes the line after it, so there the probe goes last, and only when an open construct swallows it there, in
  // front of the first top-level block that already follows a blank line: the probe ends in one, so the block keeps
  // its context.
  private placements(): Array<(probe: string) => string | null> {
    const children = this.tree.children as AstNode[]
    if (children[0]?.type !== 'frontmatter') {
      const bom = this.source.startsWith('\uFEFF') ? 1 : 0
      return [(probe) => `${this.source.slice(0, bom)}${probe}${this.source.slice(bom)}`]
    }
    // The fallback is located only when the first placement fails.
    return [
      (probe) => `${this.source}\n\n${probe}`,
      (probe) => {
        const at = this.afterBlankLine(children.slice(1))
        return at === undefined ? null : `${this.source.slice(0, at)}${probe}${this.source.slice(at)}`
      },
      // Right after the frontmatter: a blank line changes only a following line that opens with `---`, and a caption
      // line ends its block without one, so there the probe ends on its caption line (#749).
      (probe) => {
        const end = (children[0]!.pos as { endOffset?: number } | undefined)?.endOffset
        if (end === undefined) return null
        const at = astOffsetToIndex(this.source, end)
        const rest = this.source.slice(at).replace(/^[ \t]*\n/, '')
        return `${this.source.slice(0, at)}\n\n${rest.startsWith('---') ? probe.trimEnd() + '\n' : probe}${rest}`
      },
    ]
  }

  private afterBlankLine(blocks: readonly AstNode[]): number | undefined {
    for (const block of blocks) {
      const start = (block.pos as { startOffset?: number, file?: unknown } | undefined)
      if (start?.startOffset === undefined || start.file !== undefined) continue
      const at = astOffsetToIndex(this.source, start.startOffset)
      if (BLANK_LINE_BEFORE.test(this.source.slice(Math.max(0, at - 256), at))) return at
    }
    return undefined
  }
}

// A caption use never opens the gate, so the probe reads it without moving it. The nonce keeps authored text from
// posing as its output. Null when the probe did not land as a caption.
function probeAt(placed: (probe: string) => string | null, config: IncludeConfig): boolean | null {
  const nonce = Math.random().toString(36).slice(2, 10)
  const mark = `lspprobe${nonce}m`
  const value = `lspprobe${nonce}v`
  const source = placed(`{$lspprobe${nonce}}: ${value}\n\n> q\n^ ${mark}{{ $lspprobe${nonce} }}\n\n`)
  if (source === null) return null
  let html: string
  try {
    html = render(source, { includes: config })
  } catch {
    return null
  }
  if (html.includes(`<figcaption>${mark}${value}</figcaption>`)) return true
  return html.includes(`<figcaption>${mark}</figcaption>`) ? false : null
}

type Shape = { selection: boolean, use: boolean, decisiveUse: boolean }

// A use outside every caption opens the gate unless it sits under a line or region selection, whose pulled-in
// definitions bring uses the render does not count. A section keeps its whole file's facts, so its uses count.
function treeShape(tree: Document): Shape {
  const shape: Shape = { selection: false, use: false, decisiveUse: false }
  walkNodes(tree, (node: AstNode, ancestors) => {
    if (node.type === 'snippet_use') {
      shape.use = true
      if (!ancestors.some((ancestor) => ancestor.type === 'caption' || cutsLines(ancestor))) shape.decisiveUse = true
    }
    if (node.type !== 'include' || !Array.isArray(node.children)) return
    const options = node.options as { code?: unknown } | undefined
    if (options?.code === undefined && (typeof node.section === 'string' || cutsLines(node))) shape.selection = true
  })
  return shape
}

function cutsLines(node: AstNode): boolean {
  const options = node.options as { lines?: unknown, region?: unknown, code?: unknown } | undefined
  return node.type === 'include' && options?.code === undefined && (options?.lines !== undefined || options?.region !== undefined)
}
