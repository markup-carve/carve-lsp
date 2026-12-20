import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Location, Position } from 'vscode-languageserver-types'
import { citationKeyAt, referencesAt } from './references.js'
import { referenceModel } from './reference-sites.js'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'
import type { IncludeOptions } from './includes.js'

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

// #774: the answer must not depend on where in the usage the cursor sits.
test('references on an unresolved crossref answer the same anywhere inside it (#774)', () => {
  const source = '# a\n\nSee </#y> and [t](#y).\n'
  const others = { 'other.crv': '# y\n\nSee </#y>.\n' }
  const expected = ['2:7', '2:19', 'other.crv 0:2', 'other.crv 2:7']
  for (let character = 4; character <= 9; character += 1) {
    assert.deepEqual(both(source, { line: 2, character }, others).request, expected, `</#y> at ${character}`)
  }
  for (let character = 14; character <= 20; character += 1) {
    assert.deepEqual(both(source, { line: 2, character }, others).request, expected, `[t](#y) at ${character}`)
  }
})

test('references on an unresolved crossref with no declaration anywhere answer the same inside it (#774)', () => {
  const source = '# a\n\nSee </#y> and </#y>.\n'
  const answers = new Set<string>()
  for (let character = 4; character <= 9; character += 1) answers.add(JSON.stringify(both(source, { line: 2, character }).request))
  assert.equal(answers.size, 1, [...answers].join(' | '))
})

// #776: a citation inside a fragment link's text renders as its own element.
test('references on a citation inside an explicit fragment link answer the citation (#776)', () => {
  const source = '# x\n\nSee [:cite[doe]](#x) and </#x>.\n'
  assert.deepEqual(both(source, { line: 2, character: 12 }), { at: ['2:11'], request: ['2:11'] })
})

test('a citation inside a fragment link groups with the other citations of its key (#776)', () => {
  const source = '# x\n\nSee [:cite[doe]](#x) and :cite[doe].\n'
  assert.deepEqual(both(source, { line: 2, character: 12 }), { at: ['2:11', '2:31'], request: ['2:11', '2:31'] })
  // Off the citation, the link still answers its heading.
  assert.deepEqual(both(source, { line: 2, character: 18 }).at, ['0:0', '2:4'])
})

test('a citation inside a crossref-free text answers its group without a workspace index (#776)', () => {
  const source = 'See :cite[doe] and :cite[doe].\n'
  assert.deepEqual(both(source, { line: 0, character: 11 }), { at: ['0:10', '0:25'], request: ['0:10', '0:25'] })
})

