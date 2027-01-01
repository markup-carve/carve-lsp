import test from 'node:test'
import assert from 'node:assert/strict'
import { listIndentEdits, type ContinuationEdit, type ListIndentDirection } from './format.js'
import { listIndentAnswers } from './list-indent-group.js'
import { listTree, type TreeItem } from './list-items.js'
import { listContent } from './list-move-content.js'
import { clearParseCache, parseCount } from './parse-cache.js'

/** Applies all answers as one edit, the way a host does: every range is against the same text. */
function applyAll(source: string, answers: Array<ContinuationEdit[] | null>): string {
  const lines = source.split('\n')
  const touched = new Set<number>()
  for (const { range, newText } of answers.flatMap((answer) => answer ?? [])) {
    assert.equal(range.start.line, range.end.line)
    assert.ok(!touched.has(range.start.line), `line ${range.start.line} is in two edits of ${JSON.stringify(source)}`)
    touched.add(range.start.line)
    const text = lines[range.start.line]!
    lines[range.start.line] = text.slice(0, range.start.character) + newText + text.slice(range.end.character)
  }
  return lines.join('\n')
}

/** How many times the document is parsed for an answer. */
function parsesOf(answer: () => void): number {
  clearParseCache()
  const before = parseCount()
  answer()
  return parseCount() - before
}

const move = (source: string, lines: number[], direction: ListIndentDirection) => applyAll(source, listIndentAnswers(source, lines, direction))

test('a selected child moves with its selected parent, in one answer', () => {
  const source = '- a\n  - b\n    - c'
  const answers = listIndentAnswers(source, [1, 2], 'outdent')
  assert.equal(applyAll(source, answers), '- a\n- b\n  - c')
  assert.equal(answers[1], null)
  assert.deepEqual(listIndentAnswers(source, [2, 1], 'outdent'), [answers[1], answers[0]])
  // The parent cannot move, so the child moves by itself.
  assert.equal(move('- a\n  - b\n  - c', [0, 2], 'indent'), '- a\n  - b\n    - c')
  // A repeated line has its edits once.
  assert.deepEqual(listIndentAnswers('- a\n- b', [1, 1], 'indent'), [listIndentEdits('- a\n- b', 1, 'indent'), null])
})

test('selected siblings share the column and count on', () => {
  for (const [source, lines, direction, expected] of [
    ['9. a\n10. b\n11. c', [1, 2], 'indent', '9. a\n   1. b\n   2. c'],
    ['1. a\n   1. x\n2. b\n3. c\n4. d', [2, 3], 'indent', '1. a\n   1. x\n   2. b\n   3. c\n4. d'],
    ['- a\n- b\n- c\n- d\n- e', [1, 3, 4], 'indent', '- a\n  - b\n- c\n  - d\n  - e'],
    ['1. p\n   1. a\n   2. b\n   3. c', [1, 2], 'outdent', '1. p\n2. a\n3. b\n   1. c'],
    ['8. p\n   1. a\n   2. b\n      more\n   3. c', [1, 2, 3, 4], 'outdent', '8. p\n9. a\n10. b\n    more\n11. c'],
    ['1. p\n   1. a\n   2. b\n   3. c', [1, 3], 'outdent', '1. p\n2. a\n   1. b\n3. c'],
    // An item, and one that leaves a sibling the first takes along.
    ['1. p\n   1. a\n   2. b\n      1. c\n   3. d', [1, 3], 'outdent', '1. p\n2. a\n   1. b\n   2. c\n   3. d'],
    ['- a\n  1. x\n  2. y\n- b', [2, 3], 'indent', '- a\n  1. x\n     1. y\n  - b'],
    // Markers without content yet.
    ['1. a\n2. \n3. ', [1, 2], 'indent', '1. a\n   1. \n   2. '],
    ['> - p\n>   - a\n>   - b', [1, 2], 'outdent', '> - p\n> - a\n> - b'],
    ['- p\n\t- a\n\t- b\n\t\tmore', [1, 2], 'outdent', '- p\n- a\n- b\n\tmore'],
  ] as const) assert.equal(move(source, [...lines], direction), expected, `${direction} ${JSON.stringify(source)}`)
})

