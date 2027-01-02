import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareRenameRequest, renameRequest } from './rename-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import { modelsBuilt } from './reference-sites.js'
import { render } from './engine.js'
import { v2IncludeConfig } from './includes.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

function includesOf(files: Record<string, string>) {
  const resolver: IncludeResolver = (includePath): IncludeResolved => {
    const id = `/book/${includePath}`
    const source = files[id]
    return source === undefined
      ? { ok: false, id, denial: 'not-found' }
      : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  return { resolver, sourcePath: '/book/main.crv', includeRoot: '/book' }
}

const ROOT = 'file:///book/main.crv'

function served(source: string, files: Record<string, string>) {
  const includes = includesOf(files)
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  return {
    includes,
    prepare: (line: number, character: number) => prepareRenameRequest(index, ROOT, source, { line, character }, includes),
    rename: (line: number, character: number) => renameRequest(index, ROOT, source, { line, character }, 'B', includes),
  }
}

test('rename on a reference only an include resolves to a heading returns null (#772)', () => {
  for (const source of ['{{ child.crv }}\n\n# See [go][A]\n', '{{ child.crv }}\n\n# See [A][]\n', '{{ child.crv }}\n\nSee [go][A].\n']) {
    const files = { '/book/child.crv': '# A\n' }
    const server = served(source, files)
    assert.match(render(source, { includes: v2IncludeConfig(server.includes)! }), /<a href="#A">/, source)
    const line = source.split('\n')[2]!
    for (const character of [line.lastIndexOf('A'), line.indexOf('[') + 1]) {
      assert.equal(server.prepare(2, character), null, `${source} @${character}`)
      assert.equal(server.rename(2, character), null, `${source} @${character}`)
    }
  }
})

test('without the include the label still renames, and the heading around it too (#772)', () => {
  const server = served('{{ child.crv }}\n\n# See [go][A]\n\n[A]: /u\n', { '/book/child.crv': '# A\n' })
  assert.equal(server.prepare(2, 11)?.placeholder, 'A')
  assert.equal(server.rename(2, 11)?.changes?.[ROOT]?.length, 2)
  const heading = served('{{ child.crv }}\n\n# See [go][A] now\n', { '/book/child.crv': '# B\n' })
  assert.ok(heading.prepare(2, 15))
  assert.ok(heading.rename(2, 15))
})

test('a construct inside an include-resolved reference still renames on its own (#772)', () => {
  const source = '{{ child.crv }}\n\n[x[^n]][A]\n\n[^n]: note\n'
  const server = served(source, { '/book/child.crv': '# A\n' })
  assert.equal(server.prepare(2, 4)?.placeholder, 'n')
  assert.equal(server.rename(2, 4)?.changes?.[ROOT]?.length, 2)
})

test('a label no heading resolves still renames when an include is present (#772)', () => {
  const source = '{{ child.crv }}\n\nSee [go][Missing].\n'
  const server = served(source, { '/book/child.crv': '# A\n' })
  assert.equal(server.prepare(2, 10)?.placeholder, 'Missing')
  assert.equal(server.rename(2, 10)?.changes?.[ROOT]?.length, 1)
})

test('a legacy citation inside an include-resolved reference still renames (#772)', () => {
  const source = '{{ child.crv }}\n\n[go [@doe]][A]\n\n[@doe]: Entry.\n'
  const server = served(source, { '/book/child.crv': '# A\n' })
  assert.equal(server.rename(2, 7)?.changes?.[ROOT]?.length, 2)
})

test('preparing a rename away from a reference reads no include, the rename reads each once (#772)', () => {
  let calls = 0
  const includes = includesOf({ '/book/child.crv': '# A\n' })
  const counting = { ...includes, resolver: (path: string) => { calls += 1; return includes.resolver(path, {} as never) } }
  const source = '{{ child.crv }}\n\nSee[^n] and [x][b].\n\n[^n]: note\n\n[b]: /u\n'
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  assert.ok(prepareRenameRequest(index, ROOT, source, { line: 2, character: 5 }, counting))
  assert.equal(calls, 0)
  assert.ok(renameRequest(index, ROOT, source, { line: 2, character: 16 }, 'B', counting))
  assert.equal(calls, 1)
})

test('an image rename leaves a label the include resolves to a heading alone (#772)', () => {
  for (const tail of ['', '{title=][other]{x}']) {
    const source = `{{ child.crv }}\n\n![pic][A] and [go][A]${tail}\n`
    const server = served(source, { '/book/child.crv': '# A\n' })
    assert.equal(server.prepare(2, 7)?.placeholder, 'A')
    const edits = server.rename(2, 7)?.changes?.[ROOT] ?? []
    assert.deepEqual(edits.map((edit) => edit.range.start.character), [7], source)
  }
})

test('the footnote brackets and the text right after a footnote inside an include-resolved reference does not rename the heading (#772)', () => {
  const source = '{{ child.crv }}\n\n# See [go [^n]now][A]\n\n[^n]: note\n'
  const server = served(source, { '/book/child.crv': '# A\n' })
  const line = source.split('\n')[2]!
  for (const character of [line.indexOf('now'), line.indexOf('[^'), line.indexOf('^')]) {
    assert.equal(server.prepare(2, character), null, `@${character}`)
    assert.equal(server.rename(2, character), null, `@${character}`)
  }
  const character = line.indexOf('now')
  assert.equal(server.rename(2, character - 2)?.changes?.[ROOT]?.length, 2)
})

test('a reference nested in the link text of an include-resolved reference renames on its own (#772)', () => {
  const source = '{{ child.crv }}\n\n[![pic][X]][A] and ![pic][X]\n'
  const server = served(source, { '/book/child.crv': '# A\n' })
  for (const character of [8, 26]) {
    assert.equal(server.prepare(2, character)?.placeholder, 'X', `@${character}`)
    assert.deepEqual(server.rename(2, character)?.changes?.[ROOT]?.map((edit) => edit.range.start.character), [8, 26], `@${character}`)
  }
})

test('a crossref inside an include-resolved reference still renames its heading (#772)', () => {
  const server = served('{{ child.crv }}\n\n[</#X>][A]\n\n# X\n', { '/book/child.crv': '# A\n' })
  assert.equal(server.prepare(2, 4)?.placeholder, 'X')
  assert.equal(server.rename(2, 4)?.changes?.[ROOT]?.length, 2)
})

test('filtering many same-key labels stays linear (#772)', () => {
  // The fastest of three runs keeps machine load out of the ratio: ten times the labels costs about ten times, not 100.
  const fastest = (count: number) => {
    const source = `{{ child.crv }}\n\n${'[x][Y] '.repeat(count)}\n`
    const server = served(source, { '/book/child.crv': '# A\n' })
    let best = Infinity
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now()
      assert.equal(server.rename(2, 4)?.changes?.[ROOT]?.length, count)
      best = Math.min(best, performance.now() - started)
    }
    return best
  }
  const small = fastest(400)
  const large = fastest(4000)
  assert.ok(large < small * 30, `${small} ms for 400, ${large} ms for 4000`)
})

