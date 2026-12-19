import { renderView, type Document } from './engine.js'
import { walkNodes, type AstNode } from './ast-walk.js'

/**
 * The nodes a `</#id>` can resolve against, in the order the engine registers
 * its anchors (carve-js `numberedXrefAnchors`): the main body first, then each
 * footnote body in first-reference order, a footnote referenced only from
 * another footnote after it. A footnote nobody references is no anchor scope,
 * so its headings and captioned hosts resolve nothing.
 *
 * The walk reads the engine's resolved view of the tree (`renderView`), where
 * admitted snippet uses are expanded and refused ones are literal text, so no
 * snippet limit is modeled here. The nodes returned are the parse tree's own.
 */
export function crossrefScopeNodes(doc: Document): readonly AstNode[] {
  return scopeOf(doc).nodes
}

/** Whether the engine anchors anything on this node at all: an unreferenced footnote does not render. */
export function inCrossrefScope(doc: Document, node: unknown): boolean {
  const scope = scopeOf(doc)
  scope.members ??= new Set<unknown>(scope.nodes)
  return scope.members.has(node)
}

/** The resolved-view copy of a parse node, which carries the numbers a render gives (a caption's `n`). */
export function resolvedNode<T>(doc: Document, node: T): T {
  return (scopeOf(doc).resolved.get(node as AstNode) as T | undefined) ?? node
}

type Scope = { nodes: AstNode[], resolved: Map<AstNode, AstNode>, members?: Set<unknown> }

const scopeByDoc = new WeakMap<Document, Scope>()

function scopeOf(doc: Document): Scope {
  let scope = scopeByDoc.get(doc)
  if (!scope) {
    scope = collectScope(doc)
    scopeByDoc.set(doc, scope)
  }
  return scope
}

function collectScope(doc: Document): Scope {
  const own = new ScopeWalk(doc as unknown as AstNode)
  // Snippet expansion is the one step `parse` skips and a render runs; without a use the two trees resolve alike.
  if (!own.sawSnippetUse) return { nodes: own.nodes, resolved: new Map() }
  let view: AstNode
  try {
    view = renderView(doc) as unknown as AstNode
  } catch {
    // A tree the resolve stage refuses keeps the parse tree: snippet uses then count as unexpanded.
    return { nodes: own.nodes, resolved: new Map() }
  }
  const byPlace = new Map<string, AstNode>()
  walkNodes(doc, (node) => {
    const key = placeKey(node)
    if (key !== null && !byPlace.has(key)) byPlace.set(key, node)
  })
  const nodes: AstNode[] = []
  const resolved = new Map<AstNode, AstNode>()
  for (const copy of new ScopeWalk(view).nodes) {
    // A snippet's expanded copy has no source position and no parse twin; it holds no anchor either.
    const key = placeKey(copy)
    const own = key === null ? undefined : byPlace.get(key)
    if (own === undefined || resolved.has(own)) continue
    resolved.set(own, copy)
    nodes.push(own)
  }
  return { nodes, resolved }
}

type Pos = { file?: unknown, startOffset?: number, endOffset?: number } | undefined

function placeKey(node: AstNode): string | null {
  const pos = node.pos as Pos
  if (pos?.startOffset === undefined || pos.endOffset === undefined) return null
  return `${node.type}\u0000${pos.file === undefined ? '' : String(pos.file)}\u0000${pos.startOffset}\u0000${pos.endOffset}`
}

/** One file's footnote labels, inside the file that included it (carve-js `fileScope`, `lookUp`). */
class NoteScope {
  readonly notes = new Map<string, AstNode>()

  constructor(readonly outer: NoteScope | null, owner: AstNode) {
    // Only a file's top-level definitions are definitions; the first one of a label wins.
    for (const child of Array.isArray(owner.children) ? owner.children as AstNode[] : []) {
      if (child?.type === 'footnote' && typeof child.key === 'string' && !this.notes.has(child.key)) this.notes.set(child.key, child)
    }
  }

