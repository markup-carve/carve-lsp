import assert from 'node:assert/strict'
import test from 'node:test'
import { type Range } from 'vscode-languageserver-types'
import { definitionAt } from './definition.js'
import { referencesAt } from './references.js'
import { renameEdits } from './rename.js'

const URI = 'file:///doc.crv'

function renamed(source: string, line: number, character: number, name: string): string[] {
  const edits = renameEdits(URI, source, { line, character }, name)?.changes?.[URI] ?? []
  return edits.map(({ range, newText }) => `${spot(range)}=${newText}`)
}

function spot(range: Range): string {
  return `${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`
}

test('a label folds space, tab and line feed only, so a no-break space keeps a reference unbound (#737)', () => {
  const source = '# A B\n\n[A\u00a0B]: https://example.com\n\nSee [A B][].'
  assert.equal(definitionAt(URI, source, { line: 4, character: 5 })?.range.start.line, 0)
  const found = referencesAt(URI, source, { line: 0, character: 2 }, { includeDeclaration: true })
  assert.deepEqual(found?.map((location) => [location.range.start.line, location.range.start.character]), [[0, 0], [4, 4]])
})

test('a label still folds a line break and runs of spaces as the engine does', () => {
  const source = 'See [x][foo\nbar] and [y][foo   bar].\n\n[foo bar]: /u'
  assert.equal(definitionAt(URI, source, { line: 1, character: 14 })?.range.start.line, 3)
  assert.equal(definitionAt(URI, source, { line: 0, character: 9 })?.range.start.line, 3)
})

test('the label range of a reference stops at its own bracket, before an attribute run (#739)', () => {
  assert.deepEqual(renamed('[text][foo]{.x}\n\n[foo]: /u', 2, 2, 'bar'), ['0:7-0:10=bar', '2:1-2:4=bar'])
  assert.deepEqual(renamed('[text][foo]{title="]"}\n\n[foo]: /u', 2, 2, 'bar'), ['0:7-0:10=bar', '2:1-2:4=bar'])
  assert.deepEqual(renamed('![alt][foo]{title="[x]"}\n\n[foo]: /u', 2, 2, 'bar'), ['0:7-0:10=bar', '2:1-2:4=bar'])
})

test('a collapsed reference with attributes renames its text label (#739)', () => {
  assert.deepEqual(renamed('[foo][]{.x}\n\n[foo]: /u', 2, 2, 'bar'), ['0:1-0:4=bar', '2:1-2:4=bar'])
})

test('a bracket inside a code span or an escape in the text does not end the text (#739)', () => {
  assert.deepEqual(renamed('![a `]` b][foo]\n\n[foo]: /u', 2, 2, 'bar'), ['0:11-0:14=bar', '2:1-2:4=bar'])
  assert.deepEqual(renamed('[a `[` b][foo]\n\n[foo]: /u', 2, 2, 'bar'), ['0:10-0:13=bar', '2:1-2:4=bar'])
  assert.deepEqual(renamed('[a \\] b][foo]{.x}\n\n[foo]: /u', 2, 2, 'bar'), ['0:9-0:12=bar', '2:1-2:4=bar'])
})

test('a label continued on a quoted line is replaced whole, which rejoins it on one line (#739)', () => {
  const source = '> See [text][foo\n> bar].\n\n[foo bar]: /u'
  assert.deepEqual(renamed(source, 3, 2, 'baz'), ['0:13-1:5=baz', '3:1-3:8=baz'])
})

test('brackets inside a nested attribute run in the text do not move the label (#739)', () => {
  assert.deepEqual(renamed('[a [b]{title="]"}][foo]\n\n[foo]: /u', 2, 2, 'bar'), ['0:19-0:22=bar', '2:1-2:4=bar'])
  assert.deepEqual(renamed('[x][a\\]b]{.c}\n\n[a\\]b]: /u', 2, 2, 'z'), ['0:4-0:8=z', '2:1-2:5=z'])
})

test('a shortcut reference followed by an unrelated bracket keeps its label', () => {
  assert.deepEqual(renamed('[foo][unfinished\n\n[foo]: /u', 2, 2, 'bar'), ['0:1-0:4=bar', '2:1-2:4=bar'])
})

test('a label continued in a list item keeps its whole span', () => {
  assert.deepEqual(renamed('- [x][foo\n  bar]\n\n[foo bar]: /u', 3, 2, 'baz'), ['0:6-1:5=baz', '3:1-3:8=baz'])
})

test('a reference nested in the text does not take the outer label (#739)', () => {
  assert.deepEqual(renamed('[![icon][foo]{.small}][foo]\n\n[foo]: /u', 2, 2, 'bar'), ['0:23-0:26=bar', '0:9-0:12=bar', '2:1-2:4=bar'])
})

test('a table cell label with an escaped pipe and a literal > on a continuation line keep their range', () => {
  assert.deepEqual(renamed('| [text][a\\|b] |\n\n[a|b]: /u', 2, 2, 'z'), ['0:9-0:13=z', '2:1-2:4=z'])
  assert.deepEqual(renamed('[x][foo\n> bar]\n\n[foo > bar]: /u', 3, 2, 'baz'), ['0:4-1:5=baz', '3:1-3:10=baz'])
})

test('a > after the quote markers of a continuation line is label text', () => {
  assert.deepEqual(renamed('> [x][foo\n> > bar]\n\n[foo > bar]: /u', 3, 2, 'baz'), ['0:6-1:7=baz', '3:1-3:10=baz'])
})

test('a table cell keeps an escaped pipe inside a code span of a collapsed label', () => {
  assert.deepEqual(renamed('| [a\\|b`\\|`][] |\n\n[a|b`\\|`]: /u', 2, 2, 'z'), ['0:3-0:11=z', '2:1-2:8=z'])
})

test('quote markers inside a list item and escaped backticks in a cell label keep the range', () => {
  assert.deepEqual(renamed('- > [x][foo\n  > bar]\n\n[foo bar]: /u', 3, 2, 'baz'), ['0:8-1:7=baz', '3:1-3:8=baz'])
  assert.deepEqual(renamed('| [a\\`\\|b\\`][] |\n\n[a\\`|b\\`]: /u', 2, 2, 'z'), ['0:3-0:11=z', '2:1-2:8=z'])
})