test('the text of an image nested in an include-resolved heading reference does not rename the heading (#772)', () => {
  const source = '{{ child.crv }}\n\n# See [![pic][X]][A]\n\n[X]: /i.png\n'
  const server = served(source, { '/book/child.crv': '# A\n' })
  assert.equal(server.prepare(2, 9), null)
  assert.equal(server.rename(2, 9), null)
  assert.equal(server.rename(2, 14)?.changes?.[ROOT]?.length, 2)
})

test('a crossref in a collapsed include-resolved reference renames only through the index (#772)', () => {
  const server = served('{{ child.crv }}\n\n[go </#X>][]\n\n# X\n', { '/book/child.crv': '# go\n' })
  assert.deepEqual(server.prepare(2, 7), { range: { start: { line: 2, character: 7 }, end: { line: 2, character: 8 } }, placeholder: 'X' })
})

test('a citation pattern in the label of an include-resolved reference is heading text (#772)', () => {
  const server = served('{{ child.crv }}\n\n[go][user@example.com]\n', { '/book/child.crv': '# user@example.com\n' })
  for (const character of [6, 15]) {
    assert.equal(server.prepare(2, character), null, `@${character}`)
    assert.equal(server.rename(2, character), null, `@${character}`)
  }
})

test('preparing an image rename reads no include, the rename reads each once (#772)', () => {
  let calls = 0
  const includes = includesOf({ '/book/child.crv': '# A\n' })
  const counting = { ...includes, resolver: (path: string) => { calls += 1; return includes.resolver(path, {} as never) } }
  const source = '{{ child.crv }}\n\n![pic][A]\n'
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  assert.ok(prepareRenameRequest(index, ROOT, source, { line: 2, character: 7 }, counting))
  assert.equal(calls, 0)
  assert.ok(renameRequest(index, ROOT, source, { line: 2, character: 7 }, 'B', counting))
  assert.equal(calls, 1)
})

