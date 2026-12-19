import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { render } from './engine.js'
import { definitionAt } from './definition.js'
import { hoverAt } from './hover.js'
import { referencesAt } from './references.js'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import { v2IncludeConfig } from './includes.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

/*
 * The crossref scope against carve-js render for the shapes of #726: each
 * expected target is the one the rendered `<a href="#x">` text names.
 */

const refLine = (source: string): number => source.split('\n').findIndex((line) => line.startsWith('See '))
const at = (source: string, needle: string) => ({ line: refLine(source), character: source.split('\n')[refLine(source)]!.indexOf(needle) + 2 })
const engineText = (source: string, options?: Parameters<typeof render>[1]): string | null =>
  /See <a href="#x">([^<]*)<\/a>/.exec(render(source, options))?.[1] ?? null
const lines = (locations: ReturnType<typeof referencesAt>): Array<[number, number]> =>
  (locations ?? []).map((location) => [location.range.start.line, location.range.start.character])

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

test('find-references groups a crossref and a fragment link by the host each reaches', () => {
  const source = 'Text[^n].\n\n[^n]: {#x}\n    ![b](b.png)\n    ^ Figure #: B\n\n{#x}\n| t |\n\nSee </#x> and [l](#x).\n'
  assert.equal(engineText(source), 'Figure 1')
  const row = refLine(source)
  const xref = source.split('\n')[row]!.indexOf('</#x>')
  const link = source.split('\n')[row]!.indexOf('[l](#x)')
  const context = { includeDeclaration: true }
  assert.deepEqual(lines(referencesAt('file:///d.crv', source, at(source, '</#x>'), context)), [[3, 0], [row, xref]])
  assert.deepEqual(lines(referencesAt('file:///d.crv', source, { line: row, character: link + 5 }, context)), [[7, 0], [row, link]])
  // From each host's own line, the usages that reach it.
  assert.deepEqual(lines(referencesAt('file:///d.crv', source, { line: 3, character: 6 }, context)), [[3, 0], [row, xref]])
  assert.deepEqual(lines(referencesAt('file:///d.crv', source, { line: 7, character: 1 }, context)), [[7, 0], [row, link]])
})

test('a footnote reached only through a snippet takes the number render gives it', () => {
  const source = '{$s}: Via[^a].\n\nUse {{ $s }} and[^b].\n\n[^a]: {#x}\n    | a |\n    ^ Table #: A\n\n[^b]: {#x}\n    ![b](b.png)\n    ^ Figure #: B\n\nSee </#x>.\n'
  assert.equal(engineText(source), 'Table 1')
  const hover = hoverAt(source, at(source, '</#x>'))
  const text = typeof hover?.contents === 'object' && 'value' in hover.contents ? hover.contents.value : ''
  assert.match(text, /Resolves to \*\*Table 1\*\* \(table\)\./)
  assert.equal(definitionAt('file:///d.crv', source, at(source, '</#x>'))?.range.start.line, 5)
})

test('a footnote reference in a grandchild looks up the including child before the root', () => {
  const files = {
    '/book/child.crv': '{{ grand.crv }}\n\nThen[^b].\n\n[^a]: {#x}\n    # A\n\n[^b]: {#x}\n    # B\n',
    '/book/grand.crv': 'Use[^a].\n',
  }
  const includes = includesOf(files)
  const source = '{{ child.crv }}\n\nSee </#x>.\n'
  assert.equal(engineText(source, { includes: v2IncludeConfig(includes)! }), 'A')
  const location = definitionAt('file:///book/main.crv', source, at(source, '</#x>'), includes)
  assert.equal(location?.uri, pathToFileURL('/book/child.crv').toString())
  assert.equal(location?.range.start.line, 5)
})

test('a footnote reference an include contributes orders the root notes', () => {
  const includes = includesOf({ '/book/child.crv': 'Use[^a].\n' })
  const source = '{{ child.crv }}\n\nThen[^b].\n\n[^a]: {#x}\n    # A\n\n[^b]: {#x}\n    # B\n\nSee </#x>.\n'
  assert.equal(engineText(source, { includes: v2IncludeConfig(includes)! }), 'A')
  const location = definitionAt('file:///book/main.crv', source, at(source, '</#x>'), includes)
  assert.equal(location?.uri, 'file:///book/main.crv')
  assert.equal(location?.range.start.line, 5)
})

