import { type DocumentLink } from 'vscode-languageserver-types'
import { walkNodes } from './ast-walk.js'
import { referenceModel, type ReferenceModel } from './reference-sites.js'
import { astOffsetToIndex } from './position.js'

/** Clickable destinations the parser read: inline links and images, autolinks, reference definitions. */
export function documentLinks(uri: string, source: string): DocumentLink[] {
  const model = referenceModel(source)
  const links: DocumentLink[] = []
  if (!model.doc) return links
  const { text } = model
  walkNodes(model.doc, (node) => {
    const pos = node.pos
    if (pos?.startOffset === undefined || pos.endOffset === undefined) return
    const start = astOffsetToIndex(text, pos.startOffset)
    const end = astOffsetToIndex(text, pos.endOffset)
    if (node.type === 'autolink' && typeof node.href === 'string') {
      add(links, model, uri, node.href, start + 1, end - 1)
    } else if ((node.type === 'link' || node.type === 'image') && node.key === undefined) {
      const destination = node.type === 'link' ? node.href : node.src
      if (typeof destination === 'string' && destination !== '') {
        const last = node.type === 'link' && Array.isArray(node.children) ? node.children.at(-1)?.pos?.endOffset : undefined
        const from = last === undefined ? start : astOffsetToIndex(text, last)
        locate(links, model, uri, destination, start, end, from, /\]\(/g)
      }
    } else if (node.type === 'link_reference_definition' && typeof node.href === 'string' && node.href !== '') {
      locate(links, model, uri, node.href, start, end, start, /\]:[ \t]*/g)
    }
  })
  return links.sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character)
}

/**
 * Range the destination as written: `opener`, the destination, then its end. The label and the title may repeat it.
 * Fall back to the whole construct when more than one place fits.
 */
function locate(
  links: DocumentLink[], model: ReferenceModel, uri: string, destination: string,
  start: number, end: number, from: number, opener: RegExp,
): void {
  const construct = model.text.slice(from, end)
  const found: Array<{ start: number; end: number }> = []
  for (const match of construct.matchAll(opener)) {
    const at = match.index + match[0].length
    const close = spelledEnd(construct, at, destination)
    if (close >= 0) found.push({ start: from + at, end: from + close })
  }
  if (found.length === 1) add(links, model, uri, destination, found[0]!.start, found[0]!.end)
  else add(links, model, uri, destination, start, end)
}

/** Where the text at `at` ends once it spelled the destination, whose parentheses and backslashes may be escaped (C2-I-013); -1 when it does not. */
function spelledEnd(text: string, at: number, destination: string): number {
  const literal = at + destination.length
  const ends = (end: number): boolean => /^(?:[\s){]|$)/.test(text.slice(end, end + 1))
  if (text.startsWith(destination, at) && ends(literal)) return literal
  for (const char of destination) {
    if (text[at] === '\\' && /[()\\]/.test(text[at + 1] ?? '')) at += 1
    if (!text.startsWith(char, at)) return -1
    at += char.length
  }
  return ends(at) ? at : -1
}

function add(links: DocumentLink[], model: ReferenceModel, uri: string, destination: string, start: number, end: number): void {
  let target: string
  try {
    target = new URL(destination, uri).toString()
  } catch {
    return
  }
  links.push({
    target,
    tooltip: `Open ${destination}`,
    range: { start: model.positionAt(start), end: model.positionAt(end) },
  })
}
