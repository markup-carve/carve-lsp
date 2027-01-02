import { continuation, isValidName } from './rename-name.js'
import { holdsInclude } from './crossref-model.js'
import { hostShape } from './host-shape.js'
import { AnchorEdits } from './anchor-edits.js'
import type { MergedAnchors } from './merged-anchors.js'
import { AnchorIdentity } from './anchor-identity.js'
import { ownStartLine } from './tree.js'
import { citationRenamePreservesKeys } from './citation-rename.js'
import {
  DiagnosticSeverity, SymbolKind, type Diagnostic, type Location, type Position,
  type Range, type SymbolInformation, type TextEdit, type WorkspaceEdit,
} from 'vscode-languageserver-types'
import { inVerbatim, plainModel, type referenceModel, type ReferenceModel } from './reference-sites.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { astOffsetToIndex } from './position.js'
import { citationMetadata } from './citation-metadata.js'
import { legacyCitationGroups } from './legacy-citation-groups.js'
import { type InlineNode } from './engine.js'

export type IndexedKind = 'heading' | 'caption' | 'footnote' | 'linkref' | 'citation' | 'snippet'

export interface IndexedToken {
  fragmentRange?: Range
  kind: IndexedKind
  key: string
  uri: string
  range: Range
  declaration: boolean
  /** A parser-derived heading id which has no authored identifier to replace. */
  generated?: boolean
  /** Text before a generated heading's `#`, i.e. its container prefix. */
  prefix?: string
  label?: string
  /** The start offset of the citation node (`:cite[...]` or references term) whose key this is. */
  citeStart?: number
  /** Inline markup wraps or crosses this citation key: only the parsed document tells what the cursor sits on. */
  marked?: boolean
  /** Source decorations inside this key cannot be preserved by one replacement edit. */
  unsafeRename?: boolean
  /** Full authored span of a usage only an including render may emit. */
  hiddenUsage?: Range
  usageRange?: Range
  /** A declaration its own document's render drops: only a merged document can tell whether it renders. */
  localDrop?: boolean
  /** A caption declaration a `</#id>` reaches in its own document: a numbered host, not a bare block id (#755). */
  xref?: boolean
  localXref?: boolean
  /** A block id a fragment link reaches in its own document: the first element the render gives the id. */
  fragment?: boolean
  /** An implicit heading usage participates in navigation but has no editable id. */
  opaque?: boolean
  decoded?: boolean
  hiddenDeclaration?: boolean
  /** A `</#id>` usage, which reaches only what `crossrefReaches` accepts. */
  crossref?: boolean
  /** A caption declaration that spells a number its own document may not give it, which an including document can. */
  numberable?: boolean
  hostLine?: number
  hostShape?: string
  labelStart?: Position
  bracketStart?: Position
  standaloneLabel?: boolean
  nestedSpan?: Range
  usageEnd?: Position
  usageStart?: Position
  locallyHidden?: boolean
}

/** Where a references query starts: a declaration or a usage, and whether that usage is a crossref. */
export type ReferenceOrigin = IndexedToken | (Pick<IndexedToken, 'kind' | 'declaration' | 'xref' | 'crossref' | 'numberable' | 'fragment'> & { range?: never })

/**
 * Whether a `</#id>` reaches a declaration: a heading or a numbered host, never a bare block id (carve-js
 * `numberedXrefAnchors`). A caption that spells a number counts: a document including its file may number it.
 */
export function crossrefReaches(declaration: ReferenceOrigin): boolean {
  return crossrefTarget(declaration) || declaration.numberable === true
}

/** A declaration a `</#id>` reaches in its own document's render: a heading or the numbered host. */
export function crossrefTarget(declaration: ReferenceOrigin): boolean {
  return declaration.kind === 'heading' || declaration.xref === true
}

interface IndexedDocument {
  version: number | string
  source: string
  /** The index's own update order: of two disk reads of one file under different aliases, the later is fresher. */
  read: number
  /** Scanned on first read, so a typing burst parses once per query, not once per keystroke. */
  tokens?: IndexedToken[]
}

export interface WorkspaceDocument {
  uri: string
  source: string
  tokens: IndexedToken[]
}

/**
 * Versioned semantic inventory shared by workspace-facing LSP features.
 *
 * It deliberately stores authored tokens rather than parser nodes. Nodes are
 * excellent for meaning, but rename/reference edits need the exact source
 * range of the identifier and included files need a stable URI even when the
 * current edit is temporarily malformed.
 */
export class WorkspaceIndex {
  readonly #documents = new Map<string, IndexedDocument>()
  readonly #listeners = new Set<() => void>()
  readonly #scan: (uri: string, source: string) => IndexedToken[]
  readonly #braces = new Set<string>()
  #generation = 0
  #reads = 0
  /** The declarations of the current generation by kind, file and key, so a lookup reads no other token. */
  #declared?: Map<string, IndexedToken[]>

  constructor(scan: (uri: string, source: string) => IndexedToken[] = scanTokens) {
    this.#scan = scan
  }

