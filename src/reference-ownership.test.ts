import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import type { IncludeResolved, IncludeResolver } from './include-path.js'
import type { Location, Position } from 'vscode-languageserver-types'
import { referencesAt } from './references.js'
import { referencesRequest } from './references-request.js'
import { scanDocument, WorkspaceIndex } from './workspace-index.js'

const URI = 'file:///doc.crv'
const withDecl = { includeDeclaration: true }

function starts(found: Location[] | null): string[] | null {
  return found && found.map((location) => `${location.uri === URI ? '' : `${location.uri.split('/').at(-1)} `}${location.range.start.line}:${location.range.start.character}`)
}

function both(source: string, position: Position, others: Record<string, string> = {}): { at: string[] | null, request: string[] | null } {
  const index = new WorkspaceIndex()
  index.update(URI, source, 1)
  for (const [name, text] of Object.entries(others)) index.update(`file:///${name}`, text, 1)
  return {
    at: starts(referencesAt(URI, source, position, withDecl)),
    request: starts(referencesRequest(index, URI, source, position, withDecl)),
  }
}

test('footnote labels own their bracketed keys on every column (#788)', () => {
  const source = ':cite[doe] and [^n @doe].\n\n[^n @doe]: Note.'
  const group = ['0:15', '2:0']
  for (const line of [0, 2]) for (let i = 0; i < 9; i++) {
    assert.deepEqual(both(source, { line, character: (line ? 0 : 15) + i }), { at: group, request: group })
  }
  assert.deepEqual(both(source, { line: 0, character: 6 }), { at: ['0:6'], request: ['0:6'] })
})

test('reference labels and attributes belong to the link (#792)', () => {
  for (const [heading, link] of [['A', '[hi][A]{title="[@doe]"}'], ['A', '[A][]{title="[@doe]"}'], ['Heading @doe', '[go][Heading @doe]']] as const) {
    const source = `# ${heading}\n\nSee ${link} and [@doe].`
    const group = ['0:0', '2:4']
    const citation = [`2:${link.length + 11}`]
    assert.deepEqual(both(source, { line: 2, character: 5 + link.indexOf('@') }), { at: group, request: group })
    assert.deepEqual(both(source, { line: 2, character: link.length + 11 }), { at: citation, request: citation })
  }
})

// #773: the render drops a snippet body no document uses, so a link in it is no usage.
test('a link in an unused snippet body is no reference (#773)', () => {
  for (const usage of ['</#x>', '[t](#x)']) {
    const source = `# x\n\n{$s}: see ${usage}\n\nText </#x>.\n`
    assert.deepEqual(both(source, { line: 0, character: 2 }), { at: ['0:0', '4:5'], request: ['0:0', '4:5'] }, usage)
    // On the dropped usage itself, nothing is reached.
    assert.deepEqual(both(source, { line: 2, character: 12 }), { at: [], request: [] }, usage)
  }
})

test('a link in a snippet body the document expands stays a reference (#773)', () => {
  const source = '# x\n\n{$s}: see </#x>\n\nText </#x> {{ $s }}.\n'
  assert.deepEqual(both(source, { line: 0, character: 2 }), { at: ['0:0', '2:10', '4:5'], request: ['0:0', '2:10', '4:5'] })
})

test('a snippet used only in a caption expands there, so its body holds a reference (#817)', () => {
  const source = '# x\n\n{$s}: see </#x>\n\n> q\n^ Quote: {{ $s }}\n\nText </#x>.\n'
  assert.deepEqual(both(source, { line: 0, character: 2 }).request, ['0:0', '2:10', '7:5'])
})

test('another file\'s unused snippet body holds no reference either (#773)', () => {
  const source = '# x\n\nText </#x>.\n'
  assert.deepEqual(both(source, { line: 0, character: 2 }, { 'other.crv': '{$s}: see </#x>\n\nSee </#x>.\n' }).request, ['0:0', '2:5', 'other.crv 2:7'])
})

