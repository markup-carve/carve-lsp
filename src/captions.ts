import {
  type BlockNode,
  type CaptionNode,
  type Document,
  type InlineNode,
  type Position as SourcePosition,
} from './engine.js'
import { smartPunctuationText } from './inline-text.js'
import { crossrefScopeNodes, resolvedNode } from './crossref-scope.js'
import { captionInlines, isFigure } from './tree.js'

/**
 * The captioned hosts a `</#id>` can name, and the text each one resolves to.
 *
 * The server used to walk HEADINGS for every crossref feature, so a `</#fig>`
 * naming a captioned figure - a construct that predates composite figures -
 * offered no completion, jumped nowhere and hovered as if the `#` inside it
 * opened a section. This is the other half of the crossref target set (PART 9R
 * R4): `figure`, `table`, `figure_group`, a group's PANELS, and a listing (a `code_block`).
 *
 * WHERE THE NUMBER COMES FROM. Not from here. A numbered caption carries a
 * `caption_number` node whose `n` the engine already resolved, so the text is
 * assembled from the caption the author wrote up to and including that node -
 * "Figure 2" out of `^ Figure #: Group caption`. Re-deriving the sequence would
 * be a second copy of PART 9R R5, and the two would drift the first time a
 * label sequence changed.
 *
 * The PANEL LETTER is the one thing derived here, because no engine API exposes
 * it: panel order among the panels only, a..z then aa, ab (PART 9 §4c). The
 * tests pin it against the anchor text `render` writes for the same id, so
 * the derivation is measured against the engine rather than against a reading
 * of the clause.
 */
export interface CaptionTarget {
  /** The authored id, as written. */
  id: string
  /** What the host is, for a completion label and a hover heading. */
  kind: 'figure' | 'table' | 'composite figure' | 'panel' | 'listing' | 'quote' | 'equation'
  /**
   * The text a `</#id>` resolves to - "Figure 2", "Figure 2a", "Table 1" - or
   * null when the host drew no number. §4c: an unnumbered group's panels are
   * anchors but not caption crossref targets, and the same has always been true
   * of an id on an uncaptioned figure.
   */
  text: string | null
  /** The host's own span, for go-to-definition and find-references. */
  pos: SourcePosition | undefined
}

// One walk per parsed tree. Hover resolves every crossref in the document, so
// walking per lookup made a single hover quadratic in the number of crossrefs.
const targetsByDoc = new WeakMap<Document, Index>()

/** Every captioned host in the document that carries an id, in source order. */
export function captionTargets(doc: Document): readonly CaptionTarget[] {
  return indexed(doc).list
}

/** The host a fragment `#id` names, or null. Ids compare exactly; the first host wins. */
export function captionTargetById(doc: Document, id: string): CaptionTarget | null {
  return indexed(doc).byId.get(id) ?? null
}

/** The host a `</#id>` names: the first numbered host, since an unnumbered one renders no crossref (carve-js `numberedXrefAnchors`). */
export function crossrefTargetById(doc: Document, id: string): CaptionTarget | null {
  const entry = indexed(doc)
  return entry.numberedById.get(id) ?? entry.byId.get(id) ?? null
}

type Index = { list: readonly CaptionTarget[], byId: Map<string, CaptionTarget>, numberedById: Map<string, CaptionTarget> }

function indexed(doc: Document): Index {
  let entry = targetsByDoc.get(doc)
  if (!entry) {
    const list = collectTargets(doc)
    const byId = new Map<string, CaptionTarget>()
    const numberedById = new Map<string, CaptionTarget>()
    for (const target of list) {
      if (!byId.has(target.id)) byId.set(target.id, target)
      if (target.text !== null && !numberedById.has(target.id)) numberedById.set(target.id, target)
    }
    entry = { list, byId, numberedById }
    targetsByDoc.set(doc, entry)
  }
  return entry
}

function collectTargets(doc: Document): CaptionTarget[] {
  const targets: CaptionTarget[] = []
  const panels = new Set<unknown>()
  // Every container is walked, list items and referenced footnote bodies included, in the engine's anchor order.
  for (const node of crossrefScopeNodes(doc)) {
    const block = node as unknown as BlockNode
    if (panels.has(node)) continue
    // The number comes from the resolved view: a footnote reached only through a snippet is numbered there alone.
    const numbered = resolvedNode(doc, block)
    if (block.type === 'figure_group') {
      const groupText = captionRefText(captionInlines((numbered as typeof block).caption))
      pushTarget(targets, block, 'composite figure', groupText)
      collectPanels(block, groupText, targets, panels)
    } else if (isFigure(block)) {
      pushTarget(targets, block, 'figure', captionRefText(captionInlines((numbered as { caption?: CaptionNode }).caption)))
    } else if (block.type === 'table') {
      pushTarget(targets, block, 'table', captionRefText(captionInlines((numbered as typeof block).caption)))
    } else if (block.type === 'code_block') {
      // Only a numbered listing: an unnumbered one would shadow a numbered host that reuses its id.
      const text = captionRefText(captionInlines((numbered as typeof block).caption))
      if (text !== null) pushTarget(targets, block, 'listing', text)
    } else if (block.type === 'block_quote') {
      // A captioned quote renders as a figure; like a listing, only a numbered one is a crossref target here.
      const text = captionRefText(captionInlines((numbered as { caption?: CaptionNode }).caption))
      if (text !== null) pushTarget(targets, block, 'quote', text)
    } else if (block.type === 'paragraph' && (block as { role?: string }).role === 'math') {
      // A captioned display-math paragraph renders as a figure too.
      const text = captionRefText(captionInlines((numbered as { caption?: CaptionNode }).caption))
      if (text !== null) pushTarget(targets, block, 'equation', text)
    }
  }
  return targets
}

