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

const scopeByDoc = new WeakMap<Document, readonly AstNode[]>()

function noteKey(node: AstNode): string | null {
  return typeof node.key === 'string' ? `${String(node.namespace ?? 'footnote')}\u0000${node.key}` : null
}

function collectScope(doc: Document): AstNode[] {
  const definitions = new Map<string, AstNode>()
  walkNodes(doc, (node) => {
    if (node.type !== 'footnote') return
    const key = noteKey(node)
    // The first definition of a label wins, as in the engine's definition pass.
    if (key !== null && !definitions.has(key)) definitions.set(key, node)
  })
  const nodes: AstNode[] = []
  const queued = new Set<AstNode>()
  const pending: AstNode[] = []
  const walkBody = (body: unknown): void => walkNodes(body, (node) => {
    if (node.type === 'footnote') return false
    if (node.type === 'inline_footnote') {
      if (!queued.has(node)) { queued.add(node); pending.push(node) }
      return false
    }
    nodes.push(node)
    if (node.type !== 'footnote_ref') return
    const key = noteKey(node)
    const note = key === null ? undefined : definitions.get(key)
    if (note && !queued.has(note)) { queued.add(note); pending.push(note) }
  })
  walkBody(doc.children)
  for (let at = 0; at < pending.length; at++) walkBody((pending[at]!.children ?? []) as unknown[])
  return nodes
}