test('a usage in a shadowed snippet body reaches nothing wherever the cursor sits on it (#773, #774)', () => {
  const source = '# x\n\n{$s}: one\n\n{$s}: see </#x>\n\nUse {{ $s }}.\n'
  for (let character = 10; character <= 14; character += 1) {
    assert.deepEqual(both(source, { line: 4, character }), { at: [], request: [] }, `at ${character}`)
  }
  assert.deepEqual(both(source, { line: 0, character: 2 }).request, ['0:0'])
})
// Review follow-ups.
test('a snippet body another file expands still counts from the heading it reaches (#773)', () => {
  const book: Record<string, string> = {
    '/book/main.crv': '{$s}: See </#x>.\n\n{{ child.crv }}\n',
    '/book/child.crv': '# x\n\nUse {{ $s }}.\n',
    '/book/self.crv': '# y\n\n{$t}: See </#y>.\n',
    '/book/user.crv': '{{ self.crv }}\n\nUse {{ $t }}.\n',
  }
  const resolver: IncludeResolver = (written): IncludeResolved => {
    const id = `/book/${written}`
    const source = book[id]
    return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const uri = (file: string): string => pathToFileURL(file).toString()
  const index = new WorkspaceIndex()
  for (const [file, source] of Object.entries(book)) index.update(uri(file), source, 'disk:1')
  const at = (file: string): string[] => {
    const includes = { resolver, sourcePath: file, includeRoot: '/book' }
    const found = referencesRequest(index, uri(file), book[file]!, { line: 0, character: 2 }, { includeDeclaration: false }, includes,
      { includesFor: (from) => ({ ...includes, sourcePath: new URL(from).pathname }) })
    return (found ?? []).map((location) => `${location.uri.split('/').at(-1)} ${location.range.start.line}:${location.range.start.character}`).sort()
  }
  assert.deepEqual(at('/book/child.crv'), ['main.crv 0:13'])
  assert.deepEqual(at('/book/self.crv'), ['self.crv 2:10'])
})

test('a usage in a footnote only an unused snippet references is no reference (#773)', () => {
  const source = '# x\n\n{$s}: See [^n]\n\n[^n]: See </#x>.\n\nText </#x>.\n'
  assert.deepEqual(both(source, { line: 0, character: 2 }), { at: ['0:0', '6:5'], request: ['0:0', '6:5'] })
  for (let character = 10; character <= 14; character += 1) {
    assert.deepEqual(both(source, { line: 4, character }), { at: [], request: [] }, `at ${character}`)
  }
})

function workspace(book: Record<string, string>, file: string, position: Position): string[] {
  const resolver: IncludeResolver = (written): IncludeResolved => {
    const id = `/book/${written}`
    const source = book[id]
    return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const uri = (at: string): string => pathToFileURL(at).toString()
  const index = new WorkspaceIndex()
  for (const [at, source] of Object.entries(book)) index.update(uri(at), source, 'disk:1')
  const includes = { resolver, sourcePath: file, includeRoot: '/book' }
  const found = referencesRequest(index, uri(file), book[file]!, position, { includeDeclaration: false }, includes,
    { includesFor: (from) => ({ ...includes, sourcePath: new URL(from).pathname }) })
  return (found ?? []).map((location) => `${location.uri.split('/').at(-1)} ${location.range.start.line}:${location.range.start.character}`).sort()
}

test('a footnote an including file defines for this file\'s reference still counts (#773)', () => {
  const book = { '/book/child.crv': '# x\n\nText[^n].\n', '/book/main.crv': '{{ child.crv }}\n\n[^n]: See </#x>.\n' }
  assert.deepEqual(workspace(book, '/book/child.crv', { line: 0, character: 2 }), ['main.crv 2:13'])
})

test('a snippet another file expands through a snippet of its own still counts; a use in its dropped note does not (#773)', () => {
  const doc = '# x\n\n{$s}: See </#x>.\n\n{$t}: {{ $s }}\n'
  assert.deepEqual(workspace({ '/book/doc.crv': doc, '/book/other.crv': '{{ doc.crv }}\n\nUse {{ $t }}.\n' }, '/book/doc.crv', { line: 0, character: 2 }),
    ['doc.crv 2:10'])
  assert.deepEqual(workspace({ '/book/doc.crv': doc, '/book/other.crv': '{{ doc.crv }}\n\n[^z]: {{ $s }}\n' }, '/book/doc.crv', { line: 0, character: 2 }), [])
})

test('the including render selects definitions and follows note and snippet chains (#773)', () => {
  const run = (doc: string, parent: string) => workspace({
    '/book/doc.crv': `# x\n\n${doc}\n`, '/book/main.crv': `{{ doc.crv }}\n\n${parent}\n`,
  }, '/book/doc.crv', { line: 0, character: 2 })
  const snippet = '{$s}: See </#x>.'
  assert.deepEqual(run('{$a}: [^n]\n\n{$b}: [^n]\n\n[^n]: See </#x>.', 'Use {{ $b }}.'), ['doc.crv 6:10'])
  assert.deepEqual(run(snippet + '\n\nUse {{ $t }}.', '{$t}: {{ $s }}'), ['doc.crv 2:10'])
  assert.deepEqual(run(snippet + '\n\n[^n]: {{ $s }}\n\nNote[^n].', 'Other.'), ['doc.crv 2:10'])
  assert.deepEqual(run(snippet, '{$t}: first\n\n{$t}: {{ $s }}\n\nUse {{ $t }}.'), [])
  assert.deepEqual(run(snippet, '> q\n^ Quote: {{ $s }}'), ['doc.crv 2:10'])
})
test('a snippet expanded by both a document and its parent counts once (#773)', () => {
  const book = {
    '/book/doc.crv': '# x\n\n{{ s.crv }}\n\nUse {{ $s }}.\n',
    '/book/s.crv': '{$s}: See </#x>.\n',
    '/book/top.crv': '{{ doc.crv }}\n',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['s.crv 0:10'])
})

test('inline notes retain the expansion of their snippet (#773)', () => {
  const source = '# x\n\n{$s}: See ^[go </#x>].\n\nUse {{ $s }}.'
  const group = ['0:0', '2:15']
  assert.deepEqual(both(source, { line: 0, character: 2 }), { at: group, request: group })
})

test('a live usage and its heading both find implicit links expanded by a parent (#773)', () => {
  for (const link of ['[x][]', '[go][x]', '</#x>']) {
    const book = { '/book/doc.crv': `# x\n\n{$s}: See ${link}.\n\nAlso </#x>.`, '/book/top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.' }
    for (const line of [0, 4]) assert.deepEqual(workspace(book, '/book/doc.crv', { line, character: line ? 8 : 2 }), ['doc.crv 2:10', 'doc.crv 4:5'])
  }
})

test('a footnote label inside a heading owns its key (#788)', () => {
  const group = ['0:7', '2:0']
  assert.deepEqual(both('# Title[^n@x]\n\n[^n@x]: Note.', { line: 0, character: 10 }), { at: group, request: group })
})

test('every group member including a dormant source sees the including render (#773)', () => {
  const book = { '/book/doc.crv': '# x\n\n{$s}: See </#x>.\n\nAlso [x][].', '/book/top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.' }
  for (const [line, character] of [[0, 0], [0, 2], [2, 10], [2, 13], [4, 6]]) {
    assert.deepEqual(workspace(book, '/book/doc.crv', { line, character }), ['doc.crv 2:10', 'doc.crv 4:5'])
  }
})

test('a sibling declaration and expansion participate in the workspace fallback (#773)', () => {
  const book = {
    '/book/doc.crv': 'See </#x>.\n\n{$s}: See </#x>.',
    '/book/host.crv': '# x',
    '/book/top.crv': '{{ host.crv }}\n\n{{ doc.crv }}\n\nUse {{ $s }}.',
  }
  for (const line of [0, 2]) assert.deepEqual(workspace(book, '/book/doc.crv', { line, character: line ? 13 : 7 }),
    ['doc.crv 0:7', 'doc.crv 2:10'])
})

test('a grandparent cannot redirect a snippet the parent already rendered (#773)', () => {
  const book = {
    '/book/f.crv': 'f',
    '/book/doc.crv': '{{ f.crv }}\n\n# A\n\nUse {{ $s }}.',
    '/book/top.crv': '{{ doc.crv }}\n\n# A\n\n{$s}: See </#A-2>.',
    '/book/grand.crv': '# A\n\n{{ top.crv }}',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 2, character: 2 }), [])
})