test('a citation rename edits a collapsed reference bound to a definition spelled as the citation', () => {
  const server = served('See [@doe] and [@doe][].\n\n[@doe]: /u\n', {})
  const edits = server.rename(0, 6)?.changes?.[ROOT]?.map((edit) => `${edit.range.start.line}:${edit.range.start.character}-${edit.range.end.line}:${edit.range.end.character}`)
  assert.deepEqual(edits, ['0:6-0:9', '0:17-0:20', '2:2-2:5'])
})

function renameIn(files: Record<string, string>, file: string, line: number, character: number, name: string) {
  const index = new WorkspaceIndex()
  for (const [at, source] of Object.entries(files)) index.update(at, source, 1)
  return renameRequest(index, file, files[file]!, { line, character }, name)
}

test('the server declines a rename that another definition or the syntax would capture', () => {
  const uri = 'file:///a.crv'
  for (const [source, line, character] of [
    ['[One][a] and [Two][b]\n\n[a]: /first\n[b]: /second\n', 0, 6],
    ['[^a] and [^b]\n\n[^a]: first\n\n[^b]: second\n', 0, 2],
    ['{$a}: Apples\n{$b}: Bananas\n\n{{ $a }} and {{ $b }}\n', 3, 4],
    ['See [@a] and [@b].\n\n[@a]: First\n[@b]: Second\n', 0, 6],
  ] as const) {
    assert.equal(renameIn({ [uri]: source }, uri, line, character, 'b'), null, source)
    assert.equal(renameIn({ [uri]: source }, uri, line, character, 'c')?.changes?.[uri]?.length, 2, source)
  }
  assert.equal(renameIn({ [uri]: '{$a}: A\n{$b}: B\n\n{{ $a }}\n' }, uri, 0, 2, '$b'), null)
  assert.equal(renameIn({ [uri]: '[x][old]\n\n[old]: /go\n' }, uri, 0, 4, 'a\\'), null)
})

test('a snippet name is taken only in files that includes connect', () => {
  const child = '{$a}: A\n\n{{ $a }}\n'
  const files = { 'file:///child.crv': child, 'file:///main.crv': '{{ child.crv }}\n\n{$b}: B\n\n{{ $b }}\n' }
  assert.equal(renameIn(files, 'file:///child.crv', 0, 2, 'b'), null)
  const apart = { 'file:///child.crv': child, 'file:///main.crv': '{$b}: B\n\n{{ $b }}\n' }
  assert.equal(renameIn(apart, 'file:///child.crv', 0, 2, 'b')?.changes?.['file:///child.crv']?.length, 2)
})

