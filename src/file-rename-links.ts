import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WorkspaceEdit, TextEdit, Range } from 'vscode-languageserver-types'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { documentLinks } from './document-links.js'
import { directives } from './incoming-files.js'
import type { WorkspaceIndex } from './workspace-index.js'

export interface FileRename { oldUri: string; newUri: string }

/**
 * Rebase each authored relative path that the moves would break. Only parsed links and includes count: code, comments,
 * snippets and front matter stay as written. `exists` keeps a moved document from rebasing paths that name no file.
 */
export function fileRenameEdits(
  index: WorkspaceIndex, files: readonly FileRename[], afterRename = false, exists: (file: string) => boolean = () => true,
): WorkspaceEdit | null {
  const moves = files.flatMap((file) => {
    try { return [{ oldPath: fileURLToPath(file.oldUri), newPath: fileURLToPath(file.newUri) }] }
    catch { return [] }
  }).sort((a, b) => b.oldPath.length - a.oldPath.length)
  if (!moves.length) return null
  const mentionsMove = mentions(moves)
  const changes: Record<string, TextEdit[]> = {}
  for (const { uri, source: indexed, disk } of index.sources()) {
    // Editors drop the byte order mark of a file they open, so edits to a saved file must not count it.
    const source = disk ? indexed.replace(/^\uFEFF/, '') : indexed
    let sourcePath: string
    try { sourcePath = fileURLToPath(uri) } catch { continue }
    const oldSource = afterRename ? unmoved(sourcePath, moves) : sourcePath
    const nextSource = moved(oldSource, moves)
    if (nextSource === oldSource && !mentionsMove(source)) continue
    const document = TextDocument.create(uri, 'carve', 0, source)
    const edits: TextEdit[] = []

    /** The path that still reaches the target after the moves, or undefined when the authored one does. */
    const rebased = (decoded: string): string | undefined => {
      const target = path.resolve(path.dirname(oldSource), decoded)
      const nextTarget = moved(target, moves)
      if (path.resolve(path.dirname(nextSource), decoded) === nextTarget) return undefined
      if (nextTarget === target && !exists(target)) return undefined
      let replacement = path.relative(path.dirname(nextSource), nextTarget).split(path.sep).join('/') || '.'
      if (decoded.endsWith('/')) replacement += '/'
      // A bare first segment with a colon would read as a URL scheme.
      if (!replacement.startsWith('.') && (decoded.startsWith('./') || /^[^/]*:/.test(replacement))) replacement = './' + replacement
      return replacement
    }

    for (const link of documentLinks(uri, source)) {
      const value = document.getText(link.range)
      // A fallback range covering the whole construct is not safe to replace.
      const destination = value.replace(/\\([()\\])/g, '$1')
      if (link.tooltip !== `Open ${destination}` || !relativePath(destination)) continue
      const [pathname, suffix] = splitSuffix(value)
      if (!pathname) continue
      let decoded: string
      try { decoded = decodeURIComponent(splitSuffix(destination)[0]) } catch { continue }
      const replacement = rebased(decoded)
      if (replacement !== undefined) edits.push({ range: link.range, newText: encodePath(replacement, pathname, suffix) })
    }

    const linkEdits = new Map<number, Range[]>()
    for (const { range } of edits) {
      const line = linkEdits.get(range.start.line)
      if (line) line.push(range)
      else linkEdits.set(range.start.line, [range])
    }
    for (const directive of directives(index, source)) {
      if (directive.invalid || !relativeInclude(directive.path)) continue
      const written = includePath(document.getText(directive.range), directive.path)
      const replacement = written && rebased(directive.path)
      if (!written || !replacement) continue
      const quoted = `"${replacement.replace(/(["\\])/g, '\\$1')}"`
      const start = document.offsetAt(directive.range.start) + written.start
      // In a paragraph continuation the same characters can also parse as a link, which has its edit already.
      if (linkEdits.get(directive.range.start.line)?.some((range) =>
        document.offsetAt(range.start) < start + written.length && document.offsetAt(range.end) > start)) continue
      edits.push({
        range: { start: document.positionAt(start), end: document.positionAt(start + written.length) },
        newText: !written.quoted && /^[^$#@}\s"“][^#@}\s"“]*$/.test(replacement) ? replacement : quoted,
      })
    }
    if (edits.length) changes[uri] = edits.sort((a, b) => document.offsetAt(b.range.start) - document.offsetAt(a.range.start))
  }
  return Object.keys(changes).length ? { changes } : null
}

type Moves = readonly { oldPath: string; newPath: string }[]

/** Where a directive spells `path`, quotes included; undefined when the spelling is not recognized. */
function includePath(directive: string, path: string): { start: number, length: number, quoted: boolean } | undefined {
  const start = /^\{\{\s+/.exec(directive)?.[0].length
  if (start === undefined) return undefined
  const quoted = /^(?:"(?:\\.|[^"\\])*"|“[^”]*”)/.exec(directive.slice(start))?.[0]
  if (quoted) return { start, length: quoted.length, quoted: true }
  return directive.startsWith(path, start) ? { start, length: path.length, quoted: false } : undefined
}

/** A cheap test that skips parsing documents that cannot name a moved path. */
function mentions(moves: Moves): (source: string) => boolean {
  const names = moves.map((move) => path.basename(move.oldPath))
  const escaped = names.some((name) => /["\\]/.test(name))
  const parentheses = names.some((name) => /[()]/.test(name))
  return (source) => escaped || (parentheses && source.includes('\\')) || source.includes('%') || (source.includes('{{') && source.includes('\\')) || names.some((name) => source.includes(name))
}

/** Percent-encode what would end or change a link destination; non-ASCII follows the authored spelling. An inline destination needs balanced parentheses. */
function encodePath(replacement: string, authored: string, suffix: string): string {
  const encoded = /%[89a-f]/i.test(authored)
    ? encodeURI(replacement).replace(/[#?]/g, encodeURIComponent)
    : replacement.replace(/[\u0000-\u0020%#?"<>\\^`{|}[\]]/g, encodeURIComponent)
  // A reference definition may hold unbalanced parentheses, so an unbalanced authored destination stays one.
  if (balanced(encoded + suffix) || !balanced(authored + suffix)) return encoded + suffix
  const escape = (value: string): string => value.replace(/\\[()\\]|[()]/g, (match) => (match === '(' ? '%28' : match === ')' ? '%29' : match))
  return escape(encoded) + (balanced(suffix) ? suffix : escape(suffix))
}

function balanced(destination: string): boolean {
  let depth = 0
  for (const char of destination.replace(/\\[()\\]/g, '')) {
    if (char === '(') depth += 1
    if (char === ')' && --depth < 0) return false
  }
  return depth === 0
}

function unmoved(file: string, moves: Moves): string {
  for (const move of moves) {
    if (file === move.newPath) return move.oldPath
    if (file.startsWith(move.newPath + path.sep)) return move.oldPath + file.slice(move.newPath.length)
  }
  return file
}

function moved(file: string, moves: Moves): string {
  for (const move of moves) {
    if (file === move.oldPath) return move.newPath
    if (file.startsWith(move.oldPath + path.sep)) return move.newPath + file.slice(move.oldPath.length)
  }
  return file
}

function relativePath(value: string): boolean {
  return value !== '' && !value.startsWith('/') && !value.startsWith('#') && !value.startsWith('//')
    && !/^[a-z][a-z\d+.-]*:/i.test(value) && !value.includes('\\')
}

/** An include names a file, so a leading `#` is part of the name. */
function relativeInclude(value: string): boolean {
  return value.startsWith('#') ? !value.includes('\\') : relativePath(value)
}

function splitSuffix(value: string): [string, string] {
  const at = value.search(/[?#]/)
  return at < 0 ? [value, ''] : [value.slice(0, at), value.slice(at)]
}
