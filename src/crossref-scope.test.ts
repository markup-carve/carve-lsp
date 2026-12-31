import assert from 'node:assert/strict'
import test from 'node:test'
import { render } from './engine.js'
import { completionAt } from './completion.js'
import { definitionAt } from './definition.js'
import { hoverAt } from './hover.js'
import { referencesAt } from './references.js'
import { scanDocument } from './workspace-index.js'

/*
 * Which host a `</#id>` names follows the engine's anchor order (carve-js
 * `numberedXrefAnchors`, `panelAnchors`): headings, numbered captions and every
 * captioned panel of a numbered group in document order, a footnote body at its
 * definition, unreferenced footnotes never (C2-A-039). Each case is pinned
 * against `render`.
 */

const refLine = (source: string): number => source.split('\n').findIndex((line) => line.startsWith('See '))
const at = (source: string, id: string) => ({ line: refLine(source), character: source.split('\n')[refLine(source)]!.indexOf(`</#${id}>`) + 3 })
const hoverText = (source: string, id: string): string => {
  const hover = hoverAt(source, at(source, id))
  return typeof hover?.contents === 'object' && 'value' in hover.contents ? hover.contents.value : ''
}
const definitionLine = (source: string, id: string): number | undefined =>
  definitionAt('file:///d.crv', source, at(source, id))?.range.start.line
const engineText = (source: string, id: string): string | null =>
  new RegExp(`<a href="#${id}">([^<]*)</a>`).exec(render(source))?.[1] ?? null
