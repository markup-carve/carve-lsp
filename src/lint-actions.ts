import { lint, parse, render } from './engine.js'
import { CodeActionKind, type CodeAction, type Diagnostic, type TextEdit } from 'vscode-languageserver-types'
import { positionAt } from './analyze.js'
import { walkNodes } from './ast-walk.js'
import { resolvedDocument } from './parse-cache.js'
import { astOffsetToIndex } from './position.js'
import { attributeTokens, openerAttributesStart } from './attribute-tokens.js'

/** Safe, local rewrites for diagnostics emitted by lintCarve. */
export function lintCodeActions(uri: string, source: string, diagnostics: Diagnostic[]): CodeAction[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const actions: CodeAction[] = []
  let rendered: string | undefined
  const original = () => (rendered ??= render(lines.join('\n')))
  let keys: Map<string, string> | undefined
  const unresolved = (diagnostic: Diagnostic, what: 'link' | 'footnote') => (keys ??= referenceKeys(source)).get(siteKey(what, diagnostic.range.start))
  const places = new Map<string, DefinitionPlace | null>()
  const define = (kind: 'footnote' | 'link_reference_definition', definition: string): TextEdit | null => {
    let place = places.get(kind)
    if (place === undefined) places.set(kind, place = definitionPlace(source, kind))
    return place && { range: place.range, newText: place.before + definition + place.after }
  }
  const nearMissBudget = { lints: MAX_NEAR_MISS_LINTS }
  for (const diagnostic of diagnostics) {
    const code = String(diagnostic.code ?? '')
    const line = lines[diagnostic.range.start.line] ?? ''
    let edit: TextEdit | null = null
    let title = ''
    if (code === 'blockquote-marker-without-space') {
      const marker = /^\s*>/.exec(line)
      if (marker) {
        const character = marker[0].length
        edit = { range: point(diagnostic.range.start.line, character), newText: ' ' }
        title = 'Insert the block-quote separator'
      }
    } else if (code === 'list-marker-below-content-column') {
      actions.push(...markerColumnActions(uri, line, diagnostic, 'marker'))
    } else if (code === 'description-separator-below-content-column') {
      actions.push(...markerColumnActions(uri, line, diagnostic, 'separator'))
    } else if (code === 'consumed-key-near-miss') {
      const fix = nearMissEdit(lines, diagnostic, nearMissBudget)
      if (fix) ({ edit, title } = fix)
    } else if (code === 'deprecated-cell-alignment') {
      const fix = bracedAlignmentEdit(line, diagnostic)
      if (fix) ({ edit, title } = fix)
    } else if (code === 'table-marker-run-padding' || code === 'table-alignment-run-padding') {
      // The cell the diagnostic sits in: kind marker, alignment run and attribute block end at a space (§5 T11).
      const pipe = line.lastIndexOf('|', diagnostic.range.start.character)
      const run = pipe < 0 ? null : /^=?(?:\{[^}\n]*\}|[<>~^v]{1,2}(?:\{[^}\n]*\})?)?/.exec(line.slice(pipe + 1))
      if (run && run[0] !== '' && /\S/.test(line[pipe + 1 + run[0].length] ?? '')) {
        edit = { range: point(diagnostic.range.start.line, pipe + 1 + run[0].length), newText: ' ' }
        title = 'Terminate the table cell marker run with a space'
      }
    } else if (code === 'unresolved-footnote') {
      const key = unresolved(diagnostic, 'footnote')
      if (key && defines(`[^${key}]: x`, 'footnote', key)) {
        edit = define('footnote', `[^${key}]: `)
        title = `Create footnote definition “${key}”`
      }
    } else if (code === 'unresolved-reference-link') {
      const key = unresolved(diagnostic, 'link')
      // A label that opens with `^` needs a space, or it names a footnote.
      const label = key?.startsWith('^') ? ` ${key}` : key
      if (key && defines(`[${label}]: x`, 'link_reference_definition', key)) {
        edit = define('link_reference_definition', `[${label}]: `)
        title = `Create link definition “${key}”`
      }
    } else if (code === 'colon-fence-length-mismatch') {
      const authored = /^\s*(:{3,})/.exec(line)
      const expected = Number((diagnostic.data as { expectedWidth?: unknown } | undefined)?.expectedWidth)
      if (authored && Number.isInteger(expected) && expected >= 3) {
        const start = line.indexOf(authored[1]!)
        const range = { start: { line: diagnostic.range.start.line, character: start }, end: { line: diagnostic.range.start.line, character: start + authored[1]!.length } }
        actions.push({
          title: `Resize to ${expected} colons and close the container`, kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic], isPreferred: true,
          edit: { changes: { [uri]: [{ range, newText: ':'.repeat(expected) }] } },
        })
        actions.push({
          title: 'Preserve the colon run as literal text', kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic], isPreferred: false,
          edit: { changes: { [uri]: [{ range: point(diagnostic.range.start.line, start), newText: '\\' }] } },
        })
      }
    }
    if (!edit) continue
    actions.push({
      title,
      kind: CodeActionKind.QuickFix,
      diagnostics: [diagnostic],
      isPreferred: true,
      edit: { changes: { [uri]: [edit] } },
    })
  }
  return actions
}

