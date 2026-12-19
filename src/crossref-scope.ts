import { type Document } from './engine.js'
import { walkNodes, type AstNode } from './ast-walk.js'

/**
 * The nodes a `</#id>` can resolve against, in the order the engine registers
 * its anchors (carve-js `numberedXrefAnchors`): the main body first, then each
 * footnote body in first-reference order, a footnote referenced only from
 * another footnote after it. A footnote nobody references is no anchor scope,
 * so its headings and captioned hosts resolve nothing.
 */
export function crossrefScopeNodes(doc: Document): readonly AstNode[] {
  let nodes = scopeByDoc.get(doc)
  if (!nodes) {
    nodes = collectScope(doc)
    scopeByDoc.set(doc, nodes)
  }
  return nodes
}

const SNIPPET_DEPTH = 16

const scopeByDoc = new WeakMap<Document, readonly AstNode[]>()
const memberByDoc = new WeakMap<Document, ReadonlySet<unknown>>()

/** Whether the engine anchors anything on this node at all: an unreferenced footnote does not render. */
export function inCrossrefScope(doc: Document, node: unknown): boolean {
  let members = memberByDoc.get(doc)
  if (!members) {
    members = new Set<unknown>(crossrefScopeNodes(doc))
    memberByDoc.set(doc, members)
  }
  return members.has(node)
}

type Pos = { file?: unknown } | undefined

function noteKey(node: AstNode): string | null {
  return typeof node.key === 'string' ? `${String(node.namespace ?? 'footnote')}\u0000${node.key}` : null
}

// Footnote labels are scoped per merged file: a reference takes its own file's definition, then the root's.
function fileOf(node: AstNode): string {
  const file = (node.pos as Pos)?.file
  return file === undefined ? '' : String(file)
}

class ScopeWalk {
  readonly nodes: AstNode[] = []
  private readonly seen = new Set<AstNode>()
  private readonly pending: AstNode[] = []
  private readonly definitions = new Map<string, AstNode>()
  private readonly snippets = new Map<string, AstNode>()
  // The shallowest depth each snippet was expanded at: a shallower use can reach further below the depth limit.
  private readonly expandedAt = new Map<AstNode, number>()
  private depth = 0
  private hasInclude = false
  private drained = 0
  private flat = false

  constructor(doc: Document) {
    walkNodes(doc, (node) => {
      if (node.type === 'include') this.hasInclude = true
      const key = node.type === 'footnote' ? noteKey(node) : null
      // The first definition of a label or snippet name wins, as in the engine's definition pass.
      if (key !== null && !this.definitions.has(`${fileOf(node)}\u0000${key}`)) this.definitions.set(`${fileOf(node)}\u0000${key}`, node)
      if (node.type === 'snippet_definition' && typeof node.name === 'string' && !this.snippets.has(node.name)) this.snippets.set(node.name, node)
    })
    this.walkBody(doc.children)
    this.drain()
    // An include may reference any root footnote, so with one present none is ruled out.
    if (this.hasInclude) for (const note of this.definitions.values()) this.queue(note)
    this.drain()
    // Another file may use a snippet defined here: what its body references stays in scope, after the local uses.
    // Each body is scanned flat; every definition gets its own turn, so expanding the uses inside it adds nothing.
    this.flat = true
    for (const snippet of this.snippets.values()) this.walkBody(snippet.children ?? [])
    this.drain()
  }

  private drain(): void {
    for (; this.drained < this.pending.length; this.drained++) this.walkBody(this.pending[this.drained]!.children ?? [])
  }

  private queue(note: AstNode): boolean {
    if (this.seen.has(note)) return false
    this.seen.add(note)
    this.pending.push(note)
    return true
  }

  private noteFor(ref: AstNode): AstNode | undefined {
    const key = noteKey(ref)
    if (key === null) return undefined
    return this.definitions.get(`${fileOf(ref)}\u0000${key}`) ?? this.definitions.get(`\u0000${key}`)
  }

  private walkBody(body: unknown): void {
    walkNodes(body, (node) => {
      // A definition is no content where it is written; a snippet's body counts where it is used.
      if (node.type === 'footnote' || node.type === 'snippet_definition') return false
      if (node.type === 'inline_footnote') {
        this.queue(node)
        return false
      }
      if (!this.seen.has(node)) {
        this.seen.add(node)
        this.nodes.push(node)
      }
      if (node.type === 'snippet_use') this.expand(node)
      if (node.type !== 'footnote_ref') return
      const note = this.noteFor(node)
      if (note) this.queue(note)
    })
  }

  private expand(use: AstNode): void {
    const snippet = typeof use.name === 'string' ? this.snippets.get(use.name) : undefined
    if (snippet && !this.flat) this.expandSnippet(snippet)
  }

  private expandSnippet(snippet: AstNode): void {
    const depth = this.depth + 1
    // Past the engine's nesting limit (`SNIPPET_DEPTH`) a use stays source text and expands nothing. A use no
    // shallower than an earlier one meets no footnote reference that one did not, so a chain of uses stays linear.
    if (depth > SNIPPET_DEPTH || (this.expandedAt.get(snippet) ?? Infinity) <= depth) return
    this.expandedAt.set(snippet, depth)
    this.depth = depth
    this.walkBody(snippet.children ?? [])
    this.depth = depth - 1
  }
}

function collectScope(doc: Document): readonly AstNode[] {
  return new ScopeWalk(doc).nodes
}