test('a rename across files does not count the byte order mark of a saved file', () => {
  const index = new WorkspaceIndex()
  const source = '{#abc}\n# Title\n'
  index.update('file:///a.crv', source, 1)
  index.update('file:///b.crv', '\uFEFF[go](#abc)', 'disk:1')
  const edit = renameRequest(index, 'file:///a.crv', source, { line: 0, character: 3 }, 'new')
  assert.deepEqual(edit?.changes?.['file:///b.crv']?.map((change) => change.range), [
    { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
  ])
})

test('a stale disk alias of an open file takes no name', () => {
  const index = new WorkspaceIndex()
  const source = 'See [@a].\n\n[@a]: First\n'
  index.update('file:///real.crv', '[@b]: Second\n', 'disk:1')
  index.update('file:///alias.crv', 'Empty\n', 1)
  index.update('file:///main.crv', source, 1)
  const canonical = (uri: string) => uri === 'file:///alias.crv' ? 'file:///real.crv' : uri
  const edit = renameRequest(index, 'file:///main.crv', source, { line: 0, character: 6 }, 'b', undefined, undefined, canonical,
    ['file:///alias.crv', 'file:///main.crv'])
  assert.equal(edit?.changes?.['file:///main.crv']?.length, 2)
  const open = '{$a}: A\n'
  index.update('file:///real.crv', '{$b}: B\n\n{{ $a }}\n', 'disk:2')
  index.update('file:///alias.crv', open, 2)
  const snippet = renameRequest(index, 'file:///alias.crv', open, { line: 0, character: 2 }, 'b', undefined, undefined, canonical, ['file:///alias.crv'])
  assert.deepEqual(Object.keys(snippet?.changes ?? {}), ['file:///alias.crv'])
  index.update('file:///real.crv', open, 3)
  const prepared = (uri: string) => prepareRenameRequest(index, uri, open, { line: 0, character: 2 }, undefined,
    { canonical, openUris: ['file:///alias.crv', 'file:///real.crv'] })
  assert.equal(prepared('file:///alias.crv'), null)
  assert.equal(prepared('file:///real.crv')?.placeholder, 'a')
})

test('a rename reuses the model of the index scan and builds only the edited one', () => {
  const source = '## S\n\nSee </#S> and [S][] and note[^n].\n\n[^n]: Note taken.\n\n## T\n'
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  const builds = (run: () => void): number => {
    const before = modelsBuilt()
    run()
    return modelsBuilt() - before
  }
  const heading = { line: 2, character: 7 }
  const note = { line: 4, character: 3 }
  assert.equal(builds(() => index.tokens(ROOT)), 1)
  assert.equal(builds(() => assert.equal(prepareRenameRequest(index, ROOT, source, heading)?.placeholder, 'S')), 0)
  assert.equal(builds(() => assert.equal(renameRequest(index, ROOT, source, heading, 'renamed')?.changes?.[ROOT]?.length, 2)), 1)
  assert.equal(builds(() => assert.equal(renameRequest(index, ROOT, source, heading, 'T'), null)), 0)
  assert.equal(builds(() => assert.equal(renameRequest(index, ROOT, source, note, 'taken')?.changes?.[ROOT]?.length, 2)), 1)
})

/** The book's files, each open and each merging with the same resolver. */
function book(files: Record<string, string>) {
  const index = new WorkspaceIndex()
  const uri = (name: string) => `file:///book/${name}`
  for (const [name, source] of Object.entries(files)) index.update(uri(name), source, 1)
  const read = includesOf(Object.fromEntries(Object.entries(files).map(([name, source]) => [`/book/${name}`, source])))
  const includesFor = (file: string) => ({ ...read, sourcePath: file.slice('file://'.length) })
  return (name: string, line: number, character: number, newName = 'fresh') =>
    renameRequest(index, uri(name), files[name]!, { line, character }, newName, includesFor(uri(name)), includesFor)
}

test('a label rename that changes what an included file inherits is declined', () => {
  for (const use of ['[map][park]', '[park][]', '[park]', '![map][park]', '![park]']) {
    const rename = book({ 'main.crv': '{{ child.crv }}\n\n[park]: /map\n', 'child.crv': `= park\n\nSee ${use}.\n` })
    assert.equal(rename('main.crv', 2, 2), null, use)
  }
  const note = book({ 'main.crv': '{{ child.crv }}\n\n[^info]: July\n', 'child.crv': 'See [^info].\n' })
  assert.equal(note('main.crv', 2, 3), null)
  assert.equal(note('child.crv', 0, 7), null, 'the definition is in the including file')
  const two = book({ 'main.crv': '{{ child.crv }}\n\n[^a]: One\n\n[^fresh]: Two\n', 'child.crv': 'See [^a].\n' })
  assert.equal(two('child.crv', 0, 7), null, 'another note of the including file')
  const deep = book({ 'main.crv': '{{ mid.crv }}\n\n[park]: /map\n', 'mid.crv': '{{ child.crv }}\n', 'child.crv': 'See [map][park].\n' })
  assert.equal(deep('main.crv', 2, 2), null)
  const capture = book({ 'main.crv': '{{ child.crv }}\n\n[x][park]\n\n[park]: /map\n', 'child.crv': '= fresh\n\nSee [fresh][].\n' })
  assert.equal(capture('main.crv', 4, 2), null, 'the new name takes a heading reference of the included file')
  assert.equal(capture('main.crv', 4, 2, 'other')?.changes?.['file:///book/main.crv']?.length, 2)
  const nearer = book({ 'main.crv': '{{ mid.crv }}\n\n[^fresh]: outer\n', 'mid.crv': '{{ child.crv }}\n\nA[^a].\n\n[^a]: inner\n', 'child.crv': 'See [^fresh].\n' })
  assert.equal(nearer('mid.crv', 4, 2), null, 'a note of a file further out is replaced')
})

test('a label rename that no other file inherits still works beside includes', () => {
  const own = book({ 'main.crv': '{{ child.crv }}\n\n[go][park]\n\n[park]: /map\n', 'child.crv': 'See [map][park].\n\n[park]: /own\n' })
  assert.equal(own('main.crv', 4, 2)?.changes?.['file:///book/main.crv']?.length, 2)
  assert.equal(own('child.crv', 2, 2)?.changes?.['file:///book/child.crv']?.length, 2)
  const code = book({ 'main.crv': '{{ child.crv code }}\n\n[go][park]\n\n[park]: /map\n', 'child.crv': '[map][park]\n' })
  assert.equal(code('main.crv', 4, 2)?.changes?.['file:///book/main.crv']?.length, 2)
  const dangling = book({ 'main.crv': '{{ child.crv }}\n', 'child.crv': 'See [^info].\n' })
  assert.equal(dangling('child.crv', 0, 7)?.changes?.['file:///book/child.crv']?.length, 1)
})

test('a percent-encoded fragment link follows the renamed heading', () => {
  const files = { 'main.crv': '= Café\n\nSee [map](#Caf%C3%A9) and [b](#Café).\n\n{{ child.crv }}\n', 'child.crv': '[up](#Caf%C3%A9)\n' }
  const edit = book(files)('main.crv', 0, 3)
  assert.equal(edit?.changes?.['file:///book/main.crv']?.length, 3)
  assert.deepEqual(edit?.changes?.['file:///book/child.crv'], [
    { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 15 } }, newText: 'fresh' }])
  for (const fragment of ['#Café', '#Caf%C3%A9']) {
    const label = book({ 'main.crv': `= Café\n\n[x][go]\n\n[go]: ${fragment}\n` })('main.crv', 0, 3)
    assert.equal(label, null, `a link definition is not edited: ${fragment}`)
  }
  const exact = book({ 'main.crv': '{id="a%41"}\n== One\n\n{#aA}\n== Two\n\n[x](#a%41)\n' })
  assert.equal(exact('main.crv', 3, 3)?.changes?.['file:///book/main.crv']?.length ?? 0, 1, 'an id written with the percent sign wins')
  const apart = book({ 'main.crv': '{id="a%41"}\n== One\n\n{#aA}\n== Two\n', 'other.crv': '[x](#a%41)\n' })
  assert.equal(apart('main.crv', 3, 3)?.changes?.['file:///book/other.crv'], undefined)
  assert.equal(apart('main.crv', 0, 6)?.changes?.['file:///book/other.crv']?.length, 1)
  const twice = book({ 'main.crv': '= A\n\n[x](#%2541)\n' })('main.crv', 0, 2)
  assert.equal(twice?.changes?.['file:///book/main.crv']?.length, 1, 'a fragment is decoded once')
  assert.ok(book({ 'main.crv': '= A\n\n[x](#%zz) [y](#A)\n' })('main.crv', 0, 2))
})

