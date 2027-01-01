import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from './engine.js'
import { listIndentEdits, type ContinuationEdit, type ListIndentDirection } from './format.js'
import { listIndentAnswers } from './list-indent-group.js'

interface Node { type?: string; pos?: { startLine: number }; children?: unknown; attrs?: unknown; [key: string]: unknown }
interface Item { line: number; level: number; above: number[]; list: number[]; own: string[] }

/** What a reader sees of a document: each item by line, and the text and code it holds. Written apart from the code under test. */
function read(source: string, bare: ReadonlySet<number>): { items: Map<number, Item>; outside: string[] } {
  const items = new Map<number, Item>()
  const outside: string[] = []
  const visit = (value: unknown, item: Item | undefined, chain: number[], list: number[], within: string): void => {
    if (Array.isArray(value)) { for (const entry of value) visit(entry, item, chain, list, within); return }
    if (value === null || typeof value !== 'object') return
    const node = value as Node
    const line = (node.pos?.startLine ?? 0) - 1
    if (node.type === 'list') {
      const entries = (node.children as Node[]).map((entry) => entry.pos!.startLine - 1)
      visit(node.children, item, chain, entries, within)
      // A list may get another parent, but its attributes stay with its first item.
      if (node.attrs) items.get(entries[0]!)!.own.push(`list ${JSON.stringify(node.attrs)}`)
      return
    }
    if (node.type === 'list_item') {
      const next: Item = { line, level: chain.length, above: chain, list, own: [`task ${JSON.stringify(node['task'])} ${JSON.stringify(node.attrs)}`] }
      // Of two items on one line only the outer one can be selected.
      if (items.has(line)) next.own = items.get(line)!.own
      else items.set(line, next)
      visit(node.children, next, [...chain, line], [], '')
      return
    }
    const typed = typeof node.type === 'string' && node.type !== 'document' && node.type !== 'soft_break'
    if (typed && !(bare.has(line) && (node.type === 'text' || node.type === 'paragraph'))) {
      (item?.own ?? outside).push(`${within}${node.type} ${line} ${JSON.stringify(node['value'])} ${JSON.stringify(node.attrs)}`)
    }
    // A block between two items starts a count of its own.
    const container = typed && node.type !== 'paragraph'
    for (const [name, child] of Object.entries(node)) if (name !== 'pos' && name !== 'attrs') visit(child, item, container ? [] : chain, [], typed ? `${within}${node.type}>` : within)
  }
  visit(parse(source, { positions: true }), undefined, [], [], '')
  return { items, outside }
}

const MARKER = /^(?:[ \t]*>)*[ \t]*([-*.]|(?:[0-9]+|[A-Za-z]+)[.)])(?:\{[^}]*\})?[ \t]/
const EMPTY = /^[ \t>]*(?:[-*.]|\w+[.)])(?:\{[^}]*\})?[ \t]+(?:\[ \][ \t]*)?$/
const ROMAN = ['', 'i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii', 'xiii', 'xiv', 'xv']

/** The number of each item of a list, read as the style of its first number; a bare `.` counts on. */
function numbers(lines: string[], list: number[]): Array<number | undefined> {
  const written = list.map((line) => MARKER.exec(lines[line]!)?.[1] ?? '')
  const first = written.find((marker) => marker !== '.')?.slice(0, -1) ?? '1'
  const roman = ROMAN.includes(first.toLowerCase()) && !/^[vx]$/i.test(first)
  let last = 0
  return written.map((marker) => {
    const text = marker.slice(0, -1).toLowerCase()
    last = marker === '.' ? last + 1 : /^\d+$/.test(text) ? Number(text) : roman ? ROMAN.indexOf(text) : text.charCodeAt(0) - 96
    return last
  })
}

function repeat(lines: string[], list: number[]): boolean {
  const [first, second] = list.map((line) => MARKER.exec(lines[line]!)![1]!).filter((marker) => marker !== '.')
  return first !== undefined && first === second
}

