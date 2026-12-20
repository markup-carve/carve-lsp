import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

// #757: a document that includes another runs a merge, and the merged answer left out the files including it.
const uri = (name: string): string => pathToFileURL(`/book/${name}`).toString()

const files: Record<string, string> = {
  'top.crv': '= Top\n\n{{ middle.crv }}\n\nSee [mid](#Middle).\n',
  'middle.crv': '= Middle\n\nm\n\n{{ bottom.crv }}\n',
  'bottom.crv': '= Bottom\n\nSee </#Middle>.\n',
  'other.crv': '= Other\n\nNo link here.\n',
}

const resolver: IncludeResolver = (includePath): IncludeResolved => {
  const source = files[includePath]
  const id = `/book/${includePath}`
  return source === undefined
    ? { ok: false, id, denial: 'not-found' }
    : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
}

function request(includeDeclaration: boolean) {
  const index = new WorkspaceIndex()
  for (const [name, source] of Object.entries(files)) index.update(uri(name), source, 1)
  const includes = { resolver, sourcePath: '/book/middle.crv', includeRoot: '/book' }
  const found = referencesRequest(index, uri('middle.crv'), files['middle.crv']!, { line: 0, character: 3 }, { includeDeclaration }, includes)
  return (found ?? []).map((location) => [location.uri.split('/').at(-1), location.range.start.line]).sort()
}

test('references on a heading in an included document reach the including file (#757)', () => {
  assert.deepEqual(request(true), [['bottom.crv', 2], ['middle.crv', 0], ['top.crv', 4]])
})

test('without the declaration the including file still answers', () => {
  assert.deepEqual(request(false), [['bottom.crv', 2], ['top.crv', 4]])
})

test('a collapsed reference inside a heading does not take the heading id across files', () => {
  const book: Record<string, string> = {
    'top.crv': '{{ middle.crv }}\n\nSee </#See-A>.\n',
    'middle.crv': '# A\n\n# See [A][]\n\n{{ bottom.crv }}\n',
    'bottom.crv': 'b\n',
  }
  const read: IncludeResolver = (includePath): IncludeResolved => {
    const id = `/book/${includePath}`
    const source = book[includePath]!
    return { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const index = new WorkspaceIndex()
  for (const [name, source] of Object.entries(book)) index.update(uri(name), source, 1)
  const includes = { resolver: read, sourcePath: '/book/middle.crv', includeRoot: '/book' }
  const found = referencesRequest(index, uri('middle.crv'), book['middle.crv']!, { line: 2, character: 8 }, { includeDeclaration: false }, includes)
  assert.deepEqual((found ?? []).map((location) => location.uri.split('/').at(-1)), ['middle.crv'])
})
