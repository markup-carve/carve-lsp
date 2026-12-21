import { renderView, type Document } from './engine.js'
import { type AstNode } from './ast-walk.js'
import { headingId } from './tree.js'
import type { SnippetGate } from './snippet-gate.js'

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

/** How many leading scope nodes the render reaches; the rest are fallbacks kept for files that may include this one. */
export function reachedCount(doc: Document): number {
  return scopeOf(doc).reached
}

export function inExpandedBody(doc: Document, node: AstNode): boolean {
  return scopeOf(doc).expandedBody.has(node)
}

/** Whether the render places any footnote: a note reached from rendered content. */
export function rendersNotes(doc: Document): boolean {
  return scopeOf(doc).notes
}

/** Whether the engine anchors anything on this node at all: an unreferenced footnote does not render. */
export function inCrossrefScope(doc: Document, node: unknown): boolean {
  const scope = scopeOf(doc)
  scope.members ??= new Set<unknown>(scope.nodes)
  return scope.members.has(node)
}

/** The id a render gives a heading: a snippet in its text changes the generated id. */
export function anchorHeadingId(doc: Document, heading: { attrs?: { id?: string }; generatedId?: string }): string | undefined {
  return headingId(resolvedNode(doc, heading))
}

/** The resolved-view copy of a parse node, which carries the numbers a render gives (a caption's `n`). */
export function resolvedNode<T>(doc: Document, node: T): T {
  return (scopeOf(doc).resolved.get(node as AstNode) as T | undefined) ?? node
}

type Scope = { expandedBody: Set<AstNode>, nodes: AstNode[], resolved: Map<AstNode, AstNode>, notes: boolean, reached: number, members?: Set<unknown> }

const scopeByDoc = new WeakMap<Document, Scope>()
const completeDocs = new WeakMap<Document, SnippetGate | undefined>()

/**
 * Marks a merged document, which holds every file a render sees: its scope keeps only the snippet bodies the render
 * expands. A standalone file keeps every winning body, since a file that includes it may expand one.
 */
export function markComplete(doc: Document, selection?: SnippetGate): void {
  completeDocs.set(doc, selection)
}

function scopeOf(doc: Document): Scope {
  let scope = scopeByDoc.get(doc)
  if (!scope) {
    scope = collectScope(doc)
    scopeByDoc.set(doc, scope)
  }
  return scope
}

function collectScope(doc: Document): Scope {
  const complete = completeDocs.has(doc)
  const selection = completeDocs.get(doc)
  const own = new ScopeWalk(doc as unknown as AstNode, complete, doc as unknown as AstNode, selection)
  // Snippet expansion is the one step `parse` skips and a render runs; without a use the two trees resolve alike. A
  // render with uses only in captions expands nothing either (carve-js 6674), so its caption labels and numbers are
  // the parse tree's (#741).
  if (!own.sawSnippetUse || !own.captionSnippets) return { expandedBody: own.expandedBody, nodes: own.nodes, resolved: new Map(), notes: own.notes, reached: own.reached }
  let view: AstNode
  try {
    view = renderView(doc) as unknown as AstNode
  } catch {
    // A tree the resolve stage refuses keeps the parse tree: snippet uses then count as unexpanded.
    return { expandedBody: own.expandedBody, nodes: own.nodes, resolved: new Map(), notes: own.notes, reached: own.reached }
  }
  const twins = twinsOf(view, doc as unknown as AstNode)
  const walk = new ScopeWalk(view, complete, doc as unknown as AstNode, selection)
  const nodes: AstNode[] = []
  const resolved = new Map<AstNode, AstNode>()
  const expandedBody = new Set<AstNode>()
  let reached = 0
  walk.nodes.forEach((copy, index) => {
    const twin = twins.get(copy)
    if (twin === undefined || resolved.has(twin)) return
    resolved.set(twin, copy)
    nodes.push(twin)
    if (walk.expandedBody.has(copy)) expandedBody.add(twin)
    if (index < walk.reached) reached = nodes.length
  })
  return { expandedBody, nodes, resolved, notes: walk.notes, reached }
}

/**
 * Each positioned node of the resolved view, paired with its parse node: the nth node of a type and source span in
 * one tree is the nth in the other, so a file included twice keeps its two occurrences apart. A snippet's expanded
 * copy has no position and no twin; it holds no anchor either.
 */
