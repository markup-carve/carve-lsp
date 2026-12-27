import { headingLabels } from './heading-labels.js'
import { portableIncludePaths } from './include-paths.js'
import { MergedAnchors } from './merged-anchors.js'
import { diskIncludes } from './disk-includes.js'
import { ActiveFiles } from './active-files.js'
import { type Dependency, invalidInclude, continuation, directives, fileTarget, directiveInBlock, fileDirectory, fileEdge, scanFileDependencies } from './incoming-files.js'
import { type Position, type Range } from 'vscode-languageserver-types'
import { modelDefinitions, usageDefinitions, type DefinitionLookup } from './definition.js'
import { normalizeLabel } from './reference-sites.js'
import type { CrossrefModel } from './crossref-model.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import type { Position as SourcePosition } from './engine.js'
import { WorkspaceAnchors, workspaceDefinition } from './definition-request.js'
import { type IncludeOptions } from './includes.js'
import { type IndexedToken, type WorkspaceIndex } from './workspace-index.js'

export type WorkspaceEdgeKind = 'reference' | 'citation' | 'asset' | 'document-link' | 'include'

export interface WorkspaceGraphEdge {
  kind: WorkspaceEdgeKind
  from: string
  to: string | null
  key: string
  range: Range
}

export interface WorkspaceGraphSnapshot {
  documents: string[]
  edges: WorkspaceGraphEdge[]
  unresolved: WorkspaceGraphEdge[]
}

export interface NavigationEntry {
  uri: string
  id: string
  title: string
  line: number
}

/** How the graph reads each document as go to definition does. */
export interface GraphOptions {
  openUris?: readonly string[]
  /** The include options a document merges with. */
  includesFor?: (uri: string) => IncludeOptions | undefined
  /** A file's identity: a merge reports the real path, the index the uri the file was opened under. */
  canonical?: (uri: string) => string
  /** Whether a file the index does not hold, such as an image, is on disk. */
  exists?: (uri: string) => boolean
}

/**
 * Semantic and file dependencies used by navigation, audits, and rebuild tooling. An edge goes where go to definition
 * goes in that document, named by the uri the index holds the target under.
 */
