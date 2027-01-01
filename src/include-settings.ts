/**
 * Client-facing include settings and the decision of whether a document gets
 * include resolution at all (PART 9 §19: "MUST treat includes as opt-in (off
 * for untrusted input)").
 *
 * Kept out of `server.ts` so the opt-in decision is testable on its own. It is
 * the gate in front of a file-read capability, which is not something to leave
 * exercised only by hand.
 */
import { realpathSync, statSync } from 'node:fs'
import path, { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileSystemResolver } from './include-path.js'
import type { IncludeSourceCache } from './include-cache.js'
import { effectiveLimit, ENGINE_MAX_BYTES, ENGINE_MAX_DEPTH, ENGINE_MAX_INCLUDES, type IncludeOptions } from './includes.js'
import { nodeIncludePaths } from './node-include-paths.js'

export interface IncludeSettings {
  /**
   * `auto` (the default) means ON ONLY for a workspace the client has reported
   * as trusted. A client that says nothing about trust therefore gets includes
   * OFF: silence is not consent.
   */
  enabled: 'auto' | 'on' | 'off'
  /**
   * Containment root override. Otherwise the workspace root, then the
   * document's directory.
   *
   * Always absolute. A relative value is in `folderRoots` instead.
   */
  includeRoot?: string
  /**
   * A relative `includeRoot` and the directory it named when the settings
   * arrived, for each workspace folder. Without a `root` it named none there, and
   * the folder has no includes until it does; the first one is then kept as `root`.
   * See {@link usableIncludeRoot}.
   */
  folderRoots?: Map<string, { value: string; root?: string }>
  /** Allow absolute include paths, still subject to root containment. */
  allowAbsolute?: boolean
  /** Hosts a remote include may name. Empty means none; this server never fetches. */
  allowedRemoteHosts?: string[]
  maxDepth?: number
  maxBytes?: number
  /** Resolver calls allowed for one walk. Default and maximum 1000. */
  maxResolverCalls?: number
}

export const DEFAULT_INCLUDE_SETTINGS: IncludeSettings = { enabled: 'auto' }

/**
 * Read `carve.includes` out of `initializationOptions` or a
 * `workspace/didChangeConfiguration` payload. Anything unrecognized falls back
 * to the default rather than being trusted as given.
 */
export function readIncludeSettings(raw: unknown, log?: (message: string) => void, workspaceRoots: string[] = []): IncludeSettings {
  const source = (raw as { carve?: { includes?: Record<string, unknown> } } | undefined)?.carve
    ?.includes
  if (!source || typeof source !== 'object') return DEFAULT_INCLUDE_SETTINGS
  const enabled = source['enabled']
  const settings: IncludeSettings = {
    enabled: enabled === 'on' || enabled === 'off' ? enabled : 'auto',
  }
  const configuredRoot = source['includeRoot']
  if (typeof configuredRoot === 'string') {
    for (const folder of workspaceRoots.length > 0 ? new Set(workspaceRoots) : [undefined]) {
      const { root, ignored } = usableIncludeRoot(configuredRoot, folder)
      if (root === configuredRoot) settings.includeRoot = root
      else if (folder !== undefined && ignored !== 'blank') {
        (settings.folderRoots ??= new Map()).set(folder, { value: configuredRoot, ...(root === undefined ? {} : { root }) })
      }
      if (ignored) log?.(ignoredIncludeRootMessage(configuredRoot, ignored, folder))
      if (ignored === 'blank') break
    }
  }
  if (typeof source['allowAbsolute'] === 'boolean') settings.allowAbsolute = source['allowAbsolute']
  if (Array.isArray(source['allowedRemoteHosts'])) {
    settings.allowedRemoteHosts = source['allowedRemoteHosts'].filter(
      (host): host is string => typeof host === 'string',
    )
  }
  for (const [name, ceiling] of LIMITS) {
    const value = source[name]
    if (value === undefined || value === null) continue
    const limit = effectiveLimit(value, ceiling)
    if (limit === undefined) {
      log?.(`Carve: ignoring carve.includes.${name} because ${typeof value === 'number' ? value : JSON.stringify(value)} is not a whole number of 0 or more; using the default.`)
      continue
    }
    if (limit !== value) log?.(`Carve: carve.includes.${name} is ${value}, above the maximum; using ${limit}.`)
    settings[name] = limit
  }
  return settings
}