const siteKey = (what: string, { line, character }: { line: number; character: number }): string => `${what} ${line}:${character}`

/** The keys of all references by the position their finding starts at, so an action never defines a neighbor's. */
function referenceKeys(source: string): Map<string, string> {
  const keys = new Map<string, string>()
  try {
    walkNodes(resolvedDocument(source), (node) => {
      const what = node.type === 'footnote_ref' ? 'footnote' : node.type === 'link' || node.type === 'image' ? 'link' : undefined
      const offset = (node.pos as { startOffset?: number } | undefined)?.startOffset
      if (!what || typeof node.key !== 'string' || offset === undefined) return
      const site = siteKey(what, positionAt(source, astOffsetToIndex(source, offset)))
      if (!keys.has(site)) keys.set(site, node.key)
    })
  } catch {
    // A document that does not parse has no findings of this kind.
  }
  return keys
}

/** Whether the line is a definition of the key: a label may hold markup that a definition cannot. */
function defines(definition: string, type: string, key: string): boolean {
  const [node, ...rest] = parse(definition).children as Array<{ type: string; key?: string }>
  return node?.type === type && rest.length === 0 && node.key === key
}

/**
 * The two moves the engine's message names: indent to the content column to
 * nest, or outdent to the item's own column. The columns come from that message,
 * so a reworded message offers nothing rather than a guess.
 */
function markerColumnActions(uri: string, line: string, diagnostic: Diagnostic, what: 'marker' | 'separator'): CodeAction[] {
  // 0.2 messages count 1-based columns inside the line's containers.
  const nest = /(?:Indent it to|Start it at) column (\d+)/.exec(diagnostic.message)
  const level = /or at column (\d+) to put it in the outer list/.exec(diagnostic.message)
  const own = /starts at column (\d+)/.exec(diagnostic.message)
  const at = diagnostic.range.start.character
  if (!nest || !own || line.slice(0, at).includes('\t')) return []
  const base = at - (Number(own[1]) - 1)
  if (base < 0) return []
  const lineNo = diagnostic.range.start.line
  const actions: CodeAction[] = []
  const move = (title: string, written: number, isPreferred: boolean) => {
    const column = base + written - 1
    let edit: TextEdit | null = null
    if (column > at) edit = { range: point(lineNo, at), newText: ' '.repeat(column - at) }
    else if (column < at && /^ +$/.test(line.slice(column, at))) {
      edit = { range: { start: { line: lineNo, character: column }, end: { line: lineNo, character: at } }, newText: '' }
    }
    if (edit) actions.push({ title, kind: CodeActionKind.QuickFix, diagnostics: [diagnostic], isPreferred, edit: { changes: { [uri]: [edit] } } })
  }
  if (what === 'separator') move(`Indent the separator to column ${nest[1]} to continue the list`, Number(nest[1]), true)
  else move(`Indent the marker to column ${nest[1]} to nest it`, Number(nest[1]), true)
  if (level) move(`Outdent the marker to column ${level[1]} to end the nesting`, Number(level[1]), false)
  return actions
}

