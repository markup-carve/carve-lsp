import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareRename, renameEdits } from './rename.js'

const URI = 'file:///doc.crv'

test('prepareRename reports the footnote label under the cursor', () => {
  const result = prepareRename('see[^a]\n\n[^a]: note', { line: 2, character: 2 })
  assert.equal(result?.placeholder, 'a')
})

test('renames every occurrence of a footnote label', () => {
  const source = 'see[^a] and[^a]\n\n[^a]: note'
  const edit = renameEdits(URI, source, { line: 2, character: 2 }, 'b')
  const edits = edit?.changes?.[URI] ?? []
  assert.equal(edits.length, 3)
  assert.ok(edits.every((e) => e.newText === 'b'))
})

test('renames link reference labels', () => {
  const source = '[site]: https://example.com\n\nsee [text][site]'
  const edit = renameEdits(URI, source, { line: 0, character: 2 }, 'home')
  assert.equal(edit?.changes?.[URI]?.length, 2)
})

test('renames link reference labels containing spaces', () => {
  const source = '[my label]: https://example.com\n\nsee [text][my label]'
  const edit = renameEdits(URI, source, { line: 0, character: 3 }, 'home')
  assert.equal(edit?.changes?.[URI]?.length, 2)
})

test('footnote and link-reference labels are separate namespaces', () => {
  const source = '[a]: https://example.com\n\n[^a]: note\n\nuse [x][a] and[^a]'
  const edit = renameEdits(URI, source, { line: 2, character: 2 }, 'b') // on the footnote def
  // Only the two footnote occurrences, not the link reference `[a]`.
  assert.equal(edit?.changes?.[URI]?.length, 2)
})

test('rejects invalid new names', () => {
  const source = 'see[^a]\n\n[^a]: note'
  assert.equal(renameEdits(URI, source, { line: 0, character: 5 }, 'bad name'), null)
})

test('returns null off any label', () => {
  assert.equal(prepareRename('plain text', { line: 0, character: 3 }), null)
})

test('a rename onto another definition of the same kind is declined', () => {
  for (const source of ['[One][a] and [Two][b]\n\n[a]: /first\n[b]: /second\n', '[^a] and [^b]\n\n[^a]: first\n\n[^b]: second\n']) {
    const position = { line: 2, character: source.startsWith('[^') ? 2 : 1 }
    assert.equal(renameEdits(URI, source, position, 'b'), null, source)
    assert.equal(renameEdits(URI, source, position, 'c')?.changes?.[URI]?.length, 2, source)
  }
})

test('a definition is not renamed onto the label of a heading reference', () => {
  const source = '# Title\n\n[Title][] and [x][a]\n\n[a]: /go\n'
  assert.equal(renameEdits(URI, source, { line: 4, character: 1 }, 'Title'), null)
})

test('a rename that would capture an unbound reference or make a task mark is declined', () => {
  const bound = '{{ child.crv }}\n\n[go][B] and [x][A]\n\n[A]: /first\n'
  assert.equal(renameEdits(URI, bound, { line: 4, character: 1 }, 'B'), null)
  const task = '- [a] hi\n\n[a]: /go\n'
  assert.equal(renameEdits(URI, task, { line: 2, character: 1 }, 'x'), null)
  assert.equal(renameEdits(URI, task, { line: 2, character: 1 }, 'b')?.changes?.[URI]?.length, 2)
})

test('a label without a definition may take the name of one', () => {
  const source = '[x][typo]\n\n[site]: /go\n'
  assert.equal(renameEdits(URI, source, { line: 0, character: 5 }, 'site')?.changes?.[URI]?.length, 1)
})

test('a label ending in an unescaped backslash is declined', () => {
  const source = '[x][old]\n\n[old]: /go\n'
  assert.equal(renameEdits(URI, source, { line: 0, character: 4 }, 'a\\'), null)
  assert.equal(renameEdits(URI, source, { line: 0, character: 4 }, 'a\\\\')?.changes?.[URI]?.length, 2)
})