const LIMITS = [
  ['maxDepth', ENGINE_MAX_DEPTH],
  ['maxBytes', ENGINE_MAX_BYTES],
  ['maxResolverCalls', ENGINE_MAX_INCLUDES],
] as const

type IgnoredRoot = 'blank' | 'no-folder' | 'outside' | 'missing'

/**
 * The containment root a configured `includeRoot` names, or why it names none.
 *
 * Nothing here may resolve against the PROCESS WORKING DIRECTORY: a language
 * server is commonly spawned from the user's home or from `/`.
 *
 * - BLANK. `realpathSync('')` returns the working directory and does not throw,
 *   and an editor returns `''` for an unset string setting.
 * - RELATIVE. It resolves against the document's workspace folder. One that
 *   leaves that folder, also through a symlink, would widen the root above the
 *   workspace, so only an absolute path can do that.
 *
 * A blank value counts as not set: the workspace folder is the root, then the
 * document's own directory. A relative value that names no usable directory in
 * its folder turns includes off there, as an absolute one that does not exist does.
 */
export function usableIncludeRoot(
  value: string,
  folder?: string,
): { root: string; ignored?: undefined } | { root?: undefined; ignored: IgnoredRoot } {
  if (value.trim() === '') return { ignored: 'blank' }
  if (path.isAbsolute(value)) return { root: value }
  if (folder === undefined) return { ignored: 'no-folder' }
  try {
    const root = realpathSync(path.resolve(folder, value))
    if (!statSync(root).isDirectory()) return { ignored: 'missing' }
    return contains(realpathSync(folder), root) ? { root } : { ignored: 'outside' }
  } catch {
    return { ignored: 'missing' }
  }
}

export function ignoredIncludeRootMessage(value: string, reason: IgnoredRoot, folder?: string): string {
  const relative = `it is relative (${JSON.stringify(value)}) and`
  if (reason === 'outside' || reason === 'missing') {
    const because = reason === 'outside' ? 'leaves' : 'names no directory in'
    return `Carve: includes are off for the workspace folder ${folder} because of carve.includes.includeRoot: ${relative} ${because} the workspace folder ${folder}.`
  }
  const because = reason === 'blank' ? 'it is blank' : `${relative} there is no workspace folder to resolve it against`
  return `Carve: ignoring carve.includes.includeRoot because ${because}; falling back to the workspace root.`
}

/**
 * What each folder's relative root names now. A change means that includes went on, off or elsewhere.
 * Keeps a root seen for the first time, so call it before the settings are copied for a job.
 */
export function folderRootState(settings: IncludeSettings): string {
  return JSON.stringify([...settings.folderRoots ?? []].map(([folder, relative]) => folderRoot(folder, relative) ?? null))
}

/** A root that leads elsewhere than the first usable one is unusable, or it could widen the root unseen. */
function folderRoot(folder: string, relative: { value: string; root?: string }): string | undefined {
  const current = usableIncludeRoot(relative.value, folder).root
  if (relative.root === undefined && current !== undefined) relative.root = current
  return current === relative.root ? current : undefined
}

/**
 * The paths that decide whether a relative root names a directory: the root and the folders above it,
 * up to the workspace folder. A client may report only the topmost one that came or went.
 */
export function relativeRootPaths(settings: IncludeSettings): Array<{ folder: string; target: string }> {
  return [...settings.folderRoots ?? []].flatMap(([folder, { value }]) => {
    const names = path.relative(folder, path.resolve(folder, value)).split(path.sep)
    if (names[0] === '' || names[0] === '..') return []
    return names.map((_, index) => ({ folder, target: path.join(folder, ...names.slice(0, index + 1)) }))
  })
}

/** Client-reported workspace trust. Absent means untrusted. */
export function readWorkspaceTrusted(raw: unknown): boolean {
  return (raw as { workspaceTrusted?: unknown } | undefined)?.workspaceTrusted === true
}

export function fsPath(uri: string): string | undefined {
  if (!uri.startsWith('file:')) return undefined
  try {
    return fileURLToPath(uri)
  } catch {
    return undefined
  }
}

export interface IncludeGateInput {
  uri: string
  settings: IncludeSettings
  workspaceTrusted: boolean
  /**
   * Every workspace folder the client reported, in the order it reported them.
   * A multi-root session gets one root per folder, not the first folder for
   * everything: rooting a document from the second folder at the first would
   * reject its ordinary relative includes as escapes.
   */
  workspaceRoots?: string[]
  cache?: IncludeSourceCache
}

