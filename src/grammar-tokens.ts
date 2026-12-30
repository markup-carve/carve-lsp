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
  states: LineState[]
}

// The last few sources, so an edit re-tokenizes only from its first changed line
// up to where the grammar state meets the previous run again.
const recent: Tokenized[] = []
const RECENT = 8

/** Forgets the recent sources; the next call tokenizes from the first line. */
export function clearGrammarCache(): void {
  recent.length = 0
}

const sameState = (a: LineState | null, b: LineState | null) => a === b || (a !== null && b !== null && a.equals(b))

const isInclude = (token: LineTokens[number]) => token.scopes.some((scope) => scope.startsWith('meta.directive.include'))

function tokenizeLine(text: string, state: LineState | null): { tokens: LineTokens; state: LineState } {
  const result = carveGrammar().tokenizeLine(text, state)
  // The last token of a line reaches one past its end, over the line feed.
  const tokens = result.tokens
    .map((token) => ({ start: token.startIndex, end: Math.min(token.endIndex, text.length), scopes: token.scopes }))
    .filter((token) => token.end > token.start)
  return { tokens, state: result.ruleStack }
}

/** A line that is no directive: the grammar takes an include only at the end of its line, so a letter there makes it text. */
function tokenizeText(text: string, state: LineState | null): { tokens: LineTokens; state: LineState } {
  const read = tokenizeLine(text, state)
  if (!read.tokens.some(isInclude)) return read
  const inline = tokenizeLine(`${text}x`, state)
  const tokens = inline.tokens
    .map((token) => ({ ...token, end: Math.min(token.end, text.length) }))
    .filter((token) => token.end > token.start)
  return { tokens, state: inline.state }
}

const PATH = String.raw`(?:“[^”]+”|"(?:\\.|[^"\\])+"|[^ #@}"“]+)`
const QUOTED = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'`
// The two value forms exclude each other, so many options cannot backtrack exponentially.
const OPTION = String.raw`(?: *@[A-Za-z_][A-Za-z0-9_-]*(?::(?:${QUOTED}|(?!${QUOTED})[^@} \t]+(?=[@} \t])))?)`
/** A directive whose section follows an option (C2-B-206), which the grammar does not read. */
const LATE_SECTION = new RegExp(String.raw`(\{\{ +${PATH}${OPTION}+ *)(#[A-Za-z0-9_][A-Za-z0-9_-]*)${OPTION}* +\}\}[ \t]*$`, 'y')

/** A directive line in the grammar's state, or from a fresh one where that state is wrong, as in a comment the engine never opened. */
function tokenizeInclude(text: string, state: LineState | null): { tokens: LineTokens; state: LineState } {
  const read = tokenizeLine(text, state)
  if (read.tokens.some(isInclude)) return read
  const fresh = tokenizeLine(text, null)
  return fresh.tokens.some(isInclude) ? fresh : read
}

/** A directive line. The grammar sees blanks for a late section, which then gets the scope of a section. */
function tokenizeDirective(text: string, state: LineState | null): { tokens: LineTokens; state: LineState } {
  LATE_SECTION.lastIndex = Math.max(0, text.indexOf('{{ '))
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

// A line feed cannot occur in a line, so these endings keep the readings of one text apart.
const AS_DIRECTIVE = '\nd'
const AS_TEXT = '\nt'

/** The cache key of each line: its text, and how to read it where that depends on the tree. */
function lineKeys(lines: readonly string[], directives: ReadonlySet<number> | undefined): string[] {
  if (!directives) return [...lines]
  return lines.map((text, line) => directives.has(line) ? text + AS_DIRECTIVE : text.includes('{{ ') ? text + AS_TEXT : text)
}

function tokenizeKey(key: string, state: LineState | null): { tokens: LineTokens; state: LineState } {
  if (key.endsWith(AS_DIRECTIVE)) return tokenizeDirective(key.slice(0, -AS_DIRECTIVE.length), state)
  if (key.endsWith(AS_TEXT)) return tokenizeText(key.slice(0, -AS_TEXT.length), state)
  return tokenizeLine(key, state)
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
  let state: LineState | null = prefix > 0 ? out.states[prefix - 1]! : null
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
  last: number
  caption?: number
}

/** The directive line of each include: the last one before the caption; only comment lines stand between the two. */
function directiveLines(lines: readonly string[], includes: readonly IncludeSpan[]): Set<number> {
  const directives = new Set<number>()
  for (const { first, last, caption } of includes) {
    for (let line = caption === undefined ? last : caption - 1; line >= first; line--) {
      const open = lines[line]!.indexOf('{{ ')
      if (open < 0 || lines[line]!.lastIndexOf('%%', open) >= 0) continue
      directives.add(line)
      break
    }
  }
  return directives
}

/**
 * TextMate tokens of every line of `source`, from the carve-grammars grammar pinned in carve-grammar.ts.
 * With `includes`, only the directives of those includes get include scopes.
 */
export function grammarTokens(source: string, includes?: readonly IncludeSpan[]): GrammarToken[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const { tokens } = tokenize(lineKeys(lines, includes && directiveLines(lines, includes)))
  const out: GrammarToken[] = []
  for (let line = 0; line < tokens.length; line++) {
    for (const token of tokens[line]!) out.push({ line, start: token.start, end: token.end, scopes: token.scopes })
  }
  return out
}