function check(source: string, lines: number[], answers: Array<ContinuationEdit[] | null>, direction: ListIndentDirection): number {
  const old = source.split('\n')
  const now = [...old]
  const label = `${direction} ${JSON.stringify(lines)} ${JSON.stringify(source)}`
  const touched = new Set<number>()
  for (const { range: { start, end }, newText } of answers.flatMap((answer) => answer ?? [])) {
    assert.ok(start.line === end.line && !touched.has(start.line) && !newText.includes('\n'), label)
    touched.add(start.line)
    const text = old[start.line]!
    assert.ok(start.character >= 0 && start.character <= end.character && end.character <= text.length, label)
    now[start.line] = text.slice(0, start.character) + newText + text.slice(end.character)
  }
  const moved = lines.filter((_, index) => answers[index])
  if (moved.length === 0) return 0
  const result = now.join('\n')
  const shown = `${label}\ngave ${JSON.stringify(result)}`

  const bare = new Set(moved.filter((line) => EMPTY.test(old[line]!)))
  const before = read(source, bare)
  const after = read(result, bare)
  assert.deepEqual(after.outside, before.outside, shown)
  assert.deepEqual([...after.items].map(([line, { own }]) => [line, own]), [...before.items].map(([line, { own }]) => [line, own]), shown)

  const complete = (text: string[]) => text.map((line, index) => (bare.has(index) ? `${line}x` : line))
  const start = read(complete(old).join('\n'), new Set()).items
  const end = read(complete(now).join('\n'), new Set()).items
  const step = direction === 'indent' ? 1 : -1
  for (const [line, item] of start) {
    const inside = [line, ...item.above].filter((entry) => moved.includes(entry)).length
    assert.equal(end.get(line)?.level, item.level + (inside > 0 ? step : 0), `line ${line} of ${shown}`)
    if (inside === 0 && before.items.has(line) && !item.above.some((entry) => bare.has(entry))) {
      assert.equal(after.items.get(line)!.level, before.items.get(line)!.level, `line ${line} as written of ${shown}`)
    }
  }
  // The lists as they are once every marker without content has some.
  const filled = (text: string[]) => read(text.map((line) => (EMPTY.test(line) ? `${line}x` : line)).join('\n'), new Set()).items
  for (const line of moved) {
    assert.ok(end.has(line), `line ${line} is no item of ${shown}`)
    const { list, above } = end.get(line)!
    // A list that starts with one of these letters counts in large roman numbers.
    if (/^[vxlcdm]$/i.test(MARKER.exec(complete(now)[list[0]!]!)![1]!.slice(0, -1))) continue
    if (/^[-*]$/.test(MARKER.exec(complete(now)[line]!)![1]!)) continue
    const counted = numbers(complete(now), list)
    const at = list.indexOf(line)
    // A marker without content counts for its neighbors, but is no item yet.
    if (now.some((text, index) => index >= (above.at(-1) ?? 0) && index < line && EMPTY.test(text) && !bare.has(index))) continue
    if (at === 0) continue
    // Items follow the list they join; in a list of their own, numbers that repeated still do.
    const joined = list.filter((entry) => !moved.includes(entry))
    const repeats = joined.length > 0 ? repeat(complete(now), joined) : repeat(complete(old), start.get(list[0]!)!.list)
    const dot = MARKER.exec(complete(now)[line]!)![1] === '.'
    const number = repeats && !dot ? counted[list.indexOf([...joined, ...list].find((entry) => MARKER.exec(now[entry]!)![1] !== '.')!)] : counted[at - 1]! + 1
    // Whether a list repeats its number can hang on a marker without content, too.
    if (counted[at] !== number && [filled(old).get(line), filled(now).get(line)].some((item) => item?.list.some((entry) => EMPTY.test(old[entry]!) && !bare.has(entry)))) continue
    assert.equal(counted[at], number, `number of line ${line} of ${shown}`)
  }
  return moved.length
}

/** A list with what documents hold besides plain items, indented with spaces, tabs and both. */
function generate(random: (limit: number) => number): { source: string; items: number[] } {
  const pick = <T>(values: readonly T[]): T => values[random(values.length)]!
  const lines: string[] = []
  const items: number[] = []
  const quote = pick(['', '', '', '> ', '> > '])
  const tabs = random(3) === 0
  // Every list of the document starts each item with `1.`, or only some do.
  const lazy = random(5)
  const fence = '`'.repeat(3)
  const indent = (column: number): string =>
    (tabs && random(3) > 0 ? '\t'.repeat(column >> 2) + ' '.repeat(column % 4) : ' '.repeat(column))
  const list = (column: number, depth: number): void => {
    const style = random(9)
    const from = depth === 0 ? pick([0, 0, 8]) : 0
    const gap = pick([' ', ' ', '  ', '   ', ...(tabs ? ['\t'] : [])])
    const delim = pick(['.', '.', ')'])
    const repeated = lazy === 0 || (lazy === 1 && random(2) === 0)
    const count = 1 + random(4)
    for (let index = 0; index < count; index++) {
      const number = from + index
      const marker = style < 3 ? pick(['-', '-', '*'])
        : style < 6 ? (style === 5 && random(3) === 0 ? '.' : `${repeated ? from + 1 : number + 1}${delim}`)
        : style === 6 ? `${String.fromCharCode(97 + number)}${delim}`
        : style === 7 ? `${ROMAN[number + 1]!}${delim}` : `${String.fromCharCode(65 + number)})`
      if (random(14) === 0) lines.push(quote + indent(column) + pick(['{.c}', '%% note', '', '%% note', '{#id' + lines.length + '}']))
      items.push(lines.length)
      const attrs = random(14) === 0 ? '{.k}' : ''
      const width = gap === '\t' ? 4 - ((column + marker.length + attrs.length) % 4) : gap.length
      const body = column + marker.length + attrs.length + width
      const content = pick(['item', 'item', 'item', 'item', 'item', '[ ] task', '[x] task', '', '[ ] '])
      lines.push(quote + indent(column) + marker + attrs + gap + (content === '' ? '' : content.endsWith(' ') ? content : `${content} ${lines.length}`))
      if (random(6) === 0) lines.push(quote + indent(body) + 'more')
      if (random(10) === 0) lines.push(quote.trimEnd(), quote + indent(body) + 'paragraph')
      if (random(5) === 0) {
        const lead = pick([indent(body), indent(body), '\t'.repeat((body + 3) >> 2), ' '.repeat(body + 1)])
        lines.push(quote + lead + pick([fence, fence, fence + 'js']))
        for (let row = random(4); row > 0; row--) {
          lines.push(quote + pick([lead, lead, indent(body), ' '.repeat(body), '\t', '\t  ', '   \t  ', '  ', '', '      ']) + pick(['code', 'code', '\tcode', '  code', '', '', '  ', '\t', '- x']))
        }
        lines.push(quote + lead + fence)
      }
      if (random(25) === 0) lines.push('+', 'attached', '')
      if (depth < 3 && random(3) === 0) list(body, depth + 1)
    }
  }
  list(0, 0)
  return { source: lines.join('\n'), items }
}