  lookUp(key: string): AstNode | undefined {
    for (let at: NoteScope | null = this; at !== null; at = at.outer) {
      const found = at.notes.get(key)
      if (found !== undefined) return found
    }
    return undefined
  }
}

type Item = { value: unknown, scope: NoteScope }

class ScopeWalk {
  readonly nodes: AstNode[] = []
  private readonly seen = new Set<AstNode>()
  private readonly pending: Array<{ note: AstNode, scope: NoteScope }> = []
  private readonly snippets: AstNode[] = []
  private readonly root: NoteScope
  private unresolvedInclude = false
  sawSnippetUse = false
  private drained = 0

  constructor(doc: AstNode) {
    this.root = new NoteScope(null, doc)
    this.walkBody(doc.children, this.root)
    this.drain()
    // An unresolved include may reference any root footnote, so with one present none is ruled out.
    if (this.unresolvedInclude) for (const note of this.root.notes.values()) this.queue(note, this.root)
    this.drain()
    // Another file may use a snippet defined here: what its body references stays in scope, after the local uses.
    for (const snippet of this.snippets) this.walkBody(snippet.children ?? [], this.root)
    this.drain()
  }

  private drain(): void {
    for (; this.drained < this.pending.length; this.drained++) {
      const { note, scope } = this.pending[this.drained]!
      this.walkBody(note.children ?? [], scope)
    }
  }

  private queue(note: AstNode, scope: NoteScope): void {
    if (this.seen.has(note)) return
    this.seen.add(note)
    this.pending.push({ note, scope })
  }

  // Iterative: an expanded snippet chain can nest inlines deeper than the call stack.
  // Pre-order like `walkNodes`: every property but `pos` and `attrs`.
  private walkBody(body: unknown, scope: NoteScope): void {
    const stack: Item[] = [{ value: body, scope }]
    for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
      const { value } = item
      if (Array.isArray(value)) {
        for (let at = value.length - 1; at >= 0; at--) stack.push({ value: value[at], scope: item.scope })
        continue
      }
      if (!value || typeof value !== 'object') continue
      const node = value as AstNode
      let inner = item.scope
      if (typeof node.type === 'string') {
        if (!this.visit(node, item.scope)) continue
        // A resolved include is a file scope of its own; its labels shadow the including file's.
        if (node.type === 'include' && Array.isArray(node.children)) inner = new NoteScope(item.scope, node)
      }
      const names = Object.keys(node)
      for (let at = names.length - 1; at >= 0; at--) {
        const name = names[at]!
        const child = node[name]
        if (name !== 'pos' && name !== 'attrs' && child !== null && typeof child === 'object') stack.push({ value: child, scope: inner })
      }
    }
  }

  /** Records one node; false skips its subtree. */
  private visit(node: AstNode, scope: NoteScope): boolean {
    // A definition is no content where it is written; a snippet's body counts where the engine expanded it.
    if (node.type === 'footnote') return false
    if (node.type === 'snippet_definition') {
      this.snippets.push(node)
      return false
    }
    if (node.type === 'inline_footnote') {
      this.queue(node, scope)
      return false
    }
    if (node.type === 'include' && !Array.isArray(node.children)) this.unresolvedInclude = true
    if (node.type === 'snippet_use') this.sawSnippetUse = true
    // A snippet's expanded copy has no position and so no parse twin: only its footnote references matter.
    if (node.pos !== undefined && !this.seen.has(node)) {
      this.seen.add(node)
      this.nodes.push(node)
    }
    if (node.type === 'footnote_ref' && typeof node.key === 'string') {
      const note = scope.lookUp(node.key)
      if (note) this.queue(note, this.scopeOfNote(note, scope))
    }
    return true
  }

  // The body of a note is resolved in the scope that defines it.
  private scopeOfNote(note: AstNode, from: NoteScope): NoteScope {
    for (let at: NoteScope | null = from; at !== null; at = at.outer) if (at.notes.get(note.key as string) === note) return at
    return from
  }
}