function twinsOf(view: AstNode, doc: AstNode): Map<AstNode, AstNode> {
  const byPlace = new Map<string, AstNode[]>()
  forEachNode(doc, (node) => {
    const key = placeKey(node)
    if (key === null) return
    const list = byPlace.get(key)
    if (list) list.push(node)
    else byPlace.set(key, [node])
  })
  const twins = new Map<AstNode, AstNode>()
  const seenAt = new Map<string, number>()
  forEachNode(view, (node) => {
    // An expanded snippet copy, and everything below it, has no parse twin.
    if (node.origin !== undefined) return false
    const key = placeKey(node)
    if (key === null) return
    const at = seenAt.get(key) ?? 0
    seenAt.set(key, at + 1)
    const twin = byPlace.get(key)?.[at]
    if (twin !== undefined) twins.set(node, twin)
  })
  return twins
}

/** Pre-order over every property but `pos` and `attrs`, like `walkNodes`, without recursion. */
/** Return false from `visit` to skip the node's subtree. */
function forEachNode(root: unknown, visit: (node: AstNode) => boolean | void): void {
  const stack: unknown[] = [root]
  for (let value = stack.pop(); value !== undefined; value = stack.pop()) {
    if (Array.isArray(value)) {
      for (let at = value.length - 1; at >= 0; at--) stack.push(value[at])
      continue
    }
    if (!value || typeof value !== 'object') continue
    const node = value as AstNode
    if (typeof node.type === 'string' && visit(node) === false) continue
    pushChildren(node, (child) => stack.push(child))
  }
}