test('the footnote owns its brackets but leaves the next usage alone (#788)', () => {
  for (const character of [7, 8, 10, 12]) {
    const source = '# Title[^n@x]\n\n[^n@x]: Note.'
    assert.deepEqual(both(source, { line: 0, character }, { 'other.crv': '</#Title>' }).request, ['0:7', '2:0'])
  }
  const link = ['0:0', '2:4']
  assert.deepEqual(both('# x\n\n[^n]</#x>\n\n[^n]: Note.', { line: 2, character: 4 }), { at: link, request: link })
})

test('the nearest merge owns included usages even if a grandparent renumbers their target (#773)', () => {
  const book = {
    '/book/doc.crv': '{{ s.crv }}\n\n# A\n\n# A\n\nUse {{ $s }}.',
    '/book/s.crv': '{$s}: See </#A-2>.',
    '/book/top.crv': '# A\n\n{{ doc.crv }}',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 2, character: 2 }), [])
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 4, character: 2 }), ['s.crv 0:10'])
})

test('an unrelated workspace usage sees the expansion in a declaring file (#773)', () => {
  const book = {
    '/book/doc.crv': '# x\n\n{$s}: See </#x>.',
    '/book/top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
    '/book/other.crv': 'See </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/other.crv', { line: 0, character: 7 }), ['doc.crv 2:13', 'other.crv 0:7'])
})

