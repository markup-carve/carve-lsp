import { type Location, type Position, type Range, type ReferenceContext } from 'vscode-languageserver-types'
import { type Document, type InlineNode, type Position as SourcePosition } from './engine.js'
import { ownStartLine } from './tree.js'
import { smartPunctuationText } from './inline-text.js'
import { captionTargets } from './captions.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { crossrefScopeNodes } from './crossref-scope.js'
import { type CrossrefModel, type CrossrefTarget } from './crossref-model.js'
import { type IncludeOptions } from './includes.js'
import {
  citationInUsage, contains, crossrefUsageAt, inVerbatim, normalizeLabel, referenceModel, siteAt, type ReferenceModel, type ReferenceSite,
} from './reference-sites.js'
import { citationNodes, citationTokens, type CitationNode, type IndexedToken } from './workspace-index.js'
import { astColumnToCharacter } from './position.js'

/**
 * Find-references for Carve constructs (same-document scope).
 *
 * Given the cursor position on either a definition or a usage, return ALL
 * usages (and optionally the definition itself when `context.includeDeclaration`).
 *
 * Supported families, mirroring definition.ts:
 * - Heading id  (on `#` heading line or on a `</#id>` / `[text](#id)` usage)
 * - Caption id  (on a `</#id>` usage, or on a captioned host's own declaration
 *                line - matched LAST, so a construct on that line still wins)
 * - Footnote    `[^name]` references and `[^name]:` definition
 * - Link-ref    `[text][ref]` / `[ref][]` usages and `[ref]:` definition
 * - Citation    `[@key]` usages and `[@key]:` definition
 * - Wikilink    `[[Page]]` usages (same-document headings only)
 */
export function referencesAt(
  uri: string,
  source: string,
  position: Position,
  context: ReferenceContext,
  includes?: IncludeOptions,
): Location[] | null {
  return groupAt(uri, lookup(source, includes), position, context)
}

/** `referencesAt` on a model already built for the document. */
export function referencesIn(uri: string, model: ReferenceModel, position: Position, context: ReferenceContext): Location[] | null {
  return groupAt(uri, model, position, context)
}

/**
 * The references the open document answers, and whether a merge decided them: a merge that ran is the render's
 * answer for a crossref, so no other file is matched by spelling. `usage` looks the cursor up as a usage only;
 * `usage` is the id of the crossref usage under the cursor, if any.
 */
export function documentReferences(
  uri: string,
  source: string,
  position: Position,
  context: ReferenceContext,
  includes: IncludeOptions | undefined,
  usage: boolean,
  model: ReferenceModel = lookup(source, includes),
): DocumentReferences {
  const locations = usage ? usageGroup(uri, model, position, context) : groupAt(uri, model, position, context)
  // The id of a crossref usage under the cursor: the index may read it as a link reference (a collapsed reference
  // only the merge resolves) or not at all (a reference inside a heading, whose line the index gives the heading).
  const site = fragmentUsageAt(model, position)
  return {
    locations,
    merged: model.crossref?.merged ?? false,
    usage: site?.key,
    crossref: site?.node?.type === 'xref',
    mergedUris: model.crossref?.mergedUris() ?? [],
    unanchored: unanchoredDeclarationAt(model, position),
    unrendered: unrenderedUsages(model),
    declared: declaredHostAt(model, position),
  }
}

export interface DocumentReferences {
  locations: Location[] | null
  merged: boolean
  usage: string | undefined
  /** The usage under the cursor is a `</#id>` crossref. */
  crossref: boolean
  mergedUris: string[]
  /** The cursor is on a host's id that an earlier host takes for both fragment links and crossrefs. */
  unanchored: boolean
  /** Where the crossref usages the render does not write start (`line:character` of the index range). */
  unrendered: Set<string>
  /** The host whose id the cursor declares, if it is on one: its own first line and its column there. */
  declared: DeclaredHost | undefined
}

// A host whose id an earlier host took renders no anchor that any usage reaches.
function unanchoredDeclarationAt(model: ReferenceModel, position: Position): boolean {
  const site = siteAt(model, position, (candidate) =>
    candidate.kind === 'caption' && candidate.declaration && candidate.keyRange !== null && contains(candidate.keyRange, position))
  const crossref = model.crossref
  return site !== null && crossref != null && crossref.twin(site.node)?.pos !== undefined && !crossref.owns(site.key, site.node)
}