export function workspaceGraph(index: WorkspaceIndex, options: GraphOptions = {}): WorkspaceGraphSnapshot {
  const documents = index.documents()
  const known = new Set(documents.map(({ uri }) => uri))
  const canonical = cachedCanonical(options.canonical)
  const indexedUri = indexedAlias(known, canonical)
  let files: ActiveFiles | undefined
  const active = canonical && (options.openUris || options.includesFor && documents.some(doc => doc.source.includes('{{')) || index.sources().some(doc => doc.disk))
    ? () => files ??= new ActiveFiles(index, canonical, options.openUris) : undefined
  const { merged, resolved, bases, excluded, includesFor, nested, selectedPaths } = graphMerges(index, options, canonical, active?.())
  const cache = lookupCache(index, known)
  const edges: WorkspaceGraphEdge[] = []

  const assets = new Map<string, boolean>()
  const assetExists = (uri: string): boolean => {
    if (!assets.has(uri)) assets.set(uri, options.exists?.(uri) ?? false)
    return assets.get(uri)!
  }
  const anchors = new WorkspaceAnchors(documents.flatMap(doc => doc.tokens), active?.())
  const selected = active?.().chosen
  for (const document of documents) {
    const file = (selected || resolved.size) && canonical ? canonical(document.uri) : document.uri
    if (selected && selected.get(file)?.uri !== document.uri) continue
    const usages = document.tokens.filter((item) => !item.declaration)
    for (const token of index.tokens(document.uri, true)) if (token.opaque) usages.push(token)
    // A crossref or fragment link resolves in its own document first, as go to definition does.
    const hasBraces = document.source.includes('{{')
    const lookups = usages.some((token) => token.kind === 'heading' || (token.kind === 'linkref' && token.usageStart && hasBraces))
      ? resolved.get(file) ?? usageLookups(cache, document, hasBraces ? includesFor(document.uri) : undefined)
      : new Map<string, DefinitionLookup>()
    for (const token of usages) {
      if (excluded.has(token) || (merged ? merged.headingLabel(token) : token.standaloneLabel)) continue
      const local = lookups.get(positionKey(token.labelStart ?? token.range.start)) ?? { location: null, final: false }
      const definition = workspaceDefinition(index, document.uri, local, () => token, active, merged, anchors)
      edges.push({
        kind: token.kind === 'citation' ? 'citation' : 'reference',
        from: document.uri,
        range: token.fragmentRange ?? token.range,
        to: definition ? indexedUri(definition.uri) : null,
        key: token.crossref && local.usage ? local.usage.key : token.key,
      })
    }
    const paths = selectedPaths.get(file)
    const included = () => paths || directives(index, document.source).some(item => !item.invalid)
    const roots = bases.get(file) ?? (options.includesFor && included() ? dependencyBases(file, files, includesFor) : undefined)
    const local = dependencies(index, document, roots, known, indexedUri, files?.linkBase(file) ?? document.uri, paths)
    const extra = nested.get(file)
    if (extra) {
      for (const edge of extra) local.push({ ...edge, from: document.uri })
    }
    // A merged document keeps the kind its roots resolved first in front.
    const kinds = extra || paths || !bases.has(file) ? dependencyKinds : [...new Set(local.map(edge => edge.kind))]
    local.sort(dependencyOrder(kinds))
    for (const dependency of local) {
      const target = dependency.to && indexedUri(dependency.to)
      const found = target && (known.has(target) || dependency.kind === 'asset' && assetExists(target))
      edges.push({ ...dependency, to: found ? target : null })
    }
  }

  const successes = new Set(edges.filter(edge => edge.kind === 'include' && edge.to).map(edge => edge.from + '\0' + edge.key))
  const unique = dedupeEdges(edges.filter(edge => edge.kind !== 'include' || edge.to || !successes.has(edge.from + '\0' + edge.key)))
  return {
    documents: [...known].sort(),
    edges: unique,
    unresolved: unique.filter(edge => edge.to === null),
  }
}

export function backlinks(index: WorkspaceIndex, uri: string, options: GraphOptions = {}): WorkspaceGraphEdge[] {
  const target = sameFile(uri, options.canonical)
  return workspaceGraph(index, options).edges.filter((edge) => target(edge.to))
}

/** Documents which must be reconsidered when `uri` changes, transitively. */
export function rebuildImpact(index: WorkspaceIndex, uri: string, options: GraphOptions = {}): string[] {
  const edges = workspaceGraph(index, options).edges
  const affected = new Set<string>()
  const pending = [uri]
  while (pending.length > 0) {
    const target = sameFile(pending.pop()!, options.canonical)
    for (const edge of edges) {
      if (!target(edge.to) || affected.has(edge.from)) continue
      affected.add(edge.from)
      pending.push(edge.from)
    }
  }
  const changed = sameFile(uri, options.canonical)
  return [...affected].filter((dependent) => !changed(dependent)).sort()
}

export function generatedNavigation(index: WorkspaceIndex, uri?: string): NavigationEntry[] {
  return index.tokens(uri)
    .filter((token) => token.declaration && token.kind === 'heading')
    .map((token) => ({
      uri: token.uri,
      id: token.key,
      title: token.label ?? token.key,
      line: token.range.start.line,
    }))
    .sort((left, right) => left.uri.localeCompare(right.uri) || left.line - right.line)
}

/**
 * An indexed uri stays as it is; another names the same file's first indexed alias in uri order. The aliases are mapped
 * only once a target misses the index, each indexed uri canonicalized once, since `canonical` may hit the disk.
 */