test('an item that cannot move stays while the rest of the selection moves', () => {
  // The `+` on the marker line of `b` attaches the table, so `b` stays; its child `c` is selected too.
  const source = '- p\n- a\n- +\n| t |\n\n  - x\n  - c\n- d'
  const answers = listIndentAnswers(source, [1, 2, 6, 7], 'indent')
  assert.deepEqual(answers.map((answer) => answer !== null), [true, false, true, true])
  const after = listTree(applyAll(source, answers))!
  assert.deepEqual([...after].map(([line, item]) => [line, item.parent?.line]), [[0, undefined], [1, 0], [2, undefined], [5, 2], [6, 5], [7, 2]])
})

test('a selection moves no item whose code would change', () => {
  const fence = '`'.repeat(3)
  const source = `9. a\n10. b\n11. c\n       ${fence}\n   \t  hi\n       ${fence}`
  const answers = listIndentAnswers(source, [1, 2], 'indent')
  assert.deepEqual(answers.map((answer) => answer !== null), [true, false])
  assert.equal(listContent(applyAll(source, answers)), listContent(source))
})

test('a marker without content does not turn the items around it into text', () => {
  assert.equal(move('1. a\n2. \n3. c', [1, 2], 'indent'), '1. a\n2. \n   1. c')
  assert.equal(move('- a\n- \n- c', [1, 2], 'indent'), '- a\n  - \n  - c')
})

test('a marker without content that cannot move leaves the others theirs', () => {
  const source = '- a\n- \n\n1. a\n2. \n3. c'
  assert.equal(move(source, [1, 5], 'indent'), '- a\n  - \n\n1. a\n2. \n   1. c')
  assert.equal(move(source, [0, 1, 3, 4, 5], 'indent'), '- a\n  - \n\n1. a\n2. \n   1. c')
  const both = `${source}\n\n* a\n* \n\n1) a\n2) \n3) c`
  assert.equal(move(both, [1, 4, 5, 8, 11, 12], 'indent'), '- a\n  - \n\n1. a\n2. \n   1. c\n\n* a\n  * \n\n1) a\n2) \n   1) c')
  // Many that fail do not hold up the answer.
  const many = '1. a\n2. \n3. c\n\n- x\n\n'.repeat(100)
  const parses = parsesOf(() => listIndentAnswers(many, Array.from({ length: 600 }, (_, line) => line), 'indent'))
  assert.ok(parses <= 200, `${parses} parses`)
})

test('a bare dot counts in a selection', () => {
  assert.equal(move('- a\n  1. b\n  . c\n  3. d', [1, 2, 3], 'outdent'), '- a\n1. b\n. c\n3. d')
  assert.equal(move('1. a\n. b\n3. c\n4. d', [1, 2, 3], 'indent'), '1. a\n   . b\n   2. c\n   3. d')
  assert.equal(move('1. a\n   1. b\n   . c\n   3. d', [1, 2, 3], 'outdent'), '1. a\n2. b\n. c\n4. d')
})

test('items that join a list number as it does, and keep repeated numbers in a list of their own', () => {
  for (const [source, lines, direction, expected] of [
    ['1. a\n   1. b\n   1. c', [1, 2], 'outdent', '1. a\n2. b\n3. c'],
    ['1. a\n   1. b\n   1. c\n2. d', [1, 2], 'outdent', '1. a\n2. b\n3. c\n2. d'],
    ['1. a\n   1. b\n   2. c\n1. d', [1, 2], 'outdent', '1. a\n1. b\n1. c\n1. d'],
    ['1. a\n   1. b\n1. d', [1], 'outdent', '1. a\n1. b\n1. d'],
    ['- a\n  1. b\n  1. c', [1, 2], 'outdent', '- a\n1. b\n1. c'],
    ['1. a\n1. b\n1. c', [1, 2], 'indent', '1. a\n   1. b\n   1. c'],
    ['1. a\n   1. x\n   1. y\n1. b\n1. c', [3, 4], 'indent', '1. a\n   1. x\n   1. y\n   1. b\n   1. c'],
    ['1. a\n   1. x\n   2. y\n1. b\n1. c', [3, 4], 'indent', '1. a\n   1. x\n   2. y\n   3. b\n   4. c'],
    // Siblings taken along join the child list.
    ['- p\n  1. a\n     1. x\n     2. y\n  1. b', [1], 'outdent', '- p\n1. a\n   1. x\n   2. y\n   3. b'],
  ] as const) assert.equal(move(source, [...lines], direction), expected, `${direction} ${JSON.stringify(source)}`)
})

