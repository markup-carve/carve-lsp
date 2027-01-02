import { SEMANTIC_SPAN_EXTENSION_NAMES } from './semantic-span-names.js'
import {
  DiagnosticSeverity,
  DocumentSymbol,
  SymbolInformation,
  SymbolKind,
  type Diagnostic,
  type Range,
} from 'vscode-languageserver-types'
import {
  CarveOptionError,
  lint,
  parse,
  prepareLint,
  renderWithDiagnostics,
  semanticSpan,
  type BlockNode,
  type CaptionNode,
  type Document,
  type EngineDiagnostic,
  type Heading,
  type IncludeConfig,
  type InlineNode,
  type LintOptions,
  type PreparedLint,
  type IncrementalLintSession,
} from './engine.js'
import { portableIncludePaths, type IncludePaths } from './include-paths.js'
import { smartPunctuationText } from './inline-text.js'
import { isPanel, panelLetter } from './captions.js'
import { includeDenialCode } from './include-denial.js'
import {
  resolveIncludes,
  v2IncludeConfig,
  type IncludeDependency,
  type IncludeOptions,
  type IncludeResolution,
  type IncludeWarning,
} from './includes.js'
import type { IncludeParseCache } from './include-cache.js'
import { tableDiagnostics } from './table-diagnostics.js'
import { LintControls } from './lint-controls.js'
import { colonFenceStructure } from './colon-fences.js'
import { astOffsetToIndex, codepointOffsetToIndex, sourceLines, type AppliedByteEdit } from './position.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { headingSections, type HeadingSite } from './folding.js'
import { collectAnalysisTree, type AnalysisTreeFacts } from './analysis-tree.js'
import type { FindingRangeCache } from './finding-ranges.js'
import { parsedSource, resolvedDocument } from './parse-cache.js'
import { captionInlines, ownStartLine } from './tree.js'

export interface AnalyzeOptions {
  /** URI used for diagnostic related-information locations. */
  uri?: string
  lint?: {
    platforms?: readonly 'github'[]
    extensions?: readonly string[]
    /** Run the 0.1 migration rules (`deprecated-*`, C2-W-156), which 0.2 lint keeps off by default. */
    upgrade?: boolean
    severities?: Readonly<Record<string, 'error' | 'warning' | 'information' | 'hint' | 'off'>>
  }
  /**
   * Include resolution settings (PART 9 §19). ABSENT MEANS OFF: with no
   * options - or with options carrying no resolver - no include directive is
   * acted on and no file is read. §19 requires includes to be opt-in, so the
   * capability has to be handed in rather than defaulted into existence.
   */
  includes?: IncludeOptions
  includedParseCache?: IncludeParseCache
  /** A worker-owned lint session for this document and effective rule settings. */
  incrementalLint?: (options: LintOptions) => IncrementalLintSession
  /** Worker-owned ranges from the preceding analysis of this document. */
  findingRanges?: FindingRangeCache
  appliedByteEdit?: AppliedByteEdit
}

export interface Analysis {
  diagnostics: Diagnostic[]
  symbols: DocumentSymbol[]
  /**
   * Include targets touched while analyzing, resolved or not. Empty unless
   * include resolution was enabled. Hosts watch these so a change in an
   * INCLUDED document can re-publish diagnostics for the INCLUDING one.
   */
  dependencies: IncludeDependency[]
  /** Outline entries from included files, carrying their child-file URI. */
  includedSymbols: SymbolInformation[]
}