  get mayInclude(): boolean { return this.#braces.size > 0 }

  /** Bumped on every change: a diagnostic in one file can depend on any other. */
  get generation(): number {
    return this.#generation
  }

  /** Calls `listener` once, on the next change; the returned function cancels it. */
  onceChanged(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  update(uri: string, source: string, version: number | string): void {
    // Editors drop the byte order mark of a file they open, so positions in a saved file must not count it.
    if (isDisk(version)) source = source.replace(/^\uFEFF/, '')
    const current = this.#documents.get(uri)
    // An unchanged reread still counts as the latest read of the file, without rescanning it.
    if (current?.version === version && current.source === source) {
      current.read = ++this.#reads
      return
    }
    if (source.includes('{{')) this.#braces.add(uri)
    else this.#braces.delete(uri)
    this.#documents.set(uri, { version, source, read: ++this.#reads })
    this.#changed()
  }

  remove(uri: string): void {
    this.#braces.delete(uri)
    if (this.#documents.delete(uri)) this.#changed()
  }

  clear(): void {
    this.#braces.clear()
    this.#documents.clear()
    this.#changed()
  }

  /** Counts as a change where something outside the indexed text, such as a setting, can change a report. */
  touch(): void {
    this.#changed()
  }

  #changed(): void {
    this.#generation += 1
    this.#declared = undefined
    const listeners = [...this.#listeners]
    this.#listeners.clear()
    for (const listener of listeners) listener()
  }

  tokens(uri?: string, includeOpaque = false): IndexedToken[] {
    return this.#tokens(uri).filter((token) => includeOpaque || !token.opaque)
  }
  usageTokens(uri?: string): IndexedToken[] {
    return this.#tokens(uri).filter((token) => token.usageRange)
  }
  #tokens(uri?: string): IndexedToken[] {
    if (uri !== undefined) {
      const document = this.#documents.get(uri)
      return document ? [...this.#scanned(uri, document)] : []
    }
    return [...this.#documents].flatMap(([key, document]) => this.#scanned(key, document))
  }

  source(uri: string): string | undefined {
    return this.#documents.get(uri)?.source
  }

  /** Indexed URIs, without scanning any document. */
  uris(): string[] {
    return [...this.#documents.keys()]
  }
  diskVersion(uri: string): number | string | undefined {
    return this.#documents.get(uri)?.version
  }

  /** `read` orders updates; `disk` marks a snapshot read from disk rather than an editor buffer. */
  sources(): Array<{ uri: string; source: string; read: number; disk: boolean }> {
    return [...this.#documents].map(([uri, document]) => ({
      uri, source: document.source, read: document.read, disk: isDisk(document.version),
    }))
  }

  documents(): WorkspaceDocument[] {
    return [...this.#documents].map(([uri, document]) => ({
      uri,
      source: document.source,
      tokens: this.#scanned(uri, document).filter((token) => !token.opaque),
    }))
  }

  #scanned(uri: string, document: IndexedDocument): IndexedToken[] {
    document.tokens ??= this.#scan(uri, document.source)
    return document.tokens
  }

  tokenAt(uri: string, position: Position): IndexedToken | null {
    const candidates = this.tokens(uri).filter((token) => contains(token.range, position))
    candidates.sort((a, b) => rangeSize(a.range) - rangeSize(b.range))
    return candidates[0] ?? null
  }

  /** The token rename acts on: none on an implicit heading reference, whatever surrounds it. */
  renameTarget(uri: string, position: Position, parsed?: ReferenceModel): IndexedToken | null {
    const document = this.#documents.get(uri)
    // Prepare already parsed this buffer. Only materialize candidates at the cursor on a cold index.
    const tokens = parsed && document && !document.tokens && this.#scan === scanTokens &&
      parsed.text === document.source.replace(/\r\n?/g, '\n')
      ? scanTokens(uri, document.source, parsed, position) : this.#tokens(uri)
    // An opaque reference ends before its end position, which belongs to the text after it.
    const candidates = tokens.filter((token) => contains(token.range, position) &&
      !(token.opaque && token.range.end.line === position.line && token.range.end.character === position.character))
    // On equal ranges the reference wins over the heading line it sits on.
    candidates.sort((a, b) => rangeSize(a.range) - rangeSize(b.range) || Number(b.opaque === true) - Number(a.opaque === true))
    const target = candidates[0]
    return target && !target.opaque ? target : null
  }

  canRename(uri: string, position: Position, active?: (token: IndexedToken) => boolean): boolean {
    const target = this.renameTarget(uri, position)
    return !!target && !this.tokens().some((token) =>
      token.unsafeRename && sameIdentity(token, target.kind, target.key, uri) && (!active || active(token)))
  }

