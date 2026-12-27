import { type CodeLens } from 'vscode-languageserver-types'
import { AnchorIdentity } from './anchor-identity.js'
import { anchorKind, scanDocument, type IndexedToken } from './workspace-index.js'

/**
 * A non-interactive code lens above each declaration showing how many times it
 * is referenced in the document. A footnote with zero references is dropped by
 * the renderer, so its count doubles as a dead-footnote hint.
 */
export function codeLenses(source: string): CodeLens[] {
  const tokens = scanDocument('file:///document.crv', source, true)
  const count = referenceCounts(tokens)
  const lenses: CodeLens[] = []
  for (const declaration of tokens) {
    if (!declaration.declaration) continue
    const references = count(declaration)
    // A footnote lens spans the whole `[^label]` marker.
    const range = declaration.kind === 'footnote'
      ? {
          start: { line: declaration.range.start.line, character: declaration.range.start.character - 2 },
          end: { line: declaration.range.end.line, character: declaration.range.end.character + 1 },
        }
      : declaration.range
    lenses.push({ range, command: { title: references === 1 ? '1 reference' : `${references} references`, command: '' } })
  }
  return lenses
}

/** Counts usages by the declaration they resolve to: an anchor by identity, anything else by its name. */
function referenceCounts(tokens: IndexedToken[]): (declaration: IndexedToken) => number {
  const forms = new Map<string, IndexedToken[]>()
  for (const token of tokens) {
    if (!anchorKind(token.kind)) continue
    const form = token.key.normalize()
    const group = forms.get(form)
    if (group) group.push(token)
    else forms.set(form, [token])
  }
  const counts = new Map<IndexedToken | string, number>()
  const add = (target: IndexedToken | string): void => { counts.set(target, (counts.get(target) ?? 0) + 1) }
  for (const group of forms.values()) {
    const identity = new AnchorIdentity(group, group[0]!.key)
    for (const token of group) if (!token.declaration && !token.locallyHidden && !token.hiddenUsage) add(identity.resolve(token))
  }
  const name = (token: IndexedToken): string => `${token.kind}\0${token.key}`
  for (const token of tokens) if (!token.declaration && !anchorKind(token.kind)) add(name(token))
  return (declaration) => counts.get(anchorKind(declaration.kind) ? declaration : name(declaration)) ?? 0
}