// A usage in an unreferenced footnote or a snippet body that never expands is not in the output.
function unrenderedUsages(model: ReferenceModel): Set<string> {
  const unrendered = new Set<string>()
  const crossref = model.crossref
  if (!crossref) return unrendered
  for (const site of model.sites) {
    if (site.kind !== 'heading' || site.declaration || !site.node || crossref.anchored(site.node)) continue
    const start = (site.keyRange ?? site.range).start
    unrendered.add(`${start.line}:${start.character}`)
  }
  return unrendered
}

/**
 * A host by its own first line, its block type and its rank among the hosts of that type whose own first line that is,
 * in document order: two hosts can start on one line (a quote opening with a listing, a list whose item carries its
 * own id, a quote nested in a quote). A line selection can cut a host's attribute line or its enclosing container
 * without dropping its id, so neither where its span starts nor how deep it sits would do.
 */
export interface DeclaredHost { line: number, kind: string }

// A line selection that drops a listing's caption turns its target from a caption into a block, so a caption's kind
// would not do either: the block type is the host's.
function hostKind(crossref: CrossrefModel, rootLines: readonly string[], target: CrossrefTarget): string {
  if (target.kind === 'heading') return 'heading'
  let shapes = blockShapes.get(crossref.targets)
  if (!shapes) {
    const found = new Map<object, string>()
    const ranks = new Map<string, number>()
    // Each expansion of an include ranks its own hosts: an earlier partial copy of the file must not shift them.
    const expansions = new Map<AstNode, number>()
    walkNodes(crossref.targets, (node, ancestors) => {
      const pos = node.pos as SourcePosition | undefined
      if (!pos || !node.type || found.has(pos)) return
      const lines = fileOf(node) === undefined ? rootLines : crossref.fileOf(pos)?.lines
      if (!lines) return
      let include: AstNode | undefined
      for (let at = ancestors.length - 1; at >= 0 && include === undefined; at -= 1) if (ancestors[at]!.type === 'include') include = ancestors[at]
      let expansion = include === undefined ? -1 : expansions.get(include)
      if (expansion === undefined) expansions.set(include!, expansion = expansions.size)
      const key = `${expansion}\u0000${fileOf(node)}\u0000${node.type}\u0000${ownStartLine(pos, lines)}`
      const rank = ranks.get(key) ?? 0
      ranks.set(key, rank + 1)
      found.set(pos, `${node.type}#${rank}`)
    })
    shapes = found
    blockShapes.set(crossref.targets, shapes)
  }
  return shapes.get(target.pos) ?? ''
}

const blockShapes = new WeakMap<Document, Map<object, string>>()

function declaredHostAt(model: ReferenceModel, position: Position): DeclaredHost | undefined {
  const heading = model.sites.find((site) =>
    site.kind === 'heading' && site.declaration && site.node?.pos !== undefined &&
    (ownStartLine(site.node.pos, model.lines) === position.line || (site.keyRange !== null && contains(site.keyRange, position))))
  const pos = heading?.node?.pos
  if (pos) return { line: ownStartLine(pos, model.lines), kind: 'heading' }
  const caption = captionIdDeclaredAt(model, position) ?? listingDeclaredAt(model, position.line)
  const crossref = model.crossref
  if (!caption || !crossref) return undefined
  const target = [crossref.target(caption.id, false), crossref.target(caption.id, true)]
    .find((found) => found !== null && crossref.hostPos(found.pos) === caption.host)
  return target ? { line: caption.line, kind: hostKind(crossref, model.lines, target) } : undefined
}

/**
 * The usages that `includer`'s own merged resolution sends to `host` in `target`, a file its merge reads:
 * the root's usages under their authored id range, and those in its other included files. A usage counts by where it
 * resolves, whatever id the merge gave the host (§19 I5) and whatever other file spells that id too. Null when its merge
 * does not read `target`.
 */
export function referencesFromIncluder(includer: string, source: string, includes: IncludeOptions, target: string, host: DeclaredHost,
  canonical: (uri: string) => string): Location[] | null {
  const model = referenceModel(source, includes)
  const crossref = model.crossref
  if (!crossref?.merged || !crossref.mergedUris().some((merged) => canonical(merged) === target)) return null
  const isHost = (found: CrossrefTarget): boolean => {
    const file = crossref.fileOf(found.pos)
    return file != null && canonical(file.uri) === target && ownStartLine(found.pos, file.lines) === host.line &&
      hostKind(crossref, model.lines, found) === host.kind
  }
  // A host the merge copies several times answers under each id it gave a copy; one pass collects them all.
  const declarations = new Map<string, Declaration>()
  for (const id of usedIds(model, crossref)) {
    for (const [xref, collapsed] of [[true, false], [false, false], [false, true]] as const) {
      const found = crossref.target(id, xref, collapsed)
      if (!found || !isHost(found)) continue
      declarations.set(id, declarationAt(model, found.pos, found.kind === 'heading' ? 'heading' : 'caption'))
      break
    }
  }
  return declarations.size === 0 ? [] : dedup(usagesOf(includer, model, declarations, true))
}

