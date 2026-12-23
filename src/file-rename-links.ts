import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WorkspaceEdit, TextEdit, Range } from 'vscode-languageserver-types'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { walkNodes } from './ast-walk.js'
import { documentLinks } from './document-links.js'
import { astOffsetToIndex } from './position.js'
import { referenceModel } from './reference-sites.js'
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
  for (const { uri, source } of index.sources()) {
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
      if (link.tooltip !== `Open ${value}` || !relativePath(value)) continue
      const [pathname, suffix] = splitSuffix(value)
      if (!pathname) continue
      let decoded: string
      try { decoded = decodeURIComponent(pathname) } catch { continue }
      const replacement = rebased(decoded)
      if (replacement !== undefined) edits.push({ range: link.range, newText: encodePath(replacement, pathname) + suffix })
    }

    const model = referenceModel(source)
    if (model.doc) {
      walkNodes(model.doc, (node) => {
        if (node.type !== 'include' || node.pos?.startOffset === undefined || typeof node.path !== 'string' || !relativePath(node.path)) return
        const start = astOffsetToIndex(model.text, node.pos.startOffset)
        const token = /^\{\{\s+(?:"((?:\\.|[^"\\])*)"|“([^”]*)”|([^#@}\s"“]+))/.exec(model.text.slice(start))
        const replacement = token && rebased(node.path)
        if (!token || replacement === undefined || replacement === null) return
        const quoted = `"${replacement.replace(/(["\\])/g, '\\$1')}"`
        const written = token[3] !== undefined && /^[^#@}\s"“]+$/.test(replacement) ? replacement : quoted
        const opener = /^\{\{\s+/.exec(token[0])![0].length
        edits.push({ range: { start: model.positionAt(start + opener), end: model.positionAt(start + token[0].length) }, newText: written })
      })
    }
    if (edits.length) changes[uri] = edits.sort((a, b) => document.offsetAt(b.range.start) - document.offsetAt(a.range.start))
  }
  return Object.keys(changes).length ? { changes } : null
}

type Moves = readonly { oldPath: string; newPath: string }[]

/** A cheap test that skips parsing documents that cannot name a moved path. */
function mentions(moves: Moves): (source: string) => boolean {
  const names = moves.map((move) => path.basename(move.oldPath))
  const escaped = names.some((name) => /["\\]/.test(name))
  return (source) => escaped || source.includes('%') || names.some((name) => source.includes(name))
}

/** Percent-encode what would end or change a link destination; non-ASCII follows the authored spelling. */
function encodePath(replacement: string, authored: string): string {
  const encoded = /%[89a-f]/i.test(authored)
    ? encodeURI(replacement).replace(/[#?]/g, encodeURIComponent)
    : replacement.replace(/[\u0000-\u0020%#?"<>\\^`{|}[\]]/g, encodeURIComponent)
  let depth = 0
  for (const char of encoded) {
    if (char === '(') depth += 1
    if (char === ')' && --depth < 0) break
  }
  return depth === 0 ? encoded : encoded.replace(/\(/g, '%28').replace(/\)/g, '%29')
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

function splitSuffix(value: string): [string, string] {
  const at = value.search(/[?#]/)
  return at < 0 ? [value, ''] : [value.slice(0, at), value.slice(at)]
}
