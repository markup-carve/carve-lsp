import { MarkupKind, type Hover, type Position } from 'vscode-languageserver-types'
import type { IncludeOptions } from './includes.js'
import { snippetHover } from './snippets.js'
import {
  type BlockNode,
  type Document,
  type InlineNode,
  type Position as SourcePosition,
} from './engine.js'
import { astColumnToCharacter, characterToAstColumn, sourceLines } from './position.js'
import { crossrefTargetById, type CaptionTarget } from './captions.js'
import { colonFenceHover } from './colon-fences.js'
import { walkNodes, type AstNode } from './ast-walk.js'
import { anchorHeadingId, crossrefScopeNodes } from './crossref-scope.js'
import { resolvedDocument } from './parse-cache.js'
import { CrossrefModel } from './crossref-model.js'
import { legacyCitationGroups } from './legacy-citation-groups.js'
import { tableHelpAt, type LineHelp } from './table-hover.js'

interface HoverRule {
  pattern: RegExp
  contents: string
}

const HEADING_HELP = '**Heading**\n\n`=` through `======` create section headings. `#` through `######` are read the same way.'
const CITATION_HELP = '**Citation**\n\nCitation groups reference `[@key]: ...` bibliography entries when the Citations extension is enabled.'

/** Help the AST cannot place: citations, includes and attribute blocks. */
const lexicalRules: HoverRule[] = [
  {
    pattern: /\[@[^\]\n]+\]/g,
    contents: CITATION_HELP,
  },
  {
    pattern: /\{\{[^}\n]+\}\}/g,
    contents: '**Include**\n\nProcessor-level file inclusion. The language server resolves it only in a trusted, explicitly enabled workspace.',
  },
  {
    pattern: /\{[^}\n]+\}/g,
    contents: '**Attributes**\n\nAttach IDs, classes, and key/value pairs with `{#id .class key=value}`.',
  },
]

/** Braced markup guesses for a document that does not parse, tried before attribute blocks. */
const bracedRules: HoverRule[] = [
  {
    pattern: /\{_[^_\n]+_\}/g,
    contents: '**Underline**\n\nCarve underline uses the braced form `{_underlined_}`. A bare underscore is literal text.',
  },
  {
    pattern: /\{~[^~\n]+~\}/g,
    contents: '**Strikethrough**\n\nCarve strikethrough uses the braced form `{~removed~}`. A bare tilde is literal text.',
  },
]

