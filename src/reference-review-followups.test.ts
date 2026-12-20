import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { definitionRequest } from './definition-request.js'
import { referencesRequest, type IncomingOptions } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import { workspaceGraph } from './workspace-graph.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

// Follow-ups to the post-merge review of #765 and #771: the workspace fallback and incoming include references.
const uri = 'file:///d.crv'
const other = 'file:///other.crv'

function definition(source: string, line: number, character: number, extra?: string) {
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  if (extra !== undefined) index.update(other, extra, 1)
  const found = definitionRequest(index, uri, source, { line, character })
  return found && [found.uri, found.range.start.line]
}

test('a fragment link falls back to the host that owns the id, not a heading that renders after it', () => {
  const notes = 'Text[^a]\n\n[^a]: {#y}\n    # Note\n\n{#y}\nBody\n'
  assert.deepEqual(definition('[go](#y)\n', 0, 2, notes), [other, 5])
})

test('a crossref falls back to the heading that owns the id, not a code include whose id it shares', () => {
  const listing = '{#x}\n{{ example.js @code:js }}\n^ Listing #: test\n\n{#x}\n# H\n'
  assert.deepEqual(definition('See </#x>.\n', 0, 7, listing), [other, 4])
  // A heading in an unreferenced footnote is only a fallback: the numbered listing keeps the id.
  const hidden = '{#x}\n{{ example.js @code:js }}\n^ Listing #: test\n\n[^n]: {#x}\n    # N\n\n{{ child.crv }}\n'
  assert.deepEqual(definition('See </#x>.\n', 0, 7, hidden), [other, 0])
  // When the footnote holds both, they render together and the heading wins.
  const both = '[^n]: {#x}\n    # N\n\n    {#x}\n    {{ example.js @code:js }}\n    ^ Listing #: L\n\n{{ child.crv }}\n'
  assert.deepEqual(definition('See </#x>[^n].\n', 0, 7, both), [other, 0])
  // A numbered table after the include does not take the id from it: the render links "Listing 1".
  const table = '{#x}\n{{ example.js @code:js }}\n^ Listing #: L\n\n{#x}\n| t |\n^ Table #: T\n\n{{ child.crv }}\n'
  assert.deepEqual(definition('See </#x>.\n', 0, 7, table), [other, 0])
})

test('the workspace graph links a crossref to the host go to definition picks', () => {
  const index = new WorkspaceIndex()
  index.update('file:///hidden.crv', '[^n]: {#A}\n    # N\n\n{{ child.crv }}\n', 1)
  index.update('file:///shown.crv', '# A\n', 1)
  index.update(uri, 'See </#A>.\n', 1)
  const edge = workspaceGraph(index).edges.find((found) => found.from === uri && found.key === 'A')
  assert.equal(edge?.to, 'file:///shown.crv')
  assert.deepEqual(definitionRequest(index, uri, 'See </#A>.\n', { line: 0, character: 7 })?.uri, 'file:///shown.crv')
  // The crossref's own document resolves first, a fallback heading there included.
  const own = 'See </#x>.\n\n[^n]: {#x}\n    # N\n\n{{ child.crv }}\n'
  index.update('file:///own.crv', own, 1)
  index.update('file:///x.crv', '# x\n', 1)
  const ownEdge = workspaceGraph(index).edges.find((found) => found.from === 'file:///own.crv' && found.key === 'x')
  assert.equal(ownEdge?.to, 'file:///own.crv')
  assert.equal(definitionRequest(index, 'file:///own.crv', own, { line: 0, character: 7 })?.uri, 'file:///own.crv')
})

test('a citation inside an unrendered fragment link keeps its own definition', () => {
  const source = 'x\n\n[^n]: [:cite[doe]](#y)\n\n::: references\n[@doe]: Doe, 2020.\n:::\n'
  assert.deepEqual(definition(source, 2, 15), [uri, 5])
})

test('a citation in a code include\'s caption link goes to the citation, not the included file', () => {
  const source = '{{ example.js @code:js }}\n^ Listing #: [:cite[doe]](#x)\n\n::: references\n[@doe]: Doe, 2020.\n:::\n'
  const resolver: IncludeResolver = (path): IncludeResolved => path === 'example.js'
    ? { ok: true, id: '/book/example.js', watch: '/book/example.js', source: 'x\n', bytes: 2 }
    : { ok: false, id: `/book/${path}`, denial: 'not-found' }
  const index = new WorkspaceIndex()
  index.update('file:///book/d.crv', source, 1)
  const found = definitionRequest(index, 'file:///book/d.crv', source, { line: 1, character: 21 }, { resolver, sourcePath: '/book/d.crv', includeRoot: '/book' })
  assert.deepEqual(found && [found.uri, found.range.start.line], ['file:///book/d.crv', 4])
})

