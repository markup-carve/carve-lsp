import { createHighlighterCoreSync } from '@shikijs/core'
import { createJavaScriptRegexEngine } from '@shikijs/engine-javascript'
import { carveGrammarSource } from './carve-grammar.js'

/** One TextMate token of a line: UTF-16 offsets into the line and its scopes, outermost first. */
export interface GrammarToken {
  line: number
  start: number
  end: number
  scopes: string[]
}

interface LineState {
  equals(other: LineState): boolean
  /** The state around the innermost open rule; null at the root. */
  pop(): LineState | null
}

interface LineGrammar {
  tokenizeLine(line: string, state: LineState | null): { tokens: { startIndex: number; endIndex: number; scopes: string[] }[]; ruleStack: LineState }
}

// Pure JavaScript: the regex engine compiles Oniguruma patterns to RegExp, so no WASM
// and no Node.js built-in is reached. Compiled patterns are cached by their source.
const engine = createJavaScriptRegexEngine({ forgiving: true })

/** While set, scanners record their patterns here and match nothing. */
let recording: Set<string> | undefined

/** Scanners compile on their first search, so that `warmGrammar` can list the patterns first. */
const lazyEngine: typeof engine = {
  createString: engine.createString,
  createScanner(patterns) {
    let scanner: ReturnType<typeof engine.createScanner> | undefined
    return {
      findNextMatchSync(string, start, options) {
        if (recording) {
          for (const pattern of patterns) if (typeof pattern === 'string') recording.add(pattern)
          return null
        }
        scanner ??= engine.createScanner(patterns)
        return scanner.findNextMatchSync(string, start, options)
      },
    }
  },
}

let grammar: LineGrammar | undefined

function carveGrammar(): LineGrammar {
  if (!grammar) {
    // Embedded fence languages are not loaded: a code body carries no semantic token anyway.
    const highlighter = createHighlighterCoreSync({
      langs: [{ ...JSON.parse(carveGrammarSource), name: 'carve' }],
      themes: [],
      engine: lazyEngine,
    })
    grammar = highlighter.getLanguage('carve') as unknown as LineGrammar
  }
  return grammar
}

const WARM_SLICE_MS = 10
const nextTask = () => new Promise<void>((resolve) => { setTimeout(resolve, 0) })

/** Compiles the patterns a first line needs, yielding between short slices so requests are answered meanwhile. */
export async function warmGrammar(): Promise<void> {
  await nextTask()
  const grammar = carveGrammar()
  await nextTask()
  const patterns = new Set<string>()
  recording = patterns
  try {
    grammar.tokenizeLine('', null)
  } finally {
    recording = undefined
  }
  let sliceEnd = 0
  for (const pattern of patterns) {
    if (Date.now() >= sliceEnd) {
      await nextTask()
      sliceEnd = Date.now() + WARM_SLICE_MS
    }
    // The search makes the JavaScript engine compile the RegExp too.
    engine.createScanner([pattern]).findNextMatchSync('\n', 0, 0)
  }
}

type LineTokens = { start: number; end: number; scopes: string[] }[]

/** A tokenized source: per line its key (see `lineKeys`), its tokens and the grammar state after it. */
interface Tokenized {
  keys: string[]
  tokens: LineTokens[]
  states: (LineState | ParagraphState)[]
}

// The last few sources, so an edit re-tokenizes only from its first changed line
// up to where the grammar state meets the previous run again.
const recent: Tokenized[] = []
const RECENT = 8

/** Forgets the recent sources; the next call tokenizes from the first line. */
export function clearGrammarCache(): void {
  recent.length = 0
}

const sameRules = (a: LineState | null, b: LineState | null) => a === b || (a !== null && b !== null && a.equals(b))

/**
 * The state inside a paragraph that holds a directive line. Such a line may lack the prefix of its container, where the
 * grammar would close the container, or keep it and drop an open comment. So the two are carried apart.
 */
class ParagraphState {
  constructor(
    /** The grammar state for the line below the paragraph. */
    readonly containers: LineState,
    /** The state of the paragraph's inline text, read outside any container. */
    readonly inline: LineState,
  ) {}
}

type State = LineState | ParagraphState | null

const sameState = (a: State, b: State) => a instanceof ParagraphState || b instanceof ParagraphState
  ? a instanceof ParagraphState && b instanceof ParagraphState && sameRules(a.containers, b.containers) && sameRules(a.inline, b.inline)
  : sameRules(a, b)