test('a line selection can expose a shadowed declaration to an expanded snippet (#773)', () => {
  const book = {
    '/book/doc.crv': '{#x}\n| a |\n^ Table #: A\n\n{#x}\n| b |\n^ Table #: B\n\nUse {{ $s }}.',
    '/book/top.crv': '{{ doc.crv @lines:5-9 }}\n\n{$s}: See </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 4, character: 2 }), ['top.crv 2:13'])
})

test('a dormant source selects the declaration of its emitting render (#773)', () => {
  const sources = {
    '/book/a.crv': '# x',
    '/book/s.crv': '{{ a.crv }}\n\n{$s}: See </#x>.',
    '/book/top.crv': '# x\n\n{{ s.crv }}\n\nUse {{ $s }}.',
  }
  const fixtures = new Map(Object.entries(sources))
  const reads: string[] = []
  const resolver: IncludeResolver = (written) => {
    const id = '/book/' + written
    reads.push(written)
    const source = fixtures.get(id)
    if (source === undefined) return { ok: false, id, denial: 'not-found' }
    return { ok: true, id, watch: id, source, bytes: source.length }
  }
  const index = new WorkspaceIndex()
  for (const [file, text] of Object.entries(sources)) index.update(pathToFileURL(file).href, text, 1)
  const found = referencesRequest(index, 'file:///book/s.crv', sources['/book/s.crv'], { line: 2, character: 13 }, withDecl,
    { resolver, sourcePath: '/book/s.crv', includeRoot: '/book' })
  assert.deepEqual(reads, ['a.crv', 's.crv', 'a.crv'])
  assert.deepEqual(starts(found)?.sort(), ['s.crv 2:10', 'top.crv 0:0'])
})

test('a partial include adds an expansion without hiding live references outside the cut (#773)', () => {
  const book = {
    '/book/doc.crv': '# x\n\n{$s}: See </#x>.\n\nAlso </#x>.',
    '/book/top.crv': '{{ doc.crv @lines:1-3 }}\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 2, character: 13 }), ['doc.crv 2:10', 'doc.crv 4:5'])
})

test('an unresolved crossref cannot join a fragment group for a paragraph (#773)', () => {
  const book = {
    '/book/doc.crv': '{#x}\nText\n\n{$s}: See [go](#x).',
    '/book/top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
    '/book/other.crv': 'See </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/other.crv', { line: 0, character: 7 }), [])
})

test('mutually selected lines keep each reader’s own resolved link (#773)', () => {
  const parent = (other: string) => `{{ doc.crv }}\n\n{{ ${other}.crv @lines:5-5 }}\n\nSee </#x>.`
  const book = {
    '/book/doc.crv': '# x\n\n{{ f.crv }}', '/book/f.crv': 'f',
    '/book/a.crv': parent('b'), '/book/b.crv': parent('a'),
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['a.crv 4:7', 'b.crv 4:7'])
})

test('canonicalization runs once per file even with many links (#773)', () => {
  const root = '# x\n\n{{ child.crv }}\n\n' + 'See </#y>. '.repeat(1000)
  const source = '# y'
  const index = new WorkspaceIndex()
  index.update(URI, root, 1)
  index.update('file:///child.crv', source, 1)
  const resolver: IncludeResolver = () => ({ ok: true, id: '/child.crv', watch: '/child.crv', source, bytes: source.length })
  let calls = 0
  referencesRequest(index, URI, root, { line: 0, character: 2 }, withDecl, { resolver, sourcePath: '/doc.crv', includeRoot: '/' }, {
    includesFor: () => undefined,
    canonical: (uri) => { calls++; return uri },
  })
  assert.equal(calls, 2)
})

test('a dormant usage keeps live workspace matches for the same declaration (#773)', () => {
  const book = {
    '/book/doc.crv': '# x\n\n{$s}: See </#x>.',
    '/book/top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
    '/book/other.crv': 'See </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 2, character: 13 }), ['doc.crv 2:10', 'other.crv 0:7'])
})

test('mutual selections do not hide a link shared by two parents (#773)', () => {
  const parent = (other: string) => `{{ doc.crv }}\n\n{{ shared.crv }}\n\nText.\n\n{{ ${other}.crv @lines:5-5 }}`
  const book = {
    '/book/doc.crv': '# x\n\n{{ f.crv }}', '/book/f.crv': 'f', '/book/shared.crv': 'See </#x>.',
    '/book/a.crv': parent('b'), '/book/b.crv': parent('a'),
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['shared.crv 0:4'])
})

test('merged requests leave unrelated workspace files unscanned (#773)', () => {
  const root = '# x\n\n{{ child.crv }}\n\nSee </#x>.'
  const index = new WorkspaceIndex((uri, source) => {
    assert.equal(uri, URI)
    return scanDocument(uri, source)
  })
  index.update(URI, root, 1)
  for (let i = 0; i < 500; i++) index.update(`file:///other${i}.crv`, 'Other text.', 1)
  const resolver: IncludeResolver = () => ({ ok: true, id: '/child.crv', watch: '/child.crv', source: 'f', bytes: 1 })
  assert.deepEqual(starts(referencesRequest(index, URI, root, { line: 4, character: 7 }, withDecl,
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })), ['0:0', '4:4'])
})

test('included and indexed ranges identify one authored workspace link (#773)', () => {
  const book = {
    '/book/host.crv': '# x\n\n{$s}: See </#x>.',
    '/book/top.crv': '{{ host.crv }}\n\n{{ other.crv }}\n\nUse {{ $s }}.',
    '/book/other.crv': 'Other </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/host.crv', { line: 2, character: 13 }), ['host.crv 2:10', 'other.crv 0:9'])
})

test('a snippet expanded beside its declaration keeps independent workspace usages (#773)', () => {
  const book = {
    '/book/host.crv': '# x', '/book/s.crv': '{$s}: See </#x>.',
    '/book/top.crv': '{{ host.crv }}\n\n{{ s.crv }}\n\nUse {{ $s }}.',
    '/book/other.crv': 'Other </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 13 }), ['other.crv 0:9', 's.crv 0:10'])
})

test('a fallback-only footnote cannot activate a snippet in the index (#773)', () => {
  const book = {
    '/book/host.crv': '# x', '/book/child.crv': 'No note.',
    '/book/top.crv': '{{ child.crv }}\n\n[^n]: {{ $s }}\n\n{$s}: See </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/host.crv', { line: 0, character: 2 }), [])
})

test('a snippet reference label can first resolve in a merge (#773)', () => {
  for (const link of ['[go][x]', '[x][]']) {
    const book = { '/book/child.crv': '# x\n\nUse {{ $s }}.', '/book/main.crv': `{$s}: See ${link}.\n\n{{ child.crv }}` }
    assert.equal(workspace(book, '/book/child.crv', { line: 0, character: 2 }).length, 1)
    const other = { '/book/main.crv': `{{ f.crv }}\n\n{$s}: See ${link}.`, '/book/f.crv': 'f', '/book/top.crv': '# x\n\n{{ main.crv }}\n\nUse {{ $s }}.' }
    assert.deepEqual(workspace(other, '/book/main.crv', { line: 2, character: 11 }), ['main.crv 2:10'])
  }
})

test('live links to an included declaration find parent expansions (#773)', () => {
  const book = {
    '/book/h.crv': '# x', '/book/s.crv': '{{ h.crv }}\n\n{$s}: See </#x>.\n\nAlso </#x>.',
    '/book/top.crv': '{{ s.crv }}\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 4, character: 8 }), ['s.crv 2:10', 's.crv 4:5'])
})

test('a BOM in the snippet file does not hide an included link (#773)', () => {
  const book = {
    '/book/h.crv': '# x', '/book/s.crv': '\uFEFF{$s}: See </#x>.',
    '/book/top.crv': '{{ h.crv }}\n\n{{ s.crv }}\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/h.crv', { line: 0, character: 2 }), ['s.crv 0:13'])
})

