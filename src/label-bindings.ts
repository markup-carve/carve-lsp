import { walkNodes, type AstNode } from './ast-walk.js'
import type { CrossrefModel } from './crossref-model.js'
import { normalizeLabel } from './reference-sites.js'

const DEFINES: Record<string, string> = { footnote: 'footnote', link_reference_definition: 'linkref' }

export interface LabelTarget { node: AstNode, label: string, target: string | null }

/**
 * The definition each label use of a merged tree reaches, in document order: its own file's first, then outward
 * (C2-N-054, C2-N-055). Definitions are numbered, so two renders of one tree compare. A use that reaches nothing is null.
 */
export function labelTargets(tree: CrossrefModel): LabelTarget[] {
  const defined = new Map<AstNode | null, Map<string, number>>()
  const name = (kind: string, node: AstNode): string => `${kind}\0${normalizeLabel(String(node.key))}`
  let count = 0
  walkNodes(tree.targets, (node, ancestors) => {
    const kind = DEFINES[node.type!]
    if (!kind) return
    const scope = [...ancestors].reverse().find(parent => parent.type === 'include') ?? null
    const names = defined.get(scope) ?? new Map<string, number>()
    defined.set(scope, names)
    const own = name(kind, node)
    if (!names.has(own)) names.set(own, count)
    count++
  })
  const targets: LabelTarget[] = []
  walkNodes(tree.targets, (node, ancestors) => {
    const kind = node.type === 'footnote_ref' ? 'footnote'
      : (node.type === 'link' || node.type === 'image') && node.namespace === 'link' ? 'linkref' : undefined
    if (!kind) return
    const own = name(kind, node)
    const scopes = [...ancestors.filter(parent => parent.type === 'include').reverse(), null]
    const definition = scopes.map(scope => defined.get(scope)?.get(own)).find(at => at !== undefined)
    const resolved = tree.resolvedTarget(node)
    const href = resolved.href ?? resolved.src
    const target = definition === undefined && typeof href !== 'string' ? null : `${node.type}\0${definition ?? ''}\0${String(href ?? '')}`
    targets.push({ node, label: own, target })
  })
  return targets
}