const isInclude = (token: LineTokens[number]) => token.scopes.some((scope) => scope.startsWith('meta.directive.include'))

function tokenizeLine(text: string, state: LineState | null): { tokens: LineTokens; state: LineState } {
  const result = carveGrammar().tokenizeLine(text, state)
  // The last token of a line reaches one past its end, over the line feed.
  const tokens = result.tokens
    .map((token) => ({ start: token.startIndex, end: Math.min(token.endIndex, text.length), scopes: token.scopes }))
    .filter((token) => token.end > token.start)
  return { tokens, state: result.ruleStack }
}

/** A line that is no directive. The grammar takes an include only at the end of its line, so a letter there makes it text. */
function tokenizeText(text: string, state: LineState | null): { tokens: LineTokens; state: LineState } {
  const read = tokenizeLine(text, state)
  if (!read.tokens.some(isInclude)) return read
  const { tokens, state: below } = tokenizeLine(`${text}x`, state)
  return { tokens: clip(tokens, 0, text.length), state: below }
}

const clip = (tokens: LineTokens, from: number, to: number): LineTokens => tokens
  .map((token) => ({ ...token, start: Math.max(token.start, from), end: Math.min(token.end, to) }))
  .filter((token) => token.end > token.start)

let prose: LineState | undefined
/** The state inside a paragraph outside any container, with nothing open. */
const proseState = () => prose ??= tokenizeLine('x', null).state

/** Text that opens no paragraph for the grammar, so the state after it holds the containers alone. */
const NO_PROSE = '{{x y}}'

/** The first line of a paragraph, whose text starts at `start`. */
function tokenizeParagraphStart(text: string, { start, open }: ParagraphLine, state: LineState | null): { tokens: LineTokens; state: ParagraphState } {
  const containers = tokenizeLine(text.slice(0, start) + NO_PROSE, state).state
  return { tokens: tokenizeText(text, state).tokens, state: new ParagraphState(containers, open ? tokenizeText(text.slice(start), proseState()).state : proseState()) }
}

const MARKERS = /^[ \t]*(?:>(?:[ \t]+|$))*/

/**
 * A further line of a paragraph: its text is read outside the containers, and a quote around it adds its markers.
 * A lazy line leaves the containers as they are; a `repeated` one, which has the markers of the quote, moves them on as the grammar does.
 * An open comment covers the markers as well, and then the line does neither.
 */
function tokenizeParagraphLine(text: string, line: ParagraphLine, state: ParagraphState): { tokens: LineTokens; state: ParagraphState } {
  const prefix = MARKERS.exec(text)![0].length
  const marked = line.quote !== 'none' && text.slice(0, prefix).includes('>') && sameRules(state.inline, proseState())
  // The grammar takes a comment line only at the start of its line.
  const comment = marked && text.startsWith('%%', prefix)
  const inline = tokenizeText(comment ? ' '.repeat(prefix) + text.slice(prefix) : text, state.inline)
  const below = line.open ? inline.state : proseState()
  if (!marked) return { tokens: inline.tokens, state: new ParagraphState(state.containers, below) }
  const contained = tokenizeLine(comment ? text : `${text.slice(0, prefix)}x`, state.containers)
  return {
    tokens: [...clip(contained.tokens, 0, prefix), ...clip(inline.tokens, prefix, text.length)],
    state: new ParagraphState(line.quote === 'repeated' ? contained.state : state.containers, below),
  }
}

const PATH = String.raw`(?:“[^”]+”|"(?:\\.|[^"\\])+"|[^ #@}"“]+)`
const QUOTED = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'`
// The two value forms exclude each other, so many options cannot backtrack exponentially.
const OPTION = String.raw`(?: *@[A-Za-z_][A-Za-z0-9_-]*(?::(?:${QUOTED}|(?!${QUOTED})[^@} \t]+(?=[@} \t])))?)`
/** A directive whose section follows an option (C2-B-206), which the grammar does not read. */
const LATE_SECTION = new RegExp(String.raw`(\{\{ +${PATH}${OPTION}+ *)(#[A-Za-z0-9_][A-Za-z0-9_-]*)${OPTION}* +\}\}[ \t]*$`, 'y')

/** Whether `tokens` are those of `fresh`, inside any further containers. */
const readsAs = (tokens: LineTokens, fresh: LineTokens) => tokens.length === fresh.length &&
  fresh.every((token, at) => token.start === tokens[at]!.start && token.scopes.every((scope) => tokens[at]!.scopes.includes(scope)))