export function analyzeCarve(source: string, options: AnalyzeOptions = {}): Analysis {
  options.findingRanges?.begin(source, options.appliedByteEdit)
  sourceOfLastAnalysis = source
  linesOfLastAnalysis = undefined
  const norm = source.replace(/\r\n?/g, '\n')
  const paths = options.includes?.paths ?? portableIncludePaths
  const report = new AnalysisDiagnostics(source, norm, options, paths)
  const includeConfig = v2IncludeConfig(options.includes ?? {})
  const { engineOptions, preparedOptions } = engineLintOptions(options, includeConfig)
  let doc: Document | null = null
  let prepared: PreparedLint | undefined
  let incrementalDiagnostics: EngineDiagnostic[] | undefined
  try {
    const session = includeConfig === undefined ? options.incrementalLint?.(preparedOptions) : undefined
    if (session !== undefined) {
      const result = session.analyze(source)
      prepared = result.prepared
      incrementalDiagnostics = result.diagnostics
    } else prepared = Object.keys(preparedOptions).length === 0 ? parsedSource(source) : prepareLint(source, preparedOptions)
    doc = prepared.document
  } catch (error) {
    // A bad lint option must not hide an otherwise valid document from the outline.
    if (error instanceof CarveOptionError) {
      try { doc = resolvedDocument(source) } catch { /* The parser error is reported by lint below. */ }
    } else {
      const message = error instanceof Error ? error.message : String(error)
      report.diagnostics.push({ severity: DiagnosticSeverity.Error, range: parseErrorRange(source, message), source: 'carve', message })
    }
  }

  const includes = resolveIncludes(norm, options.includes ?? {})
  let lintDiagnostics: EngineDiagnostic[] = []
  try {
    lintDiagnostics = incrementalDiagnostics ?? (prepared ? lint(prepared) : lintWithUpgrade(source, engineOptions, options.lint?.upgrade === true))
  } catch (error) {
    if (!(error instanceof CarveOptionError)) throw error
  }
  lintDiagnostics.push(...snippetRenderFindings(source, includes.documents, includeConfig))
  // Include findings are published from the include pass below, anchored on the root.
  const included = includeConfig && lintDiagnostics.some((entry) => entry.file !== undefined)
    ? safeParse(source, v2IncludeConfig(options.includes ?? {})!)
    : undefined
  report.engineFindings(lintDiagnostics, includes, included)
  const tree = doc && prepared
    ? collectAnalysisTree(source, doc, prepared, ruleOptedIn(options.lint?.severities, 'table-column-arity'))
    : undefined
  report.structure(tree, doc, prepared)
  report.includeWarnings(includes)

  return {
    diagnostics: configuredDiagnostics(report.diagnostics, options.lint?.severities),
    symbols: doc ? documentSymbols(doc, source, tree?.outline, tree?.headings) : tolerantHeadingSymbols(source),
    dependencies: includes.dependencies,
    includedSymbols: includedSymbols(includes.documents, options.includedParseCache, paths),
  }
}

function engineLintOptions(options: AnalyzeOptions, includeConfig: IncludeConfig | undefined): {
  engineOptions: LintOptions; preparedOptions: LintOptions
} {
  const lintOptions = {
    ...(options.lint?.platforms?.length ? { platforms: options.lint.platforms } : {}),
    ...(options.lint?.extensions?.includes('semantic-span') ? { extensions: semanticSpan().extensions } : {}),
    ...(includeConfig ? { includes: includeConfig } : {}),
  }
  const rules = lintRules(options.lint?.severities)
  const engineOptions: LintOptions = rules ? { ...lintOptions, rules: rules as LintOptions['rules'] } : lintOptions
  const preparedOptions: LintOptions = options.lint?.upgrade === true ? { ...engineOptions, upgrade: true } : engineOptions
  return { engineOptions, preparedOptions }
}

class AnalysisDiagnostics {
  readonly diagnostics: Diagnostic[] = []

  constructor(
    private readonly source: string,
    private readonly norm: string,
    private readonly options: AnalyzeOptions,
    private readonly paths: IncludePaths,
  ) {}

