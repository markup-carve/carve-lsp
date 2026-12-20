import assert from 'node:assert/strict'
import test from 'node:test'
import { type Location } from 'vscode-languageserver-types'
import { definitionRequest } from './definition-request.js'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'

const URI = 'file:///doc.crv'
const OTHER = 'file:///other.crv'

function indexOf(files: Record<string, string>): WorkspaceIndex {
  const index = new WorkspaceIndex()
  for (const [uri, source] of Object.entries(files)) index.update(uri, source, 1)
  return index
}

function spots(locations: Location[] | null): string[] {
  return (locations ?? []).map(({ uri, range }) => `${uri === URI ? '' : `${uri} `}${range.start.line}:${range.start.character}`)
}

test('a crossref spelled in another normalization form resolves as the render links it (#734)', () => {
  const source = '# Café\n\nSee </#Cafe\u0301>.'
  const index = indexOf({ [URI]: source })
  assert.equal(definitionRequest(index, URI, source, { line: 2, character: 8 })?.range.start.line, 0)
  const withDeclaration = { includeDeclaration: true }
  assert.deepEqual(spots(referencesRequest(index, URI, source, { line: 2, character: 8 }, withDeclaration)), ['0:0', '2:4'])
  assert.deepEqual(spots(referencesRequest(index, URI, source, { line: 0, character: 2 }, withDeclaration)), ['0:0', '2:4'])
  assert.deepEqual(index.diagnostics(URI), [])
})

test('a crossref whose only host is unnumbered resolves nowhere, while a fragment link still reaches it (#735)', () => {
  const source = '{#tab}\n| t |\n\nSee </#tab> and [Go](#tab).'
  const index = indexOf({ [URI]: source })
  assert.equal(definitionRequest(index, URI, source, { line: 3, character: 7 }), null)
  assert.deepEqual(referencesRequest(index, URI, source, { line: 3, character: 7 }, { includeDeclaration: true }), [])
  assert.deepEqual(spots(referencesRequest(index, URI, source, { line: 0, character: 2 }, { includeDeclaration: true })), ['1:0', '3:16'])
  assert.equal(definitionRequest(index, URI, source, { line: 3, character: 22 })?.range.start.line, 1)
})

test('a crossref in another file does not reach an unnumbered host either (#735)', () => {
  const host = '{#tab}\n| t |\n'
  const usage = 'See </#tab> and [Go](#tab).\n'
  const index = indexOf({ [URI]: host, [OTHER]: usage })
  assert.equal(definitionRequest(index, OTHER, usage, { line: 0, character: 7 }), null)
  assert.deepEqual(referencesRequest(index, OTHER, usage, { line: 0, character: 7 }, { includeDeclaration: true }), [])
  assert.deepEqual(spots(referencesRequest(index, URI, host, { line: 0, character: 2 }, { includeDeclaration: false })), [`${OTHER} 0:22`])
})

test('a crossref in another file still reaches a numbered host', () => {
  const host = '{#tab}\n| t |\n^ Table #: T\n'
  const usage = 'See </#tab>.\n'
  const index = indexOf({ [URI]: host, [OTHER]: usage })
  assert.equal(definitionRequest(index, OTHER, usage, { line: 0, character: 7 })?.uri, URI)
  assert.deepEqual(index.diagnostics(OTHER), [])
})

test('a reachable heading does not make an unnumbered host with the same id reachable (#735)', () => {
  const source = '# tab\n\nSee </#tab>.\n'
  const table = '{#tab}\n| t |\n'
  const index = indexOf({ [URI]: source, [OTHER]: table })
  const fromUsage = spots(referencesRequest(index, URI, source, { line: 2, character: 7 }, { includeDeclaration: true }))
  assert.ok(!fromUsage.some((spot) => spot.startsWith(OTHER)), fromUsage.join(' '))
  assert.deepEqual(referencesRequest(index, OTHER, table, { line: 0, character: 2 }, { includeDeclaration: false }), [])
})

test('the cursor on the marker of a crossref inside a heading applies the same reach (#735)', () => {
  const source = '# See </#tab> and [Go](#tab).\n'
  const table = '{#tab}\n| t |\n'
  const index = indexOf({ [URI]: source, [OTHER]: table })
  const onMarker = referencesRequest(index, URI, source, { line: 0, character: 6 }, { includeDeclaration: false })
  const onId = referencesRequest(index, URI, source, { line: 0, character: 9 }, { includeDeclaration: false })
  assert.deepEqual(onMarker, onId)
  assert.deepEqual(onId, [])
})