/** Markup guesses, used only when the document does not parse. */
const markupRules: HoverRule[] = [
  {
    pattern: /(?<=^[ \t]*)={1,6}(?= )|#{1,6}/g,
    contents: HEADING_HELP,
  },
  {
    pattern: /\*[^*\n]+\*/g,
    contents: '**Bold**\n\nCarve uses single asterisks for bold text: `*bold*`.',
  },
  {
    pattern: /\/[^/\n]+\//g,
    contents: '**Italic**\n\nCarve uses slashes for italic text: `/italic/`.',
  },
  {
    pattern: /\[[^\]\n]+\]\([^\s)]+(?:\s+"[^"]*")?\)/g,
    contents: '**Link**\n\nInline links use `[label](url)`.',
  },
  {
    pattern: /!\[[^\]\n]*\]\([^\s)]+(?:\s+"[^"]*")?\)/g,
    contents: '**Image**\n\nImages use `![alt](url)` and can be followed by captions.',
  },
  {
    pattern: /`[^`\n]+`/g,
    contents: '**Inline Code**\n\nBackticks mark inline code spans.',
  },
]

export function hoverAt(source: string, position: Position, includes?: IncludeOptions): Hover | null {
  const fence = colonFenceHover(source, position)
  if (fence) return fence
  const snippet = snippetHover(source, position, includes)
  if (snippet) return snippet
  const lines = sourceLines(source)

  let rules = lexicalRules
  try {
    // Line endings normalized, as the merge reads them, so a node keeps its merged twin.
    const doc = resolvedDocument(source.replace(/\r\n?/g, '\n'))
    let model: CrossrefModel | undefined
    const hover = astHoverAt(doc, position, lines, () => (model ??= CrossrefModel.of(doc, source, includes)))
    if (hover) return hover
  } catch {
    // Guess at markup only for documents that do not parse.
    rules = [...bracedRules, ...lexicalRules, ...markupRules]
  }

  const line = lines[position.line]
  if (line === undefined) return null

  for (const rule of rules) {
    rule.pattern.lastIndex = 0
    for (const match of line.matchAll(rule.pattern)) {
      const start = match.index ?? 0
      const end = start + match[0].length
      if (position.character < start || position.character > end) continue
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: rule.contents,
        },
        range: {
          start: { line: position.line, character: start },
          end: { line: position.line, character: end },
        },
      }
    }
  }

  return null
}

/** `crossref` gives the model crossrefs resolve in, the merged document when includes merge; built only for a crossref. */
function astHoverAt(doc: Document, position: Position, lines: string[], crossref: () => CrossrefModel): Hover | null {
  // The request counts UTF-16 code units and the AST may count codepoints, so
  // the cursor converts once here and every comparison below stays in the
  // parser's unit. The range converts back on the way out.
  const cursor: Position = {
    line: position.line,
    character: characterToAstColumn(lines[position.line] ?? '', position.character) - 1,
  }
  const matches: AstMatch[] = []
  // A crossref's help depends on what the id NAMES, so the whole document is in
  // scope for it while every other rule reads one node. It is looked up through
  // this resolver rather than from inside the inline walk.
  // A heading that carries the id wins it, as in definition and references (the engine renders the heading).
  const resolveRef: RefResolver = (id, node) => {
    const model = crossref()
    // A reference in a shadowed snippet body or an unreferenced footnote renders nothing.
    if (model.merged && !model.anchored(node as AstNode)) return null
    const tree = model.targets
    return documentHeadingIds(tree).has(id) ? null : crossrefTargetById(tree, id)
  }
  // Every node, footnote bodies and line blocks included.
  walkNodes(doc, (node) => {
    if (node.type === 'document') return
    // Only a node under the cursor can match; building help text for the rest
    // resolved every crossref in the document on each hover.
    const pos = node.pos as SourcePosition | undefined
    if (!pos || !contains(pos, cursor)) return
    const contents = blockContents(node as unknown as BlockNode) ?? inlineContents(node as unknown as InlineNode, resolveRef)
    addMatch(matches, node, pos, cursor, contents)
  })
  matches.sort((a, b) => spanSize(a.pos) - spanSize(b.pos))
  const match = matches[0]
  if (!match) return null
  const finer = finerHelp(match, matches, lines, position)
  if (finer) {
    return {
      contents: { kind: MarkupKind.Markdown, value: finer.contents },
      range: { start: { line: position.line, character: finer.start }, end: { line: position.line, character: finer.end } },
    }
  }
  return {
    contents: {
      kind: MarkupKind.Markdown,
      value: match.contents,
    },
    range: toRange(match.pos, lines),
  }
}

interface AstMatch { node: AstNode; pos: SourcePosition; contents: string }

/** Help the node's own is too coarse for: marks and keys of a table, and a citation, which reads as a mention. */
function finerHelp({ node }: AstMatch, matches: readonly AstMatch[], lines: string[], position: Position): LineHelp | undefined {
  if (node.type === 'table') return tableHelpAt(node, lines, position.line, position.character)
  if (node.type !== 'mention' || matches.some((match) => ['link', 'image', 'span'].includes(match.node.type ?? ''))) return undefined
  for (const { index, body } of legacyCitationGroups(lines[position.line] ?? '')) {
    const end = index + body.length + 2
    if (position.character >= index && position.character < end) return { contents: CITATION_HELP, start: index, end }
  }
  return undefined
}

function addMatch(
  matches: AstMatch[],
  node: AstNode,
  pos: SourcePosition | undefined,
  position: Position,
  contents: string | null,
): void {
  if (!contents || !pos || !contains(pos, position)) return
  matches.push({ node, pos, contents })
}

function blockContents(node: BlockNode): string | null {
  switch (node.type) {
    case 'heading':
      return HEADING_HELP
    case 'code_block':
      return '**Code Block**\n\nTriple backtick fences create verbatim code blocks.'
    case 'raw_block':
      return '**Raw Block**\n\nRaw passthrough blocks render only for matching output formats.'
    case 'block_quote':
      return '**Block Quote**\n\nLines beginning with `>` create quoted blocks.'
    case 'list':
      return '**List**\n\nUse bullets, task markers, or ordered markers for lists.'
    case 'table':
      return '**Table**\n\nPipe-delimited rows create tables.'
    case 'admonition':
      return '**Admonition**\n\nTyped `:::` fences create admonition blocks.'
    case 'div':
      return '**Div**\n\nBare `:::` fences create generic container blocks.'
    case 'figure_group':
      return (
        '**Composite Figure**\n\nA bare `::: figure` fence is one figure of ordered panels. ' +
        'The `^ ` line after the closing fence captions the whole group. ' +
        'An opener carrying a title or a `[label]` stays a generic container instead.'
      )
    default:
      return null
  }
}

function inlineContents(node: InlineNode, resolveRef: RefResolver): string | null {
  switch (node.type) {
    case 'strong':
      return '**Bold**\n\nCarve uses single asterisks for bold text: `*bold*`.'
    case 'emphasis':
      return '**Italic**\n\nCarve uses slashes for italic text: `/italic/`.'
    case 'underline':
      return '**Underline**\n\nCarve underline uses the braced form `{_underlined_}`. A bare underscore is literal text.'
    case 'strike':
      return '**Strikethrough**\n\nCarve strikethrough uses the braced form `{~removed~}`. A bare tilde is literal text.'
    case 'subscript':
      return '**Subscript**\n\nCarve subscript uses the braced form `{,text,}`, e.g. `H{,2,}O`. A bare comma is literal text.'
    case 'superscript':
      return '**Superscript**\n\nCarve superscript uses the braced form `{^text^}`, e.g. `E=mc{^2^}`. A bare caret is literal text.'
    case 'highlight':
      return '**Highlight**\n\nCarve highlight uses the braced form `{=marked=}`. A bare equals sign is literal text.'
    case 'code':
      return '**Inline Code**\n\nBackticks mark inline code spans.'
    case 'literal_inline':
      return '**Inline Literal**\n\nA `!` prefix on a verbatim span renders its content as ordinary prose, without code styling: `` !`/kaet/` ``. Mirrors the `$`-math prefix.'
    case 'link':
      return '**Link**\n\nInline links use `[label](url)` or reference-link syntax.'
    case 'image':
      return '**Image**\n\nImages use `![alt](url)` and can be followed by captions.'
    case 'mention':
      return '**Mention**\n\nMentions use `@name`.'
    case 'tag':
      return '**Tag**\n\nTags use `#name`.'
    case 'span':
      return '**Span**\n\nInline spans use `[text]{attrs}`.'
    case 'xref':
      return crossrefContents(node, resolveRef)
    default:
      return null
  }
}