test('a snippet use the derived-text budget refuses contributes no footnote reference', () => {
  let defs = `{$s0}: ${'x'.repeat(2000)}\n\n`
  for (let level = 1; level <= 10; level++) defs += `{$s${level}}: {{ $s${level - 1} }}{{ $s${level - 1} }}\n\n`
  const source = `${defs}{$b}: Via[^b].\n\nBig {{ $s10 }}.\n\nThen {{ $b }} and[^a] and[^b].\n\n[^a]: {#x}\n    | a |\n    ^ Table #: A\n\n[^b]: {#x}\n    ![b](b.png)\n    ^ Figure #: B\n\nSee </#x>.\n`
  assert.equal(engineText(source), 'Table 1')
  const hover = hoverAt(source, at(source, '</#x>'))
  const text = typeof hover?.contents === 'object' && 'value' in hover.contents ? hover.contents.value : ''
  assert.match(text, /Resolves to \*\*Table 1\*\* \(table\)\./)
  const tableLine = source.split('\n').indexOf('    | a |')
  assert.equal(definitionAt('file:///d.crv', source, at(source, '</#x>'))?.range.start.line, tableLine)
})

test('a references request on the id inside a crossref keeps the document grouping', () => {
  const source = 'Text[^n].\n\n[^n]: {#x}\n    ![b](b.png)\n    ^ Figure #: B\n\n{#x}\n| t |\n\nSee </#x> and [l](#x).\n'
  const index = new WorkspaceIndex()
  index.update('file:///d.crv', source, 1)
  const row = refLine(source)
  const xref = source.split('\n')[row]!.indexOf('</#x>')
  const context = { includeDeclaration: true }
  assert.deepEqual(lines(referencesRequest(index, 'file:///d.crv', source, { line: row, character: xref + 3 }, context)), [[3, 0], [row, xref]])
})

test('an expanded snippet resolves its footnote in the file that defines the snippet', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: Via[^a].\n\n[^a]: {#x}\n    # CH\n' })
  const source = '{{ child.crv }}\n\nUse {{ $s }}.\n\nSee </#x>.\n'
  assert.equal(engineText(source, { includes: v2IncludeConfig(includes)! }), 'CH')
  const location = definitionAt('file:///book/main.crv', source, at(source, '</#x>'), includes)
  assert.equal(location?.uri, pathToFileURL('/book/child.crv').toString())
  assert.equal(location?.range.start.line, 3)
})

test('a file included twice keeps both occurrences when a snippet is in use', () => {
  const includes = includesOf({ '/book/child.crv': '# Child\n' })
  const source = '{$s}: s\n\n{{ child.crv }}\n\n{{ child.crv }}\n\nUse {{ $s }}.\n\nSee </#Child-2>.\n'
  assert.match(render(source, { includes: v2IncludeConfig(includes)! }), /<a href="#Child-2">Child<\/a>/)
  const location = definitionAt('file:///book/main.crv', source, at(source, '</#Child-2>'), includes)
  assert.equal(location?.uri, pathToFileURL('/book/child.crv').toString())
  assert.equal(location?.range.start.line, 0)
})

test('a heading id takes the snippet text a render expands into it', () => {
  const includes = includesOf({ '/book/child.crv': '# Child {{ $s }}\n' })
  const source = '{$s}: Title\n\n{{ child.crv }}\n\n# Child\n\nSee </#Child>.\n'
  assert.match(render(source, { includes: v2IncludeConfig(includes)! }), /<section id="Child-Title">/)
  const location = definitionAt('file:///book/main.crv', source, at(source, '</#Child>'), includes)
  assert.equal(location?.uri, 'file:///book/main.crv')
  assert.equal(location?.range.start.line, 4)
})

test('a shadowed snippet definition keeps no footnote in scope', () => {
  const source = '{$s}: plain\n\n{$s}: Via[^u].\n\n{#x}\n| t |\n^ Table #: T\n\nUse {{ $s }}.\n\n[^u]: {#x}\n    # U\n\nSee </#x>.\n'
  assert.equal(engineText(source), 'Table 1')
  assert.equal(definitionAt('file:///d.crv', source, at(source, '</#x>'))?.range.start.line, 5)
})

test('a numbered listing that owns only the crossref answers references from its opener', () => {
  const source = '{#x}\n| t |\n\n{#x}\n```js\nx\n```\n^ Listing #: L\n\nSee </#x>.\n'
  assert.equal(engineText(source), 'Listing 1')
  const row = refLine(source)
  const context = { includeDeclaration: true }
  assert.deepEqual(lines(referencesAt('file:///d.crv', source, { line: 4, character: 1 }, context)), [[4, 0], [row, 4]])
})