test('a sibling merge that never reads the heading leaves its link to the parent (#773)', () => {
  const book = {
    '/book/doc.crv': '# x\n\n{{ f.crv }}', '/book/f.crv': 'f',
    '/book/s.crv': 'See </#x>.\n\n{{ f.crv }}', '/book/top.crv': '{{ doc.crv }}\n\n{{ s.crv }}',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['s.crv 0:4'])
})

test('a dormant label groups by the ID selected by the render (#773)', () => {
  const book = {
    '/book/host.crv': '{#y}\n# x', '/book/s.crv': '{$s}: See [go][x].',
    '/book/top.crv': '{{ host.crv }}\n\n{{ s.crv }}\n\nUse {{ $s }}.',
    '/book/other.crv': 'Other </#x> and </#y>.',
  }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 11 }), ['other.crv 0:19', 's.crv 0:10'])
})

test('the parent’s implicit link participates beside its expanded snippet (#773)', () => {
  const book = {
    '/book/doc.crv': '# x\n\n{$s}: See </#x>.',
    '/book/top.crv': '{{ doc.crv }}\n\nUse {{ $s }} and [x][].',
  }
  for (const line of [0, 2]) assert.deepEqual(workspace(book, '/book/doc.crv', { line, character: line ? 13 : 2 }),
    ['doc.crv 2:10', 'top.crv 2:17'])
})

test('a merged link after a BOM counts once (#773)', () => {
  const book = { '/book/doc.crv': '# x\n\n{{ child.crv }}', '/book/child.crv': '\uFEFFSee </#x>.' }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['child.crv 0:4'])
})

test('sibling readers of the same destination join the expanded reference group (#773)', () => {
  const book = {
    '/book/a.crv': '# x', '/book/s.crv': '{{ a.crv }}\n\n{$s}: See </#x>.',
    '/book/b.crv': '{{ s.crv }}\n\nUse {{ $s }}.', '/book/c.crv': '{{ a.crv }}\n\nSee </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 2, character: 13 }), ['c.crv 2:7', 's.crv 2:10'])
})

test('an emitting merge separates its fragment target from an implicit heading (#773)', () => {
  const book = {
    '/book/s.crv': '{$s}: See [go][Heading].',
    '/book/top.crv': '{#x}\nText\n\n{#x}\n# Heading\n\n{{ s.crv }}\n\nUse {{ $s }} and [p](#x).',
  }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 11 }), ['s.crv 0:10'])
})

test('a BOM in a saved file does not count in a standalone spelling match (#773)', () => {
  const book = { '/book/a.crv': '# x', '/book/b.crv': '\uFEFFSee </#x>.' }
  assert.deepEqual(workspace(book, '/book/a.crv', { line: 0, character: 2 }), ['b.crv 0:7'])
})

test('inline code in an expanded implicit link is still verbatim (#773)', () => {
  const book = { '/book/s.crv': '{$s}: See [`code`][x].', '/book/top.crv': '# x\n\n{{ s.crv }}\n\nUse {{ $s }}.' }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 13 }), [])
})

test('ordinary spelling groups do not merge unrelated readers (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x'
  index.update(URI, source, 1)
  index.update('file:///other.crv', 'Plain.', 1)
  for (let i = 0; i < 60; i++) index.update(`file:///reader${i}.crv`, '{{ other.crv }}', 1)
  let calls = 0
  const resolver: IncludeResolver = () => {
    calls++
    return { ok: false, id: '/other.crv', denial: 'not-found' }
  }
  referencesRequest(index, URI, source, { line: 0, character: 2 }, withDecl, { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.equal(calls, 0)
})

test('a selected paragraph does not own links included through a separate path (#773)', () => {
  const book = {
    '/book/p.crv': '# A\n\n{{ s.crv }}\n\nPlain.',
    '/book/s.crv': 'See </#A>.',
    '/book/doc.crv': '# A\n\n{{ f.crv }}', '/book/f.crv': 'f',
    '/book/top.crv': '{{ doc.crv }}\n\n{{ p.crv @lines:5-5 }}\n\n{{ s.crv }}',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['s.crv 0:4'])
})

test('a decoded fragment without an editable key is still a reference (#773)', () => {
  const book = {
    '/book/doc.crv': '{id="he(llo)"}\n# X\n\n{$s}: See [a](#he\\(llo\\)).',
    '/book/top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 1, character: 2 }), ['doc.crv 3:10'])
})

test('a renumbered heading receives explicit and expanded links together (#773)', () => {
  const book = {
    '/book/doc.crv': '# A\n\n{$s}: See </#A-2>.',
    '/book/top.crv': '# A\n\n{{ doc.crv }}\n\nUse {{ $s }} and </#A-2>.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['doc.crv 2:10', 'top.crv 4:20'])
})

test('a locally expanded unbound label takes its parent’s destination (#773)', () => {
  const book = {
    '/book/doc.crv': '# x', '/book/s.crv': '{$s}: See [go][x].\n\nUse {{ $s }}.',
    '/book/top.crv': '{{ doc.crv }}\n\n{{ s.crv }}\n\nSee </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 11 }), ['s.crv 0:10', 'top.crv 4:7'])
})

test('adjacent implicit links use half-open source ranges (#773)', () => {
  const book = {
    '/book/s.crv': '{$s}: See [go][x][yy][z].',
    '/book/top.crv': '# x\n\n# z\n\n{{ s.crv }}\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 17 }), ['s.crv 0:17'])
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 24 }), [])
})

test('a selection omitting a local expansion can still be expanded by a parent (#773)', () => {
  const book = {
    '/book/doc.crv': '# x\n\n{{ s.crv @lines:1-1 }}', '/book/s.crv': '{$s}: See </#x>.\n\nUse {{ $s }}.',
    '/book/top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['s.crv 0:10'])
})

test('renumbered incoming references do not require dormant tokens (#773)', () => {
  const book = { '/book/doc.crv': '# A', '/book/top.crv': '# A\n\n{{ doc.crv }}\n\nSee </#A-2>.' }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['top.crv 4:7'])
})

test('indexed code in a collapsed label is verbatim (#773)', () => {
  const book = { '/book/s.crv': '{$s}: See [`code`][].', '/book/top.crv': '# code\n\n{{ s.crv }}\n\nUse {{ $s }}.' }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 13 }), [])
})