function indexedAlias(known: ReadonlySet<string>, canonical?: (uri: string) => string): (uri: string) => string {
  let aliases: Map<string, string> | undefined
  return (uri) => {
    if (known.has(uri) || !canonical) return uri
    if (!aliases) {
      aliases = new Map()
      for (const indexed of [...known].sort()) {
        const real = canonical(indexed)
        if (!aliases.has(real)) aliases.set(real, indexed)
      }
    }
    return aliases.get(canonical(uri)) ?? uri
  }
}

/**
 * Whether an edge target is the file `uri` names: an edge keeps the uri the index or the merge named, which may be
 * another alias of the file a query names (a symlinked open buffer next to its real-path snapshot).
 */
function sameFile(uri: string, canonical?: (uri: string) => string): (target: string | null) => boolean {
  let real: string | undefined
  return (target) => {
    if (target === null) return false
    if (target === uri) return true
    if (!canonical) return false
    real ??= canonical(uri)
    return canonical(target) === real
  }
}

type UsageCompute = typeof usageDefinitions
type LookupCache = Map<string, { source: string, includes: boolean, lookups: Map<string, DefinitionLookup> }>

// Per index, each document's standalone lookups with the source they were read from.
const standalone = new WeakMap<WorkspaceIndex, LookupCache>()

/** The index's lookup cache, without documents the index no longer holds. */
export function lookupCache(index: WorkspaceIndex, known: ReadonlySet<string>): LookupCache {
  let cache = standalone.get(index)
  if (!cache) standalone.set(index, cache = new Map())
  for (const uri of cache.keys()) if (!known.has(uri)) cache.delete(uri)
  return cache
}

/**
 * A document's heading usage lookups by position. Unless its parse holds an include a resolver merges, they depend on
 * its source alone, so an unchanged document is not parsed again on the next request; a merge reads other files and
 * is always recomputed.
 */
export function usageLookups(
  cache: LookupCache,
  document: { uri: string, source: string },
  includes: IncludeOptions | undefined,
  compute: UsageCompute = usageDefinitions,
): Map<string, DefinitionLookup> {
  const merges = (entry: { includes: boolean }): boolean => entry.includes && includes?.resolver !== undefined
  const cached = cache.get(document.uri)
  if (cached?.source === document.source && !merges(cached)) return cached.lookups
  const result = compute(document.uri, document.source, includes)
  const lookups = lookupsByPosition(result.usages)
  if (!merges(result)) cache.set(document.uri, { source: document.source, includes: result.includes, lookups })
  return lookups
}

function lookupsByPosition(usages: Array<{ position: Position, lookup: DefinitionLookup }>): Map<string, DefinitionLookup> {
  return new Map(usages.map(({ position, lookup }) => [positionKey(position), lookup]))
}

function positionKey(position: Position): string {
  return `${position.line}:${position.character}`
}

function dedupeEdges(edges: WorkspaceGraphEdge[]): WorkspaceGraphEdge[] {
  const unique = new Map<string, WorkspaceGraphEdge>()
  for (const edge of edges) {
    retainFirst(unique, `${edge.kind}\0${edge.from}\0${edge.to ?? ''}\0${edge.key}`, edge)
  }
  return [...unique.values()]
}

// Merged and opaque usages can arrive after a later occurrence in the same source.
function retainFirst(edges: Map<string, WorkspaceGraphEdge>, key: string, edge: WorkspaceGraphEdge): void {
  const prior = edges.get(key)?.range.start
  const start = edge.range.start
  if (!prior || start.line < prior.line || (start.line === prior.line && start.character < prior.character)) {
    edges.set(key, edge)
  }
}

function cachedCanonical(resolve?: (uri: string) => string): typeof resolve {
  const identities = new Map<string, string>()
  return resolve && (uri => {
    if (!identities.has(uri)) identities.set(uri, resolve(uri))
    return identities.get(uri)!
  })
}

