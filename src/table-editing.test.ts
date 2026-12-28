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
  const shifted = table.replace('| pear | 3 |\n', '| pear | 3 |\n| new | 1 |\n')
  const deleteRow = tableEditingCodeActions(uri, table, { line: 2, character: 3 }, true).find(action => action.title === 'Delete table row')!
  assert.equal(resolveTableEditingAction(deleteRow, () => shifted)?.edit, undefined, 'an edited table resolves to no edit')
  assert.equal(resolveTableEditingAction({ title: 'Other', data: { carveExport: 'html' } }, () => table), null)
})

test('keeps the head, cell text and attributes the edit does not mean to change', () => {
  assert.ok(![...actions('|={} Name |\n| 1 |\n', 0, 3).keys()].some(title => title.startsWith('Align')), '`{}` is text, not a prefix')
  const bodyHeader = '|= a |\n| c |\n|= b |\n'
  const offered = actions(bodyHeader, 2, 2)
  assert.ok(!offered.has('Move table row up'), 'a header-only body row does not move into the head')
  assert.ok(!offered.has('Sort table rows by column (ascending)'))
  assert.ok(!actions('|= a | x |\n|= b | y |\n| c | z |\n', 2, 8).has('Delete table column'), 'a body row does not become a head row')
  for (const key of ['body-rows=2,1', 'header-cols=1', 'body-header-rows=1'])
    assert.equal(tableEditingCodeActions(uri, `{${key}}\n| a |\n| b |\n| c |\n`, { line: 1, character: 2 }).length, 0, key)
  assert.equal(tableEditingCodeActions(uri, '| a |{title="{test}"} < |\n| 1 | 2 |\n', { line: 0, character: 2 }).length, 0, 'span behind a quoted brace')
})

test('deleting the head row that aligns a column resolves to an edit', () => {
  const source = '|={>} a | b |\n| 1 | 2 |\n'
  const eager = actions(source, 0, 3)
  assert.equal(eager.get('Delete table row'), '| 1 | 2 |')
  const lazy = tableEditingCodeActions(uri, source, { line: 0, character: 3 }, true).find(action => action.title === 'Delete table row')!
  assert.equal(resolveTableEditingAction(lazy, () => source)?.edit?.changes?.[uri]?.[0]?.newText, '| 1 | 2 |')
})

test('sorts numbers by value and links by their text', () => {
  const numbers = '|= n |\n| -2 |\n| 1.2 |\n| -10 |\n| 1.11 |\n| x |\n'
  assert.equal(apply(numbers, 1, 2, 'Sort table rows by column (ascending)'), '|= n   |\n| -10  |\n| -2   |\n| 1.11 |\n| 1.2  |\n| x    |\n')
  const links = '|= l |\n| <https://z.org> |\n| <https://a.org> |\n'
  assert.equal(apply(links, 1, 2, 'Sort table rows by column (ascending)'), '|= l              |\n| <https://a.org> |\n| <https://z.org> |\n')
})

test('builds eager edits only for tables up to 400 cells', () => {
  const rows = (count: number) => '|= a |\n' + Array.from({ length: count }, (_, index) => `| ${index} |`).join('\n') + '\n'
  assert.ok(tableEditingCodeActions(uri, rows(399), { line: 1, character: 2 }).length > 0)
  assert.equal(tableEditingCodeActions(uri, rows(400), { line: 1, character: 2 }).length, 0)
  assert.ok(tableEditingCodeActions(uri, rows(400), { line: 1, character: 2 }, true).length > 0)
})

test('does not move a lone backtick next to another one', () => {
  const source = '| ` | a | ` |\n'
  const lazy = tableEditingCodeActions(uri, source, { line: 0, character: 6 }, true).map(action => action.title)
  assert.ok(!lazy.includes('Move table column right') && !lazy.includes('Move table column left'))
})

test('agrees with the parse on rows, comments and literal braces', () => {
  assert.equal(tableEditingCodeActions(uri, '|= a |= b |\n| 2 |{title="c|d"}\n', { line: 1, character: 2 }, true).length, 0, 'pipe in a row attribute')
  const commented = '|= A |\n| 1 | %% note\n| 2 |\n'
  const lazy = tableEditingCodeActions(uri, commented, { line: 1, character: 2 }, true).map(action => action.title)
  assert.deepEqual(lazy, [...actions(commented, 1, 2).keys()])
  assert.ok(lazy.includes('Move table row down'))
  assert.ok(![...actions('|={1} Head |\n| 1 |\n', 0, 3).keys(), ...tableEditingCodeActions(uri, '|={1} Head |\n| 1 |\n', { line: 0, character: 3 }, true).map(action => action.title)]
    .some(title => title.startsWith('Align')))
  const big = '|= n |\n| 9007199254740993 |\n| 9007199254740992 |\n'
  assert.equal(apply(big, 1, 2, 'Sort table rows by column (ascending)'), '|= n               |\n| 9007199254740992 |\n| 9007199254740993 |\n')
})

