import { type Location } from 'vscode-languageserver-types'
import { type Document, type Position as SourcePosition } from './engine.js'
import { type AstNode, walkNodes } from './ast-walk.js'
import { captionTargetById, crossrefTargetById, type CaptionTarget } from './captions.js'
import { anchorHeadingId, crossrefScopeNodes, inCrossrefScope, markComplete, rendersNotes, resolvedNode } from './crossref-scope.js'
import { resolveIncludes, type IncludeOptions, type IncludeResolution } from './includes.js'
import { portableIncludePaths } from './include-paths.js'
import { astColumnToCharacter, sourceLines } from './position.js'
import { ownStartLine } from './tree.js'

type Heading = import('./engine.js').Heading

/** What a crossref id names: a heading, a captioned host, or (for a fragment link) another block carrying the id. */
export type CrossrefTarget =
  | { kind: 'heading', node: Heading, pos: SourcePosition }
  | { kind: 'caption', node: CaptionTarget, pos: SourcePosition }
  | { kind: 'block', node: AstNode, pos: SourcePosition }

/**
 * The one tree every crossref feature resolves against (#731). When a resolver is configured and the document
 * includes anything, that is the merged document the render uses, so a miss there is final; otherwise it is the
 * standalone parse, and the workspace index may answer what it misses.
 *
 * Root nodes of the standalone parse map to their merged twins by type and source span: the merge keeps the root's
 * own offsets and stamps a child's nodes with its file.
 */
export class CrossrefModel {
  private twins: Map<string, AstNode> | undefined
  private readonly childLines = new Map<string, string[]>()

  private constructor(
    readonly root: Document,
    private readonly merge: { tree: Document, resolution: IncludeResolution, includes: IncludeOptions } | null,
  ) {}

  /** `root` is the standalone parse of `source`. */
  static of(root: Document, source: string, includes: IncludeOptions | undefined): CrossrefModel {
    if (!includes?.resolver || !holdsInclude(root)) return new CrossrefModel(root, null)
    const resolution = resolveIncludes(source, includes)
    const tree = resolution.expanded
    if (tree) markComplete(tree)
    return new CrossrefModel(root, tree ? { tree, resolution, includes } : null)
  }

  /** Whether a merge ran: its answer, a miss included, is the render's. */
  get merged(): boolean {
    return this.merge !== null
  }

  /** The tree targets resolve in. */
  get targets(): Document {
    return this.merge?.tree ?? this.root
  }

  /** The target-tree node for a root node, or undefined when the merge dropped it. */
  twin<T>(node: T): T | undefined {
    if (!this.merge) return node
    this.twins ??= rootTwins(this.merge.tree)
    const key = placeKey(node as AstNode)
    return key === null ? undefined : this.twins.get(key) as T | undefined
  }

  /** Whether the render anchors anything on this root node. */
  anchored(node: AstNode): boolean {
    const twin = this.twin(node)
    return twin !== undefined && this.rendered(twin)
  }

  /** Whether a target-tree node is rendered content (a merged document's scope holds only expanded snippet bodies). */
  rendered(node: AstNode): boolean {
    return inCrossrefScope(this.targets, node)
  }

  /** The id a render gives this root heading. */
  headingId(heading: { attrs?: { id?: string }; generatedId?: string }): string | undefined {
    const twin = this.twin(heading)
    return twin === undefined ? undefined : anchorHeadingId(this.targets, twin)
  }

  /** The resolved copy of a root node: a collapsed reference's href, a heading's expanded text. */
  resolved<T>(node: T): T {
    const twin = this.twin(node)
    return twin === undefined ? node : this.resolvedTarget(twin)
  }

  private copies: Map<AstNode, AstNode> | undefined

  /** The resolved copy of a target-tree node. */
  resolvedTarget<T>(node: T): T {
    this.copies ??= captionCopies(this.targets)
    return (this.copies.get(node as AstNode) as T | undefined) ?? resolvedNode(this.targets, node)
  }

