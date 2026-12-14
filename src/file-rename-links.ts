import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WorkspaceEdit, TextEdit, Range } from 'vscode-languageserver-types'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { documentLinks } from './document-links.js'
import { findDirectives } from './include-directive.js'
import type { WorkspaceIndex } from './workspace-index.js'

export interface FileRename { oldUri: string; newUri: string }

/** Rebase each authored relative path through all file and directory moves. */
export function fileRenameEdits(index: WorkspaceIndex, files: readonly FileRename[], afterRename = false): WorkspaceEdit | null {
  const moves = files.flatMap((file) => {
    try { return [{ oldPath: fileURLToPath(file.oldUri), newPath: fileURLToPath(file.newUri) }] }
    catch { return [] }
  }).sort((a, b) => b.oldPath.length - a.oldPath.length)
  if (!moves.length) return null
  const changes: Record<string, TextEdit[]> = {}
  for (const { uri, source } of index.sources()) {
    let sourcePath: string
    try { sourcePath = fileURLToPath(uri) } catch { continue }
    const oldSource = afterRename ? unmoved(sourcePath, moves) : sourcePath
    const nextSource = moved(oldSource, moves)
    const document = TextDocument.create(uri, 'carve', 0, source)
    const edits: TextEdit[] = []
    const add = (value: string, range: Range, include = false, encode: (value: string) => string = (value) => value) => {
      if (!relativePath(value)) return
      const [pathname, suffix] = include ? [value, ''] : splitSuffix(value)
      let decoded: string
      try { decoded = include ? pathname : decodeURIComponent(pathname) } catch { return }
      const target = path.resolve(path.dirname(oldSource), decoded)
      const nextTarget = moved(target, moves)
      if (nextTarget === target && nextSource === oldSource) return
      let replacement = path.relative(path.dirname(nextSource), nextTarget).split(path.sep).join('/')
      if (!replacement.startsWith('.') && pathname.startsWith('./')) replacement = './' + replacement
      if (!replacement) replacement = path.basename(nextTarget)
      const next = (include ? replacement : encodeURI(replacement).replace(/#/g, '%23').replace(/\?/g, '%3F')) + suffix
      if (next !== value) edits.push({ range, newText: encode(next) })
    }
    for (const link of documentLinks(uri, source)) {
      if (!link.target) continue
      const value = document.getText(link.range)
      // A fallback range covering the whole construct is not safe to replace.
      if (link.tooltip !== `Open ${value}`) continue
      add(value, link.range)
    }
    for (const directive of findDirectives(source)) {
      const token = /^\{\{\s+(?:"((?:\\.|[^"\\])*)"|“([^”]*)”|([^#@}\s"“]+))/.exec(directive.raw)
      if (!token) continue
      const rawPath = token[1] ?? token[2] ?? token[3]!
      const start = directive.start + token[0].length - rawPath.length - (token[1] !== undefined || token[2] !== undefined ? 1 : 0)
      const encode = token[1] !== undefined ? (value: string) => value.replace(/(["\\])/g, '\\$1')
        : token[3] !== undefined ? (value: string) => /^[^#@}\s"“]+$/.test(value) ? value : `"${value.replace(/(["\\])/g, '\\$1')}"`
          : (value: string) => value
      add(directive.path, { start: document.positionAt(start), end: document.positionAt(start + rawPath.length) }, true, encode)
    }
    if (edits.length) changes[uri] = edits.sort((a, b) => document.offsetAt(b.range.start) - document.offsetAt(a.range.start))
  }
  return Object.keys(changes).length ? { changes } : null
}

function unmoved(file: string, moves: readonly { oldPath: string; newPath: string }[]): string {
  for (const move of moves) {
    if (file === move.newPath) return move.oldPath
    if (file.startsWith(move.newPath + path.sep)) return move.oldPath + file.slice(move.newPath.length)
  }
  return file
}

function moved(file: string, moves: readonly { oldPath: string; newPath: string }[]): string {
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
