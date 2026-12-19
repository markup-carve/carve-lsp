import test from 'node:test'
import assert from 'node:assert/strict'
import { format } from './engine.js'
import { resolveTableEditingAction, tableEditingCodeActions, withHorizontalMark } from './table-editing.js'

const uri = 'untitled:table.crv'
const table = '|= Name |={>} Qty |\n| pear | 3 |\n| b\\|x | `a|b` |\n| apple | 10 |\n^ Fruit caption\n'

function actions(source: string, line: number, character: number): Map<string, string> {
  const result = new Map<string, string>()
  for (const action of tableEditingCodeActions(uri, source, { line, character })) {
    const edits = action.edit?.changes?.[uri] ?? []
    assert.equal(edits.length, 1, action.title)
    result.set(action.title, edits[0]!.newText)
  }
  return result
}

function apply(source: string, line: number, character: number, title: string): string {
  const action = tableEditingCodeActions(uri, source, { line, character }).find(candidate => candidate.title === title)
  assert.ok(action, `no action ${title}`)
  const edit = action.edit!.changes![uri]![0]!
  const lines = source.split('\n')
  const start = lines.slice(0, edit.range.start.line).join('\n').length + (edit.range.start.line > 0 ? 1 : 0)
  const end = lines.slice(0, edit.range.end.line).join('\n').length + (edit.range.end.line > 0 ? 1 : 0) + edit.range.end.character
  return source.slice(0, start) + edit.newText + source.slice(end)
}

function assertAligned(result: string): void {
  assert.equal(result, format(result, { alignTables: true }))
}

test('inserts rows above and below, as header rows inside the head', () => {
  const below = apply(table, 1, 3, 'Insert table row below')
  assert.equal(below, '|= Name |={>} Qty |\n| pear  | 3       |\n|       |         |\n| b\\|x  | `a|b`   |\n| apple | 10      |\n^ Fruit caption\n')
  assertAligned(below)
  const aboveHead = apply(table, 0, 3, 'Insert table row above')
  assert.match(aboveHead, /^\|= +\|= +\|\n\|= Name/)
  const belowHead = apply(table, 0, 3, 'Insert table row below')
  assert.match(belowHead.split('\n')[1]!, /^\| +\| +\|$/)
})

test('inserts columns left and right, with header cells in the head', () => {
  const left = apply(table, 2, 3, 'Insert table column left')
  assert.equal(left.split('\n')[0], '|= |= Name |={>} Qty |')
  assert.equal(left.split('\n')[2], '|  | b\\|x  | `a|b`   |')
  assertAligned(left)
  const right = apply(table, 2, 10, 'Insert table column right')
  assert.equal(right.split('\n')[0], '|= Name |={>} Qty |= |')
  assert.equal(right.split('\n')[4], '^ Fruit caption')
})

test('deletes the current row and column', () => {
  assert.equal(apply(table, 3, 2, 'Delete table row'), '|= Name |={>} Qty |\n| pear  | 3       |\n| b\\|x  | `a|b`   |\n^ Fruit caption\n')
  assert.equal(apply(table, 3, 2, 'Delete table column'), '|={>} Qty |\n| 3       |\n| `a|b`   |\n| 10      |\n^ Fruit caption\n')
  const single = '|= a |\n'
  assert.deepEqual([...actions(single, 0, 2).keys()].filter(title => title.startsWith('Delete')), [])
})

test('moves rows within their group and columns with their alignment', () => {
  const down = apply(table, 1, 2, 'Move table row down')
  assert.deepEqual(down.split('\n').slice(1, 3), ['| b\\|x  | `a|b`   |', '| pear  | 3       |'])
  assert.ok(!actions(table, 1, 2).has('Move table row up'), 'a body row does not move into the head')
  assert.ok(!actions(table, 0, 2).has('Move table row down'), 'the head row does not move into the body')
  const right = apply(table, 2, 3, 'Move table column right')
  assert.equal(right, '|={>} Qty |= Name |\n| 3       | pear  |\n| `a|b`   | b\\|x  |\n| 10      | apple |\n^ Fruit caption\n')
  assert.ok(!actions(table, 2, 3).has('Move table column left'))
})

test('sets the alignment of the current column on its head cell', () => {
  const offered = actions(table, 2, 12)
  assert.ok(!offered.has('Align table column right'), 'the column is already right aligned')
  assert.equal(apply(table, 2, 12, 'Align table column center').split('\n')[0], '|= Name |={~} Qty |')
  assert.equal(apply(table, 1, 2, 'Align table column left').split('\n')[0], '|={<} Name |={>} Qty |')
  const vertical = '|={>^ .c} a |\n| 1 |\n'
  assert.equal(apply(vertical, 1, 1, 'Align table column center'), '|={~^ .c} a |\n| 1         |\n')
  assert.ok(![...actions('| a | b |\n| 1 | 2 |\n', 0, 2).keys()].some(title => title.startsWith('Align')), 'no head, no alignment')
})

