import { analyzeCarve, type Analysis, type AnalyzeOptions } from './analyze.js'
import { IncludeParseCache, IncludeSourceCache } from './include-cache.js'
import { includeOptionsFor, previewIncludeOptionsFor, type IncludeSettings } from './include-settings.js'
import type { IncludeOptions } from './includes.js'
import { createIncrementalLintSession, type IncrementalLintSession, type LintOptions } from './engine.js'
import { FindingRangeCache } from './finding-ranges.js'
import { activateByteIndex, ByteOffsetIndex, type AnalysisTextEdit } from './position.js'

/**
 * Everything one analysis needs, as plain data: it crosses into the analysis
 * worker by structured clone, so it carries the include gate's inputs rather
 * than a resolver function.
 */
export interface AnalysisJob {
  uri: string
  source: string
  version?: number
  edit?: AnalysisTextEdit
  lint: AnalyzeOptions['lint']
  includeGate: IncludeGate
}

export interface IncludeGate {
  settings: IncludeSettings
  workspaceTrusted: boolean
  workspaceRoots: string[]
  /** Open buffers by canonical path; an include of one reads the buffer, not the disk. */
  openDocuments: OpenDocument[]
}

export interface OpenDocument {
  path: string
  source: string
  version: number
}

export interface AnalysisCaches {
  sources: IncludeSourceCache
  parses: IncludeParseCache
  lint: Map<string, { settings: string, session: IncrementalLintSession }>
  ranges: Map<string, FindingRangeCache>
  bytes: Map<string, ByteOffsetIndex>
  versions: Map<string, number>
}

export function newAnalysisCaches(): AnalysisCaches {
  return { sources: new IncludeSourceCache(), parses: new IncludeParseCache(), lint: new Map(),
    ranges: new Map(), bytes: new Map(), versions: new Map() }
}

/** Could `gate` hand out an include capability at all? Cheap, so open buffers are collected only when it can. */
export function includesPossible(settings: IncludeSettings, workspaceTrusted: boolean): boolean {
  return settings.enabled === 'on' || (settings.enabled === 'auto' && workspaceTrusted)
}

export function runAnalysisJob(job: AnalysisJob, caches: AnalysisCaches): Analysis {
  const previous = caches.bytes.get(job.uri)
  const edit = job.edit
  const patch = previous && edit && job.version === edit.toVersion && caches.versions.get(job.uri) === edit.fromVersion
    ? previous.patchEdit(job.source, edit) : undefined
  const byteIndex = patch?.index ?? (previous?.source === job.source ? previous : previous?.patch(job.source) ?? new ByteOffsetIndex(job.source))
  caches.bytes.delete(job.uri)
  caches.bytes.set(job.uri, byteIndex)
  if (caches.bytes.size > 64) {
    const oldest = caches.bytes.keys().next().value
    if (oldest !== undefined) {
      caches.bytes.delete(oldest)
      caches.versions.delete(oldest)
    }
  }
  activateByteIndex(byteIndex)
  const includes = jobIncludeOptions(job.uri, job.includeGate, caches, false)
  const result = analyzeCarve(job.source, {
    uri: job.uri,
    lint: job.lint,
    ...(includes ? { includes } : {}),
    includedParseCache: caches.parses,
    incrementalLint: (options) => lintSession(caches.lint, job.uri, options),
    findingRanges: findingRanges(caches.ranges, job.uri),
    appliedByteEdit: patch?.applied,
  })
  if (job.version !== undefined) caches.versions.set(job.uri, job.version)
  return result
}

function findingRanges(caches: AnalysisCaches['ranges'], uri: string): FindingRangeCache {
  const cached = caches.get(uri)
  caches.delete(uri)
  const ranges = cached ?? new FindingRangeCache()
  caches.set(uri, ranges)
  if (caches.size > 64) {
    const oldest = caches.keys().next().value
    if (oldest !== undefined) caches.delete(oldest)
  }
  return ranges
}

const MAX_LINT_SESSIONS = 64

function lintSession(caches: AnalysisCaches['lint'], uri: string, options: LintOptions): IncrementalLintSession {
  const settings = JSON.stringify(options)
  const existing = caches.get(uri)
  caches.delete(uri)
  if (existing?.settings === settings) {
    caches.set(uri, existing)
    return existing.session
  }
  const entry = { settings, session: createIncrementalLintSession(options) }
  caches.set(uri, entry)
  if (caches.size > MAX_LINT_SESSIONS) {
    const oldest = caches.keys().next().value
    if (oldest !== undefined) caches.delete(oldest)
  }
  return entry.session
}

export function jobIncludeOptions(uri: string, gate: IncludeGate, caches: AnalysisCaches, preview: boolean): IncludeOptions | undefined {
  const input = {
    uri,
    settings: gate.settings,
    workspaceTrusted: gate.workspaceTrusted,
    workspaceRoots: gate.workspaceRoots,
    cache: caches.sources,
  }
  const options = preview ? previewIncludeOptionsFor(input) : includeOptionsFor(input)
  return options && withOpenDocuments(options, gate.openDocuments)
}

/**
 * Include options per uri from one gate built on the first ask: building a gate realpaths every open buffer, and a
 * request over many files may never need one.
 */
export function lazyIncludeOptions(gate: () => IncludeGate, caches: AnalysisCaches): (uri: string) => IncludeOptions | undefined {
  let built: IncludeGate | undefined
  return (uri) => jobIncludeOptions(uri, built ??= gate(), caches, false)
}

// One gate serves many documents in a graph request: its buffers are keyed by path once.
const openByPathCache = new WeakMap<readonly OpenDocument[], Map<string, OpenDocument>>()

function withOpenDocuments(options: IncludeOptions, openDocuments: readonly OpenDocument[]): IncludeOptions {
  const diskResolver = options.resolver
  if (!diskResolver || openDocuments.length === 0) return options
  let openByPath = openByPathCache.get(openDocuments)
  if (!openByPath) {
    openByPath = new Map(openDocuments.map((open) => [open.path, open]))
    openByPathCache.set(openDocuments, openByPath)
  }
  options.resolver = (includePath, context) => {
    const result = diskResolver(includePath, context)
    if (!result.ok) return result
    const open = openByPath.get(result.id)
    if (!open) return result
    return { ...result, source: open.source, bytes: Buffer.byteLength(open.source), version: `open:${open.version}` }
  }
  return options
}
