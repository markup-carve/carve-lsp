import assert from 'node:assert/strict'
import test from 'node:test'
import { definitionRequest } from './definition-request.js'
import { referencesRequest } from './references-request.js'
import { prepareRename, renameEdits } from './rename.js'
import { WorkspaceIndex } from './workspace-index.js'
import { render } from './engine.js'
import { v2IncludeConfig } from './includes.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

const URI = 'file:///doc.crv'

function indexOf(source: string): WorkspaceIndex {
  const index = new WorkspaceIndex()
  index.update(URI, source, 1)
  return index
}

// The server's rename path: the index first, then the open document.
function rename(index: WorkspaceIndex, source: string, line: number, character: number) {
  const position = { line, character }
  return index.rename(URI, position, 'B') ?? renameEdits(URI, source, position, 'B')
}

test('an unbound full reference whose label spells a heading reaches that heading (#736)', () => {
  const source = '# A\n\nSee [x][A].'
  const index = indexOf(source)
  assert.equal(definitionRequest(index, URI, source, { line: 2, character: 8 })?.range.start.line, 0)
  const found = referencesRequest(index, URI, source, { line: 0, character: 2 }, { includeDeclaration: true })
  assert.deepEqual(found?.map((location) => [location.range.start.line, location.range.start.character]), [[0, 0], [2, 4]])
  assert.deepEqual(index.diagnostics(URI), [])
})

test('rename on an implicit heading reference renames nothing (#736)', () => {
  const source = '# A\n\nSee [x][A].'
  const index = indexOf(source)
  assert.equal(prepareRename(source, { line: 2, character: 8 }), null)
  assert.equal(index.canRename(URI, { line: 2, character: 8 }), false)
  assert.equal(rename(index, source, 2, 8), null)
})

test('rename on an implicit heading reference inside a heading leaves that heading alone (#736)', () => {
  for (const source of ['# A\n\n# See [go][A]', '# A\n\n# See [A][]']) {
    const index = indexOf(source)
    const character = source.split('\n')[2]!.lastIndexOf('A')
    assert.equal(index.canRename(URI, { line: 2, character }), false, source)
    assert.equal(rename(index, source, 2, character), null, source)
    // Elsewhere on that heading line, the heading still renames.
    assert.ok(index.canRename(URI, { line: 2, character: 3 }), source)
  }
})

test('a full reference a definition binds stays a link reference, and a shortcut never reaches a heading', () => {
  const bound = '# A\n\n[A]: /u\n\nSee [x][A].'
  assert.equal(definitionRequest(indexOf(bound), URI, bound, { line: 4, character: 8 })?.range.start.line, 2)
  const shortcut = '# A\n\nSee [A].'
  assert.equal(definitionRequest(indexOf(shortcut), URI, shortcut, { line: 2, character: 5 }), null)
})

test('an implicit reference that fills its heading line still blocks rename (#736)', () => {
  for (const source of ['# A\n\n# [go][A]', '# A\n\n# [A][]']) {
    const index = indexOf(source)
    const character = source.split('\n')[2]!.lastIndexOf('A')
    assert.equal(index.canRename(URI, { line: 2, character }), false, source)
    assert.equal(rename(index, source, 2, character), null, source)
  }
})

test('direct scanners never see the rename-only token of an implicit reference', async () => {
  const { scanDocument } = await import('./workspace-index.js')
  const { documentHighlights } = await import('./document-highlights.js')
  const source = '# A\n\n[x[^n]][A]\n\n[^n]: test'
  assert.ok(scanDocument(URI, source).every((token) => !token.opaque))
  const highlights = documentHighlights(URI, source, { line: 2, character: 4 })
  assert.ok(highlights?.length && highlights.every((highlight) => highlight.range.start.character === 4 || highlight.range.start.line === 4), JSON.stringify(highlights))
})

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