test('a live link can first resolve against the parent’s renumbered heading (#773)', () => {
  const book = {
    '/book/doc.crv': '# A\n\n{$s}: See </#A-2>.\n\nAlso </#A-2>.',
    '/book/top.crv': '# A\n\n{{ doc.crv }}\n\nUse {{ $s }} and </#A-2>.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 4, character: 8 }), ['doc.crv 2:10', 'doc.crv 4:8', 'top.crv 4:20'])
})

test('an unrelated merge cannot supply an unresolved merged link (#773)', () => {
  const book = {
    '/book/doc.crv': '{{ f.crv }}\n\nSee </#x>.', '/book/f.crv': 'f',
    '/book/other.crv': '# x\n\n{{ f.crv }}\n\nSee </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 2, character: 7 }), [])
})

test('a nested image reference owns its label inside an unbound link (#773)', () => {
  const book = { '/book/doc.crv': '[![icon][pic]][x]\n\n[pic]: /foo.png', '/book/top.crv': '# x\n\n{{ doc.crv }}' }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 10 }), ['doc.crv 0:9'])
})

test('a standalone implicit link can be redirected by a preceding include (#773)', () => {
  const book = { '/book/doc.crv': '# x', '/book/top.crv': '{{ doc.crv }}\n\n# x\n\n{$s}: See [x][].\n\nUse {{ $s }}.' }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['top.crv 4:10'])
})

test('a selected declaration retains implicit links outside the line selection (#773)', () => {
  const book = {
    '/book/doc.crv': '# x\n\nSee [go][x].', '/book/s.crv': '{$s}: See </#x>.',
    '/book/top.crv': '{{ doc.crv @lines:1-1 }}\n\n{{ s.crv }}\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 13 }), ['doc.crv 2:4', 's.crv 0:10'])
})

test('a snippet supplied by a parent changes a heading ID without a numeric suffix (#773)', () => {
  const book = { '/book/doc.crv': '# Hello {{ $s }}', '/book/top.crv': '{$s}: world\n\n{{ doc.crv }}\n\nSee </#Hello-world>.' }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['top.crv 4:7'])
})

test('an unrelated merge-only ID does not create a workspace spelling group (#773)', () => {
  const book = {
    '/book/doc.crv': 'See </#A-2>.', '/book/host.crv': '# A',
    '/book/top.crv': '# A\n\n{{ host.crv }}\n\nSee </#A-2>.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 7 }), [])
})

test('a heading surrounding inline code does not own the code (#773)', () => {
  const book = {
    '/book/doc.crv': '# See `code`\n\n{{ f.crv }}', '/book/f.crv': 'f',
    '/book/top.crv': '{{ doc.crv }}\n\nSee </#See-code>.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 8 }), [])
})

test('a caption host and its attribute line share the parent expansion (#773)', () => {
  const book = {
    '/book/doc.crv': '{#x}\n| a |\n^ Table #: A\n\n{$s}: See </#x>.',
    '/book/top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
  }
  for (const line of [0, 1]) assert.deepEqual(workspace(book, '/book/doc.crv', { line, character: 2 }), ['doc.crv 4:10'])
})

test('unused unbound labels do not join a live link group (#773)', () => {
  const source = '{$s}: See [go][x].\n\nOther [yes][x].'
  for (const character of [11, 15]) assert.deepEqual(both(source, { line: 0, character }), { at: [], request: [] })
  assert.deepEqual(both(source, { line: 2, character: 12 }), { at: ['2:12'], request: ['2:12'] })
})

test('a parent may expand the snippet through an unindexed intermediate file (#773)', () => {
  const source = '# x\n\n{$s}: See </#x>.'
  const index = new WorkspaceIndex()
  index.update(URI, source, 1)
  index.update('file:///top.crv', '{{ part.txt }}\n\nUse {{ $s }}.', 1)
  const resolver: IncludeResolver = (written) => {
    const text = written === 'part.txt' ? '{{ doc.crv }}' : source
    return { ok: true, id: '/' + written, watch: '/' + written, source: text, bytes: text.length }
  }
  assert.deepEqual(starts(referencesRequest(index, URI, source, { line: 0, character: 2 }, withDecl,
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })), ['0:0', '2:10'])
})

test('a standalone link keeps its original heading when a parent renumbers the file (#773)', () => {
  const book = { '/book/doc.crv': '# A\n\n# A\n\nSee </#A-2>.', '/book/top.crv': '# A\n\n{{ doc.crv }}' }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), [])
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 2, character: 2 }), ['doc.crv 4:4'])
})