  engineFindings(findings: readonly EngineDiagnostic[], includes: IncludeResolution, included?: Document): void {
    const declarations = new DeclarationIndex(this.norm)
    for (const entry of findings) {
      if (entry.code.startsWith('include-')) continue
      const site = entry.file === undefined || !included ? undefined : includeSiteOf(included, entry.path)
      const child = entry.file === undefined ? undefined : includes.documents.find((document) => document.id === entry.file)
      const childName = entry.file === undefined ? undefined : safeChildName(entry.file, this.options.includes, this.paths)
      const range = entry.range && entry.file === undefined
        ? this.options.findingRanges?.range(entry.range.startOffset, entry.range.endOffset,
          () => byteRange(this.source, entry.range!.startOffset, entry.range!.endOffset))
          ?? byteRange(this.source, entry.range.startOffset, entry.range.endOffset)
        : site ?? rangeAt(this.source, 0, 0)
      const diagnostic: Diagnostic = {
        severity: ENGINE_SEVERITY[entry.severity] ?? DiagnosticSeverity.Warning,
        range, source: 'carve', code: entry.code,
        message: childName ? `${entry.message} (in ${childName}${childLineSuffix(child?.source, entry.range?.startOffset)})` : entry.message,
      }
      if (child?.watch !== undefined && entry.range) diagnostic.relatedInformation = [{
        location: { uri: this.paths.toUri(child.watch), range: byteRange(child.source, entry.range.startOffset, entry.range.endOffset) },
        message: entry.message,
      }]
      const related = entry.file === undefined && this.options.uri
        ? firstDuplicateDeclaration(declarations, entry.code, entry.message, range.start.line) : null
      if (this.options.uri && related) diagnostic.relatedInformation = [{
        location: { uri: this.options.uri, range: related }, message: 'First declaration is here.',
      }]
      this.diagnostics.push(diagnostic)
    }
  }

  structure(tree: AnalysisTreeFacts | undefined, doc: Document | null, prepared?: PreparedLint): void {
    // The surplus arity check reports under the engine's `table-column-arity`, which 0.2.3 lint keeps off until opted in.
    if (ruleOptedIn(this.options.lint?.severities, 'table-column-arity')) {
      const tables = tree?.tables ?? tableDiagnostics(this.source, doc ?? undefined)
      // The author's lint control comments cover this rule as they cover the engine's.
      const controls = doc ? new LintControls(doc.children, sourceLines(this.source)) : undefined
      this.diagnostics.push(...tables.filter((item) => !controls?.suppressed('table-column-arity', item.range.start.line)))
    }
    // The AST loses the source intent of a near closer, so this pass supplements lint.
    for (const fence of (tree?.fences ?? colonFenceStructure(this.source, prepared)).diagnostics) {
      const duplicate = this.diagnostics.some((entry) => entry.code === fence.code &&
        entry.range.start.line === fence.range.start.line && entry.range.start.character === fence.range.start.character)
      if (!duplicate) this.diagnostics.push(fence)
    }
  }

  includeWarnings(includes: IncludeResolution): void {
    for (const warning of includes.warnings) {
      const child = childLocation(warning, includes.documents, this.paths)
      this.diagnostics.push({
        severity: DiagnosticSeverity.Warning,
        range: {
          start: positionAt(this.norm, codepointOffsetToIndex(this.norm, warning.start)),
          end: positionAt(this.norm, codepointOffsetToIndex(this.norm, warning.end)),
        },
        source: 'carve',
        code: (warning.denial && includeDenialCode(warning.denial)) ?? warning.rule,
        message: attributeToChild(warning.message, warning.file, this.options.includes, this.paths),
        ...(child ? { relatedInformation: [{ location: child, message: warning.message }] } : {}),
      })
    }
  }
}

// `LintWarning.severity`; a finding without one is a warning.
const ENGINE_SEVERITY: Readonly<Record<string, DiagnosticSeverity>> = { hint: DiagnosticSeverity.Hint, warning: DiagnosticSeverity.Warning, error: DiagnosticSeverity.Error }

function byteRange(source: string, start: number, end: number): Range {
  const from = astOffsetToIndex(source, start)
  const to = Math.max(from + 1, astOffsetToIndex(source, end))
  return { start: positionAt(source, from), end: positionAt(source, Math.min(to, Math.max(from, source.length))) }
}