type RefResolver = (id: string, node: InlineNode) => CaptionTarget | null

// One walk per parsed tree, like the caption index: hover runs on every cursor move.
const headingIdsByDoc = new WeakMap<Document, Set<string>>()

function documentHeadingIds(doc: Document): Set<string> {
  const cached = headingIdsByDoc.get(doc)
  if (cached) return cached
  const ids = new Set<string>()
  headingIdsByDoc.set(doc, ids)
  for (const node of crossrefScopeNodes(doc)) {
    if (node.type !== 'heading') continue
    const id = anchorHeadingId(doc, node as { attrs?: { id?: string }; generatedId?: string })
    if (id) ids.add(id)
  }
  return ids
}

/**
 * A `</#id>` used to fall through this switch entirely, so the LEXICAL rules
 * above took it and reported the `#` inside the reference as a heading marker.
 * It now says what the reference resolves to, which for a composite figure's
 * panel is the group's number plus its letter (PART 9 §4c).
 *
 * A heading target keeps the generic wording: the heading's own text is what
 * the reference renders, and it is already on screen.
 */
function crossrefContents(node: InlineNode, resolveRef: RefResolver): string {
  const generic =
    '**Cross-reference**\n\nA `</#id>` reference links to the heading or captioned host carrying that id.'
  const id = (node as { key?: unknown }).key
  if (typeof id !== 'string') return generic
  const target = resolveRef(id, node)
  if (!target) return generic
  if (target.text === null) {
    return (
      '**Cross-reference**\n\nAn unnumbered ' + target.kind + '. It is an anchor, but it drew no ' +
      'number, so this reference has no caption text to render.'
    )
  }
  return '**Cross-reference**\n\nResolves to **' + target.text + '** (' + target.kind + ').'
}

function contains(pos: SourcePosition, position: Position): boolean {
  if (
    pos.startColumn === undefined ||
    pos.endColumn === undefined ||
    position.line + 1 < pos.startLine ||
    position.line + 1 > pos.endLine
  ) {
    return false
  }
  if (position.line + 1 === pos.startLine && position.character + 1 < pos.startColumn) return false
  if (position.line + 1 === pos.endLine && position.character + 1 > pos.endColumn) return false
  return true
}

function toRange(pos: SourcePosition, lines: string[]) {
  return {
    start: {
      line: pos.startLine - 1,
      character: astColumnToCharacter(lines[pos.startLine - 1] ?? '', pos.startColumn ?? 1),
    },
    end: {
      line: pos.endLine - 1,
      character: astColumnToCharacter(lines[pos.endLine - 1] ?? '', pos.endColumn ?? 1),
    },
  }
}

function spanSize(pos: SourcePosition): number {
  if (pos.startOffset !== undefined && pos.endOffset !== undefined) return pos.endOffset - pos.startOffset
  return (pos.endLine - pos.startLine) * 1000 + ((pos.endColumn ?? 1) - (pos.startColumn ?? 1))
}