test('an intermediate reader can own a sibling implicit link (#773)', () => {
  const book = {
    '/book/a.crv': '{#x}\n# A', '/book/p.crv': '{#y}\n# A\n\n{{ s.crv }}',
    '/book/s.crv': '[A][]', '/book/top.crv': '{{ a.crv }}\n\n{{ p.crv }}',
  }
  assert.deepEqual(workspace(book, '/book/a.crv', { line: 0, character: 2 }), [])
})

test('a resolved sibling connects explicit references to differently spelled implicit labels (#773)', () => {
  const book = {
    '/book/h.crv': '{#a}\n# Heading', '/book/doc.crv': 'See </#a>.',
    '/book/top.crv': '{{ h.crv }}\n\n{{ doc.crv }}', '/book/other.crv': '{{ h.crv }}\n\n[Heading][]',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 7 }), ['doc.crv 0:7', 'other.crv 2:0'])
})

test('a caption host does not absorb its image reference (#773)', () => {
  const source = '{#fig}\n![alt][img]\n^ Figure #: Caption\n\n[img]: /foo.png'
  assert.deepEqual(both(source, { line: 1, character: 3 }, { 'other.crv': 'See </#fig>.' }).request, ['1:7', '4:1'])
})

test('a sibling’s own standalone heading owns its implicit link (#773)', () => {
  const book = {
    '/book/doc.crv': '{#x}\n# A', '/book/s.crv': '{#y}\n# A\n\n[A][]',
    '/book/top.crv': '{{ doc.crv }}\n\n{{ s.crv }}',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), [])
})

test('links outside a partial selection use the destination’s complete merge (#773)', () => {
  const book = {
    '/book/f.crv': '# x', '/book/a.crv': '{{ f.crv }}\n\n# x\n\nSee </#x> and </#x-2>.',
    '/book/s.crv': '{$s}: See </#x>.',
    '/book/top.crv': '{{ a.crv @lines:3-3 }}\n\n{{ s.crv }}\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/s.crv', { line: 0, character: 13 }), ['a.crv 4:17', 's.crv 0:10'])
})

test('a live link sees readers through an unindexed include (#773)', () => {
  const source = '# x\n\n{{ f.crv }}\n\nSee </#x>.'
  const index = new WorkspaceIndex()
  index.update(URI, source, 1)
  index.update('file:///top.crv', '{{ part.txt }}\n\nSee </#x>.', 1)
  const resolver: IncludeResolver = (written) => {
    const text = written === 'part.txt' ? '{{ doc.crv }}' : written === 'doc.crv' ? source : 'Plain.'
    return { ok: true, id: '/' + written, watch: '/' + written, source: text, bytes: text.length }
  }
  assert.deepEqual(starts(referencesRequest(index, URI, source, { line: 4, character: 7 }, withDecl,
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })), ['0:0', '4:4', 'top.crv 2:7'])
})

test('a live link includes implicit usages beyond a partial selection (#773)', () => {
  const book = { '/book/doc.crv': '# y\n\n{{ a.crv @lines:1-3 }}\n\nSee </#x>.', '/book/a.crv': '# x\n\nPlain.\n\nSee [go][x]' }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 4, character: 7 }), ['a.crv 4:4', 'doc.crv 4:4'])
})

test('a wikilink in a captioned quote owns its group (#773)', () => {
  const result = both('{#x}\n> [[Page]]\n^ Quote #: A\n\n# Page\n\nSee [[Page]]. See </#x>.', { line: 1, character: 5 })
  assert.deepEqual(result.request, result.at)
})