/**
 * The near-miss key sits on the block's opener or on the attribute lines above
 * it. Which brace run the parser attaches depends on container context, so
 * every candidate is applied and linted again: the fix is the one edit that
 * clears this finding, and there is none when no single edit does.
 */
function nearMissEdit(lines: string[], diagnostic: Diagnostic, budget: { lints: number }): { edit: TextEdit; title: string } | null {
  const match = /^"([^"]+)" is not a consumed key here; did you mean \{([^}]+)\}\?/.exec(diagnostic.message)
  if (!match) return null
  const [, wrong, right] = match as unknown as [string, string, string]
  const candidates = nearMissCandidates(lines, diagnostic, wrong)
  // Each candidate costs a lint of the document, so a block with more of them gets no fix. The
  // finding must also be the document's own, not one published for an included file or stale.
  if (!candidates || candidates.length === 0 || candidates.length > MAX_NEAR_MISS_CANDIDATES) return null
  // The lints of one code action request share a budget, so many findings cannot stall the server.
  if (budget.lints < candidates.length + 1) return null
  budget.lints -= candidates.length + 1
  if (!findingStaysOnLine(lines.join('\n'), diagnostic)) return null
  const fixes = candidates.filter(({ line, character }) => {
    const edited = [...lines]
    edited[line] = edited[line]!.slice(0, character) + right + edited[line]!.slice(character + wrong.length)
    return !findingStaysOnLine(edited.join('\n'), diagnostic)
  })
  if (fixes.length !== 1) return null
  const { line, character } = fixes[0]!
  return {
    edit: { range: { start: { line, character }, end: { line, character: character + wrong.length } }, newText: right },
    title: `Change "${wrong}" to "${right}"`,
  }
}

const MAX_NEAR_MISS_CANDIDATES = 4
const MAX_NEAR_MISS_LINTS = 12
// Attribute lines above a block that the candidate scan reads at most.
const MAX_NEAR_MISS_LINES = 16

// Whether the edited text still reports this finding on its line (the edit adds no line breaks).
function findingStaysOnLine(text: string, diagnostic: Diagnostic): boolean {
  const lines = text.split('\n')
  const encoder = new TextEncoder()
  let start = 0
  for (let line = 0; line < diagnostic.range.start.line; line++) start += encoder.encode(lines[line] ?? '').length + 1
  const end = start + encoder.encode(lines[diagnostic.range.start.line] ?? '').length
  return lint(text).some((finding) => finding.code === diagnostic.code && finding.message === diagnostic.message &&
    finding.range !== undefined && finding.range.startOffset >= start && finding.range.startOffset <= end)
}

// A line ending in a closing brace with an opening one before it, checked in linear time.
function bracesAtEnd(text: string): boolean {
  const end = text.trimEnd()
  return end.endsWith('}') && end.includes('{')
}

// Every key spelled `wrong` on the block's own line and on the brace-ending lines above it;
// null when the run of such lines goes on past the scan limit, so a hit there could be missed.
function nearMissCandidates(lines: string[], diagnostic: Diagnostic, wrong: string): Array<{ line: number; character: number }> | null {
  const hits: Array<{ line: number; character: number }> = []
  const first = diagnostic.range.start.line
  for (let line = first; line >= 0; line--) {
    const text = lines[line] ?? ''
    // Past the limit, a line that still continues the run could hold another key.
    if (first - line > MAX_NEAR_MISS_LINES) return bracesAtEnd(text) || /^\s*(?:>\s*)*%%/.test(text) ? null : hits
    let from = 0
    if (line === first) {
      const opener = openerAttributesStart(text, diagnostic.range.start.character)
      if (opener !== -1) from = opener
      else if (!bracesAtEnd(text)) continue
    } else if (/^\s*(?:>\s*)*%%/.test(text)) {
      continue
    } else if (!bracesAtEnd(text)) {
      break
    }
    for (const token of attributeTokens(text, from)) {
      if ((token.kind === 'word' || token.kind === 'pair') && token.key === wrong) hits.push({ line, character: token.start })
    }
  }
  return hits
}

