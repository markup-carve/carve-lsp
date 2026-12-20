import assert from 'node:assert/strict'
import test from 'node:test'
import { definitionRequest } from './definition-request.js'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'

// When the open document resolves nothing, the workspace index answers; it must not override what the render decided.
const uri = 'file:///d.crv'
const other = 'file:///other.crv'

function indexOf(source: string, extra?: string): WorkspaceIndex {
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  if (extra !== undefined) index.update(other, extra, 1)
  return index
}

const definition = (source: string, line: number, character: number, extra?: string) => {
  const found = definitionRequest(indexOf(source, extra), uri, source, { line, character })
  return found && [found.uri, found.range.start.line]
}

const references = (source: string, line: number, character: number, extra?: string) =>
  referencesRequest(indexOf(source, extra), uri, source, { line, character }, { includeDeclaration: false })
    ?.map((location) => [location.uri === uri ? 'd' : 'other', location.range.start.line, location.range.start.character])

test('definition on an unresolved fragment link inside a heading answers nothing (#752)', () => {
  const source = '# See [go](#y).\n'
  for (const character of [6, 7, 9, 11, 12, 13]) assert.equal(definition(source, 0, character), null, `column ${character}`)
  // The heading's own text still answers the heading.
  assert.deepEqual(definition(source, 0, 4), [uri, 0])
})

test('definition on an unresolved fragment link looks other files up by the link id, not the heading', () => {
  assert.equal(definition('# See [go](#y).\n', 0, 7, '# See go.\n'), null)
  assert.deepEqual(definition('# See [go](#y).\n', 0, 7, '# y\n'), [other, 0])
})

test('definition on a link to a block id the render drops answers nothing (#752)', () => {
  assert.equal(definition('{#x}\n{% hidden %}\n\n# See [go](#x).\n', 3, 7), null)
})

test('definition on a literal crossref to an unnumbered block does not take the block by spelling', () => {
  assert.equal(definition('{#x}\n```\ncode\n```\n\nSee </#x>.\n', 5, 7), null)
})

test('references on an unresolved fragment link leave out usages the render drops (#750)', () => {
  assert.deepEqual(references('See [go](#y).\n\n[^n]: [hidden](#y)\n', 0, 10), [['d', 0, 10]])
  assert.deepEqual(references('{#x}\n{% hidden %}\n\nSee [go](#x).\n\n[^n]: [hidden](#x)\n', 3, 10), [['d', 3, 10]])
  // A referenced footnote renders, and so does its link.
  assert.deepEqual(references('See [go](#y).\n\n[^n]: [hidden](#y)\n\nx[^n]\n', 0, 10), [['d', 0, 10], ['d', 2, 16]])
})

test('references on an unresolved fragment link still group other files by spelling', () => {
  assert.deepEqual(references('See [go](#y).\n\n[^n]: [hidden](#y)\n', 0, 10, 'Go [there](#y).\n'), [['d', 0, 10], ['other', 0, 12]])
})

test('references on a shadowed host id answer nothing (#747)', () => {
  const tables = '{#x}\n| a |\n^ Table #: A\n\n{#x}\n| b |\n^ Table #: B\n\nSee </#x>.\n'
  assert.deepEqual(references(tables, 4, 2), [])
  // A file including only the shadowed table still reaches it.
  assert.deepEqual(references(tables, 4, 2, '{{ d.crv @lines:5-7 }}\n\nSee </#x>.\n'), [['other', 2, 7]])
  const mixed = '{#x}\npara\n\n{#x}\n| u |\n\n{#x}\n| n |\n^ Table #: N\n\nSee </#x> and [g](#x).\n'
  assert.deepEqual(references(mixed, 3, 2), [])
  // The paragraph owns the fragment id and the numbered table the crossref id.
  assert.deepEqual(references(mixed, 0, 2), [['d', 10, 14]])
  assert.deepEqual(references(mixed, 6, 2), [['d', 10, 4]])
})

test('definition on a literal crossref does not take another file\'s bare block id', () => {
  for (const character of [4, 7]) assert.equal(definition('See </#x>.\n', 0, character, '{#x}\npara\n'), null)
  assert.deepEqual(definition('See </#x>.\n', 0, 7, '{#x}\n| t |\n^ Table #: T\n'), [other, 0])
  assert.deepEqual(definition('See [go](#x).\n', 0, 10, '{#x}\npara\n'), [other, 0])
})

test('a citation inside an unresolved fragment link keeps its own definition', () => {
  const source = 'See [:cite[doe]](#missing).\n\n::: references\n[@doe]: Doe, 2020.\n:::\n'
  assert.deepEqual(definition(source, 0, 12), [uri, 3])
})

test('a crossref falls back to the numbered host, not the first host with the id', () => {
  const tables = '{#x}\n| a |\n^ Table: A\n\n{#x}\n| b |\n^ Table #: B\n'
  for (const character of [4, 7]) assert.deepEqual(definition('See </#x>.\n', 0, character, tables), [other, 4])
})

test('the text right after an unresolved link in a heading still answers the heading', () => {
  assert.deepEqual(definition('# A [go](#y)text\n', 0, 12, '# y\n'), [uri, 0])
  assert.deepEqual(definition('# A [go](#y)text\n', 0, 8, '# y\n'), [other, 0])
})

test('a link the render drops reaches no other file either', () => {
  for (const character of [8, 12]) assert.equal(definition('x\n\n[^n]: [go](#y)\n', 2, character, '# y\n'), null)
})

test('a fragment link falls back to the host the render gives the id first', () => {
  const notes = 'Text[^a]\n\n[^a]: {#y}\n    Note\n\n{#y}\nBody\n'
  for (const character of [2, 6]) assert.deepEqual(definition('[go](#y)\n', 0, character, notes), [other, 5])
})
