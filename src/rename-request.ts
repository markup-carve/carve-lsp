import { AnchorIdentity } from './anchor-identity.js'
import { ActiveFiles } from './active-files.js'
import { headingLabels, incomingCandidate } from './heading-labels.js'
import { anchorFiles, MergedAnchors } from './merged-anchors.js'
import { type Position, type Range, type WorkspaceEdit } from 'vscode-languageserver-types'
import { labelRenamePreserves, prepareRename, renameEdits } from './rename.js'
import { scanFileDependencies } from './incoming-files.js'
import { contains, plainModel, referenceModel, siteAt, type ReferenceModel, type ReferenceSite } from './reference-sites.js'
import { holdsInclude } from './crossref-model.js'
import { type IndexedToken, type WorkspaceIndex } from './workspace-index.js'
import { type IncludeOptions } from './includes.js'

/**
 * The index scans each file without its includes, so a reference only an include resolves to a heading looks like an
 * unbound label there. For such labels the merged model, the one definition and references use, decides. The merge
 * runs only when the document holds an include and a label the standalone parse leaves unbound is involved.
 */
class RenameContext {
  #plain: ReferenceModel | undefined
  #merged: ReferenceModel | null | undefined
  #bound: Set<string> | undefined
  #labels?: (token: IndexedToken) => boolean
  #headingSpans: Set<string> | undefined

  private constructor(private readonly source: string, private readonly includes: IncludeOptions) {}

  /** None without a resolver or an include directive (`{{`) in the text: then nothing merges. */
  static of(source: string, includes?: IncludeOptions): RenameContext | null {
    return includes?.resolver && source.includes('{{') ? new RenameContext(source, includes) : null
  }

  get plain(): ReferenceModel {
    this.#plain ??= plainModel(this.source)
    return this.#plain
  }

  get merged(): ReferenceModel | null {
    if (this.#merged === undefined) {
      const doc = this.plain.doc
      this.#merged = doc && holdsInclude(doc) ? referenceModel(this.source, this.includes) : null
    }
    return this.#merged
  }

  /** Labels a definition in this file binds: whatever an include adds, those stay link labels. */
  get bound(): Set<string> {
    this.#bound ??= new Set(this.plain.sites.filter((site) => site.kind === 'linkref' && site.declaration).map((site) => site.key))
    return this.#bound
  }

  /**
   * Whether the merge reads this reference as a heading reference: the merged model holds an implicit heading usage
   * over exactly its span (the merge keeps the root's offsets). An empty key marks one it leaves literal.
   */
  readsAsHeading(site: ReferenceSite): boolean {
    // An image never resolves to a heading.
    if (site.kind !== 'linkref' || site.declaration || site.node?.type !== 'link' || site.node.refForm === 'shortcut' ||
      this.bound.has(site.key)) return false
    this.#headingSpans ??= new Set((this.merged?.sites ?? [])
      .filter((usage) => usage.kind === 'heading' && !usage.declaration && usage.implicit === true && usage.key !== '')
      .map((usage) => spanKey(usage.range)))
    return this.#headingSpans.has(spanKey(site.range))
  }

  /** Only the bracket group itself can be heading text. A nested citation owns its own brackets. */
  headingLabel(token: IndexedToken): boolean {
    if (token.kind !== 'citation' || token.declaration || token.citeStart !== undefined) return false
    if (!this.merged) return false
    this.#labels ??= headingLabels(this.merged)
    return this.#labels(token)
  }

  /** The link references holding the position, innermost first; one that ends there leaves the next character to its host. */
  referencesAt(position: Position): ReferenceSite[] {
    return this.plain.sites
      .filter((site) => site.kind === 'linkref' && !site.declaration && contains(site.range, position) && !samePosition(site.range.end, position))
      .sort((a, b) => size(a.range) - size(b.range))
  }
}

/**
 * Who renames at the position: nothing on an include-resolved heading reference, only the index on a footnote,
 * citation or crossref written in its link text, anyone elsewhere (a reference nested in the link text included).
 */
function renamerAt(context: RenameContext | null, index: WorkspaceIndex, uri: string, position: Position): 'none' | 'index' | 'any' {
  const references = context?.referencesAt(position) ?? []
  const host = references.findIndex((site) => context!.readsAsHeading(site))
  if (host < 0) return 'any'
  if (references.slice(0, host).some((site) => site.keyRange !== null && contains(site.keyRange, position))) return 'any'
  const token = index.tokenAt(uri, position)
  if (token && context?.headingLabel(token)) return 'none'
  if (!token || token.kind === 'linkref' || (token.kind === 'heading' && token.declaration)) return 'none'
  // A full reference's label is heading text as a whole: a citation pattern in it is not one.
  const label = references[host]!.node?.refForm === 'full' ? references[host]!.keyRange : null
  return label && (contains(label, token.range.start) || contains(label, token.range.end)) ? 'none' : 'index'
}

