import { walkNodes, type AstNode } from './ast-walk.js'
import { astOffsetToIndex } from './position.js'
import type { ReferenceModel } from './reference-sites.js'

// A link's destination and title, an image's source and title, an autolink: text the render shows no citation in.
export function citationMetadata(model: ReferenceModel): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  if (!model.doc) return spans
  const bound = new Map<AstNode, { start: number, end: number }>()
  const definitions = new Set(model.sites.filter((site) => site.kind === 'linkref' && site.declaration &&
    /^@[\p{L}\p{N}_:.+-]+$/u.test(site.key)).map((site) => site.key))
  for (const site of model.sites) {
    if (site.kind === 'footnote') {
      spans.push({ start: model.offsetAt(site.range.start), end: model.offsetAt(site.range.end) })
    } else if (site.kind === 'linkref' && site.keyRange && !site.unbound) {
      const range = { start: model.offsetAt(site.keyRange.start), end: model.offsetAt(site.keyRange.end) }
      if (!definitions.has(site.key)) spans.push(range)
      else if (site.node && site.node.refForm === 'full') bound.set(site.node, range)
    }
  }
  walkNodes(model.doc, (node) => {
    if (node.type === 'link_reference_definition' && node.pos?.startOffset !== undefined && node.pos.endOffset !== undefined) {
      const start = astOffsetToIndex(model.text, node.pos.startOffset)
      const end = astOffsetToIndex(model.text, node.pos.endOffset)
      // A legacy citation declaration can occupy the label itself.
      const separator = model.text.slice(start, end).indexOf(']:')
      if (separator >= 0) spans.push({ start: start + separator + 2, end })
      return false
    }
    if ((node.type === 'literal_inline' || node.type === 'critic_comment') &&
      node.pos?.startOffset !== undefined && node.pos.endOffset !== undefined) {
      spans.push({ start: astOffsetToIndex(model.text, node.pos.startOffset), end: astOffsetToIndex(model.text, node.pos.endOffset) })
      return false
    }
    if ((node.type !== 'link' && node.type !== 'image' && node.type !== 'autolink')
      || node.pos?.startOffset === undefined || node.pos.endOffset === undefined) return
    const start = astOffsetToIndex(model.text, node.pos.startOffset)
    const end = astOffsetToIndex(model.text, node.pos.endOffset)
    const children = Array.isArray(node.children) ? node.children as AstNode[] : []
    const last = children.at(-1)?.pos?.endOffset
    const alt = typeof node.alt === 'string' ? node.alt : ''
    // The text ends at the last child, or at the `]` closing an image's alt text; a reference link shows none.
    const textEnd = node.type === 'autolink' ? start
      : last !== undefined ? astOffsetToIndex(model.text, last)
        : node.type === 'image' && model.text[start + 2 + alt.length] === ']' ? start + 2 + alt.length : start + 1
    const label = bound.get(node)
    if (label) {
      if (textEnd < label.start) spans.push({ start: textEnd, end: label.start })
      if (label.end < end) spans.push({ start: label.end, end })
    } else if (textEnd < end) spans.push({ start: textEnd, end })
  })
  return spans.sort((a, b) => a.start - b.start)
}