/**
 * The letter a panel takes in crossref text: a..z, then aa, ab, ... (§4c).
 *
 * Bijective base-26, not base-26 with a zero digit: the panel after `z` is `aa`,
 * so 26 must not carry as `ba`.
 */
export function panelLetter(index: number): string {
  let out = ''
  let n = index
  do {
    out = String.fromCharCode(97 + (n % 26)) + out
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return out
}

/**
 * A group's panels are its DIRECT tables and captioned children, in source
 * order (§4c). Everything else in the body is plain group content: it can still
 * hold crossref targets of its own, but it draws no letter and does not shift
 * the letters of the panels around it.
 */
function collectPanels(
  group: Extract<BlockNode, { type: 'figure_group' }>,
  groupText: string | null,
  targets: CaptionTarget[],
  panels: Set<unknown>,
): void {
  let panelIndex = 0
  for (const child of group.children) {
    if (!isPanel(child)) continue
    panels.add(child)
    // Every panel of a numbered group is an anchor, a captioned quote as much as a figure (carve-js `panelAnchors`).
    // An unnumbered group's listing stays out: its null text would shadow a numbered host reusing the id.
    const anchored = groupText !== null || isFigure(child) || child.type === 'table'
    if (anchored) pushTarget(
      targets,
      child,
      'panel',
      groupText === null ? null : `${groupText}${panelLetter(panelIndex)}`,
    )
    panelIndex++
  }
}

/** A group's panel: a table, or any other block with a caption (a nested group is neither). Shared with the outline. */
export function isPanel(node: BlockNode): boolean {
  if (node.type === 'figure_group') return false
  return node.type === 'table' || (node as { caption?: CaptionNode }).caption !== undefined
}

function pushTarget(
  targets: CaptionTarget[],
  node: BlockNode,
  kind: CaptionTarget['kind'],
  text: string | null,
): void {
  // An include's attributes do not act on the included content, so its id anchors nothing (carve-js `attributesAct`).
  if ((node as { type: string }).type === 'include') return
  const id = (node as { attrs?: { id?: string } }).attrs?.id
  if (!id) return
  targets.push({ id, kind, text, pos: node.pos })
}

/**
 * The crossref text a caption yields: everything up to and including its
 * `caption_number`, trimmed. A caption with no number yields null - there is
 * nothing for `</#id>` to render, and the engine leaves such a reference as
 * literal text.
 */
function captionRefText(caption: readonly InlineNode[] | undefined): string | null {
  if (!caption) return null
  let out = ''
  for (const node of caption) {
    if (node.type === 'caption_number') {
      const n = (node as { n?: number }).n
      if (typeof n !== 'number') return null
      // The engine trims spaces, tabs and line feeds off the label, then writes one space before the number.
      const label = trimLabelEnd(out)
      return label === '' ? String(n) : `${label} ${n}`
    }
    out += plainText([node])
  }
  return null
}

// Spaces, tabs and line feeds only, scanned backward: a regex anchored at `$` retries every whitespace run.
function trimLabelEnd(text: string): string {
  let end = text.length
  while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t' || text[end - 1] === '\n')) end -= 1
  return text.slice(0, end)
}

// Inlines the engine leaves out of a caption label.
const SILENT = new Set(['footnote_ref', 'inline_footnote', 'xref', 'raw_inline', 'critic_comment', 'comment', 'citation_group'])

interface LabelInline {
  type: string
  value?: string
  key?: string
  target?: string
  name?: string
  text?: string
  href?: string
  alt?: string
  children?: InlineNode[]
  pairs?: ReadonlyArray<{ base: InlineNode[], annotation: InlineNode[] }>
}

// The label text the engine's caption key reads (its `captionLabelText`), node by node.
// Below an inline extension the engine reads plain text, where a symbol is silent.
function plainText(nodes: readonly InlineNode[], symbols = true): string {
  let out = ''
  for (const node of nodes) out += labelText(node as unknown as LabelInline, symbols)
  return out
}

function labelText(node: LabelInline, symbols: boolean): string {
  switch (node.type) {
    case 'text': case 'code': case 'math': case 'literal_inline': return node.value ?? ''
    case 'non_breaking_space': return '\u00a0'
    case 'soft_break': case 'hard_break': return ' '
    case 'smart_punctuation': return smartPunctuationText(node)
    case 'abbreviation': return node.key ?? ''
    case 'mention': return `@${node.target ?? ''}`
    case 'tag': return `#${node.name ?? ''}`
    case 'symbol': return symbols ? `:${node.name ?? ''}:` : ''
    case 'autolink': return node.text ?? node.href ?? ''
    case 'image': return node.alt ?? ''
    case 'ruby': return (node.pairs ?? []).map((pair) => `${plainText(pair.base, false)}(${plainText(pair.annotation, false)})`).join('')
    case 'inline_extension': return node.name === 'index' ? '' : plainText(node.children ?? [], false)
  }
  if (SILENT.has(node.type) || !Array.isArray(node.children)) return ''
  return plainText(node.children, symbols)
}