  /** `from` scopes the file-local namespaces (footnotes, link references) to one document. */
  definitions(kind: IndexedKind, key: string, from?: string): IndexedToken[] {
    return [...this.#declarations(kind, key, from)]
  }

  #declarations(kind: IndexedKind, key: string, from?: string): readonly IndexedToken[] {
    if (!this.#declared) {
      const declared = this.#declared = new Map<string, IndexedToken[]>()
      const add = (name: string, token: IndexedToken): void => {
        const group = declared.get(name)
        if (group) group.push(token)
        else declared.set(name, [token])
      }
      for (const token of this.tokens()) {
        if (!token.declaration) continue
        add(declarationName(token.kind, token.key), token)
        if (fileLocal(token.kind)) add(declarationName(token.kind, token.key, token.uri), token)
        if (anchorKind(token.kind)) add(formName(token.key), token)
      }
    }
    return this.#declared.get(declarationName(kind, key, fileLocal(kind) ? from : undefined)) ?? []
  }

  /** Whether a crossref reaches a declaration of another file by its Unicode form. */
  #crossrefFallback(uri: string, key: string): boolean {
    return new AnchorIdentity(this.#declared?.get(formName(key)) ?? [], key).fallback(uri, key) !== undefined
  }

  /**
   * A declaration its own document's render drops is left out: only a merged document can tell whether it renders.
   * Asked from a crossref, only declarations it reaches count, and nothing when there is none; asked from a
   * declaration, crossref usages count when it is one they reach; otherwise when any declaration is.
   */
  references(kind: IndexedKind, key: string, includeDeclaration = false, from?: string, origin?: ReferenceOrigin, merged?: MergedAnchors): Location[] {
    // A shadowed or dropped declaration can still be the target of a partial include.
    // Without that parent's merge the only available evidence is the authored spelling.
    const needsParent = origin?.declaration && !origin.xref && !origin.fragment && !(from && merged?.included(from))
    const tokens = this.tokens(undefined, anchorKind(kind) && !needsParent)
    const matches = (anchorKind(kind) && origin && !needsParent && from !== undefined
      ? new AnchorIdentity(tokens, key, merged).matches(tokens, from, key, origin)
      : tokens.filter(token => sameIdentity(token, kind, key, from))).filter(token => (!token.localDrop && !token.hiddenDeclaration && !token.hiddenUsage) || merged?.reached(token))
    const reached = matches.some((token) => token.declaration && crossrefReaches(token))
    if (origin?.crossref && !reached) return []
    const crossrefsCount = origin?.declaration ? crossrefReaches(origin) : reached
    return matches
      .filter((token) => (includeDeclaration || !token.declaration) && (!token.crossref || crossrefsCount) &&
        !(origin?.crossref && token.declaration && !crossrefReaches(token)))
      .map(({ uri, range }) => ({ uri, range }))
  }

  symbols(query = ''): SymbolInformation[] {
    const wanted = query.toLocaleLowerCase()
    return this.tokens()
      .filter((token) => token.declaration && token.key.toLocaleLowerCase().includes(wanted))
      .map((token) => ({
        name: token.label ?? token.key,
        kind: symbolKind(token.kind),
        location: { uri: token.uri, range: token.range },
        containerName: token.kind,
      }))
  }

