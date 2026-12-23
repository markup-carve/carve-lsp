import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { FileRename } from './file-rename-links.js'
import type { WorkspaceIndex } from './workspace-index.js'

/** Some clients write `file:/path`; every other URI for the file says `file:///path`. */
export function canonicalFileUri(uri: string): string {
  return uri.replace(/^file:\/(?!\/)/, 'file:///')
}

/** Folder URIs may end in a slash, and then no path below them would match. */
function canonicalRenames(files: readonly FileRename[]): FileRename[] {
  const canonical = (uri: string): string => canonicalFileUri(uri).replace(/([^/])\/+$/, '$1')
  return files.map((file) => ({ oldUri: canonical(file.oldUri), newUri: canonical(file.newUri) }))
}

function filePath(uri: string): string | undefined {
  try { return fileURLToPath(uri) } catch { return undefined }
}

/**
 * Pairs the two rename messages. A client may announce several files in one request and confirm them one by one, with
 * the URIs spelled differently, so they pair up by path.
 */
export class FileRenameTracker {
  readonly #announced = new Set<string>()

  /** The renames of a `willRenameFiles` request, whose edits the client applies itself. */
  announce(files: readonly FileRename[]): FileRename[] {
    const renames = canonicalRenames(files)
    for (const rename of renames) this.#announced.add(key(rename))
    return renames
  }

  /** The renames of a `didRenameFiles` notification, and those of them whose links nobody updated yet. */
  confirm(files: readonly FileRename[]): { renames: FileRename[]; unannounced: FileRename[] } {
    const renames = canonicalRenames(files)
    return { renames, unannounced: renames.filter((rename) => !this.#announced.delete(key(rename))) }
  }
}

function key(rename: FileRename): string {
  return JSON.stringify([filePath(rename.oldUri) ?? rename.oldUri, filePath(rename.newUri) ?? rename.newUri])
}

/** Moves the indexed documents to their new URIs. `read` returns the text now at a path, or undefined to keep the indexed one. */
export function reindexRenamed(
  index: WorkspaceIndex, renames: readonly FileRename[],
  read: (uri: string, file: string, oldUri: string) => { source: string; version: number | string } | undefined,
): void {
  const moves = renames.flatMap((rename) => {
    const from = filePath(rename.oldUri)
    const to = filePath(rename.newUri)
    return from && to ? [{ ...rename, from, to }] : []
  }).sort((a, b) => b.from.length - a.from.length)
  // Read everything first: two files can swap names.
  const moved = index.sources().flatMap(({ uri, source }) => {
    const file = filePath(uri)
    const move = file && moves.find(({ from }) => file === from || file.startsWith(from + path.sep))
    if (!file || !move) return []
    const target = move.to + file.slice(move.from.length)
    const newUri = uri === move.oldUri || uri.startsWith(move.oldUri + '/')
      ? move.newUri + uri.slice(move.oldUri.length) : pathToFileURL(target).href
    return [{ uri, newUri, ...read(newUri, target, uri) ?? { source, version: `renamed:${uri}` } }]
  })
  for (const { uri } of moved) index.remove(uri)
  for (const { newUri, source, version } of moved) index.update(newUri, source, version)
}
