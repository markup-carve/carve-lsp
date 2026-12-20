import { type Position, type Range, type WorkspaceEdit } from 'vscode-languageserver-types'
import { prepareRename, renameEdits } from './rename.js'
import { contains, referenceModel, siteAt, type ReferenceModel, type ReferenceSite } from './reference-sites.js'
import { holdsInclude } from './crossref-model.js'
import { type WorkspaceIndex } from './workspace-index.js'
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
  #headingSpans: Set<string> | undefined

  private constructor(private readonly source: string, private readonly includes: IncludeOptions) {}

  /** None without a resolver or an include directive (`{{`) in the text: then nothing merges. */
  static of(source: string, includes?: IncludeOptions): RenameContext | null {
    return includes?.resolver && source.includes('{{') ? new RenameContext(source, includes) : null
  }

  get plain(): ReferenceModel {
    this.#plain ??= referenceModel(this.source)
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
    if (site.kind !== 'linkref' || site.declaration || site.node?.refForm === 'shortcut' || this.bound.has(site.key)) return false
    this.#headingSpans ??= new Set((this.merged?.sites ?? [])
      .filter((usage) => usage.kind === 'heading' && !usage.declaration && usage.implicit === true && usage.key !== '')
      .map((usage) => spanKey(usage.range)))
    return this.#headingSpans.has(spanKey(site.range))
  }

  /** The innermost link reference holding the position; one that ends there leaves the next character to its host. */
  referenceAt(position: Position): ReferenceSite | null {
    return siteAt(this.plain, position, (site) => site.kind === 'linkref' && !site.declaration && !samePosition(site.range.end, position))
  }
}

function includeResolvedHeadingAt(context: RenameContext | null, index: WorkspaceIndex, uri: string, position: Position): boolean {
  const reference = context?.referenceAt(position)
  if (!reference || !context!.readsAsHeading(reference)) return false
  // A footnote, citation or crossref written inside the link text renames on its own; the heading around it does not.
  const token = index.tokenAt(uri, position)
  return !token || token.kind === 'linkref' || (token.kind === 'heading' && token.declaration)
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

function spanKey(range: Range): string {
  return `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`
}

/** `textDocument/prepareRename`: the open document's label, else the index's token. */
export function prepareRenameRequest(
  index: WorkspaceIndex, uri: string, source: string, position: Position, includes?: IncludeOptions,
): { range: Range; placeholder: string } | null {
  const context = RenameContext.of(source, includes)
  if (includeResolvedHeadingAt(context, index, uri, position)) return null
  const local = prepareRename(source, position, context?.plain)
  if (local) return local
  const token = index.tokenAt(uri, position)
  return token && index.canRename(uri, position) ? { range: token.range, placeholder: token.key } : null
}

/** `textDocument/rename`: the index's edit across files, else the open document's label edit. */
export function renameRequest(
  index: WorkspaceIndex, uri: string, source: string, position: Position, newName: string, includes?: IncludeOptions,
): WorkspaceEdit | null {
  const context = RenameContext.of(source, includes)
  if (includeResolvedHeadingAt(context, index, uri, position)) return null
  const edit = index.rename(uri, position, newName) ?? renameEdits(uri, source, position, newName, context?.plain)
  return edit && withoutHeadingLabels(context, uri, position, edit)
}
