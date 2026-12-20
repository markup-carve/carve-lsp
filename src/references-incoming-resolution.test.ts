import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

// #759: a usage in a file that includes this one counts only where that file's own merged resolution reaches here.
const uri = (name: string): string => pathToFileURL(`/book/${name}`).toString()

function references(book: Record<string, string>, at: { line: number, character: number }, canonical?: (uri: string) => string, aliases: Record<string, string> = {}) {
  const resolver: IncludeResolver = (includePath): IncludeResolved => {
    const source = book[includePath]
    const id = `/book/${includePath}`
    return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const index = new WorkspaceIndex()
  for (const [name, source] of Object.entries(book)) index.update(uri(aliases[name] ?? name), source, 1)
  const includes = { resolver, sourcePath: '/book/middle.crv', includeRoot: '/book' }
  const found = referencesRequest(index, uri('middle.crv'), book['middle.crv']!, at, { includeDeclaration: true }, includes,
    { includesFor: (at) => ({ ...includes, sourcePath: new URL(at).pathname }), ...(canonical ? { canonical } : {}) })
  return (found ?? []).map(({ uri: at, range }) =>
    `${at.split('/').at(-1)} ${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}`).sort()
}

test('a usage of the id the merge gave a heading reaches it, the authored spelling does not (#759 case 1)', () => {
  const book = {
    'child.crv': '# A\n\nchild\n',
    'middle.crv': '{{ child.crv }}\n\n# A\n\nm\n',
    'top.crv': '{{ middle.crv }}\n\nSee </#A> and </#A-2>.\n',
  }
  assert.deepEqual(references(book, { line: 2, character: 2 }), ['middle.crv 2:0-2:3', 'top.crv 2:17-2:20'])
})

test('a literal crossref and another file\'s own heading are no usages (#759 case 2)', () => {
  const book = {
    'bottom.crv': 'b\n',
    'middle.crv': '{{ bottom.crv }}\n\n{#x}\nplain\n',
    'top.crv': '{{ middle.crv }}\n\nSee </#x> and [go](#x).\n',
    'other.crv': '# x\n\nSee </#x>.\n',
  }
  assert.deepEqual(references(book, { line: 2, character: 2 }), ['middle.crv 3:0-3:5', 'top.crv 2:20-2:21'])
})

test('a collapsed reference only the parent\'s merge resolves is a usage (#759 case 3)', () => {
  const book = {
    'bottom.crv': '= Bottom\n',
    'middle.crv': '= Middle\n\nm\n\n{{ bottom.crv }}\n',
    'top.crv': '= Top\n\n{{ middle.crv }}\n\nSee [Middle][].\n',
  }
  assert.deepEqual(references(book, { line: 0, character: 3 }), ['middle.crv 0:0-0:8', 'top.crv 4:4-4:14'])
})

test('a file reaching this one through another include counts too', () => {
  const book = {
    'bottom.crv': 'b\n',
    'middle.crv': '= Middle\n\n{{ bottom.crv }}\n',
    'part.crv': '{{ middle.crv }}\n',
    'top.crv': '{{ part.crv }}\n\nSee </#Middle>.\n',
  }
  assert.deepEqual(references(book, { line: 0, character: 3 }), ['middle.crv 0:0-0:8', 'top.crv 2:7-2:13'])
})

test('a file opened through a symlink is the same file as its real path', () => {
  const book = {
    'bottom.crv': 'See </#Middle>.\n',
    'middle.crv': '= Middle\n\n{{ bottom.crv }}\n',
  }
  const canonical = (at: string): string => at.replace('/linked-bottom.crv', '/bottom.crv')
  assert.deepEqual(references(book, { line: 0, character: 3 }, canonical, { 'bottom.crv': 'linked-bottom.crv' }), ['bottom.crv 0:4-0:14', 'middle.crv 0:0-0:8'])
})