// Every id a usage of the merged document names: the root's sites and the crossrefs and links of its included files.
function usedIds(model: ReferenceModel, crossref: CrossrefModel): Set<string> {
  const ids = new Set<string>()
  for (const site of model.sites) if (site.kind === 'heading' && !site.declaration && site.key !== '') ids.add(site.key)
  walkNodes(crossref.targets, (node) => {
    if (fileOf(node) === undefined) return
    if (node.type === 'xref' && node.namespace === 'heading') ids.add(String(node.key))
    if (node.type !== 'link' && node.type !== 'image') return
    const href = crossref.resolvedTarget(node).href
    if (typeof href === 'string' && href.startsWith('#')) ids.add(href.slice(1))
  })
  return ids
}

function groupAt(uri: string, model: Lookup, position: Position, context: ReferenceContext): Location[] | null {
  const lines = model.lines
  const line = lines[position.line] ?? ''
  // 1. Citation: one written inside a link or a heading line renders as its own element (#776); its key may be code.
  const citationResult = resolveCitationGroup(uri, model, position, context)
  if (citationResult) return citationResult

  if (inVerbatim(model, model.offsetAt(position))) {
    // A listing's id declares inside its verbatim span; other verbatim text answers nothing.
    const listing = listingDeclaredAt(model, position.line)
    if (listing === null) return null
    // A heading that reuses the id wins it, and the listing then declares nothing.
    if (findDeclarationById(model, listing.id)?.kind !== 'caption') return null
    return collectRefs(uri, model, listing.id, { ...rootDeclaration(listing.line, 'caption'), host: listing.host }, context)
  }

  // Detect what construct the cursor sits on, then gather all locations.

  // 2. Heading id - cursor on the heading line itself or on a crossref usage
  const headingResult = resolveHeadingGroup(uri, model, position, context)
  if (headingResult) return headingResult

  // 3. Footnote
  const footnoteResult = resolveFootnoteGroup(uri, model, position, context)
  if (footnoteResult) return footnoteResult

  // 4. Link reference
  const linkrefResult = resolveLinkrefGroup(uri, model, position, context)
  if (linkrefResult) return linkrefResult

  // 5. Wikilink
  const wikilinkResult = resolveWikilinkGroup(uri, model, line, position, context)
  if (wikilinkResult) return wikilinkResult

  // 6. A captioned host's own declaration line. LAST, because it is the only
  //    family matched by line rather than by a construct under the cursor - see
  //    resolveCaptionDeclarationGroup.
  const captionResult = resolveCaptionDeclarationGroup(uri, model, position, context)
  if (captionResult) return captionResult

  return null
}

// ---------------------------------------------------------------------------
// Heading group: cursor on heading line, </#id>, or [text](#id)
// ---------------------------------------------------------------------------

function resolveHeadingGroup(
  uri: string,
  model: Lookup,
  position: Position,
  context: ReferenceContext,
): Location[] | null {
  // A usage under the cursor wins over the heading whose line holds it.
  const usage = usageGroup(uri, model, position, context)
  if (usage) return usage
  // Cursor anywhere on a heading's line, or on the id an attribute line above it writes
  const heading = model.sites.find((site) =>
    site.kind === 'heading' && site.declaration && site.node?.pos !== undefined &&
    (ownStartLine(site.node.pos, model.lines) === position.line || (site.keyRange !== null && contains(site.keyRange, position))))
  if (heading) {
    const host = model.crossref?.twin(heading.node!)?.pos
    return collectRefs(uri, model, heading.key, { ...rootDeclaration(ownStartLine(heading.node!.pos!, model.lines), 'heading'), host }, context)
  }
  return null
}

/** The reference model, whose crossref sites and targets come from the merged document when includes merged. */
type Lookup = ReferenceModel

function lookup(source: string, includes: IncludeOptions | undefined): Lookup {
  return referenceModel(source, includes)
}

// A citation inside the link text renders as its own element, so it is no part of the usage (#776).
function fragmentUsageAt(model: Lookup, position: Position): ReferenceSite | null {
  const usage = crossrefUsageAt(model, position)
  return usage && !activeCitationInUsage(model, usage, position) ? usage : null
}