test('sorts the body rows by the current column', () => {
  const ascending = apply(table, 3, 10, 'Sort table rows by column (ascending)')
  assert.deepEqual(ascending.split('\n').slice(1, 4), ['| pear  | 3       |', '| apple | 10      |', '| b\\|x  | `a|b`   |'])
  assert.ok(!actions(table, 1, 2).has('Sort table rows by column (descending)'), 'the rows are already in that order')
  const byName = apply(table, 1, 2, 'Sort table rows by column (ascending)')
  assert.deepEqual(byName.split('\n').slice(1, 4), ['| apple | 10      |', '| b\\|x  | `a|b`   |', '| pear  | 3       |'])
  assert.ok(![...actions(table, 0, 2).keys()].some(title => title.startsWith('Sort')), 'no sort from the head')
})

test('keeps row attributes, attribute lines and CRLF line ends', () => {
  const source = 'Text\r\n\r\n{#t .wide}\r\n|= a |= b |\r\n| 1 | 2 |{.r}\r\n| 3 | 4 |\r\n'
  const action = tableEditingCodeActions(uri, source, { line: 4, character: 2 }).find(candidate => candidate.title === 'Move table row down')!
  const edit = action.edit!.changes![uri]![0]!
  assert.deepEqual(edit.range, { start: { line: 2, character: 0 }, end: { line: 5, character: 9 } })
  assert.equal(edit.newText, '{#t .wide}\r\n|= a |= b |\r\n| 3  | 4  |\r\n| 1  | 2  |{.r}')
})

test('offers no action where an edit could be wrong', () => {
  const unsafe: [string, string, number][] = [
    ['GFM separator row', '| a | b |\n|---|:-:|\n| 1 | 2 |\n', 2],
    ['block quote', '> | a | b |\n> | 1 | 2 |\n', 0],
    ['list item', '- | a | b |\n  | 1 | 2 |\n', 1],
    ['continuation row', '| a | b |\n+ c | d |\n| 1 | 2 |\n', 0],
    ['span mark', '| a | < |\n| 1 | 2 |\n', 0],
    ['comment line', '| a | b |\n%% note\n| 1 | 2 |\n', 0],
    ['ragged rows', '| a | b |\n| 1 |\n', 0],
    ['positional attribute', '{aligns=left,right}\n|= a |= b |\n| 1 | 2 |\n', 1],
    ['header-rows', '{header-rows=1}\n| a | b |\n| 1 | 2 |\n', 1],
    ['CSV table', '``` csv {table}\na,b\n1,2\n```\n', 1],
    ['paragraph', 'not | a table |\n', 0],
  ]
  for (const [name, source, line] of unsafe) assert.equal(tableEditingCodeActions(uri, source, { line, character: 2 }).length, 0, name)
  assert.equal(tableEditingCodeActions(uri, table, { line: 4, character: 2 }).length, 0, 'caption line')
})

test('every action leaves the table as format with alignTables writes it', () => {
  for (let line = 0; line < 4; line++) for (const character of [0, 3, 10, 14]) {
    for (const [title, text] of actions(table, line, character)) {
      assert.equal(text + '\n', format(text + '\n', { alignTables: true }), title)
    }
  }
})

test('writes a horizontal mark into every head cell prefix spelling', () => {
  assert.equal(withHorizontalMark('= a ', '>'), '={>} a ')
  assert.equal(withHorizontalMark('=', '>'), '={>}')
  assert.equal(withHorizontalMark('={.c} a ', '<'), '={< .c} a ')
  assert.equal(withHorizontalMark('={<v} a ', '~'), '={~v} a ')
  assert.equal(withHorizontalMark('={?v} a ', '>'), '={>v} a ')
  assert.equal(withHorizontalMark('={^} a ', '>'), null)
  assert.equal(withHorizontalMark('={title="}"} a ', '>'), null)
  assert.equal(withHorizontalMark(' a ', '>'), null)
})

test('lazy actions carry no edit until resolved, and resolve to the eager edit', () => {
  const eager = tableEditingCodeActions(uri, table, { line: 2, character: 3 })
  const lazy = tableEditingCodeActions(uri, table, { line: 2, character: 3 }, true)
  assert.deepEqual(lazy.map(action => action.title), eager.map(action => action.title))
  assert.ok(lazy.every(action => action.edit === undefined))
  for (const action of lazy) {
    const resolved = resolveTableEditingAction(action, () => table)
    assert.deepEqual(resolved?.edit, eager.find(candidate => candidate.title === action.title)?.edit, action.title)
  }
  const stale = resolveTableEditingAction(lazy[0]!, () => 'Text\n')
  assert.equal(stale?.edit, undefined, 'a document that no longer holds the table resolves to no edit')
  assert.equal(resolveTableEditingAction({ title: 'Other', data: { carveExport: 'html' } }, () => table), null)
})