test('a snippet defined in a file included inside a container resolves in that file', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: Via[^a].\n\n[^a]: {#x}\n    # CH\n' })
  const source = '> {{ child.crv }}\n\nUse {{ $s }}.\n\nSee </#x>.\n'
  assert.equal(engineText(source, { includes: v2IncludeConfig(includes)! }), 'CH')
  const location = definitionAt('file:///book/main.crv', source, at(source, '</#x>'), includes)
  assert.equal(location?.uri, pathToFileURL('/book/child.crv').toString())
  assert.equal(location?.range.start.line, 3)
})

test('a references request on a crossref inside a heading answers for the crossref', () => {
  const source = '# Other\n\n# See </#Other>\n\nAnd </#Other>.\n'
  const index = new WorkspaceIndex()
  index.update('file:///d.crv', source, 1)
  const context = { includeDeclaration: true }
  const found = lines(referencesRequest(index, 'file:///d.crv', source, { line: 2, character: 10 }, context))
  assert.deepEqual(found, [[0, 0], [2, 6], [4, 4]])
})

test('a references request on a host that no usage reaches stays empty', () => {
  const source = '{#x}\n| a |\n\n{#x}\n| b |\n^ Table #: B\n\nSee </#x>.\n'
  assert.equal(engineText(source), 'Table 1')
  const index = new WorkspaceIndex()
  index.update('file:///d.crv', source, 1)
  assert.deepEqual(lines(referencesRequest(index, 'file:///d.crv', source, { line: 0, character: 2 }, { includeDeclaration: false })), [])
})

test('a collapsed reference reaches the heading a render links when a snippet moves ids', () => {
  const source = '{$s}: Title!\n\n# {{ $s }}\n\n# Title\n\nSee [Title][].\n'
  assert.match(render(source), /<a href="#Title-2">Title<\/a>/)
  const row = refLine(source)
  assert.equal(definitionAt('file:///d.crv', source, { line: row, character: 6 })?.range.start.line, 4)
})

test('a merged tree without the target answers no definition', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: First\n' })
  const source = '{{ child.crv }}\n\n{$s}: Local\n\n# {{ $s }}\n\nSee </#Local>.\n'
  assert.match(render(source, { includes: v2IncludeConfig(includes)! }), /id="First"/)
  assert.equal(definitionAt('file:///book/main.crv', source, at(source, '</#Local>'), includes), null)
})

test('references on a crossref agree with definition across a resolved include', () => {
  const includes = includesOf({ '/book/child.crv': 'Use[^a].\n' })
  const source = '{{ child.crv }}\n\nThen[^b].\n\n[^a]: {#x}\n    # A\n\n[^b]: {#x}\n    # B\n\nSee </#x>.\n'
  const row = refLine(source)
  const context = { includeDeclaration: true }
  assert.deepEqual(lines(referencesAt('file:///book/main.crv', source, at(source, '</#x>'), context, includes)), [[5, 0], [row, 4]])
  const index = new WorkspaceIndex()
  index.update('file:///book/main.crv', source, 1)
  assert.deepEqual(lines(referencesRequest(index, 'file:///book/main.crv', source, { line: row, character: 7 }, context, includes)), [[5, 0], [row, 4]])
})

test('a collapsed reference to a heading whose text a snippet supplies is one of its references', () => {
  const source = '{$s}: Title\n\n# {{ $s }}\n\nSee [Title][] and </#Title>.\n'
  assert.match(render(source), /<a href="#Title">Title<\/a> and <a href="#Title">Title<\/a>/)
  const row = refLine(source)
  const found = lines(referencesAt('file:///d.crv', source, { line: row, character: source.split('\n')[row]!.indexOf('</#') + 3 }, { includeDeclaration: true }))
  assert.deepEqual(found, [[2, 0], [row, 4], [row, 18]])
})

test('a collapsed reference a snippet leaves unresolved reaches no heading', () => {
  const source = '{$s}: Title\n\n# Foo {{ $s }}\n\n# Foo!\n\nSee [Foo][].\n'
  assert.match(render(source), /See \[Foo\]\[\]\./)
  const position = { line: refLine(source), character: 6 }
  assert.equal(definitionAt('file:///d.crv', source, position), null)
  assert.equal(definitionAt('file:///book/main.crv', source, position, includesOf({})), null)
})
