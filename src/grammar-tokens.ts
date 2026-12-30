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

/** A tokenized source: per line its tokens and the grammar state after it. */
interface Tokenized {
  lines: string[]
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

function tokenize(lines: string[]): Tokenized {
  let previous: Tokenized | undefined
  let prefix = 0
  for (const candidate of recent) {
    let common = 0
    const limit = Math.min(candidate.lines.length, lines.length)
    while (common < limit && candidate.lines[common] === lines[common]) common++
    if (!previous || common > prefix) [previous, prefix] = [candidate, common]
  }
  if (previous && prefix === lines.length && prefix === previous.lines.length) return previous
  const grammar = carveGrammar()
  const out: Tokenized = { lines, tokens: [], states: [] }
  for (let line = 0; line < prefix; line++) {
    out.tokens.push(previous!.tokens[line]!)
    out.states.push(previous!.states[line]!)
  }
  let suffix = 0
  if (previous) {
    const limit = Math.min(previous.lines.length, lines.length) - prefix
    while (suffix < limit && previous.lines[previous.lines.length - 1 - suffix] === lines[lines.length - 1 - suffix]) suffix++
  }
  const shift = previous ? previous.lines.length - lines.length : 0
  let state: LineState | null = prefix > 0 ? out.states[prefix - 1]! : null
  for (let line = prefix; line < lines.length; line++) {
    if (previous && line >= lines.length - suffix) {
      const old = line + shift
      if (sameState(state, old > 0 ? previous.states[old - 1]! : null)) {
        for (let rest = line; rest < lines.length; rest++) {
          out.tokens.push(previous.tokens[rest + shift]!)
          out.states.push(previous.states[rest + shift]!)
        }
        break
      }
    }
    const result = grammar.tokenizeLine(lines[line]!, state)
    state = result.ruleStack
    // The last token of a line reaches one past its end, over the line feed.
    const length = lines[line]!.length
    const tokens: LineTokens = []
    for (const token of result.tokens) {
      const end = Math.min(token.endIndex, length)
      if (end > token.startIndex) tokens.push({ start: token.startIndex, end, scopes: token.scopes })
    }
    out.tokens.push(tokens)
    out.states.push(state)
  }
  recent.unshift(out)
  recent.length = Math.min(recent.length, RECENT)
  return out
}

const isInclude = (token: LineTokens[number]) => token.scopes.some((scope) => scope.startsWith('meta.directive.include'))

/** The tokens of a directive line read as inline text: the grammar takes an include only at the end of its line. */
function asInline({ lines, states }: Tokenized, line: number): LineTokens {
  const text = lines[line]!
  return carveGrammar().tokenizeLine(`${text}x`, line > 0 ? states[line - 1]! : null).tokens
    .map((token) => ({ start: token.startIndex, end: Math.min(token.endIndex, text.length), scopes: token.scopes }))
    .filter((token) => token.end > token.start)
}

/** First and last 0-based line of a node. */
export type LineSpan = readonly [first: number, last: number]

/** The directive of each include: its span also covers attribute and comment lines above and a caption below. */
function directiveLines(tokens: readonly LineTokens[], includes: readonly LineSpan[]): Set<number> {
  const lines = new Set<number>()
  for (const [first, last] of includes) {
    for (let line = first; line <= last; line++) {
      if (!tokens[line]?.some(isInclude)) continue
      lines.add(line)
      break
    }
  }
  return lines
}

/**
 * TextMate tokens of every line of `source`, from the carve-grammars grammar pinned in carve-grammar.ts.
 * With `includes`, only the directives of those includes keep their include scopes.
 */
export function grammarTokens(source: string, includes?: readonly LineSpan[]): GrammarToken[] {
  const tokenized = tokenize(source.replace(/\r\n?/g, '\n').split('\n'))
  let tokens = tokenized.tokens
  if (includes) {
    const directives = directiveLines(tokens, includes)
    tokens = tokens.map((pieces, line) => !directives.has(line) && pieces.some(isInclude) ? asInline(tokenized, line) : pieces)
  }
  const out: GrammarToken[] = []
  for (let line = 0; line < tokens.length; line++) {
    for (const token of tokens[line]!) out.push({ line, start: token.start, end: token.end, scopes: token.scopes })
  }
  return out
}