test('snippet uses do not connect unrelated reader components (#773)', () => {
  const index = new WorkspaceIndex()
  index.update(URI, '# x', 1)
  index.update('file:///other.crv', 'Plain.', 1)
  index.update('file:///reader.crv', '{{ other.crv }}\n\nUse {{ $s }}.', 1)
  const resolver: IncludeResolver = () => assert.fail('unrelated reader')
  referencesRequest(index, URI, '# x', { line: 0, character: 2 }, withDecl, { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
})

test('workspace spelling fallback follows readers of a matching declaration (#773)', () => {
  const book = {
    '/book/h.crv': '{#a}\n# Heading', '/book/doc.crv': 'See </#a>.',
    '/book/top.crv': '{{ h.crv }}\n\n{$s}: See [go][Heading].\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 7 }), ['doc.crv 0:7', 'top.crv 2:10'])
})

test('an unindexed reader may supply both the heading and a hidden usage (#773)', () => {
  const texts = new Map([['doc.crv', '# x'], ['s.crv', '{$s}: See </#x>.'], ['top.crv', '{{ part.txt }}']])
  const index = new WorkspaceIndex()
  for (const [file, text] of texts) index.update('file:///' + file, text, 1)
  texts.set('part.txt', '{{ doc.crv }}\n\n{{ s.crv }}\n\nUse {{ $s }}.')
  const resolver: IncludeResolver = (written) => {
    const source = texts.get(written)!
    return { ok: true, id: '/' + written, watch: '/' + written, source, bytes: source.length }
  }
  assert.deepEqual(starts(referencesRequest(index, URI, '# x', { line: 0, character: 2 }, withDecl,
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })), ['0:0', 's.crv 0:13'])
})

test('a dollar-prefixed filename can be an include path (#773)', () => {
  const book = { '/book/$part.crv': '# A\n\n{$s}: See </#A>.', '/book/top.crv': '{{ $part.crv }}\n\nUse {{ $s }}.' }
  assert.deepEqual(workspace(book, '/book/$part.crv', { line: 0, character: 2 }), ['$part.crv 2:10'])
})

test('a fragment alone does not make an unrelated merge-only ID eligible (#773)', () => {
  const book = {
    '/book/doc.crv': '[go](#A-2)', '/book/host.crv': '# A',
    '/book/top.crv': '# A\n\n{{ host.crv }}\n\nSee </#A-2>.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 7 }), ['doc.crv 0:6'])
})

test('disabled readers never canonicalize authored include paths (#773)', () => {
  const index = new WorkspaceIndex()
  index.update(URI, '# x', 1)
  index.update('file:///reader.crv', '{{ missing.crv }}', 1)
  referencesRequest(index, URI, '# x', { line: 0, character: 2 }, withDecl, undefined, {
    includesFor: () => undefined,
    canonical: (uri) => { assert.ok(!uri.endsWith('missing.crv')); return uri },
  })
})

test('the nearer render owns an included link even when querying its parent (#773)', () => {
  const book = { '/book/doc.crv': '# A\n\nSee </#A>.', '/book/top.crv': '# A\n\n{{ doc.crv }}\n\nSee </#A-2>.' }
  assert.deepEqual(workspace(book, '/book/top.crv', { line: 0, character: 2 }), [])
})

test('an unindexed text file can supply the only emitted usage (#773)', () => {
  const index = new WorkspaceIndex()
  index.update(URI, '# x', 1)
  index.update('file:///top.crv', '{{ part.txt }}', 1)
  const resolver: IncludeResolver = (written) => {
    const source = written === 'part.txt' ? '{{ doc.crv }}\n\n{$s}: See </#x>.\n\nUse {{ $s }}.' : '# x'
    return { ok: true, id: '/' + written, watch: '/' + written, source, bytes: source.length }
  }
  assert.deepEqual(starts(referencesRequest(index, URI, '# x', { line: 0, character: 2 }, withDecl,
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })), ['0:0', 'part.txt 2:10'])
})

test('an open symlink resolves dependencies relative to the open reader (#773)', () => {
  const source = '# x\n\n{$s}: See </#x>.'
  const index = new WorkspaceIndex()
  index.update(URI, source, 1)
  index.update('file:///sub/doc.crv', 'Other.', 1)
  index.update('file:///main.crv', '{{ doc.crv }}\n\nUse {{ $s }}.', 1)
  const resolver: IncludeResolver = () => ({ ok: true, id: '/doc.crv', watch: '/doc.crv', source, bytes: source.length })
  const includes = { resolver, sourcePath: '/doc.crv', includeRoot: '/' }
  assert.deepEqual(starts(referencesRequest(index, URI, source, { line: 0, character: 2 }, withDecl, includes, {
    includesFor: (uri) => ({ ...includes, sourcePath: new URL(uri).pathname }),
    canonical: (uri) => uri.replace('/main.crv', '/sub/real.crv'),
  })), ['0:0', '2:10'])
})

test('intermediate readers own the links they resolve in a grandchild (#773)', () => {
  const book = {
    '/book/top.crv': '# A\n\n{{ mid.crv }}', '/book/mid.crv': '# A\n\n{{ sub.crv }}', '/book/sub.crv': 'See </#A>.',
  }
  assert.deepEqual(workspace(book, '/book/top.crv', { line: 0, character: 2 }), [])
})

test('a shadowed local snippet cannot rejoin through spelling fallback (#773)', () => {
  const book = {
    '/book/top.crv': '{{ overrides.crv }}\n\n{$s}: See </#x>.\n\nUse {{ $s }} and {{ $t }}.\n\n{{ host.crv }}',
    '/book/overrides.crv': '{$s}: plain', '/book/host.crv': '# x\n\n{$t}: See </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/host.crv', { line: 2, character: 13 }), ['host.crv 2:10'])
})

test('a fence-like paragraph cannot hide a reader from incoming references (#773)', () => {
  const book = {
    '/book/doc.crv': '# x\n\n{$s}: See </#x>.', '/book/top.crv': '~~~plain~~~\n\n{{ doc.crv }}\n\nUse {{ $s }}.',
  }
  assert.deepEqual(workspace(book, '/book/doc.crv', { line: 0, character: 2 }), ['doc.crv 2:10'])
})

test('unindexed Carve files can supply the only usage (#773)', () => {
  const index = new WorkspaceIndex()
  index.update(URI, '# x', 1)
  index.update('file:///top.crv', '{{ part.crv }}', 1)
  const resolver: IncludeResolver = (written) => {
    const source = written === 'part.crv' ? '{{ doc.crv }}\n\nSee </#x>.' : '# x'
    return { ok: true, id: '/' + written, watch: '/' + written, source, bytes: source.length }
  }
  assert.deepEqual(starts(referencesRequest(index, URI, '# x', { line: 0, character: 2 }, withDecl,
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })), ['0:0', 'part.crv 2:4'])
})

test('a shadowed local snippet cannot rejoin from the heading query (#773)', () => {
  const book = {
    '/book/top.crv': '{{ overrides.crv }}\n\n{$s}: See </#x>.\n\nUse {{ $s }} and {{ $t }}.\n\n{{ host.crv }}',
    '/book/overrides.crv': '{$s}: plain', '/book/host.crv': '# x\n\n{$t}: See </#x>.',
  }
  assert.deepEqual(workspace(book, '/book/host.crv', { line: 0, character: 2 }), ['host.crv 2:10'])
})
