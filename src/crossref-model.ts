import { type Location } from 'vscode-languageserver-types'
import { type Document, type Position as SourcePosition } from './engine.js'
import { type AstNode, walkNodes } from './ast-walk.js'
import { captionTargets, isPanel, type CaptionTarget } from './captions.js'
import { anchorHeadingId, crossrefScopeNodes, documentPlaces, inCrossrefScope, inExpandedBody, markComplete, reachedCount, rendersNotes, resolvedNode } from './crossref-scope.js'
import { resolveIncludes, type IncludeOptions, type IncludeResolution } from './includes.js'
import { portableIncludePaths } from './include-paths.js'
import { astColumnToCharacter, ByteOffsetIndex, sourceLines } from './position.js'
import { ownStartLine } from './tree.js'

type Heading = import('./engine.js').Heading

/** What a crossref id names: a heading, a captioned host, or (for a fragment link) another block carrying the id. */
export type CrossrefTarget =
  | { kind: 'heading', node: Heading, pos: SourcePosition }
  | { kind: 'caption', node: CaptionTarget, pos: SourcePosition }
  | { kind: 'block', node: AstNode, pos: SourcePosition }

// The anchor a crossref links, kept with its node so a lookup does not elect another host of the same spelling.
type XrefWinner = { id: string, kind: 'heading', node: Heading } | { id: string, kind: 'caption', node: CaptionTarget }

function decodedFragment(fragment: string): string {
  if (!fragment.includes('%')) return fragment
  try { return decodeURIComponent(fragment) } catch { return fragment }
}

