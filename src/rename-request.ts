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

  /** A full or collapsed reference whose label no definition in this file binds. */
  unboundLabelAt(position: Position): ReferenceSite | null {
    const label = siteAt(this.plain, position, (site) => site.kind === 'linkref' && !site.declaration && site.node?.refForm !== 'shortcut')
    return label && !this.bound(label.key) ? label : null
  }

  bound(key: string): boolean {
    return this.plain.sites.some((site) => site.kind === 'linkref' && site.declaration && site.key === key)
  }

  /**
   * Whether the merge resolves the reference holding the position to a heading; an empty key marks one it leaves
   * literal. A construct inside the link text does not hide it: the index token decides what renames there.
   */
  headingAt(position: Position): boolean {
    return this.merged?.sites.some((site) => site.kind === 'heading' && !site.declaration && site.implicit === true &&
      site.key !== '' && contains(site.range, position) && !samePosition(site.range.end, position)) ?? false
  }
}

function includeResolvedHeadingAt(context: RenameContext | null, index: WorkspaceIndex, uri: string, position: Position): boolean {
  if (!context || !context.unboundLabelAt(position) || !context.headingAt(position)) return false
  // A citation written inside the link text renames on its own.
  const token = index.tokenAt(uri, position)
  return !token || token.kind === 'linkref' || token.kind === 'heading'
}

/** A link label rename leaves out the same-key labels the merge reads as heading text. */
function withoutHeadingLabels(context: RenameContext | null, uri: string, position: Position, edit: WorkspaceEdit): WorkspaceEdit {
  if (!context) return edit
  const target = siteAt(context.plain, position, (site) => site.kind === 'linkref' && site.keyRange !== null && contains(site.keyRange, position))
  const edits = edit.changes?.[uri]
  if (!target || !edits || context.bound(target.key)) return edit
  const headings = context.plain.sites.filter((site) => site !== target && site.kind === 'linkref' && site.key === target.key &&
    site.keyRange !== null && context.unboundLabelAt(site.keyRange.start) === site && context.headingAt(site.keyRange.start))
  if (headings.length === 0) return edit
  const kept = edits.filter((change) => !headings.some((site) => sameRange(site.keyRange!, change.range)))
  return { ...edit, changes: { ...edit.changes, [uri]: kept } }
}

function samePosition(a: Position, b: Position): boolean {
  return a.line === b.line && a.character === b.character
}

function sameRange(a: Range, b: Range): boolean {
  return samePosition(a.start, b.start) && samePosition(a.end, b.end)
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