// #778: a file indexed under a symlink and its real path resolves its includes from the real path.
test('incoming references do not depend on which alias of a file the index read first (#778)', () => {
  const book: Record<string, string> = {
    '/book/top.crv': '{{ middle.crv }}\n\nSee </#A>.\n',
    '/book/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/book/b.crv': 'b\n',
  }
  const real = (file: string): string => file === '/book/links/linked.crv' ? '/book/top.crv' : file
  const resolver: IncludeResolver = (written, context): IncludeResolved => {
    const from = context.stack.at(-1) ?? context.sourcePath ?? '/book/x.crv'
    const id = real(path.posix.join(path.posix.dirname(from), written))
    const source = book[id]
    return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const uri = (file: string): string => pathToFileURL(file).toString()
  const canonical = (at: string): string => uri(real(new URL(at).pathname))
  const includes = { resolver, sourcePath: '/book/middle.crv', includeRoot: '/book' }
  for (const order of [['/book/top.crv', '/book/links/linked.crv'], ['/book/links/linked.crv', '/book/top.crv']]) {
    const index = new WorkspaceIndex()
    for (const file of order) index.update(uri(file), book['/book/top.crv']!, 'disk:1')
    index.update(uri('/book/middle.crv'), book['/book/middle.crv']!, 'disk:1')
    const found = referencesRequest(index, uri('/book/middle.crv'), book['/book/middle.crv']!, { line: 2, character: 2 }, { includeDeclaration: false },
      includes, { includesFor: (at) => ({ ...includes, sourcePath: new URL(at).pathname }), canonical })
    assert.deepEqual((found ?? []).map((location) => `${location.uri.split('/').at(-1)} ${location.range.start.line}:${location.range.start.character}`),
      ['top.crv 2:7'], order.join(' then '))
  }
})

test('a citation in a fragment link on a heading line answers the citation, not the heading (#776)', () => {
  const source = '# See [:cite[doe]](#x)\n\n:cite[doe] again.\n'
  assert.deepEqual(both(source, { line: 0, character: 14 }), { at: ['0:13', '2:6'], request: ['0:13', '2:6'] })
})

test('every citation form and its references entry answer one group (#776)', () => {
  const source = 'See :cite[doe] and [@doe].\n\n::: references\n:: doe\n: Doe.\n:::\n'
  const group = ['0:10', '0:21', '3:3']
  for (const character of [11, 20, 21]) assert.deepEqual(both(source, { line: 0, character }), { at: group, request: group }, `at ${character}`)
  assert.deepEqual(both(source, { line: 3, character: 3 }), { at: group, request: group })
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

test('a citation on a heading line answers its group across files from any column of it (#776)', () => {
  const book = { '/book/a.crv': '# See [:cite[doe]](#x)\n', '/book/b.crv': 'See </#See-doe> and :cite[doe].\n' }
  for (const character of [7, 9, 13, 15]) {
    assert.deepEqual(workspace(book, '/book/a.crv', { line: 0, character }), ['a.crv 0:13', 'b.crv 0:26'], `at ${character}`)
  }
})

test('verbatim text inside a fragment link answers nothing (#774)', () => {
  const source = '# x\n\nSee [go `code`](#x).\n'
  assert.deepEqual(both(source, { line: 2, character: 10 }), { at: null, request: null })
})

test('a footnote inside a citation answers its own group (#776)', () => {
  const source = 'See :cite[doe[^n]] and [^n].\n\n[^n]: Note.\n'
  const found = both(source, { line: 0, character: 15 })
  assert.deepEqual(found, { at: ['0:13', '0:23', '2:0'], request: found.request })
  assert.deepEqual(found.request, ['0:15', '0:25', '2:2'])
})

test('a citation key on a wrapped line or after a nested link answers its group (#776)', () => {
  for (const [source, position, group] of [
    // The wrapped key is `foo bar`, as the engine folds it.
    ['See :cite[foo\nbar] and :cite[foo bar].\n', { line: 1, character: 1 }, ['0:10', '1:15']],
    ['See :cite[[foo](https://x.test); bar] and :cite[bar].\n', { line: 0, character: 34 }, ['0:33', '0:48']],
  ] as const) {
    assert.deepEqual(both(source, position), { at: [...group], request: [...group] }, source)
  }
})

test('a citation at the start of the document does not stall a later lookup (#776)', () => {
  assert.deepEqual(both(':cite[a] and </#b>.\n', { line: 0, character: 16 }).at, [])
})

test('a link in an unreferenced footnote reaches nothing from any column of it (#774)', () => {
  const source = '# y\n\nSee [live](#y).\n\n[^n]: [not live](#y)\n'
  for (let character = 6; character <= 19; character += 1) {
    assert.deepEqual(both(source, { line: 4, character }), { at: [], request: [] }, `at ${character}`)
  }
})

test('an escaped bracket in a citation does not end it (#776)', () => {
  const source = 'See :cite[foo\\]; bar] and :cite[bar].\n'
  assert.deepEqual(both(source, { line: 0, character: 18 }).at, ['0:17', '0:32'])
})

test('a footnote label with an `@` stays a footnote (#776)', () => {
  const source = 'See [^n@x].\n\n[^n@x]: Note.\n'
  assert.deepEqual(both(source, { line: 0, character: 8 }).at, ['0:4', '2:0'])
})

test('a citation in a collapsed reference label answers the citation from any column (#776)', () => {
  const source = 'See :cite[doe] and [:cite[doe]][].\n'
  for (const character of [20, 22, 26]) {
    assert.deepEqual(both(source, { line: 0, character }), { at: ['0:10', '0:26'], request: ['0:10', '0:26'] }, `at ${character}`)
  }
})

test('a references entry inside a quote answers its group (#776)', () => {
  const source = 'See :cite[doe].\n\n> ::: references\n> :: doe\n> : Entry.\n> :::\n'
  assert.deepEqual(both(source, { line: 3, character: 6 }), { at: ['0:10', '3:5'], request: ['0:10', '3:5'] })
})

test('citation shapes answer one group from every column, in both paths (#776)', () => {
  const cases: Array<[string, Array<[number, number]>, string[] | null]> = [
    ['# :cite[doe]\n\n:cite[doe] again.\n', [[0, 3], [0, 9]], ['0:8', '2:6']],
    ['See :cite[[foo]{title="]"}; bar] and :cite[bar].\n', [[0, 28], [0, 29]], ['0:28', '0:43']],
    ['See :cite[`doe`] and :cite[doe].\n', [[0, 11], [0, 12]], ['0:11', '0:27']],
    ['See :cite[doe] and [:cite[doe\n]][].\n', [[1, 0], [0, 26]], ['0:10', '0:26']],
    ['See :cite[outer :cite[doe]] and :cite[doe].\n', [[0, 22], [0, 23]], ['0:22', '0:38']],
    ['See `:cite[doe]` and :cite[doe].\n', [[0, 12]], null],
  ]
  for (const [source, positions, group] of cases) {
    for (const [line, character] of positions) {
      const found = both(source, { line, character })
      assert.deepEqual({ at: found.at?.sort() ?? null, request: found.request?.sort() ?? null }, { at: group, request: group }, `${source} ${line}:${character}`)
    }
  }
})

test('a citation with a very large key group indexes without overflowing the call stack', () => {
  const source = `:cite[${'k;'.repeat(130_000)}k]\n`
  const index = new WorkspaceIndex()
  index.update(URI, source, 1)
  assert.equal(index.tokens().filter((token) => token.kind === 'citation').length, 130_001)
})

test('an email address in a fragment link text answers the link, not a citation (#776)', () => {
  const source = '# x\n\nSee [a@b.com](#x).\n'
  const onText = both(source, { line: 2, character: 5 })
  assert.deepEqual(onText.request, ['0:0', '2:4'])
  for (const character of [6, 7, 8, 10]) assert.deepEqual(both(source, { line: 2, character }), onText, `at ${character}`)
})

test('the prefix of a nested citation answers the citation that owns it (#776)', () => {
  const source = '# x\n\nA :cite[outer :cite[doe]] and :cite[doe].\n'
  const outer = both(source, { line: 2, character: 8 })
  const inner = both(source, { line: 2, character: 20 })
  assert.deepEqual(inner, { at: ['2:20', '2:36'], request: ['2:20', '2:36'] })
  for (let character = 2; character <= 7; character += 1) assert.deepEqual(both(source, { line: 2, character }), outer, `outer prefix at ${character}`)
  for (let character = 14; character <= 19; character += 1) assert.deepEqual(both(source, { line: 2, character }), inner, `inner prefix at ${character}`)
})

// #778: a workspace opened through a symlink keeps its root when the index also holds the real path.
test('incoming references through a symlinked workspace root keep the workspace include root (#778)', () => {
  const book: Record<string, string> = {
    '/real/sub/top.crv': '{{ ../middle.crv }}\n\nSee </#A>.\n',
    '/real/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/real/b.crv': 'b\n',
  }
  const real = (file: string): string => file.startsWith('/ws/') ? `/real/${file.slice(4)}` : file
  const uri = (file: string): string => pathToFileURL(file).toString()
  const canonical = (at: string): string => uri(real(new URL(at).pathname))
  const includesFor = (at: string): IncludeOptions => {
    const file = new URL(at).pathname
    // `/real` is outside every workspace root, so a path there takes its own directory as the root.
    const root = file.startsWith('/ws/') ? '/real' : path.posix.dirname(file)
    const resolver: IncludeResolver = (written, context): IncludeResolved => {
      const from = context.stack.at(-1) ?? context.sourcePath ?? file
      const id = real(path.posix.join(path.posix.dirname(from), written))
      if (!id.startsWith(`${root}/`)) return { ok: false, id: written, denial: 'outside-root' }
      const source = book[id]
      return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
    }
    return { resolver, sourcePath: file, includeRoot: root, ...(file.startsWith('/ws/') ? {} : { rootFromDirectory: true }) }
  }
  for (const order of [['/ws/sub/top.crv', '/real/sub/top.crv'], ['/real/sub/top.crv', '/ws/sub/top.crv']]) {
    const index = new WorkspaceIndex()
    for (const file of order) index.update(uri(file), book['/real/sub/top.crv']!, 'disk:1')
    index.update(uri('/ws/middle.crv'), book['/real/middle.crv']!, 'disk:1')
    const found = referencesRequest(index, uri('/ws/middle.crv'), book['/real/middle.crv']!, { line: 2, character: 2 }, { includeDeclaration: false },
      includesFor(uri('/ws/middle.crv')), { includesFor, canonical })
    assert.deepEqual((found ?? []).map((location) => `${location.uri.split('/').at(-1)} ${location.range.start.line}:${location.range.start.character}`),
      ['top.crv 2:7'], order.join(' then '))
  }
})

test('references on a citation in a document with lone carriage returns answer its group', () => {
  const source = 'Title\r\rSee :cite[doe] and :cite[doe].\r'
  assert.deepEqual(both(source, { line: 2, character: 11 }), { at: ['2:10', '2:25'], request: ['2:10', '2:25'] })
})

test('a plus-prefixed legacy citation key stays in its group', () => {
  const source = '[@doe]: Doe.\n\nSee [+@doe; -@doe].\n'
  const group = ['0:2', '2:7', '2:14']
  assert.deepEqual(both(source, { line: 2, character: 8 }), { at: group, request: group })
})

test('a citation key that opens with a nested citation belongs to the outer citation (#776)', () => {
  const source = 'A :cite[:cite[doe] suffix] and :cite[doe].\n'
  const outer = both(source, { line: 0, character: 20 })
  const inner = both(source, { line: 0, character: 15 })
  assert.deepEqual(inner, { at: ['0:14', '0:37'], request: ['0:14', '0:37'] })
  assert.notDeepEqual(outer.request, [])
  for (let character = 2; character <= 7; character += 1) assert.deepEqual(both(source, { line: 0, character }), outer, `outer prefix at ${character}`)
  for (let character = 8; character <= 13; character += 1) assert.deepEqual(both(source, { line: 0, character }), inner, `inner prefix at ${character}`)
})

test('every line of a wrapped references term answers its group', () => {
  const source = 'See :cite[foo bar].\n\n::: references\n:: foo\n   bar\n: Entry.\n:::\n'
  const on = both(source, { line: 3, character: 3 })
  assert.deepEqual(on.request?.length, 2)
  assert.deepEqual(both(source, { line: 4, character: 4 }), on)
})

test('comma-separated legacy citation keys each stay in their group', () => {
  const source = '[@doe]: Doe.\n\nSee [@smith,@doe].\n'
  const group = ['0:2', '2:13']
  assert.deepEqual(both(source, { line: 2, character: 14 }), { at: group, request: group })
})

test('the @ of a legacy citation definition answers the citation group in both paths', () => {
  const source = '[@doe]: Entry\n\nSee [@doe] and :cite[doe].\n'
  const on = both(source, { line: 0, character: 2 })
  assert.deepEqual(on.request, on.at)
  assert.deepEqual(both(source, { line: 0, character: 1 }), on)
})

test('a footnote right before a citation does not take the citation\'s first character', () => {
  const after = 'See [^n]:cite[doe] and :cite[doe].\n\n[^n]: Note.\n'
  const group = ['0:14', '0:29']
  for (const character of [8, 9, 14]) assert.deepEqual(both(after, { line: 0, character }), { at: group, request: group }, `after at ${character}`)
  const inside = 'See :cite[[^n]doe] and :cite[doe].\n\n[^n]: Note.\n'
  assert.deepEqual(both(inside, { line: 0, character: 14 }).at, both(inside, { line: 0, character: 15 }).at)
})

test('an outer citation whose only content is a nested citation keeps the key (#776)', () => {
  const source = 'A :cite[:cite[doe]] and :cite[doe].\n'
  const inner = both(source, { line: 0, character: 15 })
  assert.deepEqual(inner.request, ['0:14', '0:30'])
  for (let character = 2; character <= 13; character += 1) assert.deepEqual(both(source, { line: 0, character }), inner, `prefix at ${character}`)
})

test('a link in a references term answers its heading, the rest of the term its citation (#776)', () => {
  const source = '# x\n\n::: references\n:: Prefix [go](#x)\n: Entry\n:::\n\nSee :cite[Prefix go].\n'
  const citation = ['3:3', '7:10']
  for (let character = 3; character <= 9; character += 1) assert.deepEqual(both(source, { line: 3, character }), { at: citation, request: citation }, `term at ${character}`)
  const heading = ['0:0', '3:10']
  for (let character = 10; character <= 17; character += 1) assert.deepEqual(both(source, { line: 3, character }), { at: heading, request: heading }, `link at ${character}`)
})

test('a comment inside a citation answers nothing (#776)', () => {
  const source = 'See :cite[foo {% test %}] and :cite[foo].\n'
  for (let character = 14; character <= 23; character += 1) assert.deepEqual(both(source, { line: 0, character }), { at: null, request: null }, `comment at ${character}`)
  const group = ['0:10', '0:36']
  assert.deepEqual(both(source, { line: 0, character: 11 }), { at: group, request: group })
})

test('the + marker of a legacy citation key answers the key like its @ (#776)', () => {
  const source = '# See [+@doe]\n\n[@doe]: Doe.\n\nSee [@doe].\n'
  const group = both(source, { line: 0, character: 9 })
  assert.deepEqual(group.request, ['0:9', '2:2', '4:6'])
  for (const character of [7, 8]) assert.deepEqual(both(source, { line: 0, character }), group, `marker at ${character}`)
})

test('a citation extension inside a bibliography description makes no legacy citation token', () => {
  const index = new WorkspaceIndex()
  index.update(URI, '::: bibliography\n:: doe\n: See :cite[@missing].\n:::\n', 1)
  assert.deepEqual(index.tokens(URI).map((token) => `${token.kind} ${token.key}`), ['citation doe'])
})

test('a references term whose key is a fragment link answers the heading from every column of the link (#776)', () => {
  const source = '# x\n\n::: references\n:: [go](#x)\n: Entry\n:::\n'
  const heading = ['0:0', '3:3']
  for (let character = 3; character <= 10; character += 1) assert.deepEqual(both(source, { line: 3, character }), { at: heading, request: heading }, `link at ${character}`)
})

test('a signed @ inside an address is no legacy citation key (#776)', () => {
  const source = '# x\n\n[@example.org]: E.\n\nSee [team-@example.org](#x).\n'
  const heading = ['0:0', '4:4']
  for (let character = 4; character <= 25; character += 1) assert.deepEqual(both(source, { line: 4, character }), { at: heading, request: heading }, `link at ${character}`)
  const signed = '[@doe]: D.\n\nSee [+@doe; -@doe].\n'
  assert.deepEqual(both(signed, { line: 2, character: 14 }).request, ['0:2', '2:7', '2:14'])
})

test('a bracketed references term with attributes is the parsed key, not a legacy citation', () => {
  const source = ':cite[@doe] x\n\n::: references\n:: [@doe]{author="Doe"}\n: Entry\n:::\n'
  const group = ['0:6', '3:4']
  for (let character = 4; character <= 8; character += 1) assert.deepEqual(both(source, { line: 3, character }), { at: group, request: group }, `term at ${character}`)
})

test('incoming references through a symlink keep the real file\'s nested workspace root (#778)', () => {
  const book: Record<string, string> = {
    '/book/sub/top.crv': '{{ ../middle.crv }}\n\nSee </#A>.\n',
    '/book/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/book/b.crv': 'b\n',
  }
  const real = (file: string): string => file === '/book/alias.crv' ? '/book/sub/top.crv' : file
  const uri = (file: string): string => pathToFileURL(file).toString()
  const canonical = (at: string): string => uri(real(new URL(at).pathname))
  // Workspace roots `/book` and `/book/sub`: the deepest root holding a path is its containment root.
  const includesFor = (at: string): IncludeOptions => {
    const file = new URL(at).pathname
    const root = file.startsWith('/book/sub/') ? '/book/sub' : '/book'
    const resolver: IncludeResolver = (written, context): IncludeResolved => {
      const from = context.stack.at(-1) ?? context.sourcePath ?? file
      const id = real(path.posix.join(path.posix.dirname(from), written))
      if (!id.startsWith(`${root}/`)) return { ok: false, id: written, denial: 'outside-root' }
      const source = book[id]
      return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
    }
    return { resolver, sourcePath: file, includeRoot: root }
  }
  for (const order of [['/book/alias.crv', '/book/sub/top.crv'], ['/book/sub/top.crv', '/book/alias.crv']]) {
    const index = new WorkspaceIndex()
    for (const file of order) index.update(uri(file), book['/book/sub/top.crv']!, 'disk:1')
    index.update(uri('/book/middle.crv'), book['/book/middle.crv']!, 'disk:1')
    const found = referencesRequest(index, uri('/book/middle.crv'), book['/book/middle.crv']!, { line: 2, character: 2 }, { includeDeclaration: false },
      includesFor(uri('/book/middle.crv')), { includesFor, canonical })
    assert.deepEqual((found ?? []).map((location) => `${location.uri.split('/').at(-1)} ${location.range.start.line}:${location.range.start.character}`),
      [], order.join(' then '))
  }
})

// A `:cite[...]` in a bibliography description renders no citation, so the link around it keeps the cursor.
test('an inactive citation inside a bibliography link answers the link heading', () => {
  const source = '# a\n\n::: references\n:: doe\n: [go :cite[doe]](#a)\n:::\n'
  const main = ['0:0', '4:2']
  for (const character of [6, 8, 12]) {
    assert.deepEqual(both(source, { line: 4, character }), { at: main, request: main }, `column ${character}`)
  }
})

// Only an `@` that follows a letter or digit, itself or through its sign, is an address: `[see:@doe]` cites `doe`.
test('a legacy citation key after punctuation stays a citation', () => {
  const source = '[@doe]: Entry\n\nSee [see:@doe] and [@doe] and [x(@doe)].\n'
  const expected = ['0:2', '2:10', '2:21', '2:34']
  assert.deepEqual(both(source, { line: 2, character: 21 }), { at: expected, request: expected })
})

// A disk snapshot read only through a workspace link whose real file no workspace root holds keeps the link's root,
// as the buffer open under that link does.
test('incoming references through a link to a file outside the workspace keep the link\'s root (#778)', () => {
  const book: Record<string, string> = {
    '/external/top.crv': '{{ middle.crv }}\n\nSee </#A>.\n',
    '/book/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/book/b.crv': 'b\n',
  }
  const real = (file: string): string => file === '/book/link.crv' ? '/external/top.crv' : file
  const uri = (file: string): string => pathToFileURL(file).toString()
  const canonical = (at: string): string => uri(real(new URL(at).pathname))
  const includesFor = (at: string): IncludeOptions => {
    const file = new URL(at).pathname
    const inside = file.startsWith('/book/')
    const root = inside ? '/book' : path.posix.dirname(file)
    const resolver: IncludeResolver = (written, context): IncludeResolved => {
      const from = context.stack.at(-1) ?? context.sourcePath ?? file
      const id = real(path.posix.join(path.posix.dirname(from), written))
      if (!id.startsWith(`${root}/`)) return { ok: false, id: written, denial: 'outside-root' }
      const source = book[id]
      return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
    }
    return { resolver, sourcePath: file, includeRoot: root, ...(inside ? {} : { rootFromDirectory: true }) }
  }
  const run = (open: boolean): string[] => {
    const index = new WorkspaceIndex()
    index.update(uri('/book/link.crv'), book['/external/top.crv']!, open ? 1 : 'disk:1')
    index.update(uri('/book/middle.crv'), book['/book/middle.crv']!, 'disk:1')
    const found = referencesRequest(index, uri('/book/middle.crv'), book['/book/middle.crv']!, { line: 2, character: 2 }, { includeDeclaration: false },
      includesFor(uri('/book/middle.crv')), { includesFor, canonical })
    return (found ?? []).map((location) => `${location.uri.split('/').at(-1)} ${location.range.start.line}:${location.range.start.character}`)
  }
  assert.deepEqual(run(true), ['link.crv 2:7'], 'open buffer')
  assert.deepEqual(run(false), ['link.crv 2:7'], 'disk snapshot')
})

// A link's title and destination render no citation: a bracketed `@key` there is no citation usage.
test('a bracketed key in link metadata answers the link, not a citation', () => {
  const source = '# x\n\n[go](#x "[@doe]") and ![i](p.png "[@doe]") and [@doe].\n'
  const link = ['0:0', '2:0']
  for (const character of [10, 12, 14]) {
    assert.deepEqual(both(source, { line: 2, character }), { at: link, request: link }, `column ${character}`)
  }
  // The real citation groups alone.
  assert.deepEqual(both(source, { line: 2, character: 51 }), { at: ['2:49'], request: ['2:49'] })
})

// Links to one file outside every root: the snapshot resolves and reports under one alias, whatever the index order.
function outsideLinks(links: Record<string, string>, rootFor: (file: string) => IncludeOptions['includeRoot'] | null) {
  const book: Record<string, string> = {
    '/external/top.crv': '{{ middle.crv }}\n\nSee </#A>.\n',
    '/book/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/book/b.crv': 'b\n',
  }
  const real = (file: string): string => links[file] ?? file
  const uri = (file: string): string => pathToFileURL(file).toString()
  const canonical = (at: string): string => uri(real(new URL(at).pathname))
  const includesFor = (at: string): IncludeOptions => {
    const file = new URL(at).pathname
    const declared = rootFor(file)
    const root = declared ?? path.posix.dirname(file)
    const resolver: IncludeResolver = (written, context): IncludeResolved => {
      const from = context.stack.at(-1) ?? context.sourcePath ?? file
      const id = real(path.posix.join(path.posix.dirname(from), written))
      if (!id.startsWith(`${root}/`)) return { ok: false, id: written, denial: 'outside-root' }
      const source = book[id]
      return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
    }
    return { resolver, sourcePath: file, includeRoot: root, ...(declared === null ? { rootFromDirectory: true } : {}) }
  }
  return (order: string[]): string[] => {
    const index = new WorkspaceIndex()
    for (const file of order) index.update(uri(file), book['/external/top.crv']!, 'disk:1')
    index.update(uri('/book/middle.crv'), book['/book/middle.crv']!, 'disk:1')
    const found = referencesRequest(index, uri('/book/middle.crv'), book['/book/middle.crv']!, { line: 2, character: 2 }, { includeDeclaration: false },
      includesFor(uri('/book/middle.crv')), { includesFor, canonical })
    return (found ?? []).map((location) => `${location.uri.split('/').at(-1)} ${location.range.start.line}:${location.range.start.character}`)
  }
}

test('a link-only snapshot keeps an explicit include root that does not hold the real file (#778)', () => {
  const run = outsideLinks({ '/book/link.crv': '/external/top.crv' }, () => '/book')
  assert.deepEqual(run(['/book/link.crv']), ['link.crv 2:7'])
})

test('two links to one outside file report under the alias whose merge resolved (#778)', () => {
  const links = { '/book/a.crv': '/external/top.crv', '/book/other/b.crv': '/external/top.crv' }
  const run = outsideLinks(links, (file) => file.startsWith('/book/') ? '/book' : null)
  for (const order of [['/book/a.crv', '/book/other/b.crv'], ['/book/other/b.crv', '/book/a.crv']]) {
    assert.deepEqual(run(order), ['a.crv 2:7'], order.join(' then '))
  }
})

test('a snapshot merged with a symlinked workspace root reports under that alias, not a link sorted before it (#778)', () => {
  const book: Record<string, string> = {
    '/real/sub/top.crv': '{{ ../middle.crv }}\n\nSee </#A>.\n',
    '/real/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/real/b.crv': 'b\n',
  }
  const real = (file: string): string => file.startsWith('/ws/') ? `/real/${file.slice(4)}` : file === '/alt/link.crv' ? '/real/sub/top.crv' : file
  const uri = (file: string): string => pathToFileURL(file).toString()
  const canonical = (at: string): string => uri(real(new URL(at).pathname))
  const includesFor = (at: string): IncludeOptions => {
    const file = new URL(at).pathname
    const root = file.startsWith('/ws/') ? '/real' : file.startsWith('/alt/') ? '/alt' : path.posix.dirname(file)
    const resolver: IncludeResolver = (written, context): IncludeResolved => {
      const from = context.stack.at(-1) ?? context.sourcePath ?? file
      const id = real(path.posix.join(path.posix.dirname(from), written))
      if (!id.startsWith(`${root}/`)) return { ok: false, id: written, denial: 'outside-root' }
      const source = book[id]
      return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
    }
    const declared = file.startsWith('/ws/') || file.startsWith('/alt/')
    return { resolver, sourcePath: file, includeRoot: root, ...(declared ? {} : { rootFromDirectory: true }) }
  }
  for (const order of [['/ws/sub/top.crv', '/alt/link.crv'], ['/alt/link.crv', '/ws/sub/top.crv']]) {
    const index = new WorkspaceIndex()
    for (const file of order) index.update(uri(file), book['/real/sub/top.crv']!, 'disk:1')
    index.update(uri('/ws/middle.crv'), book['/real/middle.crv']!, 'disk:1')
    const found = referencesRequest(index, uri('/ws/middle.crv'), book['/real/middle.crv']!, { line: 2, character: 2 }, { includeDeclaration: false },
      includesFor(uri('/ws/middle.crv')), { includesFor, canonical })
    assert.deepEqual((found ?? []).map((location) => new URL(location.uri).pathname + ` ${location.range.start.line}:${location.range.start.character}`),
      ['/ws/sub/top.crv 2:7'], order.join(' then '))
  }
})

test('two links to one outside file: a link whose root cannot resolve the include does not hide the other (#778)', () => {
  const links = { '/book/z.crv': '/external/top.crv', '/book/other/a.crv': '/external/top.crv' }
  const run = outsideLinks(links, (file) => file.startsWith('/book/other/') ? '/book/other' : file.startsWith('/book/') ? '/book' : null)
  for (const order of [['/book/z.crv', '/book/other/a.crv'], ['/book/other/a.crv', '/book/z.crv']]) {
    assert.deepEqual(run(order), ['z.crv 2:7'], order.join(' then '))
  }
})

test('an escaped @ in link text is literal text: the link answers its heading', () => {
  const source = '# x\n\n[\\@doe](#x) and [go \\@doe](#x) and [\\\\@doe](#x) and [@doe].\n'
  const link = ['0:0', '2:0', '2:16', '2:35']
  for (const character of [2, 3, 22]) assert.deepEqual(both(source, { line: 2, character }), { at: link, request: link }, `column ${character}`)
  // An escaped backslash leaves the @ a citation marker.
  assert.deepEqual(both(source, { line: 2, character: 39 }).request, ['2:39', '2:54'])
})

test('the citation lookup on an unclosed bracket full of @ stays linear', () => {
  const model = referenceModel(`# x\n\nSee </#x> [${'@'.repeat(60000)}\n`)
  const started = performance.now()
  assert.equal(citationKeyAt(model, { line: 2, character: 6 }), undefined)
  assert.ok(performance.now() - started < 500, `${Math.round(performance.now() - started)} ms`)
})

test('a disk snapshot read only through a link reports under the real path whose includes it resolved (#778)', () => {
  const book: Record<string, string> = {
    '/book/top.txt': '{{ middle.crv }}\n\nSee </#A>.\n',
    '/book/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/book/sub/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/book/b.crv': 'b\n',
    '/book/sub/b.crv': 'b\n',
  }
  const real = (file: string): string => file === '/book/sub/alias.crv' ? '/book/top.txt' : file
  const uri = (file: string): string => pathToFileURL(file).toString()
  const canonical = (at: string): string => uri(real(new URL(at).pathname))
  const includesFor = (at: string): IncludeOptions => {
    const file = new URL(at).pathname
    const resolver: IncludeResolver = (written, context): IncludeResolved => {
      const from = context.stack.at(-1) ?? context.sourcePath ?? file
      const id = real(path.posix.join(path.posix.dirname(from), written))
      const source = book[id]
      return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
    }
    return { resolver, sourcePath: file, includeRoot: '/book' }
  }
  const index = new WorkspaceIndex()
  index.update(uri('/book/sub/alias.crv'), book['/book/top.txt']!, 'disk:1')
  index.update(uri('/book/middle.crv'), book['/book/middle.crv']!, 'disk:1')
  const found = referencesRequest(index, uri('/book/middle.crv'), book['/book/middle.crv']!, { line: 2, character: 2 }, { includeDeclaration: false },
    includesFor(uri('/book/middle.crv')), { includesFor, canonical })
  assert.deepEqual((found ?? []).map((location) => `${new URL(location.uri).pathname} ${location.range.start.line}:${location.range.start.character}`),
    ['/book/top.txt 2:7'])
})

test('a link-only snapshot with no declared root reports under the real path whose directory it resolved from (#778)', () => {
  const book: Record<string, string> = {
    '/book/top.txt': '{{ middle.crv }}\n\nSee </#A>.\n',
    '/book/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/book/sub/middle.crv': '{{ b.crv }}\n\n# A\n',
    '/book/b.crv': 'b\n',
    '/book/sub/b.crv': 'b\n',
  }
  const real = (file: string): string => file === '/book/sub/alias.crv' ? '/book/top.txt' : file
  const uri = (file: string): string => pathToFileURL(file).toString()
  const canonical = (at: string): string => uri(real(new URL(at).pathname))
  const includesFor = (at: string): IncludeOptions => {
    const file = new URL(at).pathname
    const root = path.posix.dirname(file)
    const resolver: IncludeResolver = (written, context): IncludeResolved => {
      const from = context.stack.at(-1) ?? context.sourcePath ?? file
      const id = real(path.posix.join(path.posix.dirname(from), written))
      if (!id.startsWith(`${root}/`)) return { ok: false, id: written, denial: 'outside-root' }
      const source = book[id]
      return source === undefined ? { ok: false, id, denial: 'not-found' } : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
    }
    return { resolver, sourcePath: file, includeRoot: root, rootFromDirectory: true }
  }
  const index = new WorkspaceIndex()
  index.update(uri('/book/sub/alias.crv'), book['/book/top.txt']!, 'disk:1')
  index.update(uri('/book/middle.crv'), book['/book/middle.crv']!, 'disk:1')
  const found = referencesRequest(index, uri('/book/middle.crv'), book['/book/middle.crv']!, { line: 2, character: 2 }, { includeDeclaration: false },
    includesFor(uri('/book/middle.crv')), { includesFor, canonical })
  assert.deepEqual((found ?? []).map((location) => `${new URL(location.uri).pathname} ${location.range.start.line}:${location.range.start.character}`),
    ['/book/top.txt 2:7'])
})