interface DefinitionPlace { range: TextEdit['range']; before: string; after: string }

/**
 * Where a new definition goes: at the end, or before the last block when that one is open to the end, as an unclosed
 * code fence is (C2-B-111). Null when neither place reads as a definition.
 */
function definitionPlace(source: string, kind: 'footnote' | 'link_reference_definition'): DefinitionPlace | null {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  // The last break's spelling: a line feed after a lone carriage return would only complete it.
  const at = Math.max(source.lastIndexOf('\n'), source.lastIndexOf('\r'))
  const eol = at < 0 ? '\n' : source[at] === '\n' && source[at - 1] === '\r' ? '\r\n' : source[at]!
  const line = lines.length - 1
  const blanks = lines.length > 1 && lines.at(-1) === '' ? (lines.length > 2 && lines.at(-2)!.trim() === '' ? 0 : 1) : 2
  // Breaks keep the definition out of a trailing paragraph.
  const end: DefinitionPlace = { range: point(line, lines[line]!.length), before: eol.repeat(source === '' ? 0 : blanks), after: '' }
  if (placeDefines(lines, end, kind)) return end
  const start = (resolvedDocument(source).children.at(-1) as { pos?: { startLine?: number } } | undefined)?.pos?.startLine
  if (start === undefined) return null
  const before: DefinitionPlace = {
    range: point(start - 1, 0), before: start > 1 && lines[start - 2]!.trim() !== '' ? eol : '', after: eol + eol,
  }
  return placeDefines(lines, before, kind) ? before : null
}

function placeDefines(lines: readonly string[], { range, before, after }: DefinitionPlace, kind: string): boolean {
  const { line, character } = range.start
  // A key the document already defines would answer for one that is not read.
  let probe = 'definition-probe'
  for (const text of lines) for (const [taken] of text.matchAll(/definition-probex*/gi)) if (taken.length >= probe.length) probe = `${taken.toLowerCase()}x`
  const edited = [...lines]
  edited[line] = `${edited[line]!.slice(0, character)}${before}[${kind === 'footnote' ? '^' : ''}${probe}]: x${after}${edited[line]!.slice(character)}`
  let found = false
  walkNodes(parse(edited.join('\n').replace(/\r\n?/g, '\n')), (node) => {
    if (node.type === kind && node.key === probe) found = true
    return !found
  })
  return found
}

/**
 * The engine's message carries both spellings: the deprecated prefix and the
 * braced one to write. The prefix must sit right after the cell's pipe.
 */
function bracedAlignmentEdit(line: string, diagnostic: Diagnostic): { edit: TextEdit; title: string } | null {
  const match = /prefix "([^"]+)" is the deprecated .*write "([^"]+)"/.exec(diagnostic.message)
  if (!match) return null
  const [, old, braced] = match as unknown as [string, string, string]
  const pipe = line.lastIndexOf('|', diagnostic.range.start.character)
  // The 0.2 message names the alignment run alone; a header cell keeps its `=` before it.
  const start = pipe < 0 ? -1 : pipe + 1 + (line[pipe + 1] === '=' && !old.startsWith('=') ? 1 : 0)
  if (start < 0 || line.slice(start, start + old.length) !== old) return null
  const lineNo = diagnostic.range.start.line
  return {
    edit: { range: { start: { line: lineNo, character: start }, end: { line: lineNo, character: start + old.length } }, newText: braced },
    title: `Write the alignment as ${braced}`,
  }
}

function point(line: number, character: number) {
  return { start: { line, character }, end: { line, character } }
}