const bookUri = (name: string): string => pathToFileURL(`/book/${name}`).toString()

function references(book: Record<string, string>, at: { line: number, character: number }, indexed: Array<[string, string, string?]>, extra: Partial<IncomingOptions> = {}) {
  const resolver: IncludeResolver = (path): IncludeResolved => {
    const source = book[path]
    const id = `/book/${path}`
    return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const index = new WorkspaceIndex()
  for (const [name, source, version] of indexed) index.update(bookUri(name), source, version ?? 1)
  const includes = { resolver, sourcePath: '/book/middle.crv', includeRoot: '/book' }
  const found = referencesRequest(index, bookUri('middle.crv'), book['middle.crv']!, at, { includeDeclaration: false }, includes,
    { includesFor: (file) => ({ ...includes, sourcePath: new URL(file).pathname }), ...extra })
  return (found ?? []).map(({ uri: file, range }) => `${file.split('/').at(-1)} ${range.start.line}:${range.start.character}`)
}

test('a partial include before a whole one does not shift the host rank of the whole copy', () => {
  const book = { 'b.crv': 'b\n', 'middle.crv': '{{ b.crv }}\n\n{#x}\nplain\n', 'top.crv': '{{ middle.crv @lines:4-4 }}\n\n{{ middle.crv }}\n\n[go](#x)\n' }
  assert.deepEqual(references(book, { line: 2, character: 2 }, Object.entries(book)), ['top.crv 4:6'])
  for (const order of [['@lines:4-4', '@lines:4-4', ''], ['', '@lines:4-4'], ['@lines:3-4', '@lines:4-4']]) {
    const top = order.map((selection) => `{{ middle.crv ${selection} }}`.replace('  ', ' ')).join('\n\n') + '\n\n[go](#x)\n'
    const copies = { ...book, 'top.crv': top }
    assert.deepEqual(references(copies, { line: 2, character: 2 }, Object.entries(copies)), [`top.crv ${order.length * 2}:6`], top)
  }
})

test('without an open buffer, the later disk read of a file answers for it, under the first alias', () => {
  const book = { 'b.crv': 'b\n', 'middle.crv': '{{ b.crv }}\n\n# A\n', 'top.crv': 'old\n' }
  // `top.crv` was indexed first; the include was saved through `linked.crv`, which the close refreshed afterwards.
  const indexed: Array<[string, string, string?]> = [['b.crv', 'b\n'], ['middle.crv', book['middle.crv']], ['top.crv', 'old\n', 'disk:1'], ['linked.crv', '{{ middle.crv }}\n\nSee </#A>.\n', 'disk:2']]
  const extra = { canonical: (file: string) => file.replace('/linked.crv', '/top.crv') }
  assert.deepEqual(references(book, { line: 2, character: 2 }, indexed, extra), ['top.crv 2:7'])
  // A later read under the real path wins in turn, even of a file restored with an older timestamp.
  const reread: Array<[string, string, string?]> = [...indexed.slice(0, 3), ['linked.crv', 'old\n', 'disk:5'], ['top.crv', '{{ middle.crv }}\n\nSee </#A>.\n', 'disk:1']]
  assert.deepEqual(references(book, { line: 2, character: 2 }, reread, extra), ['top.crv 2:7'])
  // An unchanged reread of the real path counts as the later read too.
  const restored: Array<[string, string, string?]> = [...indexed.slice(0, 2), ['top.crv', '{{ middle.crv }}\n\nSee </#A>.\n', 'disk:1'], ['linked.crv', 'old\n', 'disk:5'], ['top.crv', '{{ middle.crv }}\n\nSee </#A>.\n', 'disk:1']]
  assert.deepEqual(references(book, { line: 2, character: 2 }, restored, extra), ['top.crv 2:7'])
  // A link in another directory gives its text, not its directory: relative includes still resolve from the file.
  const deeper = { canonical: (file: string) => file.replace('/links/linked.crv', '/top.crv') }
  const linked: Array<[string, string, string?]> = [...indexed.slice(0, 2), ['top.crv', '{{ middle.crv }}\n\nSee </#A>.\n', 'disk:1'], ['links/linked.crv', '{{ middle.crv }}\n\nSee </#A>.\n', 'disk:1']]
  assert.deepEqual(references(book, { line: 2, character: 2 }, linked, deeper), ['top.crv 2:7'])
})
