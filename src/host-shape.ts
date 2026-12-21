import { walkNodes, type AstNode } from './ast-walk.js'
import type { CrossrefModel } from './crossref-model.js'
import type { Document, Position as SourcePosition } from './engine.js'
import { ownStartLine } from './tree.js'

function sourceFile(node: AstNode): string | undefined {
  return (node.pos as { file?: string } | undefined)?.file
}

/** Block type and sibling rank on the host line, independently for each include expansion. */
export function hostShape(crossref: CrossrefModel, rootLines: readonly string[], pos: object): string {
  let shapes = blockShapes.get(crossref.targets)
  if (!shapes) {
    const found = new Map<object, string>()
    const ranks = new Map<string, number>()
    // Each expansion of an include ranks its own hosts: an earlier partial copy of the file must not shift them.
    const expansions = new Map<AstNode, number>()
    walkNodes(crossref.targets, (node, ancestors) => {
      const pos = node.pos as SourcePosition | undefined
      if (!pos || !node.type || found.has(pos)) return
      const lines = sourceFile(node) === undefined ? rootLines : crossref.fileOf(pos)?.lines
      if (!lines) return
      let include: AstNode | undefined
      for (let at = ancestors.length - 1; at >= 0 && include === undefined; at -= 1) if (ancestors[at]!.type === 'include') include = ancestors[at]
      let expansion = include === undefined ? -1 : expansions.get(include)
      if (expansion === undefined) expansions.set(include!, expansion = expansions.size)
      const key = `${expansion}\u0000${sourceFile(node)}\u0000${node.type}\u0000${ownStartLine(pos, lines)}`
      const rank = ranks.get(key) ?? 0
      ranks.set(key, rank + 1)
      found.set(pos, `${node.type}#${rank}`)
    })
    shapes = found
    blockShapes.set(crossref.targets, shapes)
  }
  return shapes.get(pos) ?? ''
}

const blockShapes = new WeakMap<Document, Map<object, string>>()
