import { statSync } from 'node:fs'
import { fileVersion } from './file-version.js'
import { sourcePosition, walkNodes, type AstNode } from './ast-walk.js'
import { includeDependencies, parse, type Document } from './engine.js'
import type { IncludeResolved } from './include-path.js'
import { withResolver, type ResolverRecord } from './resolver-record.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IncludeOptions } from './includes.js'

export interface Reader {
  uri: string
  includes: IncludeOptions | undefined
}

// A disk snapshot resolves relative includes from its real path, whichever alias the index read first (#778), inside
// the real path's own root. Only a real path no workspace root holds takes the widest root an alias gets that holds
// it: a workspace opened through a symlink takes its root from the link. A real path outside every declared root
// merges as an indexed alias with a declared root does, the way its open buffer would, and reports under it: each
// such alias in uri order until one merge reaches the target.
export function diskIncludes(file: string, indexed: Set<string>, includesFor: (uri: string) => IncludeOptions | undefined):
  Reader[] {
  const named = indexed.has(file) ? file : [...indexed].sort()[0]!
  const real = file.startsWith('file:') ? fileURLToPath(file) : undefined
  if (real === undefined) return [{ uri: named, includes: includesFor(named) }]
  const own = includesFor(file)
  const covers = (options: IncludeOptions): boolean => options.includeRoot === undefined || holds(options.includeRoot, real)
  // Resolved from the real path, so reported under it.
  if (own && !own.rootFromDirectory && covers(own)) return [{ uri: file, includes: own }]
  // Every root holding the real path is one of its ancestors, so the shortest is the widest.
  const span = (options: IncludeOptions): number => options.includeRoot?.length ?? Infinity
  const declared = [...indexed].sort().map((uri) => ({ uri, options: includesFor(uri) }))
    .filter((alias): alias is { uri: string, options: IncludeOptions } => alias.options !== undefined && !alias.options.rootFromDirectory)
  let widest: { uri: string, options: IncludeOptions } | undefined
  for (const alias of declared) {
    if (covers(alias.options) && (!widest || span(alias.options) < span(widest.options))) widest = alias
  }
  // Reported under the alias whose root the merge used, not one sorted before it.
  if (widest) return [{ uri: widest.uri, includes: { ...widest.options, sourcePath: real } }]
  if (declared.length > 0) return declared.map(({ uri, options }) => ({ uri, includes: options }))
  // A directory root resolves from the real path, so reported under it.
  return own ? [{ uri: file, includes: { ...own, sourcePath: real } }] : [{ uri: named, includes: undefined }]
}

function holds(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative)
}

// Without a host's per-file options, the open document's resolver serves every file, each merged as its own root.
export function sameResolver(includes: IncludeOptions | undefined): (uri: string) => IncludeOptions | undefined {
  return (uri) => {
    if (!includes) return undefined
    const url = URL.canParse(uri) ? new URL(uri) : undefined
    return url?.protocol === 'file:' ? { ...includes, sourcePath: decodeURIComponent(url.pathname) } : includes
  }
}

interface Occurrence {
  outcome: ReturnType<ResolverRecord['occurrence']>
  children: ReaderSnapshot
}

// Copies of the same authored directive may disagree. Keep their answers and
// their children together until we know which directive is being replayed.
export class ReaderSnapshot {
  readonly paths = new Map<string, Map<number, Occurrence[]>>()

  add(name: string, offset: number, entry: Occurrence): void {
    if (!this.paths.has(name)) this.paths.set(name, new Map())
    const offsets = this.paths.get(name)!
    if (!offsets.has(offset)) offsets.set(offset, [])
    offsets.get(offset)!.push(entry)
  }
}

export function readerSnapshots(tree: Document, record: ResolverRecord, depth: number): Map<string, ReaderSnapshot> {
  const snapshots = new Map<string, ReaderSnapshot>()
  const branches = new Map<AstNode, ReaderSnapshot>()
  const counts = new Map<string, number>()
  walkNodes(tree, (node, parents) => {
    if (node.type !== 'include' || typeof node.path !== 'string') return
    const pos = sourcePosition(node.pos)
    if (!pos?.file) return
    // The engine rejects excessive depth before calling the adapter. Such a node
    // has no ordinal in the recorded sequence, even if a shallower copy does.
    if (parents.filter((parent) => parent.type === 'include').length >= depth) return
    const key = `${pos.file}\u0000${node.path}`
    const ordinal = counts.get(key) ?? 0
    counts.set(key, ordinal + 1)
    const entry = { outcome: record.occurrence(node.path, pos.file, ordinal), children: new ReaderSnapshot() }
    branches.set(node, entry.children)
    if (!snapshots.has(pos.file)) snapshots.set(pos.file, new ReaderSnapshot())
    snapshots.get(pos.file)!.add(node.path, pos.startOffset, entry)
    for (let i = parents.length - 1; i >= 0; i--) {
      const parent = parents[i]!
      if (parent.type !== 'include') continue
      branches.get(parent)?.add(node.path, pos.startOffset, entry)
      break
    }
  })
  return snapshots
}