function pushChildren(node: AstNode, push: (child: object) => void): void {
  const names = Object.keys(node)
  for (let at = names.length - 1; at >= 0; at--) {
    const name = names[at]!
    const child = node[name]
    if (name !== 'pos' && name !== 'attrs' && child !== null && typeof child === 'object') push(child)
  }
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

/** Whether a tree uses a snippet, counting uses inside captions or only those outside every caption. */
export function usesSnippet(doc: AstNode, inCaptions: boolean): boolean {
  let found = false
  forEachNode(doc, (node) => {
    if (found || (!inCaptions && node.type === 'caption')) return false
    if (node.type === 'snippet_use' || (node.origin as { kind?: unknown } | undefined)?.kind === 'snippet') found = true
  })
  return found
}

type Item = { value: unknown, scope: NoteScope, caption?: boolean }

// Leaves of the snippet registry walk (carve-js `HOLDS_NO_INCLUDE`).
const HOLDS_NO_DEFINITION = new Set([
  'paragraph', 'heading', 'code_block', 'comment', 'raw_block', 'thematic_break', 'line_block', 'snippet_use',
  'cell_paragraph', 'link_reference_definition', 'abbreviation_def', 'citation_definition', 'frontmatter', 'text',
])
type Snippet = { node: AstNode, scope: NoteScope }

class ScopeWalk {
  readonly nodes: AstNode[] = []
  private readonly seen = new Set<AstNode>()
  private readonly pending: Array<{ note: AstNode, scope: NoteScope, active: boolean }> = []
  // Whether a note was reached before the fallbacks that keep notes in scope without rendering them.
  notes = false
  // How many of `nodes` the render reaches, before the fallbacks.
  reached = 0
  private readonly root: NoteScope
  private readonly fileScopes = new Map<AstNode, NoteScope>()
  // The winning definition of each snippet name, and the file scope it was written in.
  private readonly snippets = new Map<string, Snippet>()
  private unresolvedInclude = false
  sawSnippetUse = false
  private drained = 0
  // The snippets whose expanded copies the walk reached.
  private active = false
  readonly expandedBody = new Set<AstNode>()
  private readonly expanded = new Set<string>()
  private expands: boolean | undefined

  constructor(doc: AstNode, private readonly complete = false, private readonly gate: AstNode = doc, private readonly selection?: SnippetGate) {
    this.root = new NoteScope(null, doc)
    this.collectSnippets(doc, this.root)
    this.walkBody(doc.children, this.root)
    this.drain()
    this.reached = this.nodes.length
    this.notes = this.pending.length > 0
    const rendered = new Set(this.expanded)
    // An unresolved include may reference any root footnote, so with one present none is ruled out - in a standalone
    // file; a complete document's unresolved include renders nothing.
    if (this.unresolvedInclude && !complete) for (const note of this.root.notes.values()) this.queue(note, this.root)
    this.drain()
    // Another file may use a snippet defined here: what its body references stays in scope, after the local uses. A
    // complete document has no other file: only the bodies the render expanded count.
    for (const [name, { node, scope }] of this.snippets) {
      const active = rendered.has(name)
      if (complete && !active) continue
      this.active = active
      this.walkBody(node.children ?? [], scope)
    }
    this.drain()
  }

  /**
   * Whether the render expands snippets, and so keeps a caption's snippet copy: only when the document uses a snippet
   * outside any caption (carve-js 6674). Read from the parse tree, where an undefined snippet's use is still a use.
   */
  get captionSnippets(): boolean {
    this.expands ??= this.selection?.expands() ?? usesSnippet(this.gate, false)
    return this.expands
  }

  private fileScope(include: AstNode, outer: NoteScope): NoteScope {
    let scope = this.fileScopes.get(include)
    if (!scope) {
      scope = new NoteScope(outer, include)
      this.fileScopes.set(include, scope)
    }
    return scope
  }

  // The first definition of a name in the expanded tree wins (C2-N-090), containers included (carve-js
  // `snippetRegistry`); its file scope is the include around it.
  private collectSnippets(doc: AstNode, root: NoteScope): void {
    const stack: Item[] = [{ value: doc.children, scope: root }]
    for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
      const { value, scope } = item
      if (Array.isArray(value)) {
        for (let at = value.length - 1; at >= 0; at--) stack.push({ value: value[at], scope })
        continue
      }
      if (!value || typeof value !== 'object') continue
      const node = value as AstNode
      if (node.type === 'snippet_definition') {
        if (typeof node.name === 'string' && !this.snippets.has(node.name)) this.snippets.set(node.name, { node, scope })
        continue
      }
      if (HOLDS_NO_DEFINITION.has(node.type!)) continue
      const inner = node.type === 'include' && Array.isArray(node.children) ? this.fileScope(node, scope) : scope
      pushChildren(node, (child) => stack.push({ value: child, scope: inner }))
    }
  }

  private drain(): void {
    for (; this.drained < this.pending.length; this.drained++) {
      const { note, scope, active } = this.pending[this.drained]!
      this.active = active
      this.walkBody(note.children ?? [], scope)
    }
  }

  private queue(note: AstNode, scope: NoteScope): void {
    if (this.seen.has(note)) return
    this.seen.add(note)
    this.pending.push({ note, scope, active: this.active })
  }

  // Iterative: an expanded snippet chain can nest inlines deeper than the call stack.
  private walkBody(body: unknown, scope: NoteScope): void {
    const stack: Item[] = [{ value: body, scope }]
    for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
      const { value } = item
      if (Array.isArray(value)) {
        for (let at = value.length - 1; at >= 0; at--) stack.push({ value: value[at], scope: item.scope, caption: item.caption })
        continue
      }
      if (!value || typeof value !== 'object') continue
      const node = value as AstNode
      let inner = item.scope
      const caption = item.caption === true || node.type === 'caption'
      if (caption && node.origin !== undefined && !this.captionSnippets) continue
      if (typeof node.type === 'string') {
        inner = this.copyScope(node) ?? inner
        if (!this.visit(node, inner)) continue
        // A resolved include is a file scope of its own; its labels shadow the including file's.
        if (node.type === 'include' && Array.isArray(node.children)) inner = this.fileScope(node, inner)
      }
      pushChildren(node, (child) => stack.push({ value: child, scope: inner, caption }))
    }
  }

  // An expanded snippet copy resolves in the scope of the file that defines the snippet (carve-js `scopeForCopy`).
  private copyScope(node: AstNode): NoteScope | undefined {
    const origin = node.origin as { kind?: unknown, name?: unknown } | undefined
    if (origin?.kind !== 'snippet' || typeof origin.name !== 'string') return undefined
    this.expanded.add(origin.name)
    return this.snippets.get(origin.name)?.scope ?? this.root
  }

  /** Records one node; false skips its subtree. */
  private visit(node: AstNode, scope: NoteScope): boolean {
    // In a complete document, a code include that produced no code block renders its caption as plain text; its
    // footnote references still number their notes.
    if (this.complete && node.type === 'include' && !Array.isArray(node.children) && (node.options as { code?: unknown } | undefined)?.code !== undefined) {
      forEachNode(node.caption, (inner) => {
        if (inner.type === 'inline_footnote') this.queue(inner, scope)
        const note = inner.type === 'footnote_ref' && typeof inner.key === 'string' ? scope.lookUp(inner.key) : undefined
        if (note) this.queue(note, this.scopeOfNote(note, scope))
      })
      return false
    }
    // A definition is no content where it is written; a snippet's body counts where the engine expanded it.
    if (node.type === 'footnote' || node.type === 'snippet_definition') return false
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
      if (this.active) this.expandedBody.add(node)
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