/** Whether the cursor is on a rendered `:cite[...]` in the usage's text; one in a references directive renders none. */
export function activeCitationInUsage(model: ReferenceModel, usage: ReferenceSite, position: Position): boolean {
  return citationInUsage(model, usage, position) && citationNodeAt(model, model.offsetAt(position))?.role === 'use'
}

function usageGroup(uri: string, model: Lookup, position: Position, context: ReferenceContext): Location[] | null {
  const usage = fragmentUsageAt(model, position)
  if (!usage) return null
  // A usage in a shadowed snippet body or an unreferenced footnote renders nothing and reaches nothing.
  if (model.crossref && usage.node && !model.crossref.anchored(usage.node)) return []
  const declaration = findDeclarationById(model, usage.key, usage.node?.type === 'xref', usage.implicit === true)
  if (declaration === null) return []
  return collectRefs(uri, model, usage.key, declaration, context)
}

/**
 * Cursor on the DECLARATION of a captioned host. A heading declares its id on
 * its own line, and asking there works; a captioned host declares it on the
 * block-attribute line ABOVE itself, and asking there answered nothing - so the
 * feature was reachable from a usage only, which is half of what this module
 * documents.
 *
 * IT RUNS LAST, and that ordering is the rule rather than an accident. This is
 * the only family matched by LINE rather than by a construct under the cursor,
 * so it answers for every column on that line - including a column holding
 * something else. A host line can carry a reference image (`![alt][img]`), and
 * running this before the link-reference family answered the FIGURE's
 * references for a cursor sitting on `img`.
 */
function resolveCaptionDeclarationGroup(
  uri: string,
  model: Lookup,
  position: Position,
  context: ReferenceContext,
): Location[] | null {
  const declared = captionIdDeclaredAt(model, position)
  if (declared === null) return null
  // A heading that reuses the id owns its references; this line declares nothing.
  if (findDeclarationById(model, declared.id)?.kind !== 'caption') return null
  return collectRefs(uri, model, declared.id, { ...rootDeclaration(declared.line, 'caption'), host: declared.host }, context)
}

/**
 * The caption id a source line DECLARES: the host's own first line, or the line
 * the authored id is written on (an attribute line above, or since 0.2.3 the
 * host's own opener), which the reference model recorded as its key range.
 */
function captionIdDeclaredAt(model: ReferenceModel, position: Position): { id: string, line: number, host: object } | null {
  const crossref = model.crossref
  if (!crossref) return null
  // An id under the cursor wins over a host that merely shares its line (a panel opening with a table).
  const written = siteAt(model, position, (site) => site.kind === 'caption' && site.declaration && site.keyRange !== null && contains(site.keyRange, position))
  // On another block's id (a list item's marker attributes, say) the line declares nothing.
  if (written) {
    const pos = written.node?.pos
    const host = crossref.twin(written.node)?.pos as SourcePosition | undefined
    return pos !== undefined && host !== undefined && crossref.owns(written.key, written.node)
      ? { id: written.key, line: ownStartLine(pos, model.lines), host: crossref.hostPos(host) }
      : null
  }
  const lineIndex = position.line
  let found: { id: string, line: number, host: object } | null = null
  // Keyed by host, so another block reusing the id declares nothing for this one.
  const declaredOn = new Map<object, number>()
  for (const site of model.sites) {
    const pos = site.kind === 'caption' && site.declaration && site.keyRange ? crossref.twin(site.node)?.pos : undefined
    if (pos) declaredOn.set(pos, site.keyRange!.start.line)
  }
  for (const target of captionTargets(crossref.targets)) {
    // A host an include contributed declares nothing here; one that lost its id to an earlier host declares nothing.
    const pos = target.pos && crossref.hostPos(target.pos)
    if (!pos || (pos as { file?: string }).file !== undefined) continue
    const hostLine = ownStartLine(pos, model.lines)
    const declares = lineIndex === hostLine || lineIndex === declaredOn.get(pos)
    if (!declares || position.character < spanColumn(model, pos, lineIndex) || !crossref.ownsPos(target.id, pos)) continue
    // Targets come in document order: a later host on the line is nested in an earlier one, and the inner one wins.
    found = { id: target.id, line: hostLine, host: pos }
  }
  return found
}