test('a link attribute that repeats the id does not block the rename', () => {
  for (const tail of ['{#park-link}', '{title="#park"}', '{title=(#park)}']) {
    const edit = book({ 'main.crv': `= Title\n\n{#park}\n== Park\n\n[go](#park)${tail}\n` })('main.crv', 2, 3)
    assert.deepEqual(edit?.changes?.['file:///book/main.crv']?.map(change => [change.range.start.line, change.range.start.character]), [[2, 2], [5, 6]], tail)
  }
})

test('a generated heading id is written with the line ending of its document', () => {
  for (const eol of ['\r\n', '\n', '\r']) {
    const edit = book({ 'main.crv': ['= Café', '', 'See </#Café>.', ''].join(eol) })('main.crv', 0, 3)
    assert.ok(edit?.changes?.['file:///book/main.crv']?.some(change => change.newText === `{#fresh}${eol}`))
    const beside = book({ 'main.crv': ['= A', '', '{{ child.crv }}', ''].join(eol), 'child.crv': 'Text\n' })
    assert.ok(beside('main.crv', 0, 2), JSON.stringify(eol))
  }
})

test('a label rename that makes another word of an included file the link is declined', () => {
  for (const mark of ['', '!']) for (const gap of [' and ', '.\n\nAlso ']) {
    const rename = book({ 'main.crv': '{{ child.crv }}\n\n[park]: /map\n', 'child.crv': `See ${mark}[park]${gap}${mark}[fresh].\n` })
    assert.equal(rename('main.crv', 2, 2), null, mark + gap)
  }
  const own = book({ 'main.crv': '{{ child.crv }}\n\n[park] and [go][park]\n\n[park]: /map\n', 'child.crv': 'Text.\n' })
  assert.equal(own('main.crv', 4, 2)?.changes?.['file:///book/main.crv']?.length, 3)
})

