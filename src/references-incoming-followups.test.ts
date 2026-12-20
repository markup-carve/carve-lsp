import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { referencesRequest, type IncomingOptions } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

// Edge cases of resolving references through the files that include the open one (#766 review).
const uri = (name: string): string => pathToFileURL(`/book/${name}`).toString()

function references(book: Record<string, string>, at: { line: number, character: number }, indexed = book, extra: Partial<IncomingOptions> = {}) {
  const resolver: IncludeResolver = (path): IncludeResolved => {
    const source = book[path]
    const id = `/book/${path}`
    return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const index = new WorkspaceIndex()
  for (const [name, source] of Object.entries(indexed)) index.update(uri(name), source, 1)
  const includes = { resolver, sourcePath: '/book/middle.crv', includeRoot: '/book' }
  const found = referencesRequest(index, uri('middle.crv'), book['middle.crv']!, at, { includeDeclaration: false }, includes,
    { includesFor: (file) => ({ ...includes, sourcePath: new URL(file).pathname }), ...extra })
  return (found ?? []).map(({ uri: file, range }) => `${file.split('/').at(-1)} ${range.start.line}:${range.start.character}`)
}

test('a line selection that drops the attribute line keeps the host', () => {
  const book = { 'b.crv': 'b\n', 'middle.crv': '{{ b.crv }}\n\n{.red}\n# A\n', 'top.crv': '{{ middle.crv @lines:4-4 }}\n\nSee </#A>.\n' }
  assert.deepEqual(references(book, { line: 3, character: 2 }), ['top.crv 2:7'])
})

test('a file included many times answers each copy\'s id', () => {
  const copies = 60
  const top = Array.from({ length: copies }, () => '{{ middle.crv }}').join('\n\n') + '\n\n' +
    Array.from({ length: copies }, (_, at) => `</#A${at === 0 ? '' : `-${at + 1}`}>`).join(' ') + '\n'
  const book = { 'b.crv': 'b\n', 'middle.crv': '{{ b.crv }}\n\n# A\n', 'top.crv': top }
  assert.equal(references(book, { line: 2, character: 2 }).length, copies)
})

test('the buffer open under a link is the file, not the disk snapshot under its real path', () => {
  const book = { 'b.crv': 'b\n', 'middle.crv': '= Middle\n\n{{ b.crv }}\n', 'top.crv': '{{ middle.crv }}\n\nSee [Middle][].\n' }
  // The editor has removed the include in the buffer it opened through `linked.crv`.
  const indexed = { ...book, 'linked.crv': 'See [Middle][].\n' }
  const extra = { canonical: (file: string) => file.replace('/linked.crv', '/top.crv'), buffer: (file: string) => file.endsWith('/top.crv') ? { uri: uri('linked.crv'), source: indexed['linked.crv'] } : undefined }
  assert.deepEqual(references(book, { line: 0, character: 3 }, indexed, extra), [])
  // An unsaved line the buffer adds is reported in the buffer, not at that line of the disk file.
  const edited = { ...indexed, 'linked.crv': '{{ middle.crv }}\n\nx\n\nSee [Middle][].\n' }
  const editedExtra = { ...extra, buffer: (file: string) => file.endsWith('/top.crv') ? { uri: uri('linked.crv'), source: edited['linked.crv'] } : undefined }
  assert.deepEqual(references(book, { line: 0, character: 3 }, edited, editedExtra), ['linked.crv 4:4'])
  assert.deepEqual(references(book, { line: 0, character: 3 }, indexed, { canonical: extra.canonical }), ['top.crv 2:4'])
})

test('a line selection that drops a listing\'s caption keeps its fragment links', () => {
  const book = {
    'b.crv': 'b\n',
    'middle.crv': '{{ b.crv }}\n\n{#one}\n```js\nx\n```\n^ Listing #: L\n',
    'top.crv': '{{ middle.crv @lines:3-6 }}\n\n[See](#one)\n',
  }
  assert.deepEqual(references(book, { line: 2, character: 2 }), ['top.crv 2:7'])
})

test('a quote nested in a quote keeps its own usages', () => {
  const book = { 'b.crv': 'b\n', 'middle.crv': '{{ b.crv }}\n\n  {#x}\n> {#y}\n> > item\n', 'top.crv': '{{ middle.crv }}\n\n[go](#x) [go](#y)\n' }
  assert.deepEqual(references(book, { line: 2, character: 4 }), ['top.crv 2:6'])
  assert.deepEqual(references(book, { line: 3, character: 4 }), ['top.crv 2:15'])
})

test('a line selection that drops the enclosing container keeps the host', () => {
  const book = { 'b.crv': 'b\n', 'middle.crv': '{{ b.crv }}\n\n::: note\n{#x}\nplain\n:::\n', 'top.crv': '{{ middle.crv @lines:4-5 }}\n\n[go](#x)\n' }
  assert.deepEqual(references(book, { line: 3, character: 2 }), ['top.crv 2:6'])
})
