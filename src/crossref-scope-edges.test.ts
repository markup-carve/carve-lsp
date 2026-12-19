import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { render } from './engine.js'
import { definitionAt } from './definition.js'
import { hoverAt } from './hover.js'
import { referencesAt } from './references.js'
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