test('reads bare positional keys, document references, exact decimals and the row tail', () => {
  assert.equal(tableEditingCodeActions(uri, '{header-rows}\n| a |\n| b |\n', { line: 1, character: 2 }, true).length, 0)
  const refs = '|= l |\n| [z][link] |\n| b |\n\n[link]: https://example.com\n'
  assert.ok(actions(refs, 1, 2).has('Sort table rows by column (ascending)'), 'the link sorts by its text `z`')
  assert.ok(!actions(refs, 1, 2).has('Sort table rows by column (descending)'))
  const decimals = '|= n |\n| 9007199254740993 |\n| 9007199254740992.0 |\n| -0.5 |\n| 0 |\n'
  assert.deepEqual(apply(decimals, 1, 2, 'Sort table rows by column (ascending)').split('\n').slice(1, 5).map(line => line.replace(/[| ]/g, '')),
    ['-0.5', '0', '9007199254740992.0', '9007199254740993'])
  const tail = '|= a |= b |\n| x | 123 |{#record}\n'
  const inTail = [...actions(tail, 1, 15).keys()]
  assert.ok(inTail.includes('Insert table row above') && !inTail.some(title => title.includes('column')), 'only row actions in a row attribute')
  assert.ok(actions(tail, 1, 10).has('Delete table column'))
})

test('keeps CRLF for a single-row table at the end of the document', () => {
  const action = tableEditingCodeActions(uri, 'Text\r\n\r\n| a |', { line: 2, character: 2 }).find(candidate => candidate.title === 'Insert table row below')!
  assert.equal(action.edit!.changes![uri]![0]!.newText, '| a |\r\n|   |')
})

test('sorts by shown text, ignores footnote numbering, unrelated attributes and lone CR', () => {
  const tags = '|= t |\n| #z |\n| #a |\n'
  assert.ok(actions(tags, 1, 2).has('Sort table rows by column (ascending)'))
  const mail = '|= m |\n| pear |\n| <z@x.com> |\n'
  assert.ok(!actions(mail, 1, 2).has('Sort table rows by column (ascending)'), '`z@x.com` sorts after `pear`')
  const notes = '|= a |\n| z ^[one] |\n| a ^[two] |\n'
  const offered = actions(notes, 1, 2)
  assert.ok(offered.has('Delete table row') && offered.has('Move table row down') && offered.has('Sort table rows by column (ascending)'))
  for (const line of ['{title="Data rows by city"}', '{data-arrows="on"}'])
    assert.ok(tableEditingCodeActions(uri, `${line}\n|= a |\n| b |\n`, { line: 1, character: 2 }).length > 0, line)
  assert.equal(tableEditingCodeActions(uri, 'para\r| X | Q |\n| a | b |\n', { line: 1, character: 2 }).length, 0)
})

test('skips sorting by cross-references and eager edits of tables that align large', () => {
  const xref = '# Zebra\n\n|= r |\n| </#Zebra> |\n| Apple |\n'
  assert.ok(![...actions(xref, 3, 2).keys()].some(title => title.startsWith('Sort')))
  const wide = '|= a |\n| ' + 'x'.repeat(10_000) + ' |\n' + Array.from({ length: 20 }, () => '| y |').join('\n') + '\n'
  assert.equal(tableEditingCodeActions(uri, wide, { line: 1, character: 2 }).length, 0)
  assert.ok(tableEditingCodeActions(uri, wide, { line: 1, character: 2 }, true).length > 0)
})