/** A link label rename leaves out the same-key labels the merge reads as heading text. */
function withoutHeadingLabels(context: RenameContext | null, uri: string, position: Position, edit: WorkspaceEdit): WorkspaceEdit {
  const edits = edit.changes?.[uri]
  if (!context || !edits) return edit
  const target = siteAt(context.plain, position, (site) => site.kind === 'linkref' && site.keyRange !== null && contains(site.keyRange, position))
  if (!target || context.bound.has(target.key)) return edit
  const headings = new Set(context.plain.sites
    .filter((site) => site !== target && site.key === target.key && site.keyRange !== null && context.readsAsHeading(site))
    .map((site) => spanKey(site.keyRange!)))
  if (headings.size === 0) return edit
  return { ...edit, changes: { ...edit.changes, [uri]: edits.filter((change) => !headings.has(spanKey(change.range))) } }
}

function samePosition(a: Position, b: Position): boolean {
  return a.line === b.line && a.character === b.character
}

function size(range: Range): number {
  return (range.end.line - range.start.line) * 1_000_000 + range.end.character - range.start.character
}

function spanKey(range: Range): string {
  return `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`
}

/** `textDocument/prepareRename`: the open document's label, else the index's token. */
export function prepareRenameRequest(
  index: WorkspaceIndex, uri: string, source: string, position: Position, includes?: IncludeOptions,
  incoming?: { includesFor?: (uri: string) => IncludeOptions | undefined, canonical?: (uri: string) => string, openUris?: readonly string[] },
): { range: Range; placeholder: string } | null {
  const context = RenameContext.of(source, includes)
  const renamer = renamerAt(context, index, uri, position)
  if (renamer === 'none') return null
  const plain = renamer === 'any' ? context?.plain ?? plainModel(source) : undefined
  const local = plain ? prepareRename(source, position, plain) : null
  let incomingOwner = false
  if (incoming?.includesFor && index.mayInclude) {
    const candidate = incomingCandidate(index, uri, position)
    if (candidate) {
      const merged = new MergedAnchors(index, incoming.includesFor, incoming.canonical, false, incoming.openUris, undefined,
        uri, candidate.declaration || candidate.kind === 'heading' || candidate.kind === 'caption')
      const proposed = index.renameTarget(uri, position)
      if (proposed && proposed !== candidate && merged.implicitUsage(proposed)) return null
      if (merged.implicitUsage(candidate) || candidate.kind === 'citation' &&
        (merged.headingLabel(candidate) || merged.unsafe(candidate))) return null
      if (candidate.declaration && (candidate.kind === 'heading' || candidate.kind === 'caption') &&
        (!merged.active(candidate) || merged.unsafe(candidate))) return null
      if (!candidate.declaration && candidate.kind === 'heading') {
        const owner = merged.target(candidate)
        if (owner === undefined && !candidate.locallyHidden) {
          const fallback = new AnchorIdentity(index.tokens(uri), candidate.key, merged).local(candidate)
            ?? new AnchorIdentity(index.tokens(), candidate.key, merged).resolve(candidate)
          if (typeof fallback !== 'string' && (fallback.unsafeRename || merged.unsafe(fallback))) return null
          if (typeof fallback !== 'string' && fallback.uri !== uri) {
            const parents = new MergedAnchors(index, incoming.includesFor, incoming.canonical, false, incoming.openUris,
              undefined, fallback.uri, true)
            if (fallback.unsafeRename || parents.unsafe(fallback)) return null
          }
        }
        incomingOwner = !!owner
        if (owner === null || merged.unsafe(candidate) || owner && (owner.unsafeRename || merged.unsafe(owner))) return null
      }
    }
  }
  // Plain labels cannot contain another key. Keep their cold path to a single parse.
  if (local && local.range.start.line === local.range.end.line && !/[[@<{]/.test(local.placeholder)) return local
  const token = index.renameTarget(uri, position, plain)
  if (token && incoming?.canonical && incoming.openUris && (token.kind === 'heading' || token.kind === 'caption')) {
    const file = incoming.canonical(uri)
    const active = [...incoming.openUris].reverse().find(item => incoming.canonical!(item) === file)
    if (active && active !== uri) return null
  }
  if (token?.locallyHidden && !incomingOwner) return null
  if (token?.standaloneLabel && (!context?.merged?.crossref?.merged || context.headingLabel(token))) return null
  if (local && (!token || token.kind === 'linkref' || token.kind === 'footnote')) return local
  if (!token || token.unsafeRename) return null
  if (token.kind === 'snippet' || token.kind === 'citation') {
    const active = new ActiveFiles(index, incoming?.canonical ?? (file => file), incoming?.openUris)
    if (!active.active(token)) return null
    if (token.kind === 'snippet') return { range: token.range, placeholder: token.key }
    const group = index.tokens().filter(item => item.kind === 'citation' && item.key === token.key && active.active(item))
    const owners = index.mayInclude && incoming?.includesFor && new MergedAnchors(index, incoming.includesFor,
      incoming.canonical, false, incoming.openUris, undefined, new Set(group.map(item => item.uri)))
    for (const item of group) {
      if (owners && owners.headingLabel(item)) continue
      if (item.unsafeRename || owners && owners.unsafe(item)) return null
    }
  }
  return { range: token.range, placeholder: token.key }
}

/** `textDocument/rename`: the index's edit across files, else the open document's label edit. */
export function renameRequest(
  index: WorkspaceIndex, uri: string, source: string, position: Position, newName: string, includes?: IncludeOptions,
  includesFor?: (file: string) => IncludeOptions | undefined, canonical?: (file: string) => string, openUris?: readonly string[],
): WorkspaceEdit | null {
  const context = RenameContext.of(source, includes)
  const renamer = renamerAt(context, index, uri, position)
  if (renamer === 'none') return null
  const cursor = index.tokenAt(uri, position)
  const fallback = renamer === 'any' && !cursor
  const contexts = new Map([[uri, context]])
  const editable = (token: IndexedToken): boolean => {
    if (includesFor && token.kind === 'linkref' && merged.implicitUsage(token)) return false
    if (token.kind === 'snippet') return merged.active(token)
    if (token.kind !== 'citation') return true
    if (!merged.active(token) || merged.headingLabel(token)) return false
    if (!contexts.has(token.uri) && includesFor) {
      const file = index.source(token.uri)
      contexts.set(token.uri, file?.includes('{{') ? RenameContext.of(file, includesFor(token.uri)) : null)
    }
    return !contexts.get(token.uri)?.headingLabel(token)
  }
  const anchor = cursor?.kind === 'heading' || cursor?.kind === 'caption'
  const focus = anchor && index.mayInclude ? anchorFiles(index, cursor, newName) : cursor?.kind === 'citation'
    ? new Set(index.tokens().filter(item => item.kind === 'citation' && item.key === cursor.key).map(item => item.uri))
    : !cursor || cursor.kind === 'linkref' || cursor.kind === 'footnote' ? uri : undefined
  const merged = new MergedAnchors(index, file => file === uri ? includes : includesFor?.(file), canonical, true, openUris,
    undefined, focus, anchor)
  if (includesFor && index.mayInclude) {
    const label = incomingCandidate(index, uri, position)
    if (label && merged.implicitUsage(label)) return null
  }
  if (anchor && !cursor.declaration && index.mayInclude) {
    const owner = merged.target(cursor)
    if (owner && owner.key.normalize() !== cursor.key.normalize()) merged.expand()
  }
  const edit = index.rename(uri, position, newName, editable, merged) ?? (fallback ? renameEdits(uri, source, position, newName, context?.plain) : null)
  const kept = edit && withoutHeadingLabels(context, uri, position, edit)
  if (!kept?.changes) return kept
  const label = !cursor || cursor.kind === 'footnote' || cursor.kind === 'linkref'
  if (label && index.mayInclude) {
    const edits = kept.changes[uri] ?? []
    const defined = (context?.plain ?? plainModel(source)).sites.some(site => site.declaration && site.keyRange !== null &&
      (site.kind === 'footnote' || site.kind === 'linkref') && edits.some(edit => samePosition(edit.range.start, site.keyRange!.start)))
    // Only the files this one includes inherit a definition, while a bare use can inherit one itself.
    if ((!defined || source.includes('{{')) && !merged.preservesLabels(new Map([[uri, edits]]), defined)) return null
  }
  if (!cursor) return kept
  if (cursor.kind === 'footnote' || cursor.kind === 'linkref') {
    return labelRenamePreserves(source, () => context?.plain ?? plainModel(source), cursor.kind, kept.changes[uri] ?? [], newName) ? kept : null
  }
  if (cursor.kind === 'citation' || cursor.kind === 'snippet') {
    return takenName(index, cursor, newName, Object.keys(kept.changes), merged, canonical) ? null : kept
  }
  return kept
}

/** Whether another definition already holds the new name of a defined citation or snippet. */
function takenName(
  index: WorkspaceIndex, target: IndexedToken, newName: string, files: string[], merged: MergedAnchors, canonical: (file: string) => string = file => file,
): boolean {
  const name = target.kind === 'snippet' ? newName.replace(/^\$/, '') : newName
  if (name === target.key || !index.definitions(target.kind, target.key).some(token => merged.active(token))) return false
  const taken = index.definitions(target.kind, name).filter(token => merged.active(token))
  if (!taken.length || target.kind === 'citation') return taken.length > 0
  const linked = includeGroup(index, files, canonical)
  return taken.some(token => linked.has(canonical(token.uri)))
}

/** The files includes connect with the given ones, in either direction: a snippet defined in one can reach the others. */
function includeGroup(index: WorkspaceIndex, files: string[], canonical: (file: string) => string): Set<string> {
  const neighbors = new Map<string, Set<string>>()
  const link = (from: string, to: string): void => { neighbors.set(from, (neighbors.get(from) ?? new Set()).add(to)) }
  for (const { uri, source } of index.sources()) {
    for (const { to } of source.includes('{{') ? scanFileDependencies(index, uri, source, true) : []) {
      if (!to) continue
      link(canonical(uri), canonical(to))
      link(canonical(to), canonical(uri))
    }
  }
  const group = new Set(files.map(canonical))
  for (const file of group) for (const next of neighbors.get(file) ?? []) group.add(next)
  return group
}
