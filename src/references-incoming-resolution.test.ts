import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

// #759: a usage in a file that includes this one counts only where that file's own merged resolution reaches here.
const uri = (name: string): string => pathToFileURL(`/book/${name}`).toString()

function references(book: Record<string, string>, at: { line: number, character: number }, canonical?: (uri: string) => string,
  aliases: Record<string, string> = {}, links: Record<string, string> = {}, unindexed: string[] = []) {
  const resolver: IncludeResolver = (written): IncludeResolved => {
    // A link resolves to the file it points at, as a real path.
    const includePath = links[written] ?? written
    const source = book[includePath]
    const id = `/book/${includePath}`
    return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const index = new WorkspaceIndex()
  for (const [name, source] of Object.entries(book)) if (!unindexed.includes(name)) index.update(uri(aliases[name] ?? name), source, 1)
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

test('a file including this one under another name, or through a file the index does not hold, counts', () => {
  // Only the parent's merge resolves the collapsed reference, so no spelling match can find it.
  const middle = '= Middle\n\nm\n\n{{ bottom.crv }}\n'
  assert.deepEqual(references({ 'bottom.crv': 'b\n', 'middle.crv': middle, 'top.crv': '{{ alias.crv }}\n\nSee [Middle][].\n' }, { line: 0, character: 3 },
    undefined, {}, { 'alias.crv': 'middle.crv' }), ['middle.crv 0:0-0:8', 'top.crv 2:4-2:14'])
  assert.deepEqual(references({ 'bottom.crv': 'b\n', 'middle.crv': middle, 'part.txt': '{{ middle.crv }}\n', 'top.crv': '{{ part.txt }}\n\nSee [Middle][].\n' },
    { line: 0, character: 3 }, undefined, {}, {}, ['part.txt']), ['middle.crv 0:0-0:8', 'top.crv 2:4-2:14'])
})

test('a file that includes this one answers for its own usages, not the file including it', () => {
  const book = {
    'filler.crv': 'f\n',
    'middle.crv': '{{ filler.crv }}\n\n# A\n',
    'top.crv': '{{ middle.crv }}\n\n# A\n\nSee </#A-2>.\n',
    'grand.crv': '# A\n\n{{ top.crv }}\n',
  }
  assert.deepEqual(references(book, { line: 2, character: 2 }), ['middle.crv 2:0-2:3'])
})

test('a line selection that cuts the block short keeps its id\'s usages', () => {
  const book = { 'b.crv': 'b\n', 'middle.crv': '{{ b.crv }}\n\n{#x}\nline1\nline2\n', 'top.crv': '{{ middle.crv @lines:3-4 }}\n\n[go](#x)\n' }
  assert.deepEqual(references(book, { line: 2, character: 2 }).filter((found) => found.startsWith('top')), ['top.crv 2:6-2:7'])
})

test('a link over two lines counts once, and a crossref inside a link counts beside it', () => {
  const middle = '= Middle\n\n{{ b.crv }}\n'
  const twoLines = { 'b.crv': 'b\n', 'middle.crv': middle, 'top.crv': '{{ middle.crv }}\n\n[foo\nbar](#Middle)\n', 'grand.crv': '{{ top.crv }}\n' }
  assert.deepEqual(references(twoLines, { line: 0, character: 3 }), ['middle.crv 0:0-0:8', 'top.crv 3:6-3:12'])
  const nested = { 'b.crv': 'b\n', 'middle.crv': middle, 'sib.crv': '[foo </#Middle>](#Middle)\n', 'top.crv': '{{ middle.crv }}\n\n{{ sib.crv }}\n' }
  assert.equal(references(nested, { line: 0, character: 3 }).filter((found) => found.startsWith('sib')).length, 2)
})

test('two hosts starting on one line keep their own usages across files', () => {
  const book = {
    'bottom.crv': 'b\n',
    'middle.crv': '{{ bottom.crv }}\n\n{#g}\n::: figure\n{#q}\n> ```js {#l}\n> x\n> ```\n> ^ Listing #: L\n^ (a) Q\n:::\n^ Figure #: G\n',
    'top.crv': '{{ middle.crv }}\n\nSee </#q> and </#l>.\n',
  }
  assert.deepEqual(references(book, { line: 5, character: 10 }).filter((found) => found.startsWith('top')), ['top.crv 2:17-2:18'])
  assert.deepEqual(references(book, { line: 4, character: 2 }).filter((found) => found.startsWith('top')), ['top.crv 2:7-2:8'])
})

test('a usage on the declaration\'s own line is kept beside the declaration', () => {
  const book = { 'bottom.crv': 'b\n', 'middle.crv': '{{ bottom.crv }}\n\n{#x}\nSee [go](#x).\n' }
  assert.deepEqual(references(book, { line: 2, character: 2 }), ['middle.crv 3:0-3:13', 'middle.crv 3:4-3:12'])
})

test('a list and its item carrying their own ids keep their own usages across files', () => {
  const book = { 'b.crv': 'b\n', 'middle.crv': '{{ b.crv }}\n\n{#outer}\n-{#inner} List\n', 'top.crv': '{{ middle.crv }}\n\nSee [o](#outer) and [i](#inner).\n' }
  assert.deepEqual(references(book, { line: 2, character: 3 }).filter((found) => found.startsWith('top')), ['top.crv 2:9-2:14'])
})