  /** The first anchored heading the predicate accepts, in render order. */
  findHeading(matches: (heading: Heading) => boolean): Heading | null {
    for (const node of crossrefScopeNodes(this.targets)) {
      if (node.type === 'heading' && matches(node as unknown as Heading)) return node as unknown as Heading
    }
    return null
  }

  /**
   * What `id` names. A crossref: a heading first, then the first numbered host. A fragment link: whichever element
   * the render gives the id first, as a browser follows document order (#738).
   */
  target(id: string, xref: boolean): CrossrefTarget | null {
    const doc = this.targets
    const heading = this.headingIds().get(id)
    if (xref) {
      if (heading?.pos) return { kind: 'heading', node: heading, pos: heading.pos }
      // A crossref links only a numbered host (carve-js `numberedXrefAnchors`); an unnumbered one stays literal text.
      const caption = crossrefTargetById(doc, id)
      return caption?.pos && caption.text !== null ? { kind: 'caption', node: caption, pos: this.authoredAt(caption.pos) } : null
    }
    const caption = captionTargetById(doc, id)
    const block = this.blockIds().get(id)
    const candidates: CrossrefTarget[] = []
    if (heading?.pos) candidates.push({ kind: 'heading', node: heading, pos: heading.pos })
    if (caption?.pos) candidates.push({ kind: 'caption', node: caption, pos: caption.pos })
    if (block?.pos) candidates.push({ kind: 'block', node: block, pos: block.pos as SourcePosition })
    const first = this.firstRendered(candidates)
    return first && first.kind !== 'heading' ? { ...first, pos: this.authoredAt(first.pos) } : first
  }

  private order: Map<object, number> | undefined

  // The candidate whose node comes first in render order; a caption target's pos is its host node's.
  private firstRendered(candidates: CrossrefTarget[]): CrossrefTarget | null {
    if (candidates.length < 2) return candidates[0] ?? null
    if (!this.order) {
      const order = new Map<object, number>()
      crossrefScopeNodes(this.targets).forEach((node, index) => {
        if (node.pos && !order.has(node.pos)) order.set(node.pos, index)
      })
      this.order = order
    }
    const rank = (candidate: CrossrefTarget): number => this.order!.get(candidate.pos) ?? Number.MAX_SAFE_INTEGER
    return candidates.reduce((best, candidate) => rank(candidate) < rank(best) ? candidate : best)
  }

  private directives: Map<object, SourcePosition> | undefined

  // The code block a code include becomes sits in the included file, but its id and caption are written on the
  // directive: the target is the directive.
  private authoredAt(pos: SourcePosition): SourcePosition {
    if (!this.merge) return pos
    if (!this.directives) {
      const directives = new Map<object, SourcePosition>()
      walkNodes(this.targets, (node) => {
        const block = node.type === 'include' && Array.isArray(node.children) ? (node.children as AstNode[])[0] : undefined
        if (block?.pos && node.pos && (node.options as { code?: unknown } | undefined)?.code !== undefined) directives.set(block.pos, node.pos as SourcePosition)
      })
      this.directives = directives
    }
    return this.directives.get(pos) ?? pos
  }

  private blocks: Map<string, AstNode> | undefined
  private headings: Map<string, Heading> | undefined

  // The first anchored heading rendering each id.
  private headingIds(): Map<string, Heading> {
    if (this.headings) return this.headings
    const headings = new Map<string, Heading>()
    for (const node of crossrefScopeNodes(this.targets)) {
      if (node.type !== 'heading') continue
      const id = anchorHeadingId(this.targets, node as { attrs?: { id?: string }; generatedId?: string })
      if (id !== undefined && !headings.has(id)) headings.set(id, node as unknown as Heading)
    }
    this.headings = headings
    return headings
  }

