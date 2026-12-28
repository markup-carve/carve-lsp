import { type CodeLens } from 'vscode-languageserver-types'
import { referenceModel } from './reference-sites.js'
import { renderedReferences } from './references.js'
import { anchorKind, scanDocument, type IndexedToken } from './workspace-index.js'

const DOCUMENT = 'file:///document.crv'

/**
 * A non-interactive code lens above each declaration showing how many times it
 * is referenced in the document. A footnote with zero references is dropped by
 * the renderer, so its count doubles as a dead-footnote hint.
 */
export function codeLenses(source: string): CodeLens[] {
  const tokens = scanDocument(DOCUMENT, source)
  const count = referenceCounts(source, tokens)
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

/** Counts usages by the declaration they resolve to: an anchor by the host the render links, anything else by its name. */
function referenceCounts(source: string, tokens: IndexedToken[]): (declaration: IndexedToken) => number {
  const counts = new Map<string, number>()
  const add = (target: string): void => { counts.set(target, (counts.get(target) ?? 0) + 1) }
  const host = (line: number | undefined, kind: string | undefined): string => `${line}\0${kind}`
  const name = (token: IndexedToken): string => `${token.kind}\0${token.key}`
  for (const { declaration, kind } of renderedReferences(DOCUMENT, referenceModel(source))) add(host(declaration.range.start.line, kind))
  for (const token of tokens) if (!token.declaration && !anchorKind(token.kind)) add(name(token))
  return (declaration) => counts.get(anchorKind(declaration.kind)
    ? host(declaration.hostLine, declaration.kind === 'heading' ? 'heading' : declaration.hostShape)
    : name(declaration)) ?? 0
}
