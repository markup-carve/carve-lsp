import { footnoteEntries } from './tree.js'
import { SEMANTIC_SPAN_EXTENSION_NAMES } from './semantic-span-names.js'
import {
  CompletionItemKind,
  type CompletionItem,
  type Position,
} from 'vscode-languageserver-types'
import { parse, type Document } from './engine.js'
import { normalizeLabel } from './reference-sites.js'
import { astOffsetToIndex } from './position.js'
import { captionTargets, type CaptionTarget } from './captions.js'
import { walkNodes } from './ast-walk.js'
import { anchorHeadingId, crossrefScopeNodes } from './crossref-scope.js'
import type { IndexedToken } from './workspace-index.js'
import { resolvedDocument } from './parse-cache.js'
import type { IncludeOptions } from './includes.js'
import { snippetCompletions } from './snippets.js'
import { CrossrefModel } from './crossref-model.js'

/** The eight canonical admonition kinds (grammar PART 9 §12, Tier 1). */
const ADMONITIONS = ['note', 'tip', 'warning', 'danger', 'info', 'success', 'example', 'quote']

/**
 * `figure` is not one of them. It is RESERVED among the `:::` types (PART 9
 * §4c): a BARE `::: figure` opener is one figure of ordered panels, and the same
 * word with a title or a `[label]` is an ordinary container. Offering it beside
 * the eight would say it is a ninth admonition, so it is offered separately and
 * labelled for what it opens.
 */
const FIGURE_GROUP = 'figure'

/** The six kinds that place generated content (PART 12, the engine's GENERATED_CONTENT_KINDS). */
const PLACEMENT_MARKERS = ['toc', 'footnotes', 'references', 'bibliography', 'glossary', 'index']

/** Container extensions: Tier-2 (corpus-pinned) and code-group (Tier-3). `tab` is a panel inside `tabs`. */
const EXTENSION_CONTAINERS = ['details', 'spoiler', 'tabs', 'tab', 'list-table', 'code-group']

/** The non-word container openers: fenced block quote, line block, hard-break block. */
const SYMBOL_CONTAINERS = [
  { value: '>', detail: 'Fenced block quote' },
  { value: '|', detail: 'Line block' },
  { value: '\\', detail: 'Hard-break block' },
]

/** Fence languages worth offering; any word is valid. */
export const CODE_LANGUAGES = ['bash', 'c', 'carve', 'cpp', 'csharp', 'css', 'diff', 'go', 'html', 'java', 'javascript', 'json',
  'kotlin', 'markdown', 'php', 'python', 'ruby', 'rust', 'shell', 'sql', 'swift', 'text', 'toml', 'typescript', 'xml', 'yaml']
/** Languages an extension renders instead of printing as code. */
export const RENDERED_LANGUAGES = ['math', 'mermaid', 'svg']
const RAW_FORMATS = ['=html', '=latex']

/** Semantic span names: core `kbd`, `abbr`, `time`; the rest need the SemanticSpan extension. */
const SEMANTIC_SPANS = [
  { name: 'kbd', detail: 'Semantic span' },
  { name: 'abbr=', detail: 'Semantic span' },
  { name: 'time=', detail: 'Semantic span' },
  ...SEMANTIC_SPAN_EXTENSION_NAMES.map((name) => ({ name, detail: 'Semantic span (SemanticSpan extension)' })),
]

/**
 * Context-aware completions driven by the text immediately before the cursor:
 *   - `::: ` opens a container   -> canonical admonition kinds, and `figure`
 *   - `</#`  cross-reference     -> heading ids in the document
 *   - `[^`   footnote reference  -> defined footnote labels
 *   - `][`   reference link      -> defined link reference labels
 *   - `{{ $` snippet use         -> snippet names, local and from includes
 */
export interface CompletionContext {
  workspaceTokens?: IndexedToken[]
  /** Lets snippet completion see the definitions included files contribute. */
  includes?: IncludeOptions
}