const completions = (source: string): Record<string, string | undefined> => {
  const open = source.replace(/<\/#[^>]*>\./u, '</#')
  const items = completionAt(open, { line: refLine(open), character: 7 })
  return Object.fromEntries(items.map((item) => [item.label, item.detail]))
}

test('a captioned quote panel of a numbered group is a crossref target', () => {
  const source = '{#g}\n::: figure\n{#q}\n> hi\n^ (a) Quote\n:::\n^ Figure #: G\n\nSee </#q>.\n'
  assert.equal(engineText(source, 'q'), 'Figure 1a')
  assert.match(hoverText(source, 'q'), /Resolves to \*\*Figure 1a\*\* \(panel\)/)
  assert.equal(definitionLine(source, 'q'), 3)
  const offered = completions(source)
  assert.equal(offered.g, 'Figure 1 (composite figure)')
  assert.equal(offered.q, 'Figure 1a (panel)')
})

test('every captioned panel kind takes its letter and its anchor', () => {
  const source = '{#g}\n::: figure\n{#a}\n> quote\n^ (a) A\n\n{#b}\n| t |\n^ (b) B\n\n{#c}\n```js\nx\n```\n^ (c) C\n:::\n^ Figure #: G\n\nSee </#a> </#b> </#c>.\n'
  for (const [id, text] of [['a', 'Figure 1a'], ['b', 'Figure 1b'], ['c', 'Figure 1c']] as const) {
    assert.equal(engineText(source, id), text)
    assert.match(hoverText(source, id), new RegExp(`Resolves to \\*\\*${text}\\*\\*`))
  }
})

test('a heading written before a captioned host of the same id wins hover and definition', () => {
  const source = '{#x}\n# Title\n\n{#x}\n![a](a.png)\n^ Figure #: A\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'Title')
  assert.doesNotMatch(hoverText(source, 'x'), /Figure 1/)
  assert.match(hoverText(source, 'x'), /Cross-reference/)
  assert.equal(definitionLine(source, 'x'), 1)
  assert.equal(completions(source).x, 'Heading id')
})

test('a captioned host written before a heading of the same id wins hover, definition, completion and references', () => {
  const source = '{#x}\n![a](a.png)\n^ Figure #: A\n\n{#x}\n# Title\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'Figure 1')
  assert.match(hoverText(source, 'x'), /Resolves to \*\*Figure 1\*\* \(figure\)/)
  assert.equal(definitionLine(source, 'x'), 1)
  assert.equal(completions(source).x, 'Figure 1 (figure)')
  const usages = (line: number) => referencesAt('file:///d.crv', source, { line, character: 2 }, { includeDeclaration: false })?.map((location) => location.range.start.line) ?? []
  assert.deepEqual(usages(0), [refLine(source)])
  assert.deepEqual(usages(5), [])
})

test('a table in a footnote takes the crossref and a later heading the fragment link', () => {
  const at = (source: string, line: number, character: number) =>
    referencesAt('file:///d.crv', source, { line, character }, { includeDeclaration: false })?.map(({ range }) => [range.start.line, range.start.character])
  const source = 'Text[^n].\n\n[^n]: {#x}\n    | t |\n    ^ Table #: T\n\n{#x}\n# H\n\nSee </#x> [l](#x).\n'
  assert.equal(engineText(source, 'x'), 'Table 1')
  assert.deepEqual(at(source, 2, 8), [[9, 4]])
  assert.deepEqual(at(source, 7, 2), [[9, 10]])
  const listing = source.replace('| t |\n    ^ Table #: T', '```\n    t\n    ```\n    ^ Listing #: T')
  assert.equal(engineText(listing, 'x'), 'Listing 1')
  assert.deepEqual(at(listing, 3, 5), [[11, 4]])
})

test('a listing written before a panel of the same group wins the id', () => {
  const source = '{#g}\n::: figure\n- {#x}\n  ```\n  l\n  ```\n  ^ Listing #: L\n\n{#x}\n| t |\n:::\n^ Figure #: G\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'Listing 1')
  assert.match(hoverText(source, 'x'), /Resolves to \*\*Listing 1\*\*/)
})

test('a heading in an unreferenced footnote is no anchor', () => {
  const source = 'Text.\n\n[^n]: {#x}\n    # Hidden\n\n{#x}\n![a](a.png)\n^ Figure #: A\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'Figure 1')
  assert.match(hoverText(source, 'x'), /Resolves to \*\*Figure 1\*\*/)
  assert.equal(definitionLine(source, 'x'), 6)
  assert.equal(completions(source).x, 'Figure 1 (figure)')
  assert.deepEqual(
    referencesAt('file:///d.crv', source, at(source, 'x'), { includeDeclaration: true })?.map((location) => location.range.start.line),
    [6, refLine(source)],
  )
})

test('a referenced footnote heading wins over a later main-body caption', () => {
  const source = 'Text[^n].\n\n[^n]: {#x}\n    # Noted\n\n{#x}\n![a](a.png)\n^ Figure #: A\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'Noted')
  assert.equal(definitionLine(source, 'x'), 3)
})

test('a footnote defined above a main-body host of the same id wins the crossref, not the fragment link', () => {
  const source = 'Text[^n].\n\n[^n]: {#x}\n    ![b](b.png)\n    ^ Figure #: B\n\n{#x}\n![a](a.png)\n^ Figure #: A\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'Figure 2')
  assert.match(hoverText(source, 'x'), /Resolves to \*\*Figure 2\*\* \(figure\)/)
  assert.equal(definitionLine(source, 'x'), 3)
  // A browser follows the rendered page, where the notes come last.
  const fragment = `${source}\nOr [l](#x).\n`
  const line = fragment.split('\n').findIndex((text) => text.startsWith('Or '))
  assert.equal(definitionAt('file:///d.crv', fragment, { line, character: 8 })?.range.start.line, 7)
})

test('footnotes resolve in definition order, not first-reference order', () => {
  const source = 'Text[^b] and[^a].\n\n[^a]: {#x}\n    ![a](a.png)\n    ^ Figure #: A\n\n[^b]: {#x}\n    | b |\n    ^ Table #: B\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'Figure 1')
  assert.match(hoverText(source, 'x'), /Resolves to \*\*Figure 1\*\*/)
  assert.equal(definitionLine(source, 'x'), 3)
})

test('a numbered footnote host wins over an earlier unnumbered main-body host', () => {
  const source = 'Text[^n].\n\n[^n]: {#x}\n    ![b](b.png)\n    ^ Figure #: B\n\n{#x}\n| t |\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'Figure 1')
  assert.match(hoverText(source, 'x'), /Resolves to \*\*Figure 1\*\*/)
  assert.equal(definitionLine(source, 'x'), 3)
})

test('footnotes a snippet references resolve where they are defined, used or not', () => {
  const unused = '{$name}: Text[^b].\n\nUse[^a] and[^b].\n\n[^a]: {#x}\n    # A\n\n[^b]: {#x}\n    # B\n\nSee </#x>.\n'
  assert.equal(engineText(unused, 'x'), 'A')
  assert.equal(definitionLine(unused, 'x'), 5)
  const used = '{$name}: Text[^b].\n\nUse {{ $name }}[^a].\n\n[^a]: {#x}\n    # A\n\n[^b]: {#x}\n    # B\n\nSee </#x>.\n'
  assert.equal(engineText(used, 'x'), 'A')
  assert.equal(definitionLine(used, 'x'), 5)
})

test('an unreferenced footnote declares no id to the workspace index', () => {
  const source = 'Text.\n\n[^n]: {#x}\n    # Hidden\n\nSee </#x>.\n'
  assert.deepEqual(scanDocument('file:///d.crv', source).filter((token) => token.key === 'x' && token.declaration), [])
  assert.equal(definitionLine(source, 'x'), undefined)
})

test('with an include present, a root footnote it may reference stays an anchor', () => {
  const source = 'Text.\n\n{{ child.crv }}\n\n[^n]: {#x}\n    # Parent\n\nSee </#x>.\n'
  assert.equal(definitionLine(source, 'x'), 5)
})

test('a fragment link keeps the first host while a crossref takes the first numbered one', () => {
  const source = '{#x}\n| a |\n\n{#x}\n| b |\n^ Table #: B\n\nSee </#x> and [l](#x).\n'
  assert.equal(engineText(source, 'x'), 'Table 1')
  assert.equal(definitionLine(source, 'x'), 4)
  const lines = source.split('\n')
  const fragment = { line: refLine(source), character: lines[refLine(source)]!.indexOf('(#x)') + 2 }
  assert.equal(definitionAt('file:///d.crv', source, fragment)?.range.start.line, 1)
})

test('a chain of snippet uses expands each snippet once', () => {
  let source = '{$s0}: end[^n].\n\n'
  for (let level = 1; level <= 40; level++) source += `{$s${level}}: {{ $s${level - 1} }} {{ $s${level - 1} }}\n\n`
  source += 'Use {{ $s40 }}.\n\n[^n]: {#x}\n    # Deep\n\nSee </#x>.\n'
  const started = process.cpuUsage()
  assert.equal(definitionLine(source, 'x'), refLine(source) - 2)
  const { user, system } = process.cpuUsage(started)
  assert.ok((user + system) / 1000 < 1000, `Snippet chain used ${user + system} µs of CPU time`)
})

test('snippet expansion stops at the engine depth limit and never overflows the stack', () => {
  let source = '{$s0}: end[^b].\n\n'
  for (let level = 1; level <= 2000; level++) source += `{$s${level}}: {{ $s${level - 1} }}\n\n`
  source += 'Use {{ $s2000 }} then[^a].\n\n[^b]: {#x}\n    # B\n\n[^a]: {#x}\n    # A\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'A')
  assert.ok(scanDocument('file:///d.crv', source).length > 0)
  assert.equal(definitionLine(source, 'x'), refLine(source) - 2)
})

test('an unrelated snippet does not revive an unreferenced footnote', () => {
  const source = '{$name}: Text.\n\nBody.\n\n[^n]: {#x}\n    # Hidden\n\n{#x}\n![a](a.png)\n^ Figure #: A\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'Figure 1')
  assert.equal(definitionLine(source, 'x'), 8)
})

test('a shallower snippet use reaches what a deep one could not', () => {
  let source = '{$s0}: end[^b].\n\n'
  for (let level = 1; level <= 16; level++) source += `{$s${level}}: {{ $s${level - 1} }}\n\n`
  source += 'Use {{ $s16 }} then {{ $s1 }}.\n\n[^a]: {#x}\n    # A\n\n[^b]: {#x}\n    # B\n\nSee </#x>.\n'
  assert.equal(engineText(source, 'x'), 'B')
  assert.equal(definitionLine(source, 'x'), refLine(source) - 2)
})

test('unused snippets are scanned flat, after the notes an include may reference', () => {
  const withInclude = '{$s}: Via[^b].\n\n{{ child.crv }}\n\n[^a]: {#x}\n    # A\n\n[^b]: {#x}\n    # B\n\nSee </#x>.\n'
  assert.equal(definitionLine(withInclude, 'x'), 5)
  let deep = ''
  for (let level = 0; level < 16; level++) deep += `{$s${level}}: ${'['.repeat(195)}{{ $s${level + 1} }}${']{.x}'.repeat(195)}\n\n`
  deep += '{$s16}: end[^n].\n\n[^n]: {#x}\n    # N\n\nSee </#x>.\n'
  assert.ok(scanDocument('file:///d.crv', deep).length > 0)
})

test('a used snippet chain inside deep inline nesting does not overflow the stack', () => {
  let deep = 'Use {{ $s0 }}.\n\n'
  for (let level = 0; level < 16; level++) deep += `{$s${level}}: ${'['.repeat(195)}{{ $s${level + 1} }}${']{.x}'.repeat(195)}\n\n`
  deep += '{$s16}: end[^n].\n\n[^n]: {#x}\n    # N\n\nSee </#x>.\n'
  assert.ok(scanDocument('file:///d.crv', deep).length > 0)
})
