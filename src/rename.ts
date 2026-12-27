import { type Position, type Range, type TextEdit, type WorkspaceEdit } from 'vscode-languageserver-types'
import { edited } from './anchor-replay.js'
import { escapesClose } from './rename-name.js'
import { contains, referenceModel, siteAt, type ReferenceModel, type ReferenceSite } from './reference-sites.js'

/** Footnote and link-reference labels the parser read, with the range of the label text. */
function labelSites(model: ReferenceModel): ReferenceSite[] {
  return model.sites.filter((site) => (site.kind === 'footnote' || site.kind === 'linkref') && site.keyRange !== null)
}

function labelAt(model: ReferenceModel, position: Position): ReferenceSite | null {
  const site = siteAt(model, position, (candidate) => (candidate.kind === 'footnote' || candidate.kind === 'linkref') && candidate.keyRange !== null)
  return site && contains(site.keyRange!, position) ? site : null
}

/** Validate the cursor sits on a renameable label; return its range + text. */
export function prepareRename(
  source: string,
  position: Position,
  model = referenceModel(source),
): { range: Range; placeholder: string } | null {
  const site = labelAt(model, position)
  if (!site) return null
  const range = site.keyRange!
  return { range, placeholder: model.text.slice(model.offsetAt(range.start), model.offsetAt(range.end)) }
}

/** Rename every occurrence of the label under the cursor (within its kind). */
export function renameEdits(
  uri: string,
  source: string,
  position: Position,
  newName: string,
  model = referenceModel(source),
): WorkspaceEdit | null {
  const target = labelAt(model, position)
  if (!target) return null
  const trimmed = newName.trim()
  // Labels cannot contain brackets or whitespace, and a link label cannot open like a footnote or citation.
  if (trimmed === '' || /[[\]\s]/.test(trimmed) || escapesClose(trimmed)) return null
  if (target.kind === 'linkref' && /^[@^]/.test(trimmed)) return null

  const edits = labelSites(model)
    .filter((site) => site.kind === target.kind && site.key === target.key)
    .map((site) => ({ range: site.keyRange!, newText: trimmed }))

  return labelRenamePreserves(model.text, () => model, target.kind, edits, trimmed) ? { changes: { [uri]: edits } } : null
}

/**
 * Whether a renamed definition keeps exactly its own references: the new label belongs to no other definition,
 * captures no heading reference or literal text, and still parses. A label without a definition resolves to nothing
 * yet, so it may take any name.
 */
export function labelRenamePreserves(
  source: string, model: () => ReferenceModel, kind: ReferenceSite['kind'], edits: TextEdit[], newName: string,
): boolean {
  // A plain word the document never writes can neither collide nor change the parse; one character can be a task mark.
  if (/^[\w-]{2,}$/.test(newName) && !source.includes(newName)) return true
  const place = (range: Range): string => `${range.start.line}:${range.start.character}`
  const renamed = new Set(edits.map((edit) => place(edit.range)))
  const before = model().sites.filter((site) => site.kind === kind)
  const isRenamed = (site: ReferenceSite): boolean => site.keyRange !== null && renamed.has(place(site.keyRange))
  if (!before.some((site) => site.declaration && isRenamed(site))) return true
  const after = referenceModel(edited(source, edits)).sites.filter((site) => site.kind === kind)
  if (after.length !== before.length) return false
  const key = after[before.findIndex(isRenamed)]!.key
  return before.every((site, at) => site.declaration === after[at]!.declaration && (isRenamed(site)
    ? after[at]!.key === key
    : after[at]!.key === site.key && site.key !== key))
}