  // The first block declaring each id in anchor order, for fragment links.
  private blockIds(): Map<string, AstNode> {
    if (this.blocks) return this.blocks
    const eligible = new Set<AstNode>()
    walkNodes(this.targets, (node, ancestors) => {
      if ((node.attrs as { id?: string } | undefined)?.id !== undefined && declaresBlockId(node, ancestors)) eligible.add(node)
    })
    const blocks = new Map<string, AstNode>()
    const scope = crossrefScopeNodes(this.targets)
    // The first `::: footnotes` directive is where rendered notes go, and its attributes go with it; any other, or
    // one with no note to place, is a div.
    const placement = rendersNotes(this.targets) ? placementDirective(this.targets) : undefined
    for (const node of scope) {
      if (node === placement) continue
      const id = (node.attrs as { id?: string } | undefined)?.id
      // A code include that produced no code block anchors nothing.
      const failed = node.type === 'include' && !Array.isArray(node.children)
      if (id !== undefined && eligible.has(node) && !blocks.has(id) && !(this.merge && failed)) blocks.set(id, node)
    }
    this.blocks = blocks
    return blocks
  }

  /** Whether a root node is the host `id` resolves to. */
  owns(id: string, node: AstNode | undefined): boolean {
    const pos = node === undefined ? undefined : this.twin(node)?.pos
    return pos !== undefined && this.ownsPos(id, pos)
  }

  /** A host owns its id when a fragment link or a crossref resolves to it: the first host, or the first numbered one. */
  ownsPos(id: string, pos: object): boolean {
    return this.target(id, false)?.pos === pos || this.target(id, true)?.pos === pos
  }

  /** Where a host's id is written: a code include's generated code block maps back to its directive. */
  hostPos(pos: SourcePosition): SourcePosition {
    return this.authoredAt(pos)
  }

  /** The included file a target-tree position sits in, when it has a real path; undefined for the root. */
  fileOf(pos: SourcePosition): { uri: string, lines: string[] } | null | undefined {
    const file = (pos as { file?: string }).file
    if (file === undefined) return undefined
    const child = this.merge?.resolution.documents.find((document) => document.id === file)
    if (child?.watch === undefined) return null
    // Split once per file: a references request maps every usage an included file holds.
    let lines = this.childLines.get(file)
    if (!lines) {
      // AST columns do not count a leading byte order mark, and neither does an editor.
      lines = sourceLines(child.source.replace(/^\uFEFF/, ''))
      this.childLines.set(file, lines)
    }
    return { uri: (this.merge!.includes.paths ?? portableIncludePaths).toUri(child.watch), lines }
  }

  /**
   * The line a target-tree node starts on, its own first line after any attribute line, from its start to its end
   * column. The location is a child's `watch` path, never its id: a virtual-filesystem resolver can return an id that
   * looks like a path and opens nothing.
   */
  locate(rootUri: string, pos: SourcePosition, rootSource: string): Location | null {
    const child = this.fileOf(pos)
    if (child === null) return null
    const file = child ?? { uri: rootUri, lines: sourceLines(rootSource) }
    const lines = file.lines
    const line = ownStartLine(pos, lines)
    // The end column counts codepoints, the range UTF-16 code units; without one, 199 stands for the whole line.
    // A node that ends on a later line ends this line where the line does.
    const end = pos.endColumn === undefined ? 199
      : pos.endLine - 1 !== line ? (lines[line] ?? '').length
      : astColumnToCharacter(lines[line] ?? '', pos.endColumn)
    return { uri: file.uri, range: { start: { line, character: 0 }, end: { line, character: end } } }
  }

  /** The exact span of a node an included file contributed, in that file. */
  span(pos: SourcePosition): Location | null {
    const file = this.fileOf(pos)
    if (!file) return null
    const lines = file.lines
    const start = pos.startLine - 1
    const end = pos.endLine - 1
    return {
      uri: file.uri,
      range: {
        start: { line: start, character: astColumnToCharacter(lines[start] ?? '', pos.startColumn ?? 1) },
        end: { line: end, character: astColumnToCharacter(lines[end] ?? '', pos.endColumn ?? 1) },
      },
    }
  }
}

export const VERBATIM = new Set(['code_block', 'raw_block', 'comment', 'code', 'raw_inline', 'math', 'frontmatter', 'autolink'])
const INLINE_HOSTS = new Set(['paragraph', 'heading', 'table_cell', 'definition_term', 'line_block'])
// Directives and definitions render no element, so their attributes anchor nothing.
const RENDERS_NOTHING = new Set(['link_reference_definition', 'abbreviation_def', 'citation_definition', 'snippet_definition'])

