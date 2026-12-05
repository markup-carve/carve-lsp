/*
 * Nest / Un-nest list item as refactor code actions, for clients that cannot
 * bind `carve.listIndent` to Tab (Kate, Helix, Neovim, Emacs reach them through
 * their code action menu). Offered only when the edit is valid.
 */
import { CodeAction, CodeActionKind } from 'vscode-languageserver-types'
import { listIndentEdits, type ListIndentDirection } from './format.js'

// Loose on purpose: a line that cannot start an item skips both parser-backed checks.
const MAYBE_ITEM = /^[ \t]*(?:>[ \t]*)*(?:[-*+]|\(?(?:\d+|[a-zA-Z]|[ivxlcdm]+|[IVXLCDM]+)[.)])(?:[ \t]|$)/

const TITLES: Record<ListIndentDirection, string> = { indent: 'Nest list item', outdent: 'Un-nest list item' }

export function listIndentCodeActions(uri: string, source: string, line: number): CodeAction[] {
  if (!MAYBE_ITEM.test(source.split(/\r?\n/, line + 1)[line] ?? '')) return []
  return (['indent', 'outdent'] as const).flatMap((direction) => {
    const edits = listIndentEdits(source, line, direction)
    return edits ? [{ title: TITLES[direction], kind: CodeActionKind.RefactorRewrite, edit: { changes: { [uri]: edits } } }] : []
  })
}