/** A directive line in the grammar's state. Where that is wrong, as in a comment the engine never opened, the innermost rules are closed until it fits. */
function tokenizeInclude(text: string, state: LineState | null): { tokens: LineTokens; state: LineState } {
  const read = tokenizeLine(text, state)
  if (read.tokens.some(isInclude)) return read
  const fresh = tokenizeLine(text, null)
  if (!fresh.tokens.some(isInclude)) return read
  for (let outer = state?.pop() ?? null; outer; outer = outer.pop()) {
    const inner = tokenizeLine(text, outer)
    if (readsAs(inner.tokens, fresh.tokens)) return inner
  }
  return fresh
}

/** A directive line. The grammar sees blanks for a late section, which then gets the scope of a section. */
function tokenizeDirective(text: string, open: number, state: LineState | null): { tokens: LineTokens; state: LineState } {
  LATE_SECTION.lastIndex = open
  const late = LATE_SECTION.exec(text)
  if (!late) return tokenizeInclude(text, state)
  const start = late.index + late[1]!.length
  const end = start + late[2]!.length
  const read = tokenizeInclude(text.slice(0, start) + ' '.repeat(end - start) + text.slice(end), state)
  const tokens = read.tokens.flatMap((token) => token.end <= start || token.start >= end ? [token] : [
    { ...token, end: start },
    { start: Math.max(token.start, start), end: Math.min(token.end, end), scopes: [...token.scopes, 'entity.name.section.include.carve'] },
    { ...token, start: end },
  ].filter((piece) => piece.end > piece.start))
  return { tokens, state: read.state }
}

// A line feed cannot occur in a line, so what follows one keeps the readings of one text apart.
const AS_TEXT = '\nt'
const AS_DIRECTIVE = '\nd'
const AS_PARAGRAPH_START = '\np'
const AS_PARAGRAPH_LINE = '\nc'

/** How to read one line of a paragraph that holds a directive line. */
interface ParagraphLine {
  /** Where the text of the paragraph starts; 0 below its first line. */
  start: number
  /** Whether an inline construct reaches the next line. */
  open: boolean
  /** Whether the line has the marker of a quote around the paragraph, and whether that quote stands outside any list item. */
  quote: 'none' | 'around' | 'repeated'
}

/** The column after `text`, with tabs to every fourth column. */
function columnAfter(text: string): number {
  let column = 0
  for (const char of text.replace('\uFEFF', '')) column += char === '\t' ? 4 - column % 4 : 1
  return column
}

function paragraphKeys(lines: readonly string[], { first, start, last, runs, quote: around }: ParagraphSpan): string[] {
  const open = new Set<number>()
  for (const run of runs) for (let line = run.first; line < run.last; line++) open.add(line)
  const quoteAt = around ? columnAfter(lines[around.line]!.slice(0, around.start)) : Infinity
  return lines.slice(first, last + 1).map((text, at) => {
    const marker = at > 0 ? /^[ \t]*(?=>)/.exec(text) : null
    // A quote in a list item goes on only at its own column; further left a `>` is text.
    const quote = !around || !marker ? 'none' : !around.inItem ? 'repeated' : columnAfter(marker[0]) >= quoteAt ? 'around' : 'none'
    const line: ParagraphLine = { start: at === 0 ? start : 0, open: open.has(first + at), quote }
    return text + (at === 0 ? AS_PARAGRAPH_START : AS_PARAGRAPH_LINE) + JSON.stringify(line)
  })
}

/** The cache key of each line: its text, and how to read it where that depends on the tree. */
function lineKeys(lines: readonly string[], includes: readonly IncludeSpan[] | undefined, paragraphs: readonly ParagraphSpan[]): string[] {
  if (!includes) return [...lines]
  const keys = lines.map((text) => text.includes('{{ ') ? text + AS_TEXT : text)
  for (const paragraph of paragraphs) {
    const { first, last } = paragraph
    if (!lines.slice(first, last + 1).some((text) => text.includes('{{ '))) continue
    paragraphKeys(lines, paragraph).forEach((key, at) => { keys[first + at] = key })
  }
  for (const [line, open] of directiveLines(lines, includes)) keys[line] = `${lines[line]}${AS_DIRECTIVE}${open}`
  return keys
}