  /** The files with a link label no definition of their own binds: only an include can still resolve it to a heading. */
  unboundLabelFiles(): Set<string> {
    return new Set(this.tokens().filter((token) => token.kind === 'linkref' && token.usageStart &&
      !this.#declarations('linkref', token.key, token.uri).length).map((token) => token.uri))
  }

  /** `merged` knows the labels an include resolves to a heading; without it they are reported. */
  diagnostics(uri: string, merged?: MergedAnchors): Diagnostic[] {
    const diagnostics: Diagnostic[] = []
    const tokens = this.tokens(uri)
    for (const token of tokens) {
      // The engine reports snippet findings over the expanded tree (C2-N-090, C2-N-093).
      if (token.kind === 'snippet') continue
      if (!token.declaration && this.#declarations(token.kind, token.key, uri).length === 0 &&
        !(token.crossref && this.#crossrefFallback(uri, token.key)) && !merged?.implicitUsage(token)) {
        diagnostics.push({
          range: token.range,
          severity: DiagnosticSeverity.Warning,
          source: 'carve-workspace',
          code: `workspace-unresolved-${token.kind}`,
          message: `No ${token.kind} declaration named ${JSON.stringify(token.key)} exists in the workspace.`,
        })
      }
      // A generated id is disambiguated by the parser and never reported as a collision.
      if (token.declaration && !token.generated) {
        const declarations = this.#declarations(token.kind, token.key, uri).filter((declaration) => !declaration.generated)
        const first = declarations[0]
        if (declarations.length > 1 && first && (first.uri !== token.uri || first.range.start.line !== token.range.start.line)) {
          diagnostics.push({
            range: token.range,
            severity: DiagnosticSeverity.Error,
            source: 'carve-workspace',
            code: `workspace-duplicate-${token.kind}`,
            message: `Duplicate workspace ${token.kind} declaration ${JSON.stringify(token.key)}.`,
            relatedInformation: [{ location: { uri: first.uri, range: first.range }, message: 'First declaration' }],
          })
        }
      }
    }
    return diagnostics
  }

  rename(uri: string, position: Position, newName: string, editable: (token: IndexedToken) => boolean = () => true, merged?: MergedAnchors): WorkspaceEdit | null {
    const target = this.renameTarget(uri, position)
    if (target?.kind === 'snippet' && newName.startsWith('$')) newName = newName.slice(1)
    if (!target || !editable(target)) return null
    const tokens = this.tokens()
    const matches = anchorKind(target.kind)
      ? new AnchorIdentity(tokens, target.key, merged).matches(this.#tokens().filter(token => !token.opaque || token.decoded), uri, target.key, target)
      : tokens.filter(token => sameIdentity(token, target.kind, target.key, uri) && editable(token))
    if (!matches.length || matches.some(token => merged?.unsafe(token))) return null
    // A fragment written with escapes has no range that an edit can replace.
    if (matches.some((token) => token.unsafeRename || token.decoded)) return null
    const legacyCitation = target.kind === 'citation' && matches.some((token) =>
      isLegacyCitation(this.#documents.get(token.uri)?.source, token.range))
    if (!isValidName(target.kind, newName, legacyCitation)) return null
    const edits = new Map<string, TextEdit[]>()
    for (const token of matches) {
      const entries = edits.get(token.uri) ?? []
      entries.push(token.generated && token.declaration
        ? {
            range: { start: { line: token.range.start.line, character: (token.prefix ?? '').length }, end: { line: token.range.start.line, character: (token.prefix ?? '').length } },
            newText: `{#${newName}}${lineBreak(this.source(token.uri) ?? '')}${continuation(token.prefix ?? '')}`,
          }
        : { range: token.range, newText: newName })
      edits.set(token.uri, entries)
    }
    if (target.kind === 'citation' && (!citationRenamePreservesKeys(this.#documents, edits, target.key, newName) || merged && !merged.preserves(edits))) return null
    if (anchorKind(target.kind) && merged && (!new AnchorEdits(this, merged).preserves(edits, matches, newName) || !merged.preserves(edits))) return null
    return { changes: Object.fromEntries(edits) }
  }
}

/** The document's tokens, by default without the opaque ones: usages whose id is not written out. */
export function scanDocument(uri: string, source: string, includeOpaque = false, model?: ReferenceModel): IndexedToken[] {
  return scanTokens(uri, source, model).filter((token) => includeOpaque || !token.opaque)
}

function scanTokens(uri: string, source: string, model = plainModel(source), position?: Position): IndexedToken[] {
  const tokens: IndexedToken[] = []
  for (const site of model.sites) {
    const opaque = site.implicit || (site.kind === 'heading' && !site.declaration && !site.keyRange)
    const range = opaque ? site.range : site.keyRange ?? (site.generated ? site.range : null)
    if (!range || (position && !contains(range, position))) continue
    const token: IndexedToken = { kind: site.kind, key: site.key, uri, declaration: site.declaration, range }
    if (site.fragmentRange) token.fragmentRange = site.fragmentRange
    if ((site.kind === 'heading' || site.unbound) && !site.declaration) token.usageRange = site.range
    if (token.usageRange && site.node && model.crossref && !model.crossref.emits(site.node)) token.hiddenUsage = site.range
    if (opaque) token.opaque = true
    if (opaque && !site.implicit) token.decoded = true
    if (!site.declaration && (site.kind === 'footnote' || site.kind === 'snippet' || site.kind === 'linkref' && site.node?.type === 'image')) token.nestedSpan = site.range
    if (site.kind === 'linkref' && !site.declaration && site.node?.type === 'link' && site.node.refForm !== 'shortcut') {
      token.usageStart = site.range.start
      token.usageEnd = site.range.end
    }
    if (site.kind === 'heading' && !site.declaration) {
      token.usageStart = site.range.start
      if (site.implicit) { token.opaque = true; token.labelStart = site.labelStart }
      if (site.node && model.crossref && (!model.crossref.anchored(site.node) ||
        site.node.type === 'link' && !site.implicit && model.crossref.hasInlineId(site.key))) token.locallyHidden = true
    }
    if (site.declaration && anchorKind(site.kind) && site.node?.pos) token.hostLine = ownStartLine(site.node.pos, model.lines)
    if (!position && site.kind === 'caption' && site.node?.pos && model.crossref) {
      token.hostShape = hostShape(model.crossref, model.lines, site.node.pos)
    }
    if (site.generated) token.generated = true
    if (site.localDrop) token.localDrop = true
    if (site.declaration && (site.kind === 'heading' || site.kind === 'caption') && site.node && model.crossref &&
      !model.crossref.emits(site.node) && !(model.doc && holdsInclude(model.doc))) token.hiddenDeclaration = true
    if (site.xref) token.xref = true
    if (site.localXref) token.localXref = true
    if (site.fragment) token.fragment = true
    if (site.node?.type === 'xref') token.crossref = true
    if (site.numberable) token.numberable = true
    if (site.prefix) token.prefix = site.prefix
    if (site.kind === 'heading' && site.declaration && site.label) token.label = site.label
    if (site.kind === 'snippet' && site.declaration) token.label = `$${site.key}`
    tokens.push(token)
  }
  // A loop, not a spread: one `:cite[...]` can hold more keys than a call takes arguments.
  for (const token of citationTokens(uri, model, model.text.includes('{{') && !model.crossref?.merged && !!model.doc && holdsInclude(model.doc))) tokens.push(token)
  if (position) return tokens
  tokens.sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character)
  return dedupe(tokens)
}

/** The citation tokens of a document: the `:cite[...]` extension, its definition lists and the older bracketed forms. */
export function citationTokens(uri: string, model: ReturnType<typeof referenceModel>, retainLabels = false): IndexedToken[] {
  const tokens: IndexedToken[] = []
  // The legacy forms all require an @. Skip their metadata and bracket walks otherwise.
  if (!model.text.includes('@')) {
    if (!model.text.includes(':')) return tokens
    scanExtensionCitations(tokens, uri, model)
    return tokens
  }
  const { lines } = model
  // A bracket the parser reads as a `:cite[...]` or a references term's key is that citation's, not a legacy group.
  const extensionSpans = [...citationExtensionSpans(model), ...definitionSpans(model)]
    .sort((a, b) => a.start - b.start)
  const metadata = citationMetadata(model)
  const implicitLabels = new Set(model.sites.flatMap(site => site.implicit && site.key && site.labelStart ? [model.offsetAt(site.labelStart)] : []))
  let spanAt = 0
  let metadataAt = 0
  let offset = 0
  for (let line = 0; line < lines.length; line += 1) {
    const lineText = lines[line]!
    const lineStart = offset
    offset += lineText.length + 1
    // Keys come in source order, so one forward pointer walks the link metadata.
    const inMetadata = (at: number): boolean => {
      while (metadata[metadataAt] && metadata[metadataAt]!.end <= at) metadataAt += 1
      return metadata[metadataAt] !== undefined && metadata[metadataAt]!.start <= at
    }
    const skip = (character: number): boolean => inVerbatim(model, lineStart + character) || inMetadata(lineStart + character)
    const citationDef = /^(?: {0,3})\[@([^\]]+)\]:/.exec(lineText)
    if (citationDef && !skip(lineText.indexOf('[@'))) push(tokens, uri, 'citation', citationDef[1]!, line, lineText.indexOf(citationDef[1]!), true)
    for (const group of legacyCitationGroups(lineText)) {
      if (citationDef && group.index === lineText.indexOf(`[@${citationDef[1]}]`)) continue
      const groupStart = lineStart + group.index
      if (!retainLabels && implicitLabels.has(groupStart + 1)) continue
      while (extensionSpans[spanAt] && extensionSpans[spanAt]!.end <= groupStart) spanAt += 1
      if (extensionSpans[spanAt] && extensionSpans[spanAt]!.start <= groupStart) continue
      // A key's `@`, or the `+` or `-` signing it, follows no letter or digit: `[a@b.com](#x)` and
      // `[team-@example.org](#x)` are addresses, `[see:@doe]` cites `doe`. An odd run of backslashes escapes it.
      for (const cite of group.body.matchAll(/(?<![\p{L}\p{N}_])(?<![\p{L}\p{N}_][+-])(?<!(?:^|[^\\])\\(?:\\\\)*)[+-]?@([\p{L}\p{N}_:.+-]+)/gu)) {
        const character = group.index + 1 + cite.index! + cite[0].indexOf('@') + 1
        if (skip(character)) continue
        push(tokens, uri, 'citation', cite[1]!, line, character, false)
        tokens.at(-1)!.bracketStart = { line, character: group.index + 1 }
        if (implicitLabels.has(groupStart + 1)) tokens.at(-1)!.standaloneLabel = true
      }
    }
  }
  scanExtensionCitations(tokens, uri, model)
  return tokens
}

// Every `:cite[...]`, one inside a references or bibliography directive too: none is read as a legacy group.
function citationExtensionSpans(model: ReturnType<typeof referenceModel>): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  if (!model.doc) return spans
  walkNodes(model.doc, (node) => {
    if (node.type !== 'inline_extension' || node.name !== 'cite'
      || node.pos?.startOffset === undefined || node.pos.endOffset === undefined) return
    spans.push({ start: astOffsetToIndex(model.text, node.pos.startOffset), end: astOffsetToIndex(model.text, node.pos.endOffset) })
  })
  return spans.sort((a, b) => a.start - b.start)
}

// The references terms that define keys, without the silent-text spans only a request needs.
function definitionSpans(model: ReturnType<typeof referenceModel>): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  for (const { node, role } of parsedCitations(model)) {
    if (role !== 'definition' || node.pos?.startOffset === undefined || node.pos.endOffset === undefined) continue
    spans.push({ start: astOffsetToIndex(model.text, node.pos.startOffset), end: astOffsetToIndex(model.text, node.pos.endOffset) })
  }
  return spans
}

/** A parsed citation: a `:cite[...]` use or a references term, with the descendants that show no key text. */
export interface CitationNode {
  start: number
  end: number
  role: 'use' | 'definition'
  /** Comments and other silent inline nodes it owns, nested citations excluded. */
  quiet: Array<{ start: number; end: number }>
}

interface ParsedCitation { node: AstNode, role: 'use' | 'definition' }

let citationCache: { text: string, doc: unknown, parsed: ParsedCitation[], nodes?: CitationNode[] } | undefined

// One AST walk per document text: the index and every request on that text share it.
function parsedCitations(model: ReturnType<typeof referenceModel>): ParsedCitation[] {
  if (!model.doc) return []
  if (citationCache?.doc === model.doc || citationCache?.text === model.text) return citationCache.parsed
  const parsed: ParsedCitation[] = []
  const eligible = new WeakMap<readonly AstNode[], Set<AstNode>>()
  walkNodes(model.doc, (node, ancestors) => {
    const role = citationRole(node, ancestors, eligible)
    if (role) parsed.push({ node, role })
  })
  citationCache = { text: model.text, doc: model.doc, parsed }
  return parsed
}

/** Every citation node of the document in source order. Requests repeat on one text, each with a fresh model. */
export function citationNodes(model: ReturnType<typeof referenceModel>): CitationNode[] {
  const parsed = parsedCitations(model)
  if (citationCache?.nodes && citationCache.parsed === parsed) return citationCache.nodes
  const nodes: CitationNode[] = []
  const span = (node: AstNode): { start: number; end: number } | null =>
    node.pos?.startOffset === undefined || node.pos.endOffset === undefined ? null
      : { start: astOffsetToIndex(model.text, node.pos.startOffset), end: astOffsetToIndex(model.text, node.pos.endOffset) }
  for (const { node, role } of parsed) {
    const at = span(node)
    if (!at) continue
    const quiet: Array<{ start: number; end: number }> = []
    const visit = (children: unknown): void => {
      if (!Array.isArray(children)) return
      for (const child of children as AstNode[]) {
        if (child.type === 'inline_extension' && child.name === 'cite') continue
        const own = citationPlainText(child as CitationTextNode) === '' ? span(child) : null
        if (own) quiet.push(own)
        else visit(child.children)
      }
    }
    visit(node.children)
    nodes.push({ ...at, role, quiet })
  }
  nodes.sort((a, b) => a.start - b.start)
  if (citationCache?.parsed === parsed) citationCache.nodes = nodes
  return nodes
}

/** Index the parsed 0.2 extension and its named definition lists by authored key spans. */
function scanExtensionCitations(tokens: IndexedToken[], uri: string, model: ReturnType<typeof referenceModel>): void {
  for (const { node, role } of parsedCitations(model)) addCitationTokens(tokens, uri, model, node, role)
}

// A references term defines a key when a description follows it in its list; each list is read once, back to front.
function citationRole(
  node: AstNode, ancestors: readonly AstNode[], eligible: WeakMap<readonly AstNode[], Set<AstNode>>,
): 'use' | 'definition' | null {
  const insideReferences = ancestors.some((parent) => parent.type === 'directive'
    && (parent.kind === 'references' || parent.kind === 'bibliography'))
  if (node.type === 'inline_extension' && node.name === 'cite') return insideReferences ? null : 'use'
  const directive = ancestors.at(-2)
  if (node.type !== 'definition_term' || ancestors.at(-1)?.type !== 'definition_list'
    || directive?.type !== 'directive' || (directive.kind !== 'references' && directive.kind !== 'bibliography')) return null
  const siblings = ancestors.at(-1)?.children
  if (!Array.isArray(siblings)) return null
  let terms = eligible.get(siblings)
  if (!terms) {
    terms = new Set()
    let described = false
    for (let at = siblings.length - 1; at >= 0; at -= 1) {
      const item = siblings[at] as AstNode
      if (item.type === 'definition_description') described = true
      else if (described) terms.add(item)
    }
    eligible.set(siblings, terms)
  }
  return terms.has(node) ? 'definition' : null
}

function addCitationTokens(
  tokens: IndexedToken[], uri: string, model: ReturnType<typeof referenceModel>,
  node: AstNode, role: 'use' | 'definition',
): void {
  const children = Array.isArray(node.children) ? node.children as CitationTextNode[] : []
  const content = citationContent(children)
  const bounds = citationBounds(content, model)
  if (!bounds) return
  const { start, end } = bounds
  const value = content.map(citationPlainText).join('')
  const separators = role === 'use' ? citationSeparators(content, model) : []
  const boundaries = [start, ...separators.map((at) => at + 1), end + 1]
  const keys = role === 'use' ? value.split(';') : [value]
  if (boundaries.length !== keys.length + 1) return
  for (let part = 0; part < keys.length; part += 1) {
    const from = boundaries[part]!
    const to = part === keys.length - 1 ? end : boundaries[part + 1]! - 1
    const raw = model.text.slice(from, to)
    const key = keys[part]!.trim()
    if (!key) continue
    const at = from + raw.search(/\S/)
    const authoredEnd = from + raw.trimEnd().length
    const sourceRange = citationCodeRange(at, authoredEnd, content, model)
    const range = { start: model.positionAt(sourceRange.start), end: model.positionAt(sourceRange.end) }
    const unsafeRename = citationKeyUnsafe(content, from, authoredEnd, model)
    const token: IndexedToken = { kind: 'citation', key, uri, range, declaration: role === 'definition' }
    if (unsafeRename) token.unsafeRename = true
    if (citationKeyMarked(children, at, authoredEnd, model)) token.marked = true
    if (node.pos?.startOffset !== undefined) token.citeStart = astOffsetToIndex(model.text, node.pos.startOffset)
    tokens.push(token)
  }
}

function citationContent(children: CitationTextNode[]): CitationTextNode[] {
  let content = children
  while (content.length === 1 && content[0]?.children?.length) {
    const inner = content[0].children
    if (citationPlainText(content[0]) !== inner.map(citationPlainText).join('')) break
    content = inner
  }
  return content
}

// Whether inline markup (a link, a nested citation, emphasis) wraps or crosses the key: it may navigate on its own.
function citationKeyMarked(
  nodes: CitationTextNode[], start: number, end: number, model: ReturnType<typeof referenceModel>,
): boolean {
  for (const node of nodes) {
    const from = node.pos?.startOffset === undefined ? -1 : astOffsetToIndex(model.text, node.pos.startOffset)
    const to = node.pos?.endOffset === undefined ? -1 : astOffsetToIndex(model.text, node.pos.endOffset)
    if (from < end && to > start && node.type !== 'text') return true
  }
  return false
}

function citationKeyUnsafe(
  nodes: CitationTextNode[], start: number, end: number, model: ReturnType<typeof referenceModel>,
): boolean {
  for (const node of nodes) {
    const from = node.pos?.startOffset === undefined ? -1 : astOffsetToIndex(model.text, node.pos.startOffset)
    const to = node.pos?.endOffset === undefined ? -1 : astOffsetToIndex(model.text, node.pos.endOffset)
    if (from < end && to > start && UNSAFE_CITATION_MARKUP.has(node.type ?? '')) return true
    if (citationKeyUnsafe(node.children ?? [], start, end, model)) return true
  }
  return false
}

/** A key wholly inside code keeps its enclosing delimiters when renamed. */
function citationCodeRange(
  start: number, end: number, nodes: CitationTextNode[], model: ReturnType<typeof referenceModel>,
): { start: number; end: number } {
  for (const node of nodes) {
    const value = citationInnerValue(node)
    if (value && node.pos?.startOffset !== undefined && node.pos.endOffset !== undefined) {
      const outerStart = astOffsetToIndex(model.text, node.pos.startOffset)
      const outerEnd = astOffsetToIndex(model.text, node.pos.endOffset)
      if (start >= outerStart && end <= outerEnd) {
        const inner = model.text.slice(outerStart, outerEnd).indexOf(value)
        if (inner >= 0) return { start: Math.max(start, outerStart + inner), end: Math.min(end, outerStart + inner + value.length) }
      }
    }
    const nested = citationCodeRange(start, end, node.children ?? [], model)
    if (nested.start !== start || nested.end !== end) return nested
  }
  return { start, end }
}

function citationInnerValue(node: CitationTextNode): string | null {
  if (CODELIKE_CITATION.has(node.type ?? '')) return node.value ?? null
  return node.type === 'autolink' ? node.text ?? node.href ?? null : null
}

function citationBounds(content: CitationTextNode[], model: ReturnType<typeof referenceModel>): { start: number; end: number } | null {
  const visible = content.filter((child) => citationPlainText(child) !== '')
  const startOffset = visible[0]?.pos?.startOffset
  const endOffset = visible.at(-1)?.pos?.endOffset
  if (startOffset === undefined || endOffset === undefined) return null
  let start = astOffsetToIndex(model.text, startOffset)
  let end = astOffsetToIndex(model.text, endOffset)
  const innerValue = visible.length === 1 ? citationInnerValue(visible[0]!) : null
  if (innerValue) {
    const inner = model.text.slice(start, end).indexOf(innerValue)
    if (inner >= 0) { start += inner; end = start + innerValue.length }
  }
  return { start, end }
}

export interface CitationTextNode {
  type?: InlineNode['type']
  value?: string
  target?: string
  name?: string
  key?: string
  glyph?: string
  text?: string
  href?: string
  alt?: string
  pos?: { startOffset?: number; endOffset?: number }
  children?: CitationTextNode[]
}

/** The text an inline node shows, without footnotes, comments and other silent nodes. */
export function citationPlainText(node: CitationTextNode): string {
  if (node.type === 'inline_extension' && node.name === 'index') return ''
  if (CITATION_SILENT.has(node.type ?? '')) return ''
  if (node.type === 'mention') return `@${node.target ?? ''}`
  if (node.type === 'tag') return `#${node.name ?? ''}`
  if (node.type === 'smart_punctuation') return node.glyph ?? node.value ?? ''
  if (node.type === 'soft_break' || node.type === 'hard_break') return ' '
  if (node.type === 'non_breaking_space') return '\u00a0'
  if (node.type === 'abbreviation') return node.key ?? ''
  if (node.type === 'autolink') return node.text ?? node.href ?? ''
  if (node.type === 'image') return node.alt ?? ''
  return node.children?.map(citationPlainText).join('') ?? node.value ?? ''
}

const CITATION_SILENT = new Set([
  'footnote_ref', 'inline_footnote', 'xref', 'symbol', 'raw_inline',
  'critic_comment', 'comment', 'citation_group',
])

function citationSeparators(nodes: CitationTextNode[], model: ReturnType<typeof referenceModel>): number[] {
  const separators: number[] = []
  const visit = (node: CitationTextNode): void => {
    if (CITATION_SILENT.has(node.type ?? '') || (node.type === 'inline_extension' && node.name === 'index')) return
    if ((CITATION_SEPARATOR_LEAVES.has(node.type ?? '') || node.type === 'image')
      && node.pos?.startOffset !== undefined && node.pos.endOffset !== undefined) {
      const start = astOffsetToIndex(model.text, node.pos.startOffset)
      const end = astOffsetToIndex(model.text, node.pos.endOffset)
      const source = model.text.slice(start, end)
      const visible = node.type === 'image' ? source.slice(0, imageAltEnd(source)) : source
      for (const match of visible.matchAll(/;/g)) separators.push(start + match.index!)
      return
    }
    for (const child of node.children ?? []) visit(child)
  }
  for (const node of nodes) visit(node)
  return separators
}

function imageAltEnd(source: string): number {
  for (let at = 2; at < source.length; at += 1) {
    if (source[at] === '\\') { at += 1; continue }
    if (source[at] === ']') return at + 1
  }
  return source.length
}

const CITATION_SEPARATOR_LEAVES = new Set(['text', 'code', 'math', 'literal_inline', 'autolink'])
const CODELIKE_CITATION = new Set(['code', 'math', 'literal_inline'])
const UNSAFE_CITATION_MARKUP = new Set(['inline_extension', 'link', 'image', 'span'])

function lineBreak(source: string): string {
  return /\r\n?|\n/.exec(source)?.[0] ?? '\n'
}

function isLegacyCitation(source: string | undefined, range: Range): boolean {
  const line = source?.split(/\r?\n/)[range.start.line] ?? ''
  return line[range.start.character - 1] === '@'
}

function push(
  tokens: IndexedToken[], uri: string, kind: IndexedKind, key: string,
  line: number, character: number, declaration: boolean,
): void {
  tokens.push({
    kind,
    key,
    uri,
    declaration,
    range: { start: { line, character }, end: { line, character: character + key.length } },
  })
}

function dedupe(tokens: IndexedToken[]): IndexedToken[] {
  const seen = new Set<string>()
  return tokens.filter((token) => {
    const id = `${token.kind}:${token.key}:${token.range.start.line}:${token.range.start.character}:${token.declaration}`
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

function isDisk(version: number | string): boolean {
  return typeof version === 'string' && version.startsWith('disk:')
}

function sameIdentity(token: IndexedToken, kind: IndexedKind, key: string, from?: string): boolean {
  const sameKind = token.kind === kind || (anchorKind(token.kind) && anchorKind(kind))
  if (!sameKind || token.key !== key) return false
  return from === undefined || !fileLocal(kind) || token.uri === from
}

function declarationName(kind: IndexedKind, key: string, file = ''): string {
  return `${anchorKind(kind) ? 'anchor' : kind}\0${file}\0${key}`
}

function formName(key: string): string {
  return `form\0\0${key.normalize()}`
}

/** Footnote labels and link-reference labels resolve inside the document that writes them. */
function fileLocal(kind: IndexedKind): boolean {
  return kind === 'footnote' || kind === 'linkref'
}

export function anchorKind(kind: IndexedKind): boolean {
  return kind === 'heading' || kind === 'caption'
}

function contains(range: Range, position: Position): boolean {
  if (position.line < range.start.line || position.line > range.end.line) return false
  if (position.line === range.start.line && position.character < range.start.character) return false
  return position.line !== range.end.line || position.character <= range.end.character
}

function rangeSize(range: Range): number {
  return (range.end.line - range.start.line) * 1_000_000 + range.end.character - range.start.character
}

function symbolKind(kind: IndexedKind): SymbolKind {
  if (kind === 'heading') return SymbolKind.Namespace
  if (kind === 'caption') return SymbolKind.Object
  if (kind === 'citation') return SymbolKind.Key
  if (kind === 'snippet') return SymbolKind.Constant
  return SymbolKind.Variable
}