test('a repeated number goes on behind a bare dot', () => {
  for (const [source, lines, direction, expected] of [
    ['1. a\n   1. b\n   1. c\n   . d\n2. e', [4], 'indent', '1. a\n   1. b\n   1. c\n   . d\n   1. e'],
    ['1. a\n1. b\n. c\n   1. x', [3], 'outdent', '1. a\n1. b\n. c\n1. x'],
    // A sibling taken along.
    ['- p\n  1. a\n     1. x\n     1. y\n     . z\n  2. b', [1], 'outdent', '- p\n1. a\n   1. x\n   1. y\n   . z\n   1. b'],
  ] as const) {
    assert.equal(applyAll(source, [listIndentEdits(source, lines[0], direction)]), expected, `${direction} ${JSON.stringify(source)}`)
    // A selection with a text line behind the item is planned as a group.
    assert.equal(move(source, [...lines, source.split('\n').length], direction), expected, `selection: ${direction} ${JSON.stringify(source)}`)
  }
})

test('a selection that passes the last letter of a list does not move', () => {
  for (const [source, lines, direction] of [
    ['1. a\n\n   y. y\n2. b\n3. c', [3, 4], 'indent'],
    ['1. a\n\n   x. x\n2. b\n3. c\n4. d\n5. e', [3, 4, 5, 6], 'indent'],
    ['1. a\n\n   y. y\n1. b\n1. c\n1. d', [3, 4, 5], 'indent'],
    ['i. p\n\n   y. y\nii. b\niii. c\niv. d', [3, 4, 5], 'indent'],
    ['1. a\n\n   z. z\n2. b\n3. c', [3, 4], 'indent'],
    ['y. a\n   a. b\n   b. c', [1, 2], 'outdent'],
    // Nor does another list of the selection, even where the item under `z.` could not move anyway.
    ['1. a\n   1. b\n   2. c\n\nz. d\n   1. +\n| t |', [1, 2, 5], 'outdent'],
  ] as const) {
    assert.deepEqual(listIndentAnswers(source, lines, direction), lines.map(() => null), `${direction} ${JSON.stringify(source)}`)
  }
  // One that reaches it does, and so does a single item behind it.
  assert.equal(move('1. a\n\n   x. x\n2. b\n3. c', [3, 4], 'indent'), '1. a\n\n   x. x\n   y. b\n   z. c')
  const source = '1. a\n\n   z. z\n2. b\n   more'
  assert.equal(applyAll(source, [listIndentEdits(source, 3, 'indent')]), '1. a\n\n   z. z\n   1. b\n      more')
  assert.equal(move(source, [3, 4], 'indent'), '1. a\n\n   z. z\n   1. b\n      more')
})

test('a selection of several hundred items does not cost an analysis per line', () => {
  const lines = Array.from({ length: 400 }, (_, index) => index + 1)
  for (const [source, direction] of [
    ['- parent\n' + lines.map((n) => `  ${n}. item\n`).join(''), 'outdent'],
    ['1. parent\n' + lines.map((n) => `${n + 1}. item\n`).join(''), 'indent'],
  ] as const) {
    const parses = parsesOf(() => assert.equal(listIndentAnswers(source, lines, direction).filter(Boolean).length, 400))
    assert.ok(parses <= 10, `${direction}: ${parses} parses`)
  }
  // No letter follows `z.`, which takes no more than finding that out.
  const full = '1. parent\n\n   z. child\n' + lines.map((n) => `${n + 1}. item\n`).join('')
  const refused = parsesOf(() => assert.equal(listIndentAnswers(full, lines.map((line) => line + 2), 'indent').filter(Boolean).length, 0))
  assert.ok(refused <= 10, `${refused} parses`)
  // Items whose moves depend on each other, many times over.
  const source = '- p\n' + '  - a\n  - b\n    - c\n'.repeat(100)
  const selected = lines.filter((line) => line < 301 && line % 3 !== 2)
  const parses = parsesOf(() => assert.equal(listIndentAnswers(source, selected, 'outdent').filter(Boolean).length, 200))
  assert.ok(parses <= 10, `${parses} parses`)
})

// A list model of its own: what the moves mean, without columns or text.
interface Model { line: number; children: Model[]; parent?: Model }

const FENCE = '`'.repeat(3)