function tokenizeKey(key: string, state: State): { tokens: LineTokens; state: LineState | ParagraphState } {
  const cut = key.indexOf('\n')
  const text = cut < 0 ? key : key.slice(0, cut)
  const how = key.slice(cut + AS_TEXT.length)
  if (state instanceof ParagraphState && key.startsWith(AS_PARAGRAPH_LINE, cut)) return tokenizeParagraphLine(text, JSON.parse(how) as ParagraphLine, state)
  const rules = state instanceof ParagraphState ? state.containers : state
  if (cut < 0) return tokenizeLine(text, rules)
  if (key.startsWith(AS_DIRECTIVE, cut)) return tokenizeDirective(text, Number(how), rules)
  if (key.startsWith(AS_PARAGRAPH_START, cut)) return tokenizeParagraphStart(text, JSON.parse(how) as ParagraphLine, rules)
  return tokenizeText(text, rules)
}

function tokenize(keys: string[]): Tokenized {
  let previous: Tokenized | undefined
  let prefix = 0
  for (const candidate of recent) {
    let common = 0
    const limit = Math.min(candidate.keys.length, keys.length)
    while (common < limit && candidate.keys[common] === keys[common]) common++
    if (!previous || common > prefix) [previous, prefix] = [candidate, common]
  }
  if (previous && prefix === keys.length && prefix === previous.keys.length) return previous
  const out: Tokenized = { keys, tokens: [], states: [] }
  for (let line = 0; line < prefix; line++) {
    out.tokens.push(previous!.tokens[line]!)
    out.states.push(previous!.states[line]!)
  }
  let suffix = 0
  if (previous) {
    const limit = Math.min(previous.keys.length, keys.length) - prefix
    while (suffix < limit && previous.keys[previous.keys.length - 1 - suffix] === keys[keys.length - 1 - suffix]) suffix++
  }
  const shift = previous ? previous.keys.length - keys.length : 0
  let state: State = prefix > 0 ? out.states[prefix - 1]! : null
  for (let line = prefix; line < keys.length; line++) {
    if (previous && line >= keys.length - suffix) {
      const old = line + shift
      if (sameState(state, old > 0 ? previous.states[old - 1]! : null)) {
        for (let rest = line; rest < keys.length; rest++) {
          out.tokens.push(previous.tokens[rest + shift]!)
          out.states.push(previous.states[rest + shift]!)
        }
        break
      }
    }
    const result = tokenizeKey(keys[line]!, state)
    state = result.state
    out.tokens.push(result.tokens)
    out.states.push(state)
  }
  recent.unshift(out)
  recent.length = Math.min(recent.length, RECENT)
  return out
}

/** 0-based lines of an include: its span also covers attribute and comment lines above, and a caption from `caption` on. */
export interface IncludeSpan {
  first: number
  /** UTF-16 offset of the node in its first line. */
  start: number
  last: number
  caption?: number
}

/** 0-based lines of a paragraph, and the UTF-16 offset of its text in the first one. */
export interface ParagraphSpan {
  first: number
  start: number
  last: number
  /** The lines of the inline constructs that span more than one. */
  runs: readonly { first: number; last: number }[]
  /** The outermost quote around it: where its first marker is, and whether a list item or the like holds the quote. */
  quote?: { line: number; start: number; inItem: boolean }
}

// Below a directive only container prefixes of a continuation line can precede the comment.
const COMMENT_LINE = /^[ \t>]*%%/

/** The directive line of each include and where the directive opens: the last line before the caption that is no comment. */
function directiveLines(lines: readonly string[], includes: readonly IncludeSpan[]): Map<number, number> {
  const directives = new Map<number, number>()
  for (const { first, start, last, caption } of includes) {
    let line = caption === undefined ? last : caption - 1
    while (line > first && (COMMENT_LINE.test(lines[line]!) || !lines[line]!.includes('{{ '))) line--
    // A label or a list attribute before the directive may hold braces too; below attribute lines there is neither.
    const open = lines[line]!.indexOf('{{ ', line === first ? start : 0)
    if (open >= 0) directives.set(line, open)
  }
  return directives
}

/**
 * TextMate tokens of every line of `source`, from the carve-grammars grammar pinned in carve-grammar.ts.
 * With `includes`, only the directives of those includes get include scopes. With `paragraphs` too, a directive line that
 * continues one of them leaves the containers around it open.
 */
export function grammarTokens(source: string, includes?: readonly IncludeSpan[], paragraphs: readonly ParagraphSpan[] = []): GrammarToken[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const { tokens } = tokenize(lineKeys(lines, includes, paragraphs))
  const out: GrammarToken[] = []
  for (let line = 0; line < tokens.length; line++) {
    for (const token of tokens[line]!) out.push({ line, start: token.start, end: token.end, scopes: token.scopes })
  }
  return out
}