/** Whether a node with an id renders it as a block anchor: among verbatim blocks only a code block does. */
export function declaresBlockId(node: AstNode, ancestors: readonly AstNode[]): boolean {
  // A snippet body renders only where it expands, as a copy whose ids are its own.
  // A code include hands its attributes to the code block it becomes; any other include's attributes do nothing.
  if (node.type === 'include') return (node.options as { code?: unknown } | undefined)?.code !== undefined
  return node.type !== 'heading' && !RENDERS_NOTHING.has(node.type!) && (!VERBATIM.has(node.type!) || node.type === 'code_block') &&
    !ancestors.some((ancestor) => INLINE_HOSTS.has(ancestor.type!) || ancestor.type === 'snippet_definition')
}

// The first top-level `::: footnotes` directive (in the root or an include's top level), where the render places notes.
function placementDirective(doc: Document): AstNode | undefined {
  let found: AstNode | undefined
  walkNodes(doc, (node, ancestors) => {
    if (found) return false
    if (ancestors.some((ancestor) => ancestor.type !== 'document' && ancestor.type !== 'include')) return false
    if (node.type === 'directive' && node.kind === 'footnotes') found = node
  })
  return found
}


const holdsIncludeByDoc = new WeakMap<Document, boolean>()

function holdsInclude(doc: Document): boolean {
  let found = holdsIncludeByDoc.get(doc)
  if (found === undefined) {
    found = false
    walkNodes(doc, (node) => {
      if (found) return false
      if (node.type === 'include') found = true
    })
    holdsIncludeByDoc.set(doc, found)
  }
  return found
}

type Place = { file?: string, startOffset?: number, endOffset?: number } | undefined

function placeKey(node: AstNode | undefined): string | null {
  const pos = node?.pos as Place
  if (pos?.startOffset === undefined || pos.endOffset === undefined || pos.file !== undefined) return null
  return `${node!.type}\u0000${pos.startOffset}\u0000${pos.endOffset}`
}

// Keyed by place: a root node occurs once in the merged tree, a child's nodes carry a file and never match.
/**
 * A code include's caption is authored on the directive and resolved on the code block the include becomes, as a
 * copy without positions: each authored caption node maps to the copy in the resolved view, snippets expanded.
 */
function captionCopies(tree: Document): Map<AstNode, AstNode> {
  const copies = new Map<AstNode, AstNode>()
  walkNodes(tree, (node) => {
    if (node.type !== 'include' || !Array.isArray(node.children) || !node.caption) return
    const block = (resolvedNode(tree, node).children as AstNode[] | undefined)?.[0]
    if (block?.caption) pairNodes(node.caption as AstNode, block.caption as AstNode, copies)
  })
  return copies
}

// Pairs the n-th authored node of a type with the n-th of the copy: an expanded snippet adds copies (marked with their
// origin, skipped here) and its literal fallback can merge into the text around it, so indexes do not line up.
function pairNodes(authored: AstNode, copy: AstNode, copies: Map<AstNode, AstNode>): void {
  const copiesByType = byType(copy)
  const seen = new Map<string, number>()
  walkNodes(authored, (node) => {
    if (node.type === 'snippet_use') return false
    const at = seen.get(node.type!) ?? 0
    seen.set(node.type!, at + 1)
    const match = copiesByType.get(node.type!)?.[at]
    if (match) copies.set(node, match)
  })
}

function byType(root: AstNode): Map<string, AstNode[]> {
  const nodes = new Map<string, AstNode[]>()
  walkNodes(root, (node) => {
    if ((node.origin as { kind?: unknown } | undefined)?.kind === 'snippet') return false
    const list = nodes.get(node.type!)
    if (list) list.push(node)
    else nodes.set(node.type!, [node])
  })
  return nodes
}


function rootTwins(tree: Document): Map<string, AstNode> {
  const twins = new Map<string, AstNode>()
  walkNodes(tree, (node) => {
    const key = placeKey(node)
    if (key !== null && !twins.has(key)) twins.set(key, node)
  })
  return twins
}