class ReplayFrame {
  private readonly copies = new ReaderSnapshot()
  private readonly cursors = new Map<string, number>()
  private readonly offsets = new Map<string, number[]>()

  constructor(snapshots: Iterable<ReaderSnapshot>, source?: string, readonly ancestors = new Set<string>()) {
    for (const snapshot of snapshots) for (const [name, sites] of snapshot.paths) {
      for (const [offset, entries] of sites) for (const entry of entries) this.copies.add(name, offset, entry)
    }
    if (source !== undefined) {
      // The complete root may contain directives that none of the selections read.
      for (const { path, range } of includeDependencies(parse(source), { ranges: true })) {
        if (!range) continue
        if (!this.offsets.has(path)) this.offsets.set(path, [])
        this.offsets.get(path)!.push(range.startOffset)
      }
    } else {
      for (const [path, sites] of this.copies.paths) this.offsets.set(path, [...sites.keys()].sort((a, b) => a - b))
    }
  }

  take(name: string): Occurrence[] {
    const ordinal = this.cursors.get(name) ?? 0
    this.cursors.set(name, ordinal + 1)
    const offset = this.offsets.get(name)?.[ordinal]
    return offset === undefined ? [] : this.copies.paths.get(name)?.get(offset) ?? []
  }
}

function consensus(entries: Occurrence[], settle: () => IncludeResolved): IncludeResolved | undefined {
  let answer: IncludeResolved | undefined
  let failed = false
  for (const { outcome } of entries) {
    if (!outcome) continue
    if (outcome.kind === 'thrown') failed = true
    else {
      if (answer && !sameAnswer(answer, outcome.answer)) return settle()
      answer = outcome.answer
    }
  }
  return failed && answer ? settle() : answer
}

export function replayOptions(source: string, readers?: Map<string, ReaderSnapshot>, options?: IncludeOptions): IncludeOptions | undefined {
  const resolve = options?.resolver
  if (!resolve || !readers) return undefined
  const root = new ReplayFrame(readers.values(), source)
  const nested = new Map<string, ReplayFrame>()
  return withResolver(options, (name, context) => {
    const parent = context.depth === 0 ? undefined : context.stack.at(-1)
    const frame = parent ? nested.get(parent) : root
    const entries = frame?.take(name) ?? []
    const answer = consensus(entries, () => resolve(name, context))
    if (answer?.ok && frame && answer.id !== parent && !frame.ancestors.has(answer.id)) {
      const matching = entries.filter(({ outcome }) => outcome?.kind === 'answer' && outcome.answer.ok &&
        outcome.answer.id === answer.id && outcome.answer.source === answer.source)
      const ancestors = new Set(frame.ancestors)
      if (parent) ancestors.add(parent)
      nested.set(answer.id, new ReplayFrame(matching.map((entry) => entry.children), undefined, ancestors))
    }
    return answer ?? { ok: false, id: name, denial: 'not-found' }
  })
}

function sameAnswer(left: IncludeResolved, right: IncludeResolved): boolean {
  if (left.id !== right.id || left.watch !== right.watch) return false
  if (left.ok && right.ok) return left.source === right.source && left.bytes === right.bytes
  return !left.ok && !right.ok && left.denial === right.denial
}

// A snippet use alone does not require resolving filesystem identities.
export function mayInclude(source: string): boolean {
  return /\{\{(?!\s+\$[A-Za-z0-9_][A-Za-z0-9_-]*\s+}})/.test(source)
}

export function diskChanged(uri: string, version: string | number | undefined): boolean | undefined {
  try {
    const stat = statSync(new URL(uri), { throwIfNoEntry: false })
    if (stat) return version !== `disk:${fileVersion(stat)}`
  } catch {
    // A virtual resolver may own a path that cannot be inspected on disk.
  }
  return undefined
}