/** A heading or numbered host competing for a crossref, by the id it carries. */
export type XrefCandidate = { id: string, pos: SourcePosition, heading: boolean }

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

  /** A fallback can supply an anchor to an include without emitting a usage here. */
  emits(node: AstNode): boolean {
    const twin = this.twin(node)
    return twin !== undefined && (this.reachesPos(twin.pos) || inExpandedBody(this.targets, twin))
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
   * What `id` names. A crossref: the first heading or numbered host written in the document. A collapsed reference:
   * the heading the render linked by its text. A fragment link: whichever element the render gives the id first, as a browser
   * follows document order (#738).
   */
  target(id: string, xref: boolean, collapsed = false): CrossrefTarget | null {
    if (xref && !collapsed) {
      const winner = this.xrefWinner(id)
      if (winner?.kind === 'heading' && winner.node.pos) return { kind: 'heading', node: winner.node, pos: winner.node.pos }
      if (winner?.kind === 'caption' && winner.node.pos) return { kind: 'caption', node: winner.node, pos: this.authoredAt(winner.node.pos) }
      return null
    }
    const heading = this.headingIds().get(id)
    if (collapsed) return heading?.pos ? { kind: 'heading', node: heading, pos: heading.pos } : null
    const first = this.fragmentIds().get(id)
    return first && first.kind !== 'heading' ? { ...first, pos: this.authoredAt(first.pos) } : first ?? null
  }

  /** The id a `#fragment` destination names: percent-decoded where only that id exists, else as written. */
  fragmentId(fragment: string): string {
    const ids = this.fragmentIds()
    const decoded = decodedFragment(fragment)
    return ids.has(decoded) && !ids.has(fragment) && !this.hasInlineId(fragment) ? decoded : fragment
  }

  /** The id a node's resolved `#` href names. Only a link's destination can be percent-encoded. */
  hrefId(node: AstNode, href: string): string {
    return node.type === 'link' ? this.fragmentId(href.slice(1)) : href.slice(1)
  }

  private inlineIds?: Set<string>

  /** Inline owners have no editable declaration in the workspace index. */
  hasInlineId(id: string): boolean {
    if (!this.inlineIds) {
      this.inlineIds = new Set()
      walkNodes(this.targets, (node, ancestors) => {
        const key = (node.attrs as { id?: string } | undefined)?.id
        if (key && ancestors.some(parent => INLINE_HOSTS.has(parent.type!)) && this.rendered(node)) this.inlineIds!.add(key)
      })
    }
    return this.inlineIds.has(id)
  }

  private normalized: Map<string, XrefWinner> | undefined

  /** The anchor id a `</#id>` links (carve-js `resolveXrefs`); null when none. */
  xrefId(id: string): string | null {
    const winner = this.xrefWinner(id)
    return winner ? winner.id : null
  }

  /**
   * The anchor a `</#id>` links (carve-js `numberedXrefAnchors`): of the headings and numbered hosts carrying an id,
   * the first written in the document. Ids that differ but share an NFC form compete in registration order, headings
   * first. Rendered anchors come before a fallback kept only for a file that may include this one.
   */
  private xrefWinner(id: string): XrefWinner | null {
    if (!this.normalized) {
      const normalized = new Map<string, XrefWinner>()
      // Read only for an id carried twice: the places cost a walk of the whole tree.
      const placeOf = (winner: XrefWinner): number => documentPlaces(this.targets).get(winner.node.pos as object) ?? Infinity
      const numbered = captionTargets(this.targets).filter((caption) => caption.text !== null)
      for (const reached of [true, false]) {
        const winners = new Map<string, XrefWinner>()
        const add = (winner: XrefWinner): void => {
          if (this.reachesPos(winner.node.pos) !== reached) return
          const known = winners.get(winner.id)
          if (!known || placeOf(winner) < placeOf(known)) winners.set(winner.id, winner)
        }
        for (const { id: anchor, heading } of this.headingAnchors()) add({ id: anchor, kind: 'heading', node: heading })
        for (const caption of numbered) add({ id: caption.id, kind: 'caption', node: caption })
        for (const winner of winners.values()) {
          const form = winner.id.normalize('NFC')
          if (!normalized.has(form)) normalized.set(form, winner)
        }
      }
      this.normalized = normalized
    }
    return this.normalized.get(id.normalize('NFC')) ?? null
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

  private fragments: Map<string, CrossrefTarget> | undefined
  private headings: Map<string, Heading> | undefined

  // The first anchored heading rendering each id.
  private headingIds(): Map<string, Heading> {
    if (this.headings) return this.headings
    const headings = new Map<string, Heading>()
    for (const { id, heading } of this.headingAnchors()) if (!headings.has(id)) headings.set(id, heading)
    this.headings = headings
    return headings
  }

  private *headingAnchors(): Iterable<{ id: string, heading: Heading }> {
    for (const node of crossrefScopeNodes(this.targets)) {
      if (node.type !== 'heading') continue
      const id = anchorHeadingId(this.targets, node as { attrs?: { id?: string }; generatedId?: string })
      if (id !== undefined) yield { id, heading: node as unknown as Heading }
    }
  }

  // The first element rendering each id, in output order, for fragment links: a heading, a captioned host (a panel
  // included) or another block carrying the id (a paragraph, an uncaptioned listing).
  private fragmentIds(): Map<string, CrossrefTarget> {
    if (this.fragments) return this.fragments
    const doc = this.targets
    const eligible = new Set<AstNode>()
    walkNodes(doc, (node, ancestors) => {
      if ((node.attrs as { id?: string } | undefined)?.id !== undefined && declaresBlockId(node, ancestors)) eligible.add(node)
    })
    const captions = new Map<object, CaptionTarget>()
    for (const caption of captionTargets(doc)) if (caption.pos && !captions.has(caption.pos)) captions.set(caption.pos, caption)
    // The first `::: footnotes` directive is where rendered notes go, and its attributes go with it; any other, or
    // one with no note to place, is a div.
    const placement = rendersNotes(doc) ? placementDirective(doc) : undefined
    const fragments = new Map<string, CrossrefTarget>()
    const fallbacks = new Map<string, CrossrefTarget>()
    for (const node of renderOrder(doc, placement)) {
      const found = this.anchorOf(node, captions.get(node.pos as object), eligible.has(node) && node !== placement)
      const into = found?.fallback ? fallbacks : fragments
      if (found && !into.has(found.id)) into.set(found.id, found.target)
    }
    for (const [id, target] of fallbacks) if (!fragments.has(id)) fragments.set(id, target)
    this.fragments = fragments
    return fragments
  }

  // An unresolved code include renders literal text standalone, but a file including it may resolve it: it answers only
  // an id nothing rendered claims.
  private anchorOf(node: AstNode, caption: CaptionTarget | undefined, block: boolean): { id: string, target: CrossrefTarget, fallback?: boolean } | null {
    const pos = node.pos as SourcePosition | undefined
    if (!pos || !rendersOwnId(this.resolvedTarget(node))) return null
    if (node.type === 'heading') {
      const id = anchorHeadingId(this.targets, node as { attrs?: { id?: string }; generatedId?: string })
      return id === undefined ? null : { id, target: { kind: 'heading', node: node as unknown as Heading, pos } }
    }
    if (caption) return { id: caption.id, target: { kind: 'caption', node: caption, pos } }
    const id = (node.attrs as { id?: string } | undefined)?.id
    // A code include that produced no code block anchors nothing.
    const failed = node.type === 'include' && !Array.isArray(node.children)
    return id !== undefined && block && !(this.merge && failed) ? { id, target: { kind: 'block', node, pos }, fallback: failed } : null
  }

  private reachedPositions: Set<object> | undefined

  /** Whether the render reaches a target, not one kept only as a fallback for files that may include this one. */
  reaches(target: CrossrefTarget | null): target is CrossrefTarget {
    return target !== null && this.reachesPos(target.kind === 'heading' ? target.node.pos : target.pos)
  }

  /** Whether the render reaches the target-tree node at this position. */
  reachesPos(pos: object | undefined): boolean {
    if (!this.reachedPositions) {
      const scope = crossrefScopeNodes(this.targets)
      this.reachedPositions = new Set(scope.slice(0, reachedCount(this.targets)).flatMap((node) => node.pos ? [node.pos as object] : []))
    }
    return pos !== undefined && this.reachedPositions.has(pos)
  }

  private orders: { registered: Map<object, number>, written: Map<object, number> } | undefined

  private hostOrders(): { registered: Map<object, number>, written: Map<object, number> } {
    if (this.orders) return this.orders
    const registered = new Map<object, number>()
    const written = new Map(documentPlaces(this.targets))
    crossrefScopeNodes(this.targets).forEach((node, at) => { if (node.pos && !registered.has(node.pos as object)) registered.set(node.pos as object, at) })
    walkNodes(this.targets, (node) => {
      const at = node.pos ? registered.get(node.pos as object) : undefined
      if (node.type === 'include') {
        // A code include's target is its directive, which stands where the code block it becomes stands.
        const block = Array.isArray(node.children) ? (node.children as AstNode[])[0] : undefined
        const blockAt = block?.pos ? registered.get(block.pos as object) : undefined
        if (at === undefined && blockAt !== undefined && node.pos) registered.set(node.pos as object, blockAt)
      }
      // A group registers its panels with its own caption, before any listing in its body (carve-js `panelAnchors`).
      if (node.type !== 'figure_group' || at === undefined) return
      for (const child of (node.children ?? []) as AstNode[]) {
        if (child.type !== 'include' && child.pos && isPanel(child as Parameters<typeof isPanel>[0])) registered.set(child.pos as object, at)
      }
    })
    return this.orders = { registered, written }
  }

  /**
   * Which of several headings and numbered hosts a `</#id>` links, as `xrefWinner` elects it: rendered ones before
   * fallbacks, then the id registered first, then the first of its hosts in the document.
   */
  elect<T extends XrefCandidate>(candidates: readonly T[]): T | undefined {
    if (candidates.length < 2) return candidates[0]
    const { registered, written } = this.hostOrders()
    const precedes = (order: Map<object, number>, a: SourcePosition, b: SourcePosition): boolean => {
      const at = order.get(a)
      const other = order.get(b)
      return at !== undefined && other !== undefined ? at < other : a.startOffset < b.startOffset
    }
    const first = (among: readonly T[], before: (a: T, b: T) => boolean): T | undefined =>
      among.reduce<T | undefined>((best, next) => best === undefined || before(next, best) ? next : best, undefined)
    const reached = candidates.filter(({ pos }) => this.reachesPos(pos))
    const pool = reached.length > 0 ? reached : candidates
    const id = first(pool, (a, b) => a.heading === b.heading ? precedes(registered, a.pos, b.pos) : a.heading)?.id
    return first(pool.filter((candidate) => candidate.id === id), (a, b) => precedes(written, a.pos, b.pos))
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

  *includedSources(): Iterable<{ uri: string, id: string, source: string }> {
    if (!this.merge) return
    const paths = this.merge.includes.paths ?? portableIncludePaths
    for (const doc of this.merge.resolution.documents) {
      if (doc.watch !== undefined) yield { uri: paths.toUri(doc.watch), id: doc.id, source: doc.source }
    }
  }

  /** The uris of the included files the merge read, each a real path; the root's own uri is not among them. */
  mergedUris(): string[] {
    if (!this.merge) return []
    const paths = this.merge.includes.paths ?? portableIncludePaths
    return this.merge.resolution.documents.flatMap((document) => document.watch === undefined ? [] : [paths.toUri(document.watch)])
  }

  includedUri(id: string): string | undefined {
    const watch = this.merge?.resolution.dependencies.find(dependency => dependency.id === id)?.watch
    return watch && (this.merge!.includes.paths ?? portableIncludePaths).toUri(watch)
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
  private splitRoot: { source: string, lines: string[] } | undefined

  /** The root document's lines, split once: one model locates many targets in the same source. */
  rootLines(source: string): string[] {
    if (this.splitRoot?.source !== source) this.splitRoot = { source, lines: sourceLines(source) }
    return this.splitRoot.lines
  }

  locate(rootUri: string, pos: SourcePosition, rootSource: string): Location | null {
    const child = this.fileOf(pos)
    if (child === null) return null
    const file = child ?? { uri: rootUri, lines: this.rootLines(rootSource) }
    const lines = file.lines
    const line = ownStartLine(pos, lines)
    // The end column counts codepoints, the range UTF-16 code units; without one, 199 stands for the whole line.
    // A node that ends on a later line ends this line where the line does.
    const end = pos.endColumn === undefined ? 199
      : pos.endLine - 1 !== line ? (lines[line] ?? '').length
      : astColumnToCharacter(lines[line] ?? '', pos.endColumn)
    return { uri: file.uri, range: { start: { line, character: 0 }, end: { line, character: end } } }
  }

  private readonly fragmentOffsets = new WeakMap<string[], { bytes: ByteOffsetIndex, starts: number[] }>()

  // A fragment parser strips a selection-leading BOM from columns. The
  // original byte offset still counts it, unlike an ordinary mid-file BOM.
  private fragmentBom(lines: string[], pos: SourcePosition): boolean {
    const line = pos.startLine - 1
    if (!lines[line]?.startsWith('\uFEFF')) return false
    let offsets = this.fragmentOffsets.get(lines)
    if (!offsets) {
      const id = (pos as { file?: string }).file
      const source = this.merge?.resolution.documents.find(document => document.id === id)?.source
      if (!source) return false
      const starts = [0]
      for (const match of source.matchAll(/\r\n?|\n/g)) starts.push(match.index + match[0].length)
      offsets = { bytes: new ByteOffsetIndex(source), starts }
      this.fragmentOffsets.set(lines, offsets)
    }
    const column = astColumnToCharacter(lines[line]!, pos.startColumn)
    return pos.startOffset > offsets.bytes.byteAt(offsets.starts[line]! + column)
  }

  /** The exact span of a node an included file contributed, in that file. */
  span(pos: SourcePosition): Location | null {
    const file = this.fileOf(pos)
    if (!file) return null
    const lines = file.lines
    const start = pos.startLine - 1
    const end = pos.endLine - 1
    const bom = this.fragmentBom(lines, pos)
    const position = (line: number, column: number) => {
      const skip = bom && line === start ? 1 : 0
      const character = skip + astColumnToCharacter((lines[line] ?? '').slice(skip), column)
      return { line, character }
    }
    return { uri: file.uri, range: { start: position(start, pos.startColumn), end: position(end, pos.endColumn) } }
  }
}

export const VERBATIM = new Set(['code_block', 'raw_block', 'comment', 'code', 'raw_inline', 'math', 'frontmatter', 'autolink'])
const INLINE_HOSTS = new Set(['paragraph', 'heading', 'table_cell', 'definition_term', 'line_block'])
// Directives and definitions render no element, so their attributes anchor nothing.
const RENDERS_NOTHING = new Set(['link_reference_definition', 'abbreviation_def', 'citation_definition', 'snippet_definition'])

/**
 * Whether a node with an id renders it as a block anchor: among verbatim blocks a code block does, and an `=html` raw
 * block, which the default render escapes into `<pre id>`; any other raw format is dropped.
 */
export function declaresBlockId(node: AstNode, ancestors: readonly AstNode[]): boolean {
  // A snippet body renders only where it expands, as a copy whose ids are its own.
  // A code include hands its attributes to the code block it becomes; any other include's attributes do nothing.
  if (node.type === 'include') return (node.options as { code?: unknown } | undefined)?.code !== undefined
  return node.type !== 'heading' && !RENDERS_NOTHING.has(node.type!) && (!VERBATIM.has(node.type!) || node.type === 'code_block' || (node.type === 'raw_block' && node.format === 'html')) &&
    !ancestors.some((ancestor) => INLINE_HOSTS.has(ancestor.type!) || ancestor.type === 'snippet_definition')
}

// carve-js `paragraph2`: a paragraph of comments renders nothing, and a bare uncaptioned image takes the paragraph's
// attributes, its own id winning, so the paragraph's id renders only on an image without one. Pass the resolved copy:
// a snippet can expand to a comment.
export function rendersOwnId(node: AstNode): boolean {
  if (node.type !== 'paragraph' || node.caption !== undefined) return true
  const children = Array.isArray(node.children) ? node.children as AstNode[] : []
  if (onlyComments(children)) return false
  if (!bareImage(node, children)) return true
  const id = (node.attrs as { id?: string } | undefined)?.id
  return children.some((child) => child.type === 'image' && ((child.attrs as { id?: string } | undefined)?.id ?? id) === id)
}

const isBreak = (node: AstNode | undefined): boolean => node?.type === 'soft_break' || node?.type === 'hard_break'

// carve-js `onlyComments`: comments and breaks, where a break outside the comments renders unless a comment-only
// line sits beside it.
function onlyComments(children: readonly AstNode[]): boolean {
  const first = children.findIndex((child) => child.type === 'comment')
  if (first < 0 || !children.every((child) => child.type === 'comment' || isBreak(child))) return false
  let last = children.length - 1
  while (children[last]!.type !== 'comment') last--
  return children.every((_, at) => (at >= first && at <= last) || skippedBreak(children, at))
}

function skippedBreak(nodes: readonly AstNode[], at: number): boolean {
  return commentOnlyLine(nodes, at - 1, -1, false) || commentOnlyLine(nodes, at + 1, 1, true)
}

// Whether the line beside a break, walked from `from` by `step`, holds only comments and blank text.
function commentOnlyLine(nodes: readonly AstNode[], from: number, step: number, atEnd: boolean): boolean {
  let comment = false
  for (let at = from; at >= 0 && at < nodes.length; at += step) {
    const node = nodes[at]!
    if (node.type === 'comment') comment = true
    else if (isBreak(node)) return comment && !atEnd
    else if (node.type !== 'text' || !/^[ \t]*$/.test(String(node.value))) return false
  }
  return comment
}

// carve-js `isBareImage`: an unresolved reference image (a key without a src) keeps the paragraph.
function bareImage(node: AstNode, children: readonly AstNode[]): boolean {
  if (node.role !== 'image' || node.dir !== undefined) return false
  const image = children.find((child) => child.type === 'image')
  return image !== undefined && (image.key === undefined || image.src !== undefined)
}

// Scope nodes in output order: the anchor order, except that a placement directive renders the notes the render
// reaches after its own content. Fallback nodes (notes only a file including this one may reach) stay last.
function renderOrder(doc: Document, placement: AstNode | undefined): readonly AstNode[] {
  const scope = crossrefScopeNodes(doc)
  if (!placement) return scope
  const notes = new Set<AstNode>()
  walkNodes(doc, (node) => {
    if (node.type !== 'footnote' && node.type !== 'inline_footnote') return
    walkNodes(node.children, (inner) => { notes.add(inner) })
    return false
  })
  const reached = scope.slice(0, reachedCount(doc))
  const body = reached.filter((node) => !notes.has(node))
  const inside = new Set<AstNode>([placement])
  walkNodes(placement.children, (node) => { inside.add(node) })
  let at = 0
  body.forEach((node, index) => { if (inside.has(node)) at = index + 1 })
  return [...body.slice(0, at), ...reached.filter((node) => notes.has(node)), ...body.slice(at), ...scope.slice(reached.length)]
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

/** Whether a parse holds an include node, the only thing a merge expands from another file. */
export function holdsInclude(doc: Document): boolean {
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
