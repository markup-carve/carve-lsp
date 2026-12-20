import { type Position, type Range, type WorkspaceEdit } from 'vscode-languageserver-types'
import { prepareRename, renameEdits } from './rename.js'
import { crossrefUsageAt, referenceModel } from './reference-sites.js'
import { type WorkspaceIndex } from './workspace-index.js'
import { type IncludeOptions } from './includes.js'

/**
 * The index scans each file without its includes, so a reference only an include resolves to a heading looks like an
 * unbound label there. The merged model, the one definition and references use, decides first.
 */
function implicitReferenceAt(source: string, position: Position, includes?: IncludeOptions): boolean {
  if (!includes) return false
  return crossrefUsageAt(referenceModel(source, includes), position)?.implicit === true
}

/** `textDocument/prepareRename`: the open document's label, else the index's token. */
export function prepareRenameRequest(
  index: WorkspaceIndex, uri: string, source: string, position: Position, includes?: IncludeOptions,
): { range: Range; placeholder: string } | null {
  if (implicitReferenceAt(source, position, includes)) return null
  const local = prepareRename(source, position)
  if (local) return local
  const token = index.tokenAt(uri, position)
  return token && index.canRename(uri, position) ? { range: token.range, placeholder: token.key } : null
}

/** `textDocument/rename`: the index's edit across files, else the open document's label edit. */
export function renameRequest(
  index: WorkspaceIndex, uri: string, source: string, position: Position, newName: string, includes?: IncludeOptions,
): WorkspaceEdit | null {
  if (implicitReferenceAt(source, position, includes)) return null
  return index.rename(uri, position, newName) ?? renameEdits(uri, source, position, newName)
}