export function completionAt(source: string, position: Position, context: CompletionContext = {}): CompletionItem[] {
  const line = source.split(/\r?\n/)[position.line] ?? ''
  const prefix = line.slice(0, position.character)
  // Inside a name that is already written, the edit replaces its rest too.
  const rest = (pattern: RegExp): number => pattern.exec(line.slice(position.character))?.[0].length ?? 0
  const labels = (open: RegExp, detail: string, names: () => string[]): CompletionItem[] | undefined => {
    const partial = open.exec(prefix)?.[1]
    if (partial === undefined) return undefined
    const known = names()
    // A label may hold spaces, but past one an open bracket is more often plain text.
    if (/\s/.test(partial.trim())) {
      const start = normalizeLabel(partial)
      if (!known.some((name) => normalizeLabel(name).startsWith(start))) return undefined
    }
    const length = rest(LABEL_REST)
    return known.map((name) => completion(name, CompletionItemKind.Reference, partial, position, detail, length))
  }

  let match: RegExpExecArray | null
  if ((match = /:::\s*([\w-]*)$/.exec(prefix))) {
    return [
      ...ADMONITIONS.map((kind) =>
        completion(kind, CompletionItemKind.Keyword, match![1], position, 'Admonition kind'),
      ),
      completion(FIGURE_GROUP, CompletionItemKind.Struct, match![1], position, 'Composite figure'),
      ...PLACEMENT_MARKERS.map((kind) => completion(kind, CompletionItemKind.Constant, match![1], position, 'Placement marker')),
      ...EXTENSION_CONTAINERS.map((kind) => completion(kind, CompletionItemKind.Struct, match![1], position, 'Extension container')),
      ...(match[1] === '' && /\s$/.test(prefix)
        ? SYMBOL_CONTAINERS.map(({ value, detail }) => completion(value, CompletionItemKind.Operator, '', position, detail))
        : []),
    ]
  }
  if ((match = /^(?:[ \t]*>)*[ \t]*`{3,}[ \t]?(=?[\w+#.-]*)$/.exec(prefix)) && !insideCodeBlock(source, position.line)) {
    const partial = match[1]!
    if (partial.startsWith('=')) return RAW_FORMATS.map((format) => completion(format, CompletionItemKind.Value, partial, position, 'Raw format'))
    return [
      ...CODE_LANGUAGES.map((language) => completion(language, CompletionItemKind.Value, partial, position, 'Code language')),
      ...RENDERED_LANGUAGES.map((language) => completion(language, CompletionItemKind.Value, partial, position, 'Code language, rendered by an extension')),
      ...RAW_FORMATS.map((format) => completion(format, CompletionItemKind.Value, partial, position, 'Raw format')),
    ]
  }
  if ((match = /<\/#([^\s>]*)$/u.exec(prefix))) {
    // A crossref reaches a captioned host as well as a heading (PART 9R R4).
    // Offering only heading ids said the others were not targets, which is the
    // reading that made a `</#fig>` naming a figure look like a typo.
    // With a resolver the merge reads normalized line endings: one parse serves both lookups.
    const length = rest(CROSSREF_REST)
    const text = context.includes?.resolver ? source.replace(/\r\n?/g, '\n') : source
    const captions = resolvableCaptionIds(text, context.includes)
    // An id the merge resolved, or left unresolved, renders as it says, whatever else declares it (#745).
    const open = (id: string) => !captions.decided.has(id)
    const workspace = (context.workspaceTokens ?? [])
      // A bare block id is a fragment anchor; a crossref to it renders as literal text (#755).
      .filter((token) => token.declaration && (token.kind === 'heading' || token.xref === true) && open(token.key))
      .map((token) => completion(token.key, CompletionItemKind.Reference, match![1], position, `${token.kind} in workspace`, length))
    return uniqueCompletions([
      ...headingIds(text).filter(open).map((id) =>
        completion(id, CompletionItemKind.Reference, match![1], position, 'Heading id', length),
      ),
      ...captions.items.map(({ id, detail }) =>
        completion(id, CompletionItemKind.Reference, match![1], position, detail, length),
      ),
      ...workspace,
    ])
  }
  const found = labels(/\[\^((?:\\.|[^\\[\]])*)$/u, 'Footnote', () => footnoteLabels(source))
    ?? labels(/\]\[((?:\\.|[^\\[\]@^])(?:\\.|[^\\[\]])*|)$/u, 'Link reference', () => linkReferenceLabels(source))
  if (found) return found
  if ((match = /\[@([\p{L}\p{N}_:.+-]*)$/u.exec(prefix))) {
    const local = citationLabels(source)
    const length = rest(CITATION_CLOSES) > 0 ? rest(CITATION_REST) : 0
    const workspace = (context.workspaceTokens ?? [])
      .filter((token) => token.declaration && token.kind === 'citation')
      .map((token) => token.key)
    return [...new Set([...local, ...workspace])].map((label) =>
      completion(label, CompletionItemKind.Reference, match![1]!, position, 'Citation key', length))
  }
  if (/\{\{ +\$[A-Za-z0-9_-]*$/.test(prefix)) return snippetCompletions(source, position, context.includes)
  // Inside `{{ ... }}` the include completions own the slot; nothing below applies.
  if (prefix.lastIndexOf('{{') > prefix.lastIndexOf('}}')) return []
  // `[My` with a heading `# My Head`: complete the collapsed reference `[My Head][]`.
  if ((match = /(?:^|[^![\\\]])\[([^\s\]\[^@][^\][]*)$/.exec(prefix))) {
    const partial = match[1]!
    const after = line.slice(position.character)
    // `[My](url)`, `[My][ref]` and `[My]{.c}` already say what the brackets are,
    // and in `[My| more]` the edit would strand the rest of the text.
    const close = /^[^\][]*\]/.exec(after)
    if (close && (close[0] !== ']' || /^[([{]/.test(after.slice(1)))) return []
    const closing = after.startsWith(']') ? 1 : 0
    const defined = new Set(linkReferenceLabels(source))
    return headingTitles(source)
      .filter((title) => title.toLowerCase().startsWith(partial.toLowerCase()) && !defined.has(normalizeLabel(title)))
      .map((title) => {
        const item = completion(title, CompletionItemKind.Reference, partial, position, 'Heading link')
        item.textEdit = { range: { start: { line: position.line, character: position.character - partial.length }, end: { line: position.line, character: position.character + closing } }, newText: `${title}][]` }
        item.filterText = title
        return item
      })
  }
  // The partial is the token after the block's last space, so `{.cl` replaces `.cl`.
  if ((match = /\{(?:[^}\n]*\s)?([#.]?[\w-]*)$/.exec(prefix))) {
    const attributes = ['#id', '.class', 'align=', 'valign=', 'width=', 'aligns=', 'valigns=', 'widths=',
      'header-rows=', 'header-cols=', 'footer-rows=', 'body-rows=', 'body-header-rows=', 'body-header-cols=', 'start=', 'type=', 'title=', 'label=']
    // A semantic span is a span's attribute block, `[Tab]{kbd}`.
    const span = prefix[prefix.lastIndexOf('{') - 1] === ']' && !/^[#.]/.test(match[1]!)
    return [
      ...(span ? SEMANTIC_SPANS.map(({ name, detail }) =>
        completion(name, CompletionItemKind.TypeParameter, match![1], position, detail)) : []),
      ...attributes.map((attribute) =>
        completion(attribute, CompletionItemKind.Property, match![1], position, 'Carve attribute')),
    ]
  }
  return []
}

/** What is left of a closed label, and of a closed crossref id, after the cursor. */
const LABEL_REST = /^(?:\\.|[^\\[\]])*(?=\])/u
const CROSSREF_REST = /^[^\s<>]*(?=>)/u
const CITATION_REST = /^[\p{L}\p{N}_:.+-]*/u
const CITATION_CLOSES = /^[^[\]]*\]/

function uniqueCompletions(items: CompletionItem[]): CompletionItem[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    if (seen.has(item.label)) return false
    seen.add(item.label)
    return true
  })
}

function completion(
  value: string,
  kind: CompletionItemKind,
  partial: string,
  position: Position,
  detail: string,
  rest = 0,
): CompletionItem {
  return {
    label: value,
    kind,
    detail,
    // Replace the partial token the user already typed so values containing
    // `-` or `#` are not mangled by the editor's default word range.
    textEdit: {
      range: {
        start: { line: position.line, character: position.character - partial.length },
        end: { line: position.line, character: position.character + rest },
      },
      newText: value,
    },
  }
}

/** Zero-based `line` lies inside a code or raw block that opened on an earlier line. */
function insideCodeBlock(source: string, line: number): boolean {
  let found = false
  const walk = (value: unknown): void => {
    if (found) return
    if (Array.isArray(value)) { value.forEach(walk); return }
    if (!value || typeof value !== 'object') return
    const node = value as { type?: string; pos?: { startLine?: number; endLine?: number } }
    const { startLine, endLine } = node.pos ?? {}
    if ((node.type === 'code_block' || node.type === 'raw_block') && startLine !== undefined && endLine !== undefined && startLine < line + 1 && line + 1 <= endLine) found = true
    for (const [name, child] of Object.entries(value)) if (name !== 'pos' && name !== 'attrs') walk(child)
  }
  try {
    walk(resolvedDocument(source).children)
  } catch {
    return false
  }
  return found
}

/** Nodes the engine leaves out of the text a heading is referenced by. */
const SILENT_NODES = new Set(['comment', 'symbol', 'footnote_ref', 'inline_footnote', 'xref', 'raw_inline'])

/** The text as the source spells it; a node of unknown text leaves a NUL, which no source text holds. */
function plainText(nodes: unknown): string {
  return Array.isArray(nodes)
    ? nodes.map((node: { value?: unknown; source?: unknown; children?: unknown; type?: string; alt?: unknown; href?: unknown; text?: unknown; name?: unknown; target?: unknown; kind?: unknown }) => {
      if (node.type === 'soft_break' || node.type === 'hard_break') return ' '
      if (SILENT_NODES.has(String(node.type))) return ''
      if (node.type === 'mention' && node.kind === 'user') return `@${String(node.target)}`
      if (node.type === 'tag') return `#${String(node.name)}`
      const text = node.type === 'image' ? node.alt : node.type === 'autolink' ? node.text ?? node.href : node.value ?? node.source
      return typeof text === 'string' ? text : Array.isArray(node.children) ? plainText(node.children) : '\0'
    }).join('')
    : ''
}

/** Whether `[title][]` below the heading is a link to it: its label is inline content (C2-I-084), so a literal `*` could be markup. */
function reaches(heading: string, title: string): boolean {
  // A heading written exactly as its text holds no markup and no escape.
  if (!/[[\]]/.test(title) && heading.replace(/^#+[ \t]+/, '').trim() === title) return true
  const last = parse(`${heading}\n\n[${title}][]`).children.at(-1) as { children?: Array<{ type?: string; href?: string }> } | undefined
  const [link, ...rest] = last?.children ?? []
  return link?.type === 'link' && link.href !== undefined && rest.length === 0
}

/** Heading texts that a collapsed reference `[Text][]` can spell. */
function headingTitles(source: string): string[] {
  const titles: string[] = []
  try {
    // The implicit `[Heading][]` index declines headings under a block quote (PART 9R R1).
    walkNodes(resolvedDocument(source), (node) => {
      if (node.type === 'block_quote') return false
      if (node.type !== 'heading') return
      const text = plainText(node.children)
      if (text.includes('\0')) return
      const title = normalizeLabel(text)
      const pos = node.pos as { startOffset: number; endOffset: number } | undefined
      if (title && pos && reaches(source.slice(astOffsetToIndex(source, pos.startOffset), astOffsetToIndex(source, pos.endOffset)), title)) titles.push(title)
    })
  } catch {
    return []
  }
  return [...new Set(titles.filter((title) => title !== ''))]
}

function headingIds(source: string): string[] {
  const ids: string[] = []
  try {
    const doc = resolvedDocument(source)
    for (const node of crossrefScopeNodes(doc)) {
      const id = node.type === 'heading' ? anchorHeadingId(doc, node as { attrs?: { id?: string }; generatedId?: string }) : undefined
      if (id) ids.push(id)
    }
  } catch {
    // Parsing may fail mid-edit; offer no ids rather than throwing.
  }
  return [...new Set(ids)]
}

type CaptionIds = { items: Array<{ id: string; detail: string }>, decided: ReadonlySet<string> }

/**
 * The caption ids a `</#…>` can actually RESOLVE, each with what it resolves to
 * - "Figure 2" beside "Figure 2a", so the list distinguishes a group from its
 * panels without the author having to remember which is which.
 *
 * A host that drew NO number is left out. Its id is a real anchor, and a
 * `[text](#id)` fragment link reaches it, but a CROSSREF to it renders as
 * literal text (PART 9 §4c: an unnumbered group's panels are anchors, not
 * caption crossref targets). Every heading id this list offers resolves, and a
 * caption id that did not would be the one entry that quietly does not work.
 */
function resolvableCaptionIds(source: string, includes: IncludeOptions | undefined): CaptionIds {
  try {
    // `source` arrives with normalized line endings, as the merge reads them, so root nodes keep their merged twins.
    const root = resolvedDocument(source)
    const targets = captionTargets(root)
    const model = CrossrefModel.of(root, source, includes)
    // Without a merge an unnumbered host stays open: another file may declare the id.
    const ids = model.merged ? captionedIds(root, targets) : new Set(targets.flatMap((target) => target.text === null ? [] : [target.id]))
    // Each root id labelled as hover and the render resolve it in the merged document (#745): an included host or
    // heading may win the id, and includes may number a host, unnumbered standalone, or change its caption text.
    const items: Array<{ id: string; detail: string }> = []
    for (const id of ids) {
      const target = model.target(id, true)
      if (target?.kind === 'caption') items.push({ id, detail: `${target.node.text} (${target.node.kind})` })
      else if (target?.kind === 'heading') items.push({ id, detail: 'Heading id' })
    }
    // A host only an include numbers, a code include's listing among them, exists in the merged tree alone.
    const decided = new Set(ids)
    for (const host of captionTargets(model.targets)) {
      if (host.text === null || decided.has(host.id)) continue
      decided.add(host.id)
      const target = model.target(host.id, true)
      if (target?.kind === 'caption') items.push({ id: host.id, detail: `${target.node.text} (${target.node.kind})` })
      else if (target?.kind === 'heading') items.push({ id: host.id, detail: 'Heading id' })
    }
    return { items, decided }
  } catch {
    // Parsing may fail mid-edit; offer no ids rather than throwing.
    return { items: [], decided: new Set() }
  }
}

// The ids of every captioned root host, numbered or not, in document order.
function captionedIds(root: Document, targets: readonly CaptionTarget[]): Set<string> {
  const ids = new Set(targets.map((target) => target.id))
  walkNodes(root, (node) => {
    const id = (node.attrs as { id?: string } | undefined)?.id
    if (id !== undefined && node.caption !== undefined) ids.add(id)
  })
  return ids
}

function footnoteLabels(source: string): string[] {
  try {
    const doc: Document = resolvedDocument(source)
    return footnoteEntries(doc).map(([label]) => label)
  } catch {
    return []
  }
}

/** The labels a reference can name link definitions by. After a space, `^` and `@` open a label instead of a note or a mention. */
function linkReferenceLabels(source: string): string[] {
  const labels = new Set<string>()
  if (!source.includes(']:')) return []
  try {
    walkNodes(resolvedDocument(source), (node) => {
      if (node.type === 'link_reference_definition' && typeof node.key === 'string') labels.add(/^[\^@]/.test(node.key) ? ` ${node.key}` : node.key)
    })
  } catch {
    // Parsing may fail mid-edit; offer no labels rather than throwing.
  }
  return [...labels]
}

function citationLabels(source: string): string[] {
  const labels = new Set<string>()
  for (const line of source.split(/\r?\n/)) {
    const match = /^\s{0,3}\[@([^\]]+)\]:/.exec(line)
    if (match) labels.add(match[1]!)
  }
  return [...labels]
}