test('a move of any list keeps every item, its content and its level, or is refused', () => {
  const ROUNDS = 1200
  let seed = 20270102
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >> 8) % limit
  }
  const moved = { one: 0, several: 0 }
  for (let round = 0; round < ROUNDS; round++) {
    const { source, items } = generate(random)
    const share = 1 + random(4)
    const lines = items.filter(() => random(4) < share)
    const direction = random(2) === 0 ? 'indent' : 'outdent'
    moved.several += check(source, lines, listIndentAnswers(source, lines, direction), direction)
    const line = items[random(items.length)]!
    moved.one += check(source, [line], [listIndentEdits(source, line, direction)], direction)
  }
  // A guard against a code path that refuses everything.
  assert.ok(moved.one > ROUNDS / 6 && moved.several > ROUNDS / 2, JSON.stringify(moved))
})

test('a selection that passes the last letter of a list moves as its items do one by one', () => {
  const ROUNDS = 400
  let seed = 20270103
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >> 8) % limit
  }
  // No bare dot that lands right behind a letter, where it starts a list of its own.
  const markers = (style: number, count: number): string[] => Array.from({ length: count }, (_, index) =>
    (style === 0 && index > 2 && random(3) === 0 ? '.' : style < 2 ? `${index + 1}.` : style === 2 ? '1.' : style === 3 ? `${ROMAN[index + 1]!}.` : `${String.fromCharCode(97 + index)}.`))
  for (let round = 0; round < ROUNDS; round++) {
    const direction = random(2) === 0 ? 'indent' : 'outdent'
    const count = 2 + random(4)
    const own = markers(random(5), count + 1)
    // Ends at y or z, so two items are always one too many.
    const letters = ['w.', 'x.', 'y.', 'z.'].slice(random(3), 3 + random(2))
    const lines: string[] = []
    const add = (column: number, marker: string): void => {
      lines.push(' '.repeat(column) + `${marker} item`)
      if (random(5) === 0) lines.push(' '.repeat(column + marker.length + 1) + 'more')
    }
    if (direction === 'indent') {
      add(0, own[0]!)
      lines.push('')
      for (const letter of letters) add(own[0]!.length + 1, letter)
    } else for (const letter of letters) add(0, letter)
    const first = lines.length
    if (direction === 'outdent') lines.push('')
    for (const marker of own.slice(direction === 'indent' ? 1 : 0)) add(direction === 'indent' ? 0 : 3, marker)
    const source = lines.join('\n')
    const items = lines.flatMap((text, line) => (line >= first && MARKER.test(text) ? [line] : []))
    // The first two always join the lettered list.
    const selected = items.filter((_, index) => index < 2 || random(5) > 0)
    const apply = (text: string, answers: Array<ContinuationEdit[] | null>): string => {
      const result = text.split('\n')
      for (const { range: { start, end }, newText } of answers.flatMap((answer) => answer ?? [])) {
        result[start.line] = result[start.line]!.slice(0, start.character) + newText + result[start.line]!.slice(end.character)
      }
      return result.join('\n')
    }
    // Outdents go from the bottom, so that an item no longer takes the ones below along.
    const order = direction === 'indent' ? selected : [...selected].reverse()
    const expected = order.reduce((text, line) => apply(text, [listIndentEdits(text, line, direction)]), source)
    assert.equal(apply(source, listIndentAnswers(source, selected, direction)), expected, `${direction} ${JSON.stringify(selected)} ${JSON.stringify(source)}`)
  }
})
