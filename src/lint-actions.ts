import { render } from './engine.js'
import { CodeActionKind, type CodeAction, type Diagnostic, type TextEdit } from 'vscode-languageserver-types'
import { attributeTokens, openerAttributesStart } from './attribute-tokens.js'

/** Safe, local rewrites for diagnostics emitted by lintCarve. */
export function lintCodeActions(uri: string, source: string, diagnostics: Diagnostic[]): CodeAction[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const actions: CodeAction[] = []
  let rendered: string | undefined
  const original = () => (rendered ??= render(lines.join('\n')))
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
      const fix = nearMissEdit(lines, diagnostic)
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
      const match = /\[\^([^\]]+)\]/.exec(line.slice(diagnostic.range.start.character)) ?? /\[\^([^\]]+)\]/.exec(line)
      if (match) {
        edit = appendBlock(source, `[^${match[1]}]: `)
        title = `Create footnote definition “${match[1]}”`
      }
    } else if (code === 'unresolved-reference-link') {
      const match = /\]\[([^\]]+)\]/.exec(line.slice(diagnostic.range.start.character)) ?? /\]\[([^\]]+)\]/.exec(line)
      if (match && match[1]) {
        edit = appendBlock(source, `[${match[1]}]: `)
        title = `Create link definition “${match[1]}”`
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

/** The near-miss key sits on the attribute lines directly above the block the finding covers. */
function nearMissEdit(lines: string[], diagnostic: Diagnostic): { edit: TextEdit; title: string } | null {
  const match = /^"([^"]+)" is not a consumed key here; did you mean \{([^}]+)\}\?/.exec(diagnostic.message)
  if (!match) return null
  const [, wrong, right] = match as unknown as [string, string, string]
  const hits: Array<{ line: number; character: number }> = []
  const first = diagnostic.range.start.line
  // A list marker line above counts only as the marker of the item the block continues.
  let itemContinues = !LIST_MARKER.test(lines[first] ?? '')
  for (let line = first; line >= 0; line--) {
    const text = lines[line] ?? ''
    const from = line === first ? ownLineFrom(text, diagnostic.range.start.character) : aboveLineFrom(text, itemContinues, diagnostic.range.start.character)
    if (from === 'skip') continue
    if (from === 'stop') break
    if (line !== first && LIST_MARKER.test(text)) itemContinues = false
    for (const token of attributeTokens(text, from)) {
      if ((token.kind === 'word' || token.kind === 'pair') && token.key === wrong) hits.push({ line, character: token.start })
    }
  }
  if (hits.length !== 1) return null
  const { line, character } = hits[0]!
  return {
    edit: { range: { start: { line, character }, end: { line, character: character + wrong.length } }, newText: right },
    title: `Change "${wrong}" to "${right}"`,
  }
}

// Stacked container prefixes (quote marks and list markers) before an attribute block.
const ATTRIBUTE_LINE = /^\s*((?:(?:>|[-*+]|\d+[.)])\s*)*)\{.*\}\s*$/
const LIST_MARKER = /^\s*(?:(?:>|[-*+]|\d+[.)])\s*)*?(?:[-*+]|\d+[.)])(?:\s|\{)/

// The block's own line: a fence opener's trailing blocks, or the whole line when it is an attribute line.
function ownLineFrom(text: string, column: number): number | 'skip' {
  const from = openerAttributesStart(text, column)
  if (from !== -1) return from
  return ATTRIBUTE_LINE.test(text) ? 0 : 'skip'
}

// An attribute line above the block. Behind container marks it is the block's only when it starts
// at the block's column, and behind a list marker only for the item the block continues.
function aboveLineFrom(text: string, itemContinues: boolean, column: number): number | 'skip' | 'stop' {
  const attribute = ATTRIBUTE_LINE.exec(text)
  if (!attribute) return /^\s*(?:>\s*)*%%/.test(text) ? 'skip' : 'stop'
  if (attribute[1]!.trim() === '') return 0
  if (!itemContinues && /[-*+\d]/.test(attribute[1]!)) return 'stop'
  return text[column] === '{' ? column : 'stop'
}

/** Appends a block at the end, after a blank line so it cannot join a trailing paragraph. */
function appendBlock(source: string, block: string): TextEdit {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const line = Math.max(0, lines.length - 1)
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const blanks = lines.length > 1 && (lines.at(-1) ?? '') === '' ? (lines.length > 2 && lines.at(-2)!.trim() === '' ? 0 : 1) : 2
  return { range: point(line, lines[line]?.length ?? 0), newText: eol.repeat(source === '' ? 0 : blanks) + block }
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