function generate(random: (limit: number) => number): { source: string; roots: Model; items: number[] } {
  const roots: Model = { line: -1, children: [] }
  const lines: string[] = []
  const items: number[] = []
  const quote = random(4) === 0 ? '> ' : ''
  const list = (parent: Model, column: number, depth: number): void => {
    const ordered = random(2) === 0
    // Only `1.` opens a list below the text of an item.
    const first = depth === 0 ? [1, 1, 9][random(3)]! : 1
    const gap = ' '.repeat(1 + random(2))
    const bullet = '-*'[random(2)]!
    const count = 1 + random(depth === 0 ? 5 : 4)
    for (let index = 0; index < count; index++) {
      const marker = (ordered ? `${first + index}.` : bullet) + gap
      const item: Model = { line: lines.length, children: [], parent }
      parent.children.push(item)
      items.push(item.line)
      lines.push(`${quote}${' '.repeat(column)}${marker}item ${item.line}`)
      const body = column + marker.length
      const lead = quote + ' '.repeat(body)
      if (random(5) === 0) lines.push(lead + 'more')
      if (random(8) === 0) lines.push(lead + FENCE, lead + '  code', lead + '   ', lead + FENCE)
      if (depth < 3 && random(3) === 0) list(item, body, depth + 1)
    }
  }
  list(roots, 0, 0)
  return { source: lines.join('\n'), roots, items }
}

function moveModel(roots: Model, selected: ReadonlySet<number>, direction: ListIndentDirection): Set<number> {
  const moved: Model[] = []
  const collect = (item: Model): void => {
    for (const [index, child] of item.children.entries()) {
      if (selected.has(child.line) && (direction === 'indent' ? index > 0 : item !== roots)) moved.push(child)
      else collect(child)
    }
  }
  collect(roots)
  for (const item of direction === 'indent' ? moved : [...moved].reverse()) {
    const parent = item.parent!
    const index = parent.children.indexOf(item)
    if (direction === 'indent') {
      parent.children.splice(index, 1)
      item.parent = parent.children[index - 1]!
      item.parent.children.push(item)
    } else {
      const taken = parent.children.splice(index).slice(1)
      for (const sibling of taken) sibling.parent = item
      item.children.push(...taken)
      item.parent = parent.parent!
      item.parent.children.splice(item.parent.children.indexOf(parent) + 1, 0, item)
    }
  }
  return new Set(moved.map((item) => item.line))
}

function parentsOf(roots: Model): Array<[number, number]> {
  const parents: Array<[number, number]> = []
  const visit = (item: Model): void => { for (const child of item.children) { parents.push([child.line, item.line]); visit(child) } }
  visit(roots)
  return parents
}

const parentsIn = (tree: Map<number, TreeItem>): Array<[number, number]> => [...tree].map(([line, item]) => [line, item.parent?.line ?? -1])

test('the answers of a selection add up to the moves of the selected items', () => {
  const ordinal = (source: string, item: TreeItem) => Number(/^\d+/.exec(source.split('\n')[item.line]!.slice(item.character))?.[0])
  let seed = 20270101
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return (seed >> 8) % limit
  }
  let several = 0
  for (let round = 0; round < 1500; round++) {
    const { source, roots, items } = generate(random)
    const share = 1 + random(4)
    const lines = items.filter(() => random(4) < share)
    const direction = random(2) === 0 ? 'indent' : 'outdent'
    const label = `${direction} ${JSON.stringify(lines)} ${JSON.stringify(source)}`
    assert.deepEqual(parentsIn(listTree(source)!), parentsOf(roots), label)
    const moved = moveModel(roots, new Set(lines), direction)
    if (moved.size > 1) several++

    const answers = listIndentAnswers(source, lines, direction)
    assert.deepEqual(lines.filter((_, index) => answers[index] !== null), [...moved].sort((a, b) => a - b), label)
    const result = applyAll(source, answers)
    const after = listTree(result)!
    const shown = `${label} gave ${JSON.stringify(result)}`
    assert.deepEqual(parentsIn(after), parentsOf(roots), shown)
    assert.equal(listContent(result), listContent(source), shown)
    for (const line of moved) {
      const item = after.get(line)!
      const above = item.list.items[item.list.items.indexOf(item) - 1]
      // An item that joins an ordered list counts on, one that starts a child list starts at one.
      if (item.list.ordered && above) assert.equal(ordinal(result, item), ordinal(result, above) + 1, shown)
      if (item.list.ordered && !above && direction === 'indent') assert.equal(ordinal(result, item), 1, shown)
    }
    // Each answer ends above the next one's item, which is how hosts attribute the lines.
    let end = -1
    for (const answer of answers) for (const { range } of answer ?? []) {
      assert.ok(range.start.line > end, shown)
      end = range.start.line
    }
    if (lines[0] !== undefined) assert.deepEqual(listIndentAnswers(source, [lines[0]], direction), [listIndentEdits(source, lines[0], direction)])
  }
  assert.ok(several > 500, String(several))
})