// The id of the listing whose opener, or authored id line, is this line, when that listing is the id's crossref target.
function listingDeclaredAt(model: ReferenceModel, lineIndex: number): { id: string, line: number, host: object | undefined } | null {
  const site = model.sites.find((candidate) =>
    candidate.kind === 'caption' && candidate.declaration && candidate.node?.type === 'code_block' && candidate.node.pos !== undefined &&
    (ownStartLine(candidate.node.pos, model.lines) === lineIndex || candidate.keyRange?.start.line === lineIndex))
  const pos = site?.node?.pos
  if (!site || !pos || !model.crossref) return null
  const twin = model.crossref.twin(site.node)?.pos as SourcePosition | undefined
  const host = twin && model.crossref.hostPos(twin)
  return model.crossref.owns(site.key, site.node) ? { id: site.key, line: ownStartLine(pos, model.lines), host } : null
}

// Where the host's span starts on this line: an enclosing container's marker and attributes sit before it.
function spanColumn(model: ReferenceModel, pos: { startLine?: number; startColumn?: number }, lineIndex: number): number {
  if (pos.startLine !== lineIndex + 1 || pos.startColumn === undefined) return 0
  return astColumnToCharacter(model.lines[lineIndex] ?? '', pos.startColumn)
}

/**
 * `at` names the target across files: a target an include contributes has no line in this document (-1) and keeps
 * its merged-tree position in `pos`.
 */
type Declaration = { line: number; at: string; kind: 'heading' | 'caption'; pos?: SourcePosition; host?: object }

function rootDeclaration(line: number, kind: Declaration['kind']): Declaration {
  return { line, at: `\u0000${line}`, kind }
}

function declarationAt(model: Lookup, pos: SourcePosition, kind: Declaration['kind']): Declaration {
  const file = (pos as { file?: string }).file
  if (file === undefined) return { ...rootDeclaration(ownStartLine(pos, model.lines), kind), host: pos }
  return { line: -1, at: `${file}\u0000${pos.startLine}`, kind, pos, host: pos }
}

/**
 * Where a crossref id is declared, and WHAT declares it: a heading's own line,
 * or a captioned host's first line. Headings alone were searched here, so
 * asking for the usages of a figure id found the group and then returned
 * nothing.
 *
 * The kind is not decoration. A COLLAPSED reference `[text][]` falls back to
 * the implicit HEADING target (PART 9R R1) and to nothing else - `[foo][]`
 * beside a figure `{#foo}` renders as literal text - so the usage scan that
 * looks for it must run for one kind and not the other.
 */
function findDeclarationById(
  model: Lookup,
  targetId: string,
  xref = false,
  collapsed = false,
): Declaration | null {
  const crossref = model.crossref
  // A crossref takes the first numbered host, a fragment link the first rendered host, a collapsed reference the heading.
  const target = crossref?.target(targetId, xref, collapsed)
  return crossref && target ? declarationAt(model, target.pos, target.kind === 'heading' ? 'heading' : 'caption') : null
}

/**
 * Every usage of an id, for a declaration that may be a heading or a captioned
 * host.
 *
 * The families differ in exactly one usage form. A COLLAPSED reference
 * `[text][]` falls back to the implicit HEADING target (PART 9R R1) and to
 * nothing else, so `[foo][]` beside a figure `{#foo}` renders as literal text
 * rather than reaching the figure. Reporting it as a usage of the figure would
 * be a reference the author cannot follow and did not write.
 */
function collectRefs(
  uri: string,
  model: Lookup,
  id: string,
  declaration: Declaration,
  context: ReferenceContext,
  keyed = false,
): Location[] {
  const locs: Location[] = []
  const defLine = declaration.line

  // Optionally include the definition (the declaring line itself)
  if (context.includeDeclaration && defLine >= 0) {
    locs.push(lineLocation(uri, defLine, 0, model.lines[defLine]?.length ?? 0))
  }
  // A target an include contributed is declared in that file.
  if (context.includeDeclaration && defLine < 0 && declaration.pos) {
    const declared = model.crossref?.locate(uri, declaration.pos, model.text)
    if (declared) locs.push(declared)
  }

  for (const usage of usagesOf(uri, model, new Map([[id, declaration]]), keyed)) locs.push(usage)
  return dedup(locs)
}

/**
 * The usages of each id that reach its declaration, in one pass over the document and, merged, its included files: a
 * host an include copies several times is one declaration under several ids (`A`, `A-2`).
 */