/** The expansion findings of C2-N-093, which only a render reports. */
const SNIPPET_RENDER_CODES = new Set(['snippet-unresolved', 'snippet-cycle', 'snippet-depth', 'snippet-node-budget'])
const SNIPPET_USE = /\{\{ +\$/

function snippetRenderFindings(source: string, children: ReadonlyArray<{ source: string }>, includes: IncludeConfig | undefined): EngineDiagnostic[] {
  // Rendering costs a whole pass, so a document with no use anywhere skips it.
  if (!SNIPPET_USE.test(source) && !children.some((child) => SNIPPET_USE.test(child.source))) return []
  try {
    const rendered = renderWithDiagnostics(source, includes ? { includes } : {})
    return rendered.diagnostics.filter((entry) => SNIPPET_RENDER_CODES.has(entry.code))
  } catch {
    return []
  }
}

function safeParse(source: string, includes: IncludeConfig): Document | undefined {
  try {
    return parse(source, { includes })
  } catch {
    return undefined
  }
}

/** The root range of the outermost include node on the way to `pointer`. */
function includeSiteOf(document: Document, pointer: string | undefined): Range | undefined {
  if (!pointer) return undefined
  let node: unknown = document
  for (const step of pointer.split('/').slice(1)) {
    if (!node || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[step.replace(/~1/g, '/').replace(/~0/g, '~')]
    const typed = node as { type?: string; pos?: { startOffset: number; endOffset: number } } | undefined
    if (typed?.type === 'include' && typed.pos) {
      const source = sourceOfLastAnalysis
      if (source === undefined) return undefined
      const range = byteRange(source, typed.pos.startOffset, typed.pos.endOffset)
      // The directive's own line, below any attribute lines its span starts at (C2-A-148).
      linesOfLastAnalysis ??= source.split(/\r\n?|\n/)
      const line = ownStartLine({ startLine: range.start.line + 1, endLine: range.end.line + 1 }, linesOfLastAnalysis)
      return line === range.start.line ? range : { start: { line, character: range.start.character }, end: range.end }
    }
  }
  return undefined
}
let sourceOfLastAnalysis: string | undefined
// Split once per analysis, not once per included finding.
let linesOfLastAnalysis: string[] | undefined

function configuredDiagnostics(
  diagnostics: Diagnostic[],
  overrides?: Readonly<Record<string, 'error' | 'warning' | 'information' | 'hint' | 'off'>>,
): Diagnostic[] {
  if (!overrides) return diagnostics
  const levels = {
    error: DiagnosticSeverity.Error,
    warning: DiagnosticSeverity.Warning,
    information: DiagnosticSeverity.Information,
    hint: DiagnosticSeverity.Hint,
  }
  return diagnostics.flatMap((diagnostic) => {
    const configured = diagnostic.code === undefined ? undefined : overrides[String(diagnostic.code)]
    if (!configured) return [diagnostic]
    if (configured === 'off') return []
    return [{ ...diagnostic, severity: levels[configured] }]
  })
}

export function parseErrorRange(source: string, message: string): Range {
  const located = /(?:line|at)\s+(\d+)(?::|,\s*column\s+)(\d+)/i.exec(message)
  if (!located) return rangeAt(source, 0, 1)
  const line = Math.max(0, Number(located[1]) - 1)
  const character = Math.max(0, Number(located[2]) - 1)
  return { start: { line, character }, end: { line, character: character + 1 } }
}

export function tolerantHeadingSymbols(source: string): DocumentSymbol[] {
  const symbols: DocumentSymbol[] = []
  for (const [line, text] of source.replace(/\r\n?/g, '\n').split('\n').entries()) {
    const match = /^(#{1,6}) (.+)$/.exec(text)
    if (!match) continue
    const range = { start: { line, character: 0 }, end: { line, character: text.length } }
    symbols.push({ name: match[2]!, kind: SymbolKind.String, range, selectionRange: range })
  }
  return symbols
}

// Built on the first duplicate finding and reused for the rest: scanning the
// source once per finding made a document with many duplicates quadratic.
class DeclarationIndex {
  readonly #source: string
  #ids?: Map<string, Range>
  #footnotes?: Map<string, Range>

  constructor(normalizedSource: string) {
    this.#source = normalizedSource
  }

  /** The first line that declares `key`, as an authored id or a footnote label. */
  first(kind: 'id' | 'footnote', key: string): Range | undefined {
    if (!this.#ids || !this.#footnotes) this.#build()
    return (kind === 'id' ? this.#ids : this.#footnotes)!.get(key)
  }

  #build(): void {
    const ids = new Map<string, Range>()
    const footnotes = new Map<string, Range>()
    const lines = this.#source.split('\n')
    for (let line = 0; line < lines.length; line += 1) {
      const text = lines[line]!
      for (const [map, pattern] of [[ids, /^\{[^}]*#([^\s}]+)[^}]*\}\s*$/], [footnotes, /^(?: {0,3})\[\^([^\]]+)\]:/]] as const) {
        const key = pattern.exec(text)?.[1]
        if (key === undefined || map.has(key)) continue
        const character = text.indexOf(key)
        map.set(key, { start: { line, character }, end: { line, character: character + key.length } })
      }
    }
    this.#ids = ids
    this.#footnotes = footnotes
  }
}

function firstDuplicateDeclaration(index: DeclarationIndex, rule: string, message: string, repeatedLine: number): Range | null {
  const headingKey = rule === 'duplicate-id' ? /authored id "([^"]+)"/.exec(message)?.[1] : undefined
  const footnoteKey = rule === 'duplicate-footnote-definition' ? /\[\^([^\]]+)\]/.exec(message)?.[1] : undefined
  const first = headingKey !== undefined ? index.first('id', headingKey)
    : footnoteKey !== undefined ? index.first('footnote', footnoteKey) : undefined
  // Only a declaration above the repeated one counts as the first.
  return first !== undefined && first.start.line < repeatedLine - 1 ? first : null
}

function includedSymbols(
  documents: Array<{ id: string; source: string; version?: string }>,
  cache: IncludeParseCache | undefined,
  paths: IncludePaths,
): SymbolInformation[] {
  const symbols: SymbolInformation[] = []
  for (const child of documents) {
    let document = child.version === undefined ? undefined : cache?.get(child.id, child.version)
    if (!document) {
      try {
        document = parse(child.source)
      } catch {
        continue
      }
      if (child.version !== undefined) cache?.set(child.id, child.version, document)
    }
    const uri = paths.toUri(child.id)
    const lines = sourceLines(child.source)
    for (const entry of walkOutline(document)) {
      // An INCLUDED file contributes its headings, flat. A composite figure is
      // a landmark inside its own file rather than a navigable entry in
      // another one, so it stays out of this list.
      if (entry.type !== 'heading') continue
      const symbol = headingSymbol(entry, lines)
      symbols.push({
        name: symbol.name,
        kind: symbol.kind,
        location: { uri, range: symbol.range },
        containerName: paths.basename(child.id),
      })
    }
  }
  return symbols
}

/**
 * Where an include warning actually sits, as a location a client can open.
 *
 * Three things have to hold, and each absence is a reason to report no location
 * rather than invent one: a child-local span, a child whose source this pass
 * actually read, and a real filesystem path for it.
 *
 * That last one is the resolver's `watch`, not a shape test on the id. An id is
 * whatever the resolver chose - a virtual-filesystem resolver can hand back
 * `/virtual/child.crv`, which `path.isAbsolute` accepts and which no editor can
 * open. `watch` is only set by a resolver that read the target off a disk.
 */
function childLocation(
  warning: IncludeWarning,
  documents: IncludeResolution['documents'],
  paths: IncludePaths,
): { uri: string; range: Range } | undefined {
  const { file, within } = warning
  if (file === undefined || within === undefined) return undefined
  const child = documents.find((document) => document.id === file)
  if (child?.watch === undefined) return undefined
  return {
    uri: paths.toUri(child.watch),
    range: {
      start: positionAt(child.source, codepointOffsetToIndex(child.source, within.start)),
      end: positionAt(child.source, codepointOffsetToIndex(child.source, within.end)),
    },
  }
}

/**
 * Name the file a nested include warning arose in, relative to the include
 * root. A warning raised in the document the client already has open adds
 * nothing and is left alone.
 */
function attributeToChild(
  message: string,
  file: string | undefined,
  includes: IncludeOptions | undefined,
  paths: IncludePaths,
): string {
  if (file === undefined || file === includes?.sourcePath) return message
  const root = includes?.includeRoot
  return `${message} (in ${root === undefined ? file : paths.relativeToRoot(file, root)})`
}

function safeChildName(file: string, includes: IncludeOptions | undefined, paths: IncludePaths): string {
  const relative = includes?.includeRoot === undefined ? file : paths.relativeToRoot(file, includes.includeRoot)
  return /^(?:[a-z]:[\\/]|[\\/])/i.test(relative) ? paths.basename(relative) : relative
}

function documentSymbols(doc: Document, source: string, outline?: readonly AstNode[], headings?: readonly HeadingSite[]): DocumentSymbol[] {
  const lines = sourceLines(source)
  const stack: Array<{ level: number; symbol: DocumentSymbol }> = []
  const roots: DocumentSymbol[] = []

  const place = (symbol: DocumentSymbol): void => {
    // A section that ended (its container closed) cannot hold what follows.
    while (stack.length && stack[stack.length - 1]!.symbol.range.end.line < symbol.range.start.line) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent) {
      parent.symbol.children ??= []
      parent.symbol.children.push(symbol)
    } else {
      roots.push(symbol)
    }
  }

  const sections = new Map(headingSections(doc, lines, headings).map((section) => [section.heading, section.endLine]))
  for (const entry of outline ? outline.map((node) => node as OutlineEntry) : walkOutline(doc)) {
    if (entry.type === 'figure_group') {
      // A composite figure is a structural landmark: one figure holding
      // ordered panels (PART 9 §4c). It takes NO level, so it never pops the
      // heading stack - it hangs under the section it appears in, the way a
      // heading's own children do.
      place(figureGroupSymbol(entry, lines))
      continue
    }
    if (entry.type === 'snippet_definition') {
      // Like a composite figure, a definition hangs under its section and takes no level.
      place(snippetSymbol(entry, lines))
      continue
    }
    while (stack.length && stack[stack.length - 1]!.level >= entry.level) {
      stack.pop()
    }
    const symbol = headingSymbol(entry, lines, sections.get(entry))
    place(symbol)
    stack.push({ level: entry.level, symbol })
  }

  return roots
}

type SnippetDefinitionNode = Extract<Document['children'][number], { type: 'snippet_definition' }>
type OutlineEntry = Heading | Extract<BlockNode, { type: 'figure_group' }> | SnippetDefinitionNode

/**
 * The outline's entries in source order: headings, and composite figures, at
 * any depth (list items, definitions and footnote bodies included).
 *
 * A group is worth an entry where a plain figure is not, because it is a
 * CONTAINER an author folds, navigates and loses their place inside - the same
 * reason it folds. Its panels come with it, so the outline says how many there
 * are without scrolling the fence.
 */
function walkOutline(doc: Document): OutlineEntry[] {
  const entries: OutlineEntry[] = []
  walkNodes(doc.children, (node) => {
    if (node.type === 'heading' || node.type === 'figure_group' || node.type === 'snippet_definition') entries.push(node as unknown as OutlineEntry)
    return node.type !== 'heading' && node.type !== 'paragraph' && node.type !== 'snippet_definition'
  })
  return entries.sort((a, b) => (a.pos?.startLine ?? 0) - (b.pos?.startLine ?? 0))
}

/** A group's panels are its direct `figure` and `table` children (§4c). */
function figureGroupSymbol(group: Extract<BlockNode, { type: 'figure_group' }>, lines: readonly string[]): DocumentSymbol {
  const range = blockRange(group, lines)
  const panels = group.children.filter(isPanel)
  return {
    name: plainText(captionInlines(group.caption)) || 'Composite figure',
    detail: panels.length === 1 ? '1 panel' : `${panels.length} panels`,
    kind: SymbolKind.Struct,
    range,
    selectionRange: range,
    children: panels.map((panel, index) => panelSymbol(panel, index, lines)),
  }
}

/**
 * A panel is named by its own caption, and falls back to the LETTER a crossref
 * would use for it (§4c) - not to a number, which would read as a figure number
 * the panel does not have.
 */
function panelSymbol(panel: BlockNode, index: number, lines: readonly string[]): DocumentSymbol {
  const caption = (panel as { caption?: CaptionNode }).caption
  const range = blockRange(panel, lines)
  return {
    name: plainText(captionInlines(caption)) || `Panel ${panelLetter(index)}`,
    kind: panel.type === 'table' ? SymbolKind.Array : SymbolKind.Object,
    range,
    selectionRange: range,
    children: [],
  }
}

function blockRange(node: BlockNode, lines: readonly string[]): Range {
  if (!node.pos) {
    return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
  }
  return lineSpan(lines, node.pos.startLine - 1, node.pos.endLine - 1)
}

/** Whole lines `start` through `end`, 0-based and inclusive. */
function lineSpan(lines: readonly string[], start: number, end: number): Range {
  return {
    start: { line: start, character: 0 },
    end: { line: end, character: lines[end]?.length ?? 0 },
  }
}

/** `range` spans the section when `sectionEnd` is known; `selectionRange` is the heading's own lines. */
function snippetSymbol(definition: SnippetDefinitionNode, lines: readonly string[]): DocumentSymbol {
  // The marker is the last line of the span; an attribute line above it belongs to the definition (C2-B-236).
  const line = (definition.pos?.endLine ?? 1) - 1
  const range = definition.pos ? lineSpan(lines, definition.pos.startLine - 1, line) : lineSpan(lines, 0, 0)
  const name = definition.name
  const nameStart = (lines[line] ?? '').startsWith(`{$${name}`) ? 2 : 0
  return {
    name: `$${name}`,
    detail: plainText(definition.children as InlineNode[]),
    kind: SymbolKind.Constant,
    range,
    selectionRange: { start: { line, character: nameStart }, end: { line, character: nameStart + name.length } },
  }
}

function headingSymbol(heading: Heading, lines: readonly string[], sectionEnd?: number): DocumentSymbol {
  const selectionRange = heading.pos
    ? lineSpan(lines, ownStartLine(heading.pos, lines), heading.pos.endLine - 1)
    : { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }
  const range = heading.pos && sectionEnd !== undefined && sectionEnd >= selectionRange.end.line
    ? lineSpan(lines, selectionRange.start.line, sectionEnd)
    : selectionRange
  return {
    name: plainText(heading.children) || `Heading ${heading.level}`,
    kind: SymbolKind.String,
    range,
    selectionRange,
    children: [],
  }
}

function plainText(nodes: InlineNode[]): string {
  let out = ''
  for (const node of nodes) {
    if (node.type === 'text') out += node.value
    else if (node.type === 'soft_break' || node.type === 'hard_break') out += ' '
    else if (node.type === 'non_breaking_space') out += '\u00a0'
    else if ('children' in node && Array.isArray(node.children)) {
      out += plainText(node.children as InlineNode[])
    } else if (node.type === 'code') out += node.value
    // An inline literal (§27) renders as visible prose, so it contributes its
    // verbatim content to the outline symbol name just as a code span does.
    else if (node.type === 'literal_inline') out += node.value
    // A caption's resolved number. Without it a composite figure appeared in
    // the outline as "Figure : Group caption", with the gap where the number
    // the reader is looking for should be.
    // A panel's marker stays unresolved: the engine renders it as the literal `#`.
    else if (node.type === 'caption_number') out += node.n === undefined ? '#' : String(node.n)
    else if (node.type === 'symbol') out += `:${node.name}:`
    else if (node.type === 'mention') out += `@${node.target}`
    else if (node.type === 'tag') out += `#${node.name}`
    else out += smartPunctuationText(node)
  }
  return out.trim()
}

let locatedSource: string | undefined
let lineStarts: number[] = []

/** An offset to an LSP position; any line ending counts as one break. */
export function positionAt(source: string, offset: number) {
  if (source !== locatedSource) {
    locatedSource = source
    lineStarts = [0]
    for (const match of source.matchAll(/\r\n?|\n/g)) lineStarts.push(match.index + match[0].length)
  }
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (lineStarts[middle]! <= offset) low = middle
    else high = middle - 1
  }
  return { line: low, character: offset - lineStarts[low]! }
}

function rangeAt(source: string, index: number, length: number): Range {
  const before = source.slice(0, index)
  const line = before.split('\n').length - 1
  const lastNewline = before.lastIndexOf('\n')
  const character = index - lastNewline - 1
  return {
    start: { line, character },
    end: { line, character: character + length },
  }
}

/**
 * 0.2 lint switches rules by id and keeps opt-in rules off by default. A
 * configured severity turns its rule on, and `off` turns it off.
 */
function lintRules(severities: NonNullable<AnalyzeOptions['lint']>['severities']): Record<string, 'on' | 'off'> | undefined {
  if (!severities) return undefined
  const entries = Object.entries(severities)
  // A severity for a code that is no 0.2 rule (an include or table finding of the server) is not passed on.
  const known = entries.filter(([id]) => isLintRule(id))
  if (known.length === 0) return undefined
  return Object.fromEntries(known.map(([id, severity]) => [id, severity === 'off' ? 'off' : 'on']))
}

/** What `fix` needs of the lint settings to rewrite exactly the findings lint reports (C2-T-049). */
export function fixOptions(settings: AnalyzeOptions['lint']): Omit<LintOptions, 'includes'> {
  const rules = lintRules(settings?.severities)
  return {
    ...(settings?.platforms?.length ? { platforms: settings.platforms } : {}),
    ...(settings?.extensions?.includes('semantic-span') ? { extensions: semanticSpan().extensions } : {}),
    ...(rules ? { rules: rules as LintOptions['rules'] } : {}),
    ...(settings?.upgrade === true ? { upgrade: true } : {}),
  }
}

function ruleOptedIn(severities: NonNullable<AnalyzeOptions['lint']>['severities'], id: string): boolean {
  const severity = severities?.[id]
  return severity !== undefined && severity !== 'off'
}

// An engine without the `upgrade` option predates C2-W-156 and runs the migration rules unasked.
function lintWithUpgrade(source: string, options: LintOptions, upgrade: boolean): EngineDiagnostic[] {
  if (!upgrade) return lint(source, options)
  try {
    return lint(source, { ...options, upgrade: true } as LintOptions)
  } catch (error) {
    if (error instanceof CarveOptionError && error.option === 'upgrade') return lint(source, options)
    throw error
  }
}

const lintRuleIds = new Map<string, boolean>()

function isLintRule(id: string): boolean {
  let known = lintRuleIds.get(id)
  if (known === undefined) {
    try {
      lint('', { rules: { [id]: 'on' } as LintOptions['rules'] })
      known = true
    } catch (error) {
      if (!(error instanceof CarveOptionError)) throw error
      known = false
    }
    lintRuleIds.set(id, known)
  }
  return known
}

/** `:line` of a byte offset in an included file, 1-based, when the file was read. */
function childLineSuffix(source: string | undefined, byteOffset: number | undefined): string {
  if (source === undefined || byteOffset === undefined) return ''
  return `:${byteRange(source, byteOffset, byteOffset).start.line + 1}`
}