function graphMerges(index: WorkspaceIndex, options: GraphOptions, canonical: GraphOptions['canonical'], active?: ActiveFiles) {
  const configs = new Map<string, IncludeOptions | undefined>()
  const includesFor = (uri: string) => {
    if (!configs.has(uri)) configs.set(uri, options.includesFor?.(uri))
    return configs.get(uri)
  }
  const merged = options.includesFor && index.sources().some(doc => doc.source.includes('{{'))
    ? new MergedAnchors(index, includesFor, canonical, false, options.openUris) : undefined
  const resolved = new Map<string, Map<string, DefinitionLookup>>()
  const bases = new Map<string, Set<string>>()
  const nested = new Map<string, WorkspaceGraphEdge[]>()
  const selectedPaths = new Map<string, Dependency[]>()
  const excluded = new Set<IndexedToken>()
  merged?.collect((uri, source, model, config, stale) => {
    const file = canonical?.(uri) ?? uri
    if (config.sourcePath) {
      const base = (config.paths ?? portableIncludePaths).toUri(config.sourcePath)
      bases.set(file, (bases.get(file) ?? new Set()).add(base))
    }
    if (!model) return
    const tree = model.crossref
    const definedIn = tree?.merged ? definitionFiles(tree, uri) : undefined
    if (tree?.merged) walkNodes(tree.targets, (node, ancestors) => {
      if (node.type === 'text') {
        const item = nestedContinuation(tree, node, ancestors, merged, stale)
        if (!item) return
        const child = canonical?.(item.uri) ?? item.uri
        const paths = selectedPaths.get(child) ?? []
        paths.push(item)
        selectedPaths.set(child, paths)
        return
      }
      const edge = nestedEdge(tree, node, merged, () => definedIn!(node, ancestors), stale)
      if (!edge) return
      const child = canonical?.(edge.from) ?? edge.from
      const group = nested.get(child) ?? []
      group.push(edge)
      nested.set(child, group)
    })
    const skip = headingLabels(model)
    for (const token of index.tokens(active?.chosen.get(file)?.uri ?? uri)) {
      if (skip(token)) excluded.add(token)
    }
    const lookups = resolved.get(file) ?? new Map<string, DefinitionLookup>()
    for (const { position, lookup } of modelDefinitions(uri, source, model).usages) {
      const key = positionKey(position)
      if (!lookups.get(key)?.location) lookups.set(key, lookup)
    }
    resolved.set(file, lookups)
  })
  return { merged, resolved, bases, excluded, includesFor, nested, selectedPaths }
}

// Continuation-only files and selected children may never run as standalone roots.
function dependencyBases(file: string, active: ActiveFiles | undefined,
  includesFor: (uri: string) => IncludeOptions | undefined): Set<string> {
  const doc = active?.chosen.get(file)
  const roots = doc?.disk && active ? diskIncludes(file, active.aliases.get(file)!, includesFor)
    : [{ includes: includesFor(doc?.uri ?? file) }]
  const bases = new Set<string>()
  for (const { includes } of roots) {
    if (includes?.sourcePath) bases.add((includes.paths ?? portableIncludePaths).toUri(includes.sourcePath))
  }
  return bases
}

const dependencyKinds: readonly WorkspaceEdgeKind[] = ['asset', 'document-link', 'include']

const dependencyOrder = (kinds: readonly WorkspaceEdgeKind[]) => (a: WorkspaceGraphEdge, b: WorkspaceGraphEdge): number =>
  kinds.indexOf(a.kind) - kinds.indexOf(b.kind)
    || a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character

function dependencies(index: WorkspaceIndex, doc: { uri: string, source: string }, bases: Set<string> | undefined,
  known: Set<string>, indexedUri: (uri: string) => string, linkBase: string, paths?: readonly Dependency[]): WorkspaceGraphEdge[] {
  if (!bases || bases.size < 2) return scanFileDependencies(index, doc.uri, doc.source, false, bases?.values().next().value, linkBase, paths)
  const edges = new Map<string, WorkspaceGraphEdge>()
  const misses = new Map<string, WorkspaceGraphEdge>()
  const resolved = new Set<string>()
  for (const base of bases ?? [doc.uri]) {
    for (const edge of scanFileDependencies(index, doc.uri, doc.source, false, base, linkBase, paths)) {
      const key = edge.kind + '\0' + edge.key
      const target = edge.to && indexedUri(edge.to)
      if (!target || !known.has(target)) retainFirst(misses, key, edge)
      else {
        resolved.add(key)
        retainFirst(edges, key + '\0' + target, edge)
      }
    }
  }
  for (const [key, edge] of misses) if (!resolved.has(key)) edges.set(key, edge)
  return [...edges.values()]
}

