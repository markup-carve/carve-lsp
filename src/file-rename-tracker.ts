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

const ANNOUNCEMENT_MS = 5 * 60_000

/**
 * Pairs the two rename messages. A client may announce several files in one request and confirm them one by one, with
 * the URIs spelled differently, so they pair up by path.
 */
export class FileRenameTracker {
  readonly #announced = new Map<string, number>()

  constructor(private readonly now: () => number = Date.now) {}

  /** The renames of a `willRenameFiles` request, whose edits the client applies itself. */
  announce(files: readonly FileRename[]): FileRename[] {
    const renames = canonicalRenames(files)
    this.#expire()
    for (const rename of renames) this.#announced.set(key(rename), this.now())
    return renames
  }

  /** The renames of a `didRenameFiles` notification, and those of them whose links nobody updated yet. */
  confirm(files: readonly FileRename[]): { renames: FileRename[]; unannounced: FileRename[] } {
    const renames = canonicalRenames(files)
    this.#expire()
    return { renames, unannounced: renames.filter((rename) => !this.#announced.delete(key(rename))) }
  }

  /** A canceled rename is never confirmed. */
  #expire(): void {
    for (const [name, since] of this.#announced) if (this.now() - since > ANNOUNCEMENT_MS) this.#announced.delete(name)
  }
}

function key(rename: FileRename): string {
  return JSON.stringify([filePath(rename.oldUri) ?? rename.oldUri, filePath(rename.newUri) ?? rename.newUri])
}

export interface Snapshot { source: string; version: number | string }

/** An editor buffer. `reopened`: closed and opened again around the rename, so already under its new name. */
export interface Buffer extends Snapshot { uri: string; reopened: boolean }

/**
 * Moves the indexed documents to their new URIs. `open` returns the editor buffer at a path and `disk` the saved text;
 * without either, the indexed text moves along.
 */
export function reindexRenamed(
  index: WorkspaceIndex, renames: readonly FileRename[],
  open: (file: string) => Buffer | undefined, disk: (file: string) => Snapshot | undefined,
): void {
  const moves = renames.flatMap((rename) => {
    const from = filePath(rename.oldUri)
    const to = filePath(rename.newUri)
    return from && to ? [{ ...rename, from, to }] : []
  }).sort((a, b) => b.from.length - a.from.length)
  const moveOf = (file: string) => moves.find(({ from }) => file === from || file.startsWith(from + path.sep))
  // Read everything first: two files can swap names.
  const moved = index.sources().flatMap(({ uri, source }): { from: string; to?: Snapshot & { uri: string } }[] => {
    const file = filePath(uri)
    const move = file && moveOf(file)
    if (!file || !move) return []
    const target = move.to + file.slice(move.from.length)
    const buffer = open(target)
    // When files swap names, a buffer the client has not reopened yet still belongs to the other file.
    if (buffer && (buffer.reopened || !moveOf(target))) return [{ from: uri, to: buffer }]
    if (!target.endsWith('.crv')) return [{ from: uri }]
    const newUri = uri === move.oldUri || uri.startsWith(move.oldUri + '/')
      ? move.newUri + uri.slice(move.oldUri.length) : pathToFileURL(target).href
    // The old buffer can be ahead of the disk while the client reopens it under the new name.
    const snapshot = (open(file) ? undefined : disk(target)) ?? { source, version: `renamed:${uri}` }
    return [{ from: uri, to: { ...snapshot, uri: newUri } }]
  })
  for (const { from } of moved) index.remove(from)
  for (const { to } of moved) if (to) index.update(to.uri, to.source, to.version)
}