function usagesOf(uri: string, model: Lookup, declarations: ReadonlyMap<string, Declaration>, keyed: boolean): Location[] {
  const locs: Location[] = []
  // A crossref and a fragment link spelling the same id can reach different hosts: keep the usages that reach this one.
  const reaches = new Map<string, boolean>()
  const reachesHere = (id: string, declaration: Declaration, xref: boolean, collapsed: boolean): boolean => {
    const key = `${id}\u0000${xref}/${collapsed}`
    let answer = reaches.get(key)
    if (answer === undefined) {
      const found = findDeclarationById(model, id, xref, collapsed)
      // Two hosts can start on one line (a quote opening with a listing): the host decides when both name one.
      answer = found?.at === declaration.at && (declaration.host === undefined || found.host === declaration.host)
      reaches.set(key, answer)
    }
    return answer
  }
  for (const site of model.sites) {
    const declaration = site.kind === 'heading' && !site.declaration ? declarations.get(site.key) : undefined
    if (!declaration) continue
    // A shadowed snippet body or an unreferenced footnote renders nothing, so it holds no usage.
    if (model.crossref && site.node && !model.crossref.anchored(site.node)) continue
    if (!reachesHere(site.key, declaration, site.node?.type === 'xref', site.implicit === true)) continue
    // A collapsed [text][] reaches headings only - see the note on collectRefs. Its key is the heading the render
    // linked by its text.
    if (site.implicit && declaration.kind !== 'heading') continue
    locs.push({ uri, range: keyed ? site.keyRange ?? site.range : site.range })
  }
  if (model.crossref?.merged) for (const usage of includedUsages(model.crossref, declarations, reachesHere)) locs.push(usage)
  return locs
}

/** The usages inside included files: the merged tree holds them with their file, and only what reaches the target counts. */
function includedUsages(crossref: CrossrefModel, declarations: ReadonlyMap<string, Declaration>,
  reachesHere: (id: string, declaration: Declaration, xref: boolean, collapsed: boolean) => boolean): Location[] {
  const locs: Location[] = []
  const labels = labelsByFile(crossref.targets)
  walkNodes(crossref.targets, (node, ancestors) => {
    const pos = node.pos as SourcePosition | undefined
    // A shadowed snippet body or an unreferenced footnote renders nothing, so it holds no usage.
    if (pos === undefined || fileOf(node) === undefined || !crossref.rendered(node)) return
    // A snippet body is resolved where it expands, and an expanded copy has no position: its authored id decides, as in the root.
    const authored = ancestors.some((ancestor) => ancestor.type === 'snippet_definition')
    const id = usedId(crossref, node, authored)
    const declaration = id === undefined ? undefined : declarations.get(id)
    // An implicit reference reaches a heading only (PART 9R R1).
    if (id === undefined || !declaration || (node.namespace === 'link' && declaration.kind !== 'heading')) return
    const implicit = node.namespace === 'link' && node.refForm !== 'shortcut'
    if (!reachesHere(id, declaration, node.type === 'xref', implicit)) return
    // As in the root, only an unbound collapsed or full reference reaches a heading.
    if (node.namespace === 'link' && (!implicit || bound(labels, node, ancestors))) return
    const at = crossref.span(pos)
    if (at) locs.push(at)
  })
  return locs
}

/** The id a crossref links to as the render resolves it, or a link's resolved `#` href names. */
function usedId(crossref: CrossrefModel, node: AstNode, authored: boolean): string | undefined {
  if (node.type !== 'xref' && node.type !== 'link' && node.type !== 'image') return undefined
  if (node.type === 'xref' && node.namespace !== 'heading') return undefined
  const href = authored && node.type === 'xref' ? `#${String(node.key)}` : crossref.resolvedTarget(node).href
  return typeof href === 'string' && href.startsWith('#') ? href.slice(1) : undefined
}

function fileOf(node: AstNode): string | undefined {
  return (node.pos as { file?: string } | undefined)?.file
}

// The `[label]:` definitions of each file of the merged document.
function labelsByFile(doc: Document): Map<string | undefined, Set<string>> {
  const labels = new Map<string | undefined, Set<string>>()
  walkNodes(doc, (node) => {
    if (node.type !== 'link_reference_definition' || typeof node.key !== 'string') return
    const file = fileOf(node)
    if (!labels.has(file)) labels.set(file, new Set())
    labels.get(file)!.add(normalizeLabel(node.key))
  })
  return labels
}

// A reference binds to a definition in its own file or a file that includes it, never a sibling's.
function bound(labels: Map<string | undefined, Set<string>>, node: AstNode, ancestors: readonly AstNode[]): boolean {
  const key = normalizeLabel(node.key as string)
  if (labels.get(undefined)?.has(key) || labels.get(fileOf(node))?.has(key)) return true
  return ancestors.some((ancestor) => labels.get(fileOf(ancestor))?.has(key) ?? false)
}