function nestedContinuation(tree: CrossrefModel, node: AstNode, ancestors: readonly AstNode[],
  merged: MergedAnchors, stale?: ReadonlySet<string>): (Dependency & { uri: string }) | undefined {
  if (!node.pos || !('file' in node.pos) || typeof node.value !== 'string' || !node.value.includes('{{')) return
  const file = tree.fileOf(node.pos as SourcePosition)
  if (!file) return
  const item = continuation(node, ancestors, file.lines)
  if (!item) return
  const range = merged.indexedRange(file.uri, item.range, stale)
  if (range) return { uri: file.uri, path: item.path, range }
}

/** The file whose definition gives a reference its destination: its own, else the nearest one including it. */
function definitionFiles(tree: CrossrefModel, root: string): (node: AstNode, ancestors: readonly AstNode[]) => string | undefined {
  const defined = new Set<string>()
  const fileOf = (node: AstNode): string | undefined => {
    const file = node.pos && 'file' in node.pos ? tree.fileOf(node.pos as SourcePosition) : undefined
    return file === null ? undefined : file?.uri ?? root
  }
  walkNodes(tree.targets, node => {
    if (node.type === 'link_reference_definition') defined.add(fileOf(node) + '\0' + normalizeLabel(String(node.key)))
  })
  return (node, ancestors) => {
    if (typeof node.key !== 'string') return fileOf(node)
    const key = '\0' + normalizeLabel(node.key)
    const includes = ancestors.filter(parent => parent.type === 'include').reverse()
    return [node, ...includes].map(fileOf).find(file => defined.has(file + key))
  }
}

function nestedEdge(tree: CrossrefModel, node: AstNode, merged: MergedAnchors, definedIn: () => string | undefined,
  stale?: ReadonlySet<string>): WorkspaceGraphEdge | undefined {
  if (!node.pos || !('file' in node.pos)) return
  if (node.type !== 'include' && node.type !== 'link' && node.type !== 'image') return
  const site = tree.span(node.pos as SourcePosition)
  if (!site) return
  if (node.type !== 'include') {
    const target = fileTarget(node)
    const range = merged.indexedRange(site.uri, site.range, stale)
    const file = target && range && definedIn()
    const base = file && fileDirectory(merged.linkBase(file))
    if (!base) return
    return fileEdge(site.uri, node.type === 'image' ? 'asset' : 'document-link', { path: target, range }, base)
  }
  const file = tree.fileOf(node.pos as SourcePosition)
  if (!file || typeof node.path !== 'string' || node.path.startsWith('//') || invalidInclude(node)) return
  const range = merged.indexedRange(site.uri, nestedDirectiveRange(file.lines, site.range), stale)
  if (!range) return
  const to = typeof node.file === 'string' ? tree.includedUri(node.file) ?? null : null
  return { kind: 'include', from: site.uri, to, key: node.path, range }
}

function nestedDirectiveRange(lines: string[], block: Range): Range {
  for (let line = block.start.line; line <= block.end.line; line++) {
    const text = lines[line] ?? ''
    const start = line === block.start.line ? block.start.character : 0
    const directive = directiveInBlock(text.slice(start, line === block.end.line ? block.end.character : undefined))
    if (!directive) continue
    const end = start + directive[0].length
    return { start: { line, character: end - directive[1]!.length }, end: { line, character: end } }
  }
  return block
}
