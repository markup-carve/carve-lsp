/**
 * The tokens of Carve attribute blocks (`{.class #id key=value}`) on one source
 * line. A quoted value is one token, so text inside it never reads as a key or
 * an id, and `%...%` comments are skipped.
 */
export interface AttributeToken {
  kind: 'id' | 'class' | 'pair' | 'word'
  /** The key of a pair, or the word, id or class name itself. */
  key: string
  /** The value of a pair or the id; the name for a class or word. */
  value: string
  /** Character offsets of the whole token and of its value. */
  start: number
  end: number
  valueStart: number
  valueEnd: number
}

const NAME_END = /[\s{}=%]/

/** Tokens of every attribute block on `line` that opens at or after `from`. */
export function attributeTokens(line: string, from = 0): AttributeToken[] {
  const tokens: AttributeToken[] = []
  let at = line.indexOf('{', from)
  while (at !== -1) {
    at = blockTokens(line, at + 1, tokens)
    at = line.indexOf('{', at)
  }
  return tokens
}

function blockTokens(line: string, from: number, tokens: AttributeToken[]): number {
  let at = from
  while (at < line.length) {
    const char = line[at]!
    if (char === '}') return at + 1
    if (/\s/.test(char)) { at += 1; continue }
    if (char === '%') { at = skipComment(line, at); continue }
    if (char === '"' || char === "'") { at = quotedEnd(line, at); continue }
    at = nameToken(line, at, tokens)
  }
  return at
}

function nameToken(line: string, start: number, tokens: AttributeToken[]): number {
  const sigil = line[start] === '#' || line[start] === '.' ? line[start] : ''
  const nameStart = start + sigil.length
  const nameEnd = scanName(line, nameStart)
  const name = line.slice(nameStart, nameEnd)
  if (sigil || line[nameEnd] !== '=') {
    if (name) tokens.push({ kind: sigil === '#' ? 'id' : sigil === '.' ? 'class' : 'word', key: name, value: name, start, end: nameEnd, valueStart: nameStart, valueEnd: nameEnd })
    return Math.max(nameEnd, start + 1)
  }
  const quote = line[nameEnd + 1]
  const quoted = quote === '"' || quote === "'"
  const end = quoted ? quotedEnd(line, nameEnd + 1) : scanName(line, nameEnd + 1)
  const valueStart = nameEnd + 1 + (quoted ? 1 : 0)
  const valueEnd = quoted ? Math.max(valueStart, end - 1) : end
  tokens.push({ kind: 'pair', key: name, value: line.slice(valueStart, valueEnd), start, end, valueStart, valueEnd })
  return end
}

function scanName(line: string, from: number): number {
  let at = from
  while (at < line.length && !NAME_END.test(line[at]!)) at += 1
  return at
}

function quotedEnd(line: string, open: number): number {
  const quote = line[open]
  let at = open + 1
  while (at < line.length && line[at] !== quote) at += line[at] === '\\' ? 2 : 1
  return Math.min(line.length, at + 1)
}

function skipComment(line: string, open: number): number {
  const close = line.indexOf('%', open + 1)
  return close === -1 ? line.length : close + 1
}

/** Where the attribute blocks of a code fence or colon fence opener on `line` start, or -1. */
export function openerAttributesStart(line: string): number {
  const opener = /(?:^|[\s>])(?:`{3,}|~{3,}|:{3,})[^{`]*(?=\{.*\}\s*$)/.exec(line)
  return opener ? opener.index + opener[0].length : -1
}

/** The id a block of tokens sets: the last `#id` or `id=` wins. */
export function lastId(tokens: readonly AttributeToken[]): AttributeToken | undefined {
  return tokens.filter((token) => token.kind === 'id' || (token.kind === 'pair' && token.key === 'id')).at(-1)
}