/** True when `candidate` is `root` or sits underneath it, segment-wise. */
function contains(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  if (rel === '') return true
  if (!rel || path.isAbsolute(rel)) return false
  return rel.split(path.sep)[0] !== '..'
}

/**
 * The workspace folder this document belongs to: the deepest one containing
 * it. A document in no folder at all has no workspace root, and falls back to
 * its own directory rather than to somebody else's folder.
 */
function workspaceRootFor(documentPath: string, roots: string[] | undefined): string | undefined {
  let best: string | undefined
  for (const root of roots ?? []) {
    if (!contains(root, documentPath)) continue
    if (best === undefined || root.length > best.length) best = root
  }
  return best
}

/**
 * Build the include options for one document, or undefined to leave its
 * directives literal.
 *
 * The containment root is the explicit override, else the workspace root, else
 * the document's own directory for a file opened outside any workspace. It is
 * NEVER the process working directory: a language server is commonly spawned
 * from the user's home or from `/`, and rooting there would make containment
 * meaningless.
 */
export function includeOptionsFor(input: IncludeGateInput): IncludeOptions | undefined {
  // GUARD 0 (§19: MUST treat includes as opt-in, off for untrusted input).
  if (input.settings.enabled === 'off') return undefined
  if (input.settings.enabled === 'auto' && !input.workspaceTrusted) return undefined

  const documentPath = fsPath(input.uri)
  // A document with no filesystem identity (untitled:, a remote scheme) has no
  // directory to resolve against and gets no capability.
  if (documentPath === undefined) return undefined

  const folder = workspaceRootFor(documentPath, input.workspaceRoots)
  const relative = folder === undefined ? undefined : input.settings.folderRoots?.get(folder)
  const relativeRoot = relative && folderRoot(folder!, relative)
  // A configured root that names nothing here: off, not a wider root.
  if (relative && relativeRoot === undefined) return undefined
  // A blank root counts as absent, so it takes the fallback of an omitted key.
  const declared = usableIncludeRoot(input.settings.includeRoot ?? '').root ?? relativeRoot ?? folder
  const configured = declared ?? dirname(documentPath)

  // Canonicalize the root here as well as inside the resolver, so that the
  // root a caller sees on `includeRoot` is in the same coordinate system as
  // the ids the resolver returns. Without it, a root reached through a symlink
  // (or given relatively) makes every child id look like it sits outside the
  // root, and a diagnostic naming that child would print an absolute path.
  let root: string
  try {
    root = realpathSync(configured)
  } catch {
    return undefined
  }

  let resolver
  try {
    resolver = fileSystemResolver(root, {
      allowAbsolute: input.settings.allowAbsolute ?? false,
      allowedRemoteHosts: input.settings.allowedRemoteHosts ?? [],
      ...(input.cache === undefined ? {} : { cache: input.cache }),
    })
  } catch {
    // A root that is not a real directory yields no capability at all, rather
    // than a resolver that silently falls back to somewhere wider.
    return undefined
  }

  const options: IncludeOptions = { resolver, sourcePath: documentPath, includeRoot: root, paths: nodeIncludePaths }
  if (declared === undefined) options.rootFromDirectory = true
  if (input.settings.maxDepth !== undefined) options.maxDepth = input.settings.maxDepth
  if (input.settings.maxBytes !== undefined) options.maxBytes = input.settings.maxBytes
  if (input.settings.maxResolverCalls !== undefined) {
    options.maxResolverCalls = input.settings.maxResolverCalls
  }
  return options
}

/**
 * Include options for `carve.previewHtml`. The preview expands only under an
 * explicitly configured root; otherwise it renders the source as written.
 */
export function previewIncludeOptionsFor(input: IncludeGateInput): IncludeOptions | undefined {
  const documentPath = fsPath(input.uri)
  if (documentPath === undefined) return undefined
  const folder = workspaceRootFor(documentPath, input.workspaceRoots)
  const relative = folder === undefined ? undefined : input.settings.folderRoots?.get(folder)
  if (usableIncludeRoot(input.settings.includeRoot ?? '').root === undefined && relative === undefined) return undefined
  return includeOptionsFor(input)
}