test('a caption that spells a number stays reachable when only an including document numbers it', () => {
  const parent = '{{ child.crv }}\n\n[^n]: Note.\n\n  {#tab}\n  | t |\n  ^ Table #: T\n'
  const child = 'See </#tab>[^n].\n'
  const index = indexOf({ [URI]: parent, [OTHER]: child })
  assert.equal(definitionRequest(index, OTHER, child, { line: 0, character: 7 })?.uri, URI)
  assert.deepEqual(spots(referencesRequest(index, OTHER, child, { line: 0, character: 7 }, { includeDeclaration: true })), ['4:4', `${OTHER} 0:7`])
})

test('a decomposed explicit id and the same spelling in another file still match', () => {
  const host = '{id="Cafe\u0301"}\n# Heading\n'
  const usage = 'See </#Cafe\u0301>.\n'
  const index = indexOf({ [URI]: host, [OTHER]: usage })
  assert.equal(definitionRequest(index, OTHER, usage, { line: 0, character: 7 })?.uri, URI)
  assert.deepEqual(index.diagnostics(OTHER), [])
})

test('a numbered host or heading the render reaches wins over a caption only an include may number', () => {
  const third = 'file:///third.crv'
  const shadowed = '[^n]: Note.\n\n  {#tab}\n  | t |\n  ^ Table #: T\n'
  const heading = '{#tab}\n# Tab\n'
  const usage = 'See </#tab>.\n'
  const index = indexOf({ [URI]: shadowed, [third]: heading, [OTHER]: usage })
  assert.equal(definitionRequest(index, OTHER, usage, { line: 0, character: 7 })?.uri, third)
})

test('a fragment link still matches an id only as spelled', () => {
  const host = '# Café\n'
  const usage = 'See [x](#Cafe\u0301).\n'
  const index = indexOf({ [URI]: host, [OTHER]: usage })
  assert.equal(definitionRequest(index, OTHER, usage, { line: 0, character: 10 }), null)
})

test('a panel of a numbered figure group stays reachable when only an including document numbers it', () => {
  const parent = '{{ child.crv }}\n\n[^n]: Note.\n\n  ::: figure\n  {#tab}\n  | t |\n  :::\n  ^ Figure #: Group\n'
  const child = 'See </#tab>[^n].\n'
  const index = indexOf({ [URI]: parent, [OTHER]: child })
  assert.equal(definitionRequest(index, OTHER, child, { line: 0, character: 7 })?.uri, URI)
})

test('a paragraph id inside a numbered figure group is no crossref target', () => {
  const parent = '{{ child.crv }}\n\n[^n]: Note.\n\n  ::: figure\n  {#foo}\n  Text.\n\n  | t |\n  :::\n  ^ Figure #: Group\n'
  const child = 'See </#foo>[^n].\n'
  const index = indexOf({ [URI]: parent, [OTHER]: child })
  assert.equal(definitionRequest(index, OTHER, child, { line: 0, character: 7 }), null)
})

test('a decomposed crossref in a snippet groups with the same crossref outside it (#734)', async () => {
  const { referencesAt } = await import('./references.js')
  const source = '# Café\n\n{$s}: See </#Cafe\u0301>.\n\n{{ $s }}\n\nAnd </#Cafe\u0301>.\n'
  const found = referencesAt(URI, source, { line: 0, character: 2 }, { includeDeclaration: true })
  assert.deepEqual(found?.map((location) => location.range.start.line), [0, 2, 6])
})

test('an unnumbered code include in a numbered figure group is no crossref target', () => {
  const parent = '{{ child.crv }}\n\n[^n]: Note.\n\n  ::: figure\n  {#code}\n  {{ code.js }}\n  ^ Some code\n  :::\n  ^ Figure #: Group\n'
  const child = 'See </#code>[^n].\n'
  const index = indexOf({ [URI]: parent, [OTHER]: child })
  assert.equal(definitionRequest(index, OTHER, child, { line: 0, character: 8 }), null)
})