test('an encoded fragment that is the id of a span stays with the span', () => {
  const edit = book({ 'main.crv': '= aA\n\n[A]{id="a%41"} and [go](#a%41) and [up](#aA)\n' })('main.crv', 0, 3)
  assert.deepEqual(edit?.changes?.['file:///book/main.crv']?.map(change => [change.range.start.line, change.range.start.character]), [[0, 0], [2, 41]])
})

test('a rename is declined where a link writes the id with escapes', () => {
  for (const link of ['[a](#he\\(llo\\))', '[a](#he\\(llo\\) "title #he(llo)")']) {
    const heading = '{id="he(llo)"}\n== H\n'
    assert.equal(book({ 'main.crv': `${heading}\n${link}\n` })('main.crv', 0, 6), null, link)
    assert.equal(book({ 'main.crv': heading, 'other.crv': `${link}\n` })('main.crv', 0, 6), null, `other file: ${link}`)
    assert.ok(book({ 'main.crv': `${heading}\n= B\n\n${link}\n` })('main.crv', 3, 2), `another heading: ${link}`)
  }
})

test('a rename is declined where it changes what an encoded fragment names', () => {
  const rename = book({ 'main.crv': '= B\n\n[x](#%41)\n', 'other.crv': '{id="%41"}\n== O\n' })
  assert.equal(rename('main.crv', 0, 2, 'A'), null)
  assert.ok(rename('main.crv', 0, 2, 'C'))
})