test('a full reference only the merge resolves reaches the included heading, as the crossref does (#736)', () => {
  const ROOT = 'file:///book/main.crv'
  const includes = includesOf({ '/book/child.crv': '# A\n' })
  const source = '{{ child.crv }}\n\nSee [go][A] and </#A>.\n'
  assert.match(render(source, { includes: v2IncludeConfig(includes)! }), /See <a href="#A">go<\/a> and <a href="#A">/)
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  const label = { line: 2, character: 9 }
  const crossref = { line: 2, character: 19 }
  assert.equal(definitionRequest(index, ROOT, source, label, includes)?.uri, definitionRequest(index, ROOT, source, crossref, includes)?.uri)
  const fromLabel = referencesRequest(index, ROOT, source, label, { includeDeclaration: true }, includes)
  const fromCrossref = referencesRequest(index, ROOT, source, crossref, { includeDeclaration: true }, includes)
  assert.deepEqual(fromLabel, fromCrossref)
})

test('a full reference the merge leaves literal stays a miss, not the heading around it (#736)', () => {
  const ROOT = 'file:///book/main.crv'
  const includes = includesOf({ '/book/child.crv': '{$s}: Other\n' })
  const source = '{{ child.crv }}\n\n{$s}: Local\n\n# {{ $s }}\n\n# See [go][Local]\n'
  assert.doesNotMatch(render(source, { includes: v2IncludeConfig(includes)! }), /<a href="#Local">go/)
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  assert.equal(definitionRequest(index, ROOT, source, { line: 6, character: 12 }, includes), null)
})

test('a full reference in an included file counts toward the root heading (#736)', () => {
  const ROOT = 'file:///book/main.crv'
  const includes = includesOf({ '/book/child.crv': 'See [foo][A] and [A][].\n' })
  const source = '# A\n\n{{ child.crv }}\n'
  assert.equal((render(source, { includes: v2IncludeConfig(includes)! }).match(/href="#A"/g) ?? []).length, 2)
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  const found = referencesRequest(index, ROOT, source, { line: 0, character: 2 }, { includeDeclaration: false }, includes) ?? []
  assert.equal(found.filter((location) => location.uri.endsWith('child.crv')).length, 2, JSON.stringify(found))
})

test('a construct right after an implicit reference navigates on its own (#736)', () => {
  const source = '# A\n\n[a][A][^n]\n\n[^n]: note'
  assert.equal(definitionRequest(indexOf(source), URI, source, { line: 2, character: 6 })?.range.start.line, 4)
})

test('at the boundary after an implicit reference, the construct starting there answers (#736)', () => {
  const linked = '# A\n\n# B\n\n[a][A][long](#B)'
  assert.equal(definitionRequest(indexOf(linked), URI, linked, { line: 4, character: 6 })?.range.start.line, 2)
  const heading = '# A\n\n# [x][A]Beta'
  assert.ok(indexOf(heading).canRename(URI, { line: 2, character: 8 }))
})

test('text right after an implicit reference and a citation inside its text are not the reference (#736)', async () => {
  const { definitionAt } = await import('./definition.js')
  const heading = '# A\n\n# [x][A]Beta'
  assert.notEqual(definitionAt(URI, heading, { line: 2, character: 8 })?.range.start.line, 0)
  const cited = '# A\n\nSee [:cite[doe]][A].\n'
  assert.equal(definitionAt(URI, cited, { line: 2, character: 12 })?.range.start.line ?? null, definitionAt(URI, 'See :cite[doe].\n', { line: 0, character: 11 })?.range.start.line ?? null)
  assert.equal(definitionAt(URI, cited, { line: 2, character: 17 })?.range.start.line, 0)
})

test('another inline extension inside the text keeps the reference (#736)', async () => {
  const { definitionAt } = await import('./definition.js')
  const source = '# A\n\nSee [:spoiler[hello]][A].\n'
  assert.equal(definitionAt(URI, source, { line: 2, character: 15 })?.range.start.line, 0)
})
