import test from 'node:test'
import assert from 'node:assert/strict'
import { format } from './engine.js'
import { tableEditingCodeActions } from './table-editing.js'

// #756: the formatter moves a trailing row comment onto its own line, and a table with such a line gets no actions.
const uri = 'untitled:comments.crv'

function applied(source: string, line: number, character: number): Map<string, string> {
  const result = new Map<string, string>()
  const lines = source.split('\n')
  const offset = (position: { line: number; character: number }) =>
    lines.slice(0, position.line).reduce((total, text) => total + text.length + 1, 0) + position.character
  for (const action of tableEditingCodeActions(uri, source, { line, character })) {
    const edit = action.edit!.changes![uri]![0]!
    result.set(action.title, source.slice(0, offset(edit.range.start)) + edit.newText + source.slice(offset(edit.range.end)))
  }
  return result
}

const withoutComments = (source: string) => source.replace(/[ \t]+%%.*$/gm, '')

test('inserting a row keeps the trailing comment on its row (#756)', () => {
  const result = applied('| A | B | %% first\n| C | D |\n', 0, 2).get('Insert table row above')
  assert.equal(result, '|   |   |\n| A | B | %% first\n| C | D |\n')
})

test('every action keeps the comments on their rows and leaves the actions available', () => {
  const source = '|= H |= I | %% head\n| pear | 3 |{.x}  %%c\n| apple | 10 |\n| fig | 7 | %% a {b}\n^ Table #: Fruit\n'
  for (const line of [0, 1, 2, 3]) {
    for (const [title, result] of applied(source, line, 2)) {
      const comments = result.split('\n').filter((text) => text.startsWith('|')).map((text) => /[ \t]+%%.*$/.exec(text)?.[0])
      const deleted = title === 'Delete table row' ? /[ \t]+%%.*$/.exec(source.split('\n')[line]!)?.[0] : undefined
      const expected = [' %% head', '  %%c', ' %% a {b}'].filter((comment) => comment !== deleted)
      assert.deepEqual(comments.filter(Boolean).sort(), expected.sort(), `${title} on line ${line}`)
      assert.ok(!/^%%/m.test(result), `${title} on line ${line}: no comment line of its own`)
      assert.equal(withoutComments(result), format(withoutComments(result), { alignTables: true }), title)
      assert.ok(tableEditingCodeActions(uri, result, { line: 1, character: 2 }).length > 1, `${title}: actions after`)
    }
  }
})

test('a moved row takes its comment along', () => {
  const result = applied('| a | 1 |\n| b | 2 | %% two\n| c | 3 |\n', 1, 2).get('Move table row up')
  assert.equal(result, '| b | 2 | %% two\n| a | 1 |\n| c | 3 |\n')
})

test('a `%%` inside a quoted row attribute is no comment', () => {
  const result = applied('| a | b |{title="x %% y"}\n| c | d |\n', 0, 2).get('Insert table row above')
  assert.equal(result, '|   |   |\n| a | b |{title="x %% y"}\n| c | d |\n')
})