// ---------------------------------------------------------------------------
// Footnote group
// ---------------------------------------------------------------------------

function resolveFootnoteGroup(
  uri: string,
  model: ReferenceModel,
  position: Position,
  context: ReferenceContext,
): Location[] | null {
  const target = siteAt(model, position, (site) => site.kind === 'footnote')
  if (!target) return null
  return model.sites
    .filter((site) => site.kind === 'footnote' && site.key === target.key && (context.includeDeclaration || !site.declaration))
    .map((site) => ({ uri, range: site.range }))
}

// ---------------------------------------------------------------------------
// Citation group
// ---------------------------------------------------------------------------

function resolveCitationGroup(
  uri: string,
  model: ReferenceModel,
  position: Position,
  context: ReferenceContext,
): Location[] | null {
  // Every citation form, as the workspace index reads it: the definition, the `:cite[...]` extension, `[@key]`.
  const key = citationKeyAt(model, position)
  if (key === undefined) return null
  // Inside a `:cite[...]`, between the keys of a group, no key is under the cursor.
  if (key === null) return []
  return dedup(documentCitations(model).filter((token) => token.key === key && (context.includeDeclaration || !token.declaration))
    .map((token) => ({ uri, range: token.range })))
}

const citationsByModel = new WeakMap<ReferenceModel, IndexedToken[]>()

// Ranges only: the uri is the caller's.
function documentCitations(model: ReferenceModel): IndexedToken[] {
  let tokens = citationsByModel.get(model)
  if (!tokens) {
    tokens = citationTokens('', model).filter((token) => token.kind === 'citation')
      .sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character)
    citationsByModel.set(model, tokens)
  }
  return tokens
}

/** The citation key under the cursor: undefined off any citation, null inside a `:cite[...]` but between its keys. */
export function citationKeyAt(model: ReferenceModel, position: Position): string | null | undefined {
  const line = model.lines[position.line] ?? ''
  const offset = model.offsetAt(position)
  // A footnote reference navigates on its own, even one whose label holds an `@` or sits in a citation's text.
  // Half-open: the character after a footnote belongs to what follows it.
  if (siteAt(model, position, (site) => site.kind === 'footnote' && !endsAt(site.range, position))) return undefined
  // The parsed citation holding the cursor; the legacy bracketed form has no node of its own and is read by line.
  const node = citationNodeAt(model, offset)
  const legacy = inLegacyGroup(line, position.character)
  if (!node && !legacy) return undefined
  const tokens = documentCitations(model)
  // A legacy key, or the `@`, `-@` or `+@` before it, answers its group, inside a references term's text too.
  if (legacy) {
    const key = smallest(model, tokens.filter((token) => token.citeStart === undefined && contains(token.range, position)))?.key ??
      tokens.find((token) => token.citeStart === undefined && token.range.start.line === position.line &&
        ['@', '-@', '+@'].includes(line.slice(position.character, token.range.start.character)))?.key
    if (key !== undefined || !node) return key
  }
  if (!node) return undefined
  // A usage written inside the citation's text navigates on its own; a heading the citation makes up does not.
  if (siteAt(model, position, (site) => !site.declaration && within(model, site.range, node) && !endsAt(site.range, position))) return undefined
  // A comment or other silent text shows no key.
  if (node.quiet.some((quiet) => offset >= quiet.start && offset < quiet.end)) return undefined
  // One citation can sit in another's text: inside a citation node, only the keys it owns answer, not a nested one's.
  const owned = (token: IndexedToken): boolean => token.citeStart === node.start
  const under = smallest(model, tokens.filter((token) => contains(token.range, position) && owned(token)))
  if (under) return under.key
  // A references term answers only on its key text.
  if (node.role !== 'use') return undefined
  const inside = tokens.filter((token) => !token.declaration && within(model, token.range, node) && owned(token))
  return inside.length === 1 ? inside[0]!.key : null
}

function smallest(model: ReferenceModel, tokens: IndexedToken[]): IndexedToken | undefined {
  const size = (token: IndexedToken): number => model.offsetAt(token.range.end) - model.offsetAt(token.range.start)
  return tokens.reduce<IndexedToken | undefined>((best, token) => !best || size(token) < size(best) ? token : best, undefined)
}

