import test from 'node:test'
import assert from 'node:assert/strict'
import { documentLinks } from './document-links.js'

test('links inline, reference-definition, and autolink destinations', () => {
  // 0.2 U-005: a definition directly under text is text, so blank lines separate the blocks.
  const links = documentLinks('file:///docs/a.crv', '[x](b.crv#h)\n\n[r]: https://example.test\n\n<mailto:a@example.test>\n')
  assert.deepEqual(links.map((link) => link.target), [
    'file:///docs/b.crv#h',
    'https://example.test/',
    'mailto:a@example.test',
  ])
})

test('an escaped destination is ranged as written', () => {
  const [link] = documentLinks('file:///ws/a.crv', '[go](old\\(1\\).crv)\n')
  assert.equal(link?.target, 'file:///ws/old(1).crv')
  assert.deepEqual(link?.range, { start: { line: 0, character: 5 }, end: { line: 0, character: 17 } })
  const [slash] = documentLinks('file:///ws/a.crv', '[x](file.crv?q=\\\\)\n')
  assert.deepEqual(slash?.range, { start: { line: 0, character: 4 }, end: { line: 0, character: 17 } })
})
