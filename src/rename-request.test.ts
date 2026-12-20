import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareRenameRequest, renameRequest } from './rename-request.js'
import { WorkspaceIndex } from './workspace-index.js'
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

test('rename away from a reference does not merge the includes (#772)', () => {
  let calls = 0
  const includes = includesOf({ '/book/child.crv': '# A\n' })
  const counting = { ...includes, resolver: (path: string) => { calls += 1; return includes.resolver(path, {} as never) } }
  const source = '{{ child.crv }}\n\nSee[^n] and [x][b].\n\n[^n]: note\n\n[b]: /u\n'
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  assert.ok(prepareRenameRequest(index, ROOT, source, { line: 2, character: 5 }, counting))
  assert.ok(renameRequest(index, ROOT, source, { line: 2, character: 16 }, 'B', counting))
  assert.equal(calls, 0)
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

test('an image rename does not merge the includes (#772)', () => {
  let calls = 0
  const includes = includesOf({ '/book/child.crv': '# A\n' })
  const counting = { ...includes, resolver: (path: string) => { calls += 1; return includes.resolver(path, {} as never) } }
  const source = '{{ child.crv }}\n\n![pic][A]\n'
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  assert.ok(prepareRenameRequest(index, ROOT, source, { line: 2, character: 7 }, counting))
  assert.ok(renameRequest(index, ROOT, source, { line: 2, character: 7 }, 'B', counting))
  assert.equal(calls, 0)
})

test('a citation rename edits a collapsed reference bound to a definition spelled as the citation', () => {
  const server = served('See [@doe] and [@doe][].\n\n[@doe]: /u\n', {})
  const edits = server.rename(0, 6)?.changes?.[ROOT]?.map((edit) => `${edit.range.start.line}:${edit.range.start.character}-${edit.range.end.line}:${edit.range.end.character}`)
  assert.deepEqual(edits, ['0:6-0:9', '0:17-0:20', '2:2-2:5'])
})

test('prepareRename offers the target rename edits, and a refused name leaves the enclosing label alone', () => {
  for (const source of ['[go </#X>][]\n\n# X\n', '[go </#X>][]{title=][foo]{x}\n\n# X\n']) {
    const server = served(source, {})
    const prepared = server.prepare(0, 7)?.range
    assert.deepEqual(prepared && `${prepared.start.character}-${prepared.end.character}`, '7-8', source)
    const edits = server.rename(0, 7)?.changes?.[ROOT]?.map((edit) => `${edit.range.start.line}:${edit.range.start.character}`)
    assert.deepEqual(edits, ['0:7', '2:0'], source)
  }
  const index = new WorkspaceIndex()
  const source = '[go </#X>][]\n\n# X\n'
  index.update(ROOT, source, 1)
  assert.equal(renameRequest(index, ROOT, source, { line: 0, character: 7 }, 'new.id'), null)
})

test('prepareRename and rename pick the same target in a definition label holding a citation pattern', () => {
  const source = 'See [@example.com].\n\n[ user@example.com ]: /u\n'
  const server = served(source, {})
  const prepared = server.prepare(2, 9)?.range
  const edits = server.rename(2, 9)?.changes?.[ROOT] ?? []
  assert.ok(prepared)
  assert.ok(edits.some((edit) => edit.range.start.line === 2 && edit.range.start.character === prepared.start.character &&
    edit.range.end.character === prepared.end.character))
})