// The innermost parsed citation holding the offset.
function citationNodeAt(model: ReferenceModel, offset: number): CitationNode | null {
  let best: CitationNode | null = null
  for (const node of citationNodes(model)) {
    if (node.start > offset) break
    if (offset < node.end && (!best || node.end - node.start < best.end - best.start)) best = node
  }
  return best
}

function endsAt(range: Range, position: Position): boolean {
  return range.end.line === position.line && range.end.character === position.character
}

function within(model: ReferenceModel, range: Range, span: { start: number, end: number }): boolean {
  return model.offsetAt(range.start) >= span.start && model.offsetAt(range.end) <= span.end
}

// The first run stops at the first `@`, so an unclosed group of many `@` does not backtrack.
const LEGACY_GROUP = /\[[^[\]@]*@[^[\]]*\]/g

// Whether the character sits in a bracketed `[...@...]` group: only there does the document's citation scan pay off.
function inLegacyGroup(line: string, character: number): boolean {
  for (const group of line.matchAll(LEGACY_GROUP)) {
    if (group.index > character) return false
    if (character < group.index + group[0].length) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Link-reference group
// ---------------------------------------------------------------------------

function resolveLinkrefGroup(
  uri: string,
  model: ReferenceModel,
  position: Position,
  context: ReferenceContext,
): Location[] | null {
  const target = siteAt(model, position, (site) => site.kind === 'linkref' && site.keyRange !== null)
  if (!target) return null
  return model.sites
    .filter((site) => site.kind === 'linkref' && site.key === target.key && site.keyRange && (context.includeDeclaration || !site.declaration))
    .map((site) => ({ uri, range: site.keyRange! }))
}

// ---------------------------------------------------------------------------
// Wikilink group
// ---------------------------------------------------------------------------

function resolveWikilinkGroup(
  uri: string,
  model: ReferenceModel,
  line: string,
  position: Position,
  context: ReferenceContext,
): Location[] | null {
  const wikilinkRe = /\[\[([^\]|#]+?)(?:[|#][^\]]*)?]]/g
  for (const m of line.matchAll(wikilinkRe)) {
    const start = m.index!
    const end = start + m[0].length
    if (position.character < start || position.character >= end) continue
    const page = m[1]!.trim()
    return collectWikilinkRefs(uri, model, page, context)
  }
  return null
}

function collectWikilinkRefs(
  uri: string,
  model: ReferenceModel,
  page: string,
  context: ReferenceContext,
): Location[] {
  const locs: Location[] = []
  const lines = model.lines

  // Optionally include the heading that this wikilink resolves to
  if (context.includeDeclaration) {
    const defLine = findHeadingLineByText(model, page)
    if (defLine !== null) {
      locs.push(lineLocation(uri, defLine, 0, lines[defLine]?.length ?? 0))
    }
  }

  // Collect all [[Page]] usages naming the same page, compared exactly
  const wikilinkRe = /\[\[([^\]|#]+?)(?:[|#][^\]]*)?]]/g
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i]!.matchAll(wikilinkRe)) {
      if (m[1]!.trim() === page && !inVerbatim(model, model.offsetAt({ line: i, character: m.index! }))) {
        locs.push(lineLocation(uri, i, m.index!, m.index! + m[0].length))
      }
    }
  }

  return locs
}

function findHeadingLineByText(model: ReferenceModel, targetText: string): number | null {
  if (!model.doc) return null
  // A wikilink names a heading of this document only.
  const heading = crossrefScopeNodes(model.doc).find((node) =>
    node.type === 'heading' && headingPlainText((node.children ?? []) as InlineNode[]) === targetText)
  if (!heading?.pos) return null
  return ownStartLine(heading.pos, model.lines)
}

function headingPlainText(nodes: InlineNode[]): string {
  let out = ''
  for (const node of nodes) {
    if (node.type === 'text') out += node.value
    else if ('children' in node && Array.isArray(node.children)) {
      out += headingPlainText(node.children as InlineNode[])
    } else if (node.type === 'code') out += node.value
    // An inline literal (§27) renders as visible prose, so it must contribute
    // to the heading text used for cross-reference and rename matching.
    else if (node.type === 'literal_inline') out += node.value
    else out += smartPunctuationText(node)
  }
  return out.trim()
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function lineLocation(uri: string, line: number, startChar: number, endChar: number): Location {
  return {
    uri,
    range: {
      start: { line, character: startChar },
      end: { line, character: endChar },
    },
  }
}

function dedup(locs: Location[]): Location[] {
  const seen = new Set<string>()
  return locs.filter((loc) => {
    const key = `${loc.uri}:${loc.range.start.line}:${loc.range.start.character}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