test('leaves a table a list item took with `+`, and unknown text in sort columns', () => {
  assert.equal(tableEditingCodeActions(uri, '- foo\n+\n|= h |\n| 1 | %% note\n| 3 |\n- bar\n', { line: 2, character: 2 }, true).length, 0)
  assert.ok(tableEditingCodeActions(uri, '::: note\n|= a |\n| b |\n:::\n', { line: 2, character: 2 }).length > 0, 'an admonition body is editable')
  assert.ok(![...actions('|= i |\n| :index[Zebra] |\n| apple |\n', 1, 2).keys()].some(title => title.startsWith('Sort')))
  const caption = '|= a |\n| b |\n^ ' + 'c'.repeat(20_000) + '\n'
  assert.equal(tableEditingCodeActions(uri, caption, { line: 1, character: 2 }).length, 0, 'the caption counts toward the eager size')
  const zeros = '|= n |\n| 0.' + '0'.repeat(10_000) + '1 |\n| 0 |\n'
  assert.ok(tableEditingCodeActions(uri, zeros, { line: 1, character: 2 }, true).some(action => action.title === 'Sort table rows by column (ascending)'))
})

test('reads unresolved references, wide characters and language prefixes', () => {
  assert.ok(![...actions('|= n |\n| [2][missing] |\n| 10 |\n', 1, 2).keys()].some(title => title.startsWith('Sort')))
  const wide = '|= a |\n| ' + '界'.repeat(690) + ' |\n' + Array.from({ length: 20 }, () => '| y |').join('\n') + '\n'
  assert.equal(tableEditingCodeActions(uri, wide, { line: 1, character: 2 }).length, 0)
  assert.equal(apply('|={:fr} Nom |\n| a |\n', 1, 2, 'Align table column left').split('\n')[0], '|={< :fr} Nom |')
})

test('reads footnote references and resolved reference images', () => {
  assert.ok(![...actions('|= n |\n| 2[^missing] |\n| 10 |\n', 1, 2).keys()].some(title => title.startsWith('Sort')))
  const images = '|= i |\n| ![z][img] |\n| apple |\n\n[img]: z.png\n'
  assert.ok(actions(images, 1, 2).has('Sort table rows by column (ascending)'))
})

test('keeps escapes the document definitions make necessary', () => {
  const source = '|= h |\n| \\[z] |\n\n[z]: /url\n'
  assert.equal(apply(source, 1, 2, 'Insert table row below'), '|= h   |\n| \\[z] |\n|      |\n\n[z]: /url\n')
})

test('lists actions in linear time for long backtick runs', () => {
  const cell = '\\``'.repeat(3000)
  const source = `|= a |= b |\n| ${cell} | x |\n| y | z |\n`
  const started = performance.now()
  tableEditingCodeActions(uri, source, { line: 1, character: 2 }, true)
  assert.ok(performance.now() - started < 2000)
})

test('keeps every row when the formatter moves a trailing comment', () => {
  const result = apply('|= A |\n| 1 | %% note\n| 2 |\n', 1, 2, 'Insert table row below')
  assert.match(result, /\| 2 +\|/)
  assert.match(result, /%% note/)
  assert.ok(tableEditingCodeActions(uri, '|= a |\n| b |\n\n{.a}\n%% note\n[z]: /url\n', { line: 1, character: 2 }).length > 0, 'a commented definition elsewhere')
})

test('reads a BOM-led definition and bounds combining marks and footnote bodies', () => {
  const bom = '\uFEFF[z]: /url\n\n|= h |\n| \\[z] |\n'
  assert.match(apply(bom, 3, 2, 'Insert table row below'), /\| \\\[z\] \|/)
  const marks = '|= a |\n| e' + '\u0301'.repeat(20_000) + ' |\n'
  assert.equal(tableEditingCodeActions(uri, marks, { line: 1, character: 2 }).length, 0)
  const note = '|= a |\n| b ^[x] |\n\n[^n]:\n  |= big |\n  | ' + 'x'.repeat(2000) + ' |\n'
  assert.ok(tableEditingCodeActions(uri, note, { line: 1, character: 2 }).length > 0)
})

test('copies a definition together with its attribute line', () => {
  const source = '|= h |\n| \\[z] |\n\n{.a}\n[z]: /url\n'
  assert.match(apply(source, 1, 2, 'Insert table row below'), /\| \\\[z\] \|/)
})

test('a pipe in a quoted row attribute does not stop the row and column actions', () => {
  const source = '| a | b |{title="p|q"}\n| c | d |\n'
  assert.equal(apply(source, 0, 2, 'Move table column right'), '| b | a |{title="p|q"}\n| d | c |\n')
  assert.equal(apply(source, 0, 2, 'Move table row down'), '| c | d |\n| a | b |{title="p|q"}\n')
})

test('a comment behind a pipe in quotes ends the row there', () => {
  assert.match(apply('| a |{title="p| %% q"}\n| c | d |\n', 1, 2, 'Move table row up'), /^\| c \| d +\|\n\| a \| \{title="p \| %% q"\}\n$/)
})
