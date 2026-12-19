import { parse } from './engine.js'

/**
 * The tokens of Carve attribute blocks (`{.class #id key=value}`) on one source
 * line. A quoted value is one token, so text inside it never reads as a key or
 * an id, and `%...%` comments are skipped.
 */
export interface AttributeToken {
  kind: 'id' | 'class' | 'pair' | 'word'
  /** The key of a pair, or the word, id or class name itself. */
  key: string
  /** The value of a pair (escapes decoded) or the id; the name for a class or word. */
  value: string
  /** Character offsets of the whole token and of its value. */
  start: number
  end: number
  valueStart: number
  valueEnd: number
}

// Attribute separators are ASCII whitespace; a nonbreaking space is value text.
const NAME_END = /[ \t\r\n{}=%]/

/** Tokens of every attribute block on `line` that opens at or after `from`. */
export function attributeTokens(line: string, from = 0): AttributeToken[] {
  const tokens: AttributeToken[] = []
  let at = line.indexOf('{', from)
  while (at !== -1) {
    const end = blockTokens(line, at + 1, tokens)
    at = end === -1 ? -1 : line.indexOf('{', end)
  }
  return tokens
}

// The index after the block's closing brace, or -1 when the line ends first (an unclosed block).
function blockTokens(line: string, from: number, tokens: AttributeToken[]): number {
  let at = from
  while (at < line.length) {
    const char = line[at]!
    if (char === '}') return at + 1
    if (/[ \t\r\n]/.test(char)) { at += 1; continue }
    if (char === '%') { at = skipComment(line, at); continue }
    if (char === '"' || char === "'") { at = quotedEnd(line, at); continue }
    at = nameToken(line, at, tokens)
  }
  return -1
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
  const end = quoted ? quotedEnd(line, nameEnd + 1) : scanValue(line, nameEnd + 1)
  const valueStart = nameEnd + 1 + (quoted ? 1 : 0)
  const valueEnd = quoted ? Math.max(valueStart, end - 1) : end
  const value = line.slice(valueStart, valueEnd).replace(/\\([!-/:-@[-`{-~])/g, '$1')
  tokens.push({ kind: 'pair', key: name, value, start, end, valueStart, valueEnd })
  return end
}

// An unquoted value runs to whitespace or the closing brace; `%` is a value character there.
function scanValue(line: string, from: number): number {
  let at = from
  while (at < line.length && !/[ \t\r\n}]/.test(line[at]!)) at += 1
  return at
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

// A label ends at its first `]`; a backslash does not escape it.
function labelEnd(line: string, open: number): number {
  const close = line.indexOf(']', open + 1)
  return close === -1 ? line.length : close + 1
}

function skipComment(line: string, open: number): number {
  const close = line.indexOf('%', open + 1)
  return close === -1 ? line.length : close + 1
}

/**
 * Where the trailing attribute blocks of a code fence or colon fence opener
 * start, or -1. `column` is the character the parser puts the block at, so a
 * fence-like run inside a heading or paragraph is no opener; a quoted title and
 * a bracketed label are skipped, so braces inside them are no attributes.
 */
export function openerAttributesStart(line: string, column: number): number {
  const opener = openerFence(line, column)
  if (!opener || !trimPadding(line).endsWith('}')) return -1
  let at = opener.start + opener.fence.length
  while (at < line.length) {
    const char = line[at]!
    if (char === '"' || char === "'") { at = quotedEnd(line, at); continue }
    if (char === '[') { at = labelEnd(line, at); continue }
    if (char === '{') return gluedRunEnds(line, at) ? at : -1
    if (char === '`') return -1
    at += 1
  }
  return -1
}

/**
 * The fence run of a code fence or colon fence opener on `line` and where it
 * starts. 0.2 has no tilde fence. `column` comes from the span's first line,
 * which may be an attribute line indented differently, so the opener is also
 * looked for after the quote prefix.
 */
export function openerFence(line: string, column: number): { fence: string; start: number } | null {
  // Check from the line start (after optional BOM and blockquote markers) first
  // so a stale column from an indented attribute line above cannot match a
  // fence-like sequence inside a quoted title (e.g. `::: "::: demo" {#x}`).
  const quoted = /^(\uFEFF?(?:[ \t]*>)*[ \t]*)(`{3,}|:{3,})/.exec(line)
  if (quoted) return { fence: quoted[2]!, start: quoted[1]!.length }
  const at = /^(\uFEFF?[ \t]*)(`{3,}|:{3,})/.exec(line.slice(column))
  return at ? { fence: at[2]!, start: column + at[1]!.length } : null
}

/**
 * Whether the parser accepts the opener's attribute run: a valid run stays
 * valid with one more glued block, and only then does that block's key show.
 */
export function openerRunAccepted(line: string, column: number): boolean {
  const opener = openerFence(line, column)
  if (!opener) return false
  const probe = `{table}\n${trimPadding(line.slice(opener.start))}{data-carve-lsp-probe=1}\n${opener.fence}\n`
  const [block] = parse(probe).children as Array<{ attrs?: { keyValues?: Array<[string, string]> } }>
  return block?.attrs?.keyValues?.some(([key]) => key === 'data-carve-lsp-probe') ?? false
}

// Opener attributes are one run of glued blocks that ends the line; anything else is no attribute.
function gluedRunEnds(line: string, open: number): boolean {
  let at = open
  while (line[at] === '{') {
    const tokens: AttributeToken[] = []
    const end = blockTokens(line, at + 1, tokens)
    // An empty or unclosed block, or a name holding other whitespace, voids the whole run.
    if (tokens.length === 0 || end === -1 || tokens.some((token) => /\s/.test(token.key))) return false
    at = end
  }
  return trimPadding(line.slice(at)) === ''
}

// Only spaces and tabs pad an opener; other whitespace is text the parser keeps.
function trimPadding(text: string): string {
  let end = text.length
  while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) end -= 1
  return text.slice(0, end)
}

/** The id a block of tokens sets: the last `#id` or `id=` (any case) wins. */
export function lastId(tokens: readonly AttributeToken[]): AttributeToken | undefined {
  return tokens.filter((token) => token.kind === 'id' || (token.kind === 'pair' && token.key.toLowerCase() === 'id')).at(-1)
}
