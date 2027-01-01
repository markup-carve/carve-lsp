import type { Stats } from 'node:fs'

/**
 * Names one state of a file's content. Size and modification time are not enough: a file swapped in by a checkout or
 * a folder rename can have both of the old one, but not its inode and status change time.
 */
export function fileVersion(stat: Pick<Stats, 'dev' | 'ino' | 'size' | 'mtimeMs' | 'ctimeMs'>): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
}
