import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { render } from './engine.js'
import { definitionAt } from './definition.js'
import { definitionRequest } from './definition-request.js'
import { hoverAt } from './hover.js'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import { v2IncludeConfig } from './includes.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

/*
 * With includes merged, every crossref feature answers from the merged document the render uses (#731). Each
 * expectation is checked against carve-js render first.
 */

const ROOT = 'file:///book/main.crv'
const childUri = (name: string): string => pathToFileURL(`/book/${name}`).toString()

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

const rendered = (source: string, includes: ReturnType<typeof includesOf>): string =>
  render(source, { includes: v2IncludeConfig(includes)! })

function on(source: string, needle: string, offset = 2) {
  const lines = source.split('\n')
  const line = lines.findIndex((text) => text.includes(needle))
  return { line, character: lines[line]!.indexOf(needle) + offset }
}

const spots = (locations: Array<{ uri: string, range: { start: { line: number, character: number } } }> | null) =>
  (locations ?? []).map((location) => [location.uri, location.range.start.line, location.range.start.character])

function indexOf(files: Record<string, string>): WorkspaceIndex {
  const index = new WorkspaceIndex()
  for (const [uri, source] of Object.entries(files)) index.update(uri, source, 1)
  return index
}

const overriddenRoot = '{{ child.crv }}\n\n{$s}: Local\n\n# {{ $s }}\n\nSee [Local][] and </#Local>.\n'
const overriddenChild = { '/book/child.crv': '{$s}: First\n' }

test('the overridden snippet: render links neither reference', () => {
  const html = rendered(overriddenRoot, includesOf(overriddenChild))
  assert.match(html, /<section id="First">/)
  assert.match(html, /See \[Local\]\[\] and &lt;\/#Local&gt;\./)
})

test('a collapsed reference the merge leaves unresolved has no definition', () => {
  const includes = includesOf(overriddenChild)
  assert.equal(definitionAt(ROOT, overriddenRoot, on(overriddenRoot, '[Local][]'), includes), null)
})

test('the definition request does not fall back to the workspace index after a merged miss', () => {
  const includes = includesOf(overriddenChild)
  const index = indexOf({ [ROOT]: overriddenRoot })
  assert.equal(definitionRequest(index, ROOT, overriddenRoot, on(overriddenRoot, '</#Local>', 4), includes), null)
  assert.equal(definitionRequest(index, ROOT, overriddenRoot, on(overriddenRoot, '[Local][]'), includes), null)
})

test('the definition request still asks the workspace index when no merge ran', () => {
  const index = indexOf({ [ROOT]: 'See </#Other>.\n', 'file:///book/other.crv': '# Other\n' })
  const location = definitionRequest(index, ROOT, 'See </#Other>.\n', { line: 0, character: 8 }, includesOf({}))
  assert.equal(location?.uri, 'file:///book/other.crv')
})

test('references on a crossref the merge leaves unresolved are empty', () => {
  const includes = includesOf(overriddenChild)
  const index = indexOf({ [ROOT]: overriddenRoot })
  assert.deepEqual(referencesRequest(index, ROOT, overriddenRoot, on(overriddenRoot, '</#Local>', 4), { includeDeclaration: true }, includes), [])
})

test('references from a root heading the merge renamed find the usages of the renamed id', () => {
  const includes = includesOf({ '/book/child.crv': '# A\n' })
  const source = '{{ child.crv }}\n\n# A\n\nSee </#A-2>.\n'
  assert.match(rendered(source, includes), /<section id="A-2">/)
  const index = indexOf({ [ROOT]: source })
  const context = { includeDeclaration: true }
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, { line: 2, character: 2 }, context, includes)), [[ROOT, 2, 0], [ROOT, 4, 4]])
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, on(source, '</#A-2>', 4), context, includes)), [[ROOT, 2, 0], [ROOT, 4, 4]])
})

test('references across files follow the merged target, not the spelling', () => {
  const child = { '/book/child.crv': '# {{ $s }}\n' }
  const includes = includesOf(child)
  const source = '{$s}: Title\n\n# Title\n\n{{ child.crv }}\n\nSee </#Title> and </#Title-2>.\n'
  const html = rendered(source, includes)
  assert.match(html, /<section id="Title">/)
  assert.match(html, /<section id="Title-2">/)
  const index = indexOf({ [ROOT]: source, [childUri('child.crv')]: child['/book/child.crv'] })
  const context = { includeDeclaration: true }
  const row = source.split('\n').findIndex((line) => line.startsWith('See '))
  const first = source.split('\n')[row]!.indexOf('</#Title>')
  const second = source.split('\n')[row]!.indexOf('</#Title-2>')
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, { line: row, character: first + 4 }, context, includes)), [[ROOT, 2, 0], [ROOT, row, first]])
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, { line: row, character: second + 4 }, context, includes)), [[childUri('child.crv'), 0, 0], [ROOT, row, second]])
})

test('hover numbers a crossref the way the merged render does', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: plain\n' })
  const source = '{{ child.crv }}\n\n{$s}: Via[^a].\n\nUse {{ $s }} and[^b].\n\n[^a]: {#x}\n    | a |\n    ^ Table #: A\n\n[^b]: {#x}\n    ![b](b.png)\n    ^ Figure #: B\n\nSee </#x>.\n'
  assert.match(rendered(source, includes), /See <a href="#x">Figure 1<\/a>/)
  const figureLine = source.split('\n').indexOf('    ![b](b.png)')
  assert.equal(definitionAt(ROOT, source, on(source, '</#x>', 4), includes)?.range.start.line, figureLine)
  const hover = hoverAt(source, on(source, '</#x>', 4), includes)
  const text = typeof hover?.contents === 'object' && 'value' in hover.contents ? hover.contents.value : ''
  assert.match(text, /Resolves to \*\*Figure 1\*\* \(figure\)\./)
})

test('references on a root host an included host shadows do not fall back to the index', () => {
  const includes = includesOf({ '/book/child.crv': '{#x}\n| c |\n^ Table #: C\n' })
  const source = '{{ child.crv }}\n\n{#x}\n| r |\n^ Table #: R\n\nSee </#x>.\n'
  assert.match(rendered(source, includes), /See <a href="#x">Table 1<\/a>/)
  const index = indexOf({ [ROOT]: source })
  assert.deepEqual(referencesRequest(index, ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes), [])
})

test('a collapsed reference only the merge resolves takes the crossref group', () => {
  const child = { '/book/child.crv': '# First\n' }
  const includes = includesOf(child)
  const source = '{{ child.crv }}\n\nSee [First][] and </#First>.\n'
  assert.match(rendered(source, includes), /See <a href="#First">First<\/a> and <a href="#First">First<\/a>\./)
  const index = indexOf({ [ROOT]: source, [childUri('child.crv')]: child['/book/child.crv'] })
  const expected = [[childUri('child.crv'), 0, 0], [ROOT, 2, 4], [ROOT, 2, 18]]
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, on(source, '[First][]'), { includeDeclaration: true }, includes)), expected)
  assert.equal(definitionRequest(index, ROOT, source, on(source, '[First][]'), includes)?.uri, childUri('child.crv'))
})

test('a collapsed reference with a formatted label reaches the heading the render links', () => {
  const includes = includesOf({ '/book/child.crv': '# First\n' })
  const source = '{{ child.crv }}\n\nSee [*First*][].\n'
  assert.match(rendered(source, includes), /See <a href="#First"><strong>First<\/strong><\/a>\./)
  const location = definitionAt(ROOT, source, on(source, '[*First*][]'), includes)
  assert.equal(location?.uri, childUri('child.crv'))
  assert.equal(location?.range.start.line, 0)
})

test('a fragment link to a paragraph id resolves in the merged document', () => {
  const includes = includesOf({ '/book/child.crv': 'Child.\n' })
  const source = '{{ child.crv }}\n\n{#p}\nParagraph.\n\nSee [Go](#p).\n'
  assert.match(rendered(source, includes), /<p id="p">Paragraph\.<\/p>/)
  const index = indexOf({ [ROOT]: source })
  assert.equal(definitionRequest(index, ROOT, source, on(source, '[Go](#p)', 6), includes)?.range.start.line, 3)
  const usage = on(source, '[Go](#p)', 0)
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes)), [[ROOT, usage.line, usage.character]])
})

test('references on a heading id written on its attribute line', () => {
  const child = { '/book/child.crv': 'Also </#target>.\n' }
  const includes = includesOf(child)
  const source = '{{ child.crv }}\n\n{#target}\n# Heading\n\nSee </#target>.\n'
  assert.match(rendered(source, includes), /Also <a href="#target">Heading<\/a>/)
  const index = indexOf({ [ROOT]: source, [childUri('child.crv')]: child['/book/child.crv'] })
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, { line: 2, character: 3 }, { includeDeclaration: true }, includes)),
    [[ROOT, 3, 0], [ROOT, 5, 4], [childUri('child.crv'), 0, 5]])
})

test('a collapsed reference the merge leaves literal has no references', () => {
  const includes = includesOf(overriddenChild)
  const index = indexOf({ [ROOT]: overriddenRoot })
  assert.deepEqual(referencesRequest(index, ROOT, overriddenRoot, on(overriddenRoot, '[Local][]'), { includeDeclaration: true }, includes), [])
})

test('an included link bound to a link reference definition stays in that label group', () => {
  const includes = includesOf({ '/book/child.crv': 'Also [see][foo].\n' })
  const source = '{{ child.crv }}\n\n# A\n\n[foo]: #A\n\nSee </#A> and [see][foo].\n'
  const index = indexOf({ [ROOT]: source })
  const xref = on(source, '</#A>', 0)
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, { line: 2, character: 2 }, { includeDeclaration: true }, includes)), [[ROOT, 2, 0], [ROOT, xref.line, xref.character]])
})

test('a link definition in an included file does not bind the root collapsed reference', () => {
  const includes = includesOf({ '/book/child.crv': '[A]: https://example.com\n' })
  const source = '{{ child.crv }}\n\n# A\n\nSee [A][].\n'
  assert.match(rendered(source, includes), /See <a href="#A">A<\/a>\./)
  assert.equal(definitionAt(ROOT, source, on(source, '[A][]'), includes)?.range.start.line, 2)
  const usage = on(source, '[A][]', 0)
  assert.deepEqual(spots(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: true }, includes)),
    [[ROOT, 2, 0], [ROOT, usage.line, usage.character]])
})

test('attributes on an include directive anchor nothing', () => {
  const includes = includesOf({ '/book/child.crv': 'Child.\n' })
  const source = '{#p}\n{{ child.crv }}\n\nSee [Go](#p).\n'
  assert.doesNotMatch(rendered(source, includes), /id="p"/)
  const index = indexOf({ [ROOT]: source })
  assert.equal(definitionRequest(index, ROOT, source, on(source, '[Go](#p)', 6), includes), null)
})

test('an included crossref the render leaves literal is no usage', () => {
  const includes = includesOf({ '/book/child.crv': 'Also </#tab>.\n' })
  const source = '{{ child.crv }}\n\n{#tab}\n| t |\n\nSee [Go](#tab).\n'
  assert.match(rendered(source, includes), /Also &lt;\/#tab&gt;\./)
  const usage = on(source, '[Go](#tab)', 0)
  assert.deepEqual(spots(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes)),
    [[ROOT, usage.line, usage.character]])
})

test('a crossref authored in an included snippet is a usage where it expands', () => {
  const includes = includesOf({ '/book/child.crv': '{$msg}: See </#A>.\n' })
  const source = '{{ child.crv }}\n\n# A\n\nUse {{ $msg }}.\n'
  assert.match(rendered(source, includes), /Use See <a href="#A">A<\/a>\./)
  assert.deepEqual(spots(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes)),
    [[childUri('child.crv'), 0, 12]])
})

test('attributes on a link reference definition anchor nothing', () => {
  const includes = includesOf({ '/book/child.crv': '{#p}\n[foo]: https://example.com\n' })
  const source = '{{ child.crv }}\n\nSee [Go](#p).\n'
  assert.doesNotMatch(rendered(source, includes), /id="p"/)
  assert.equal(definitionRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '[Go](#p)', 6), includes), null)
})

test('a crossref to an unnumbered host is literal text and resolves nowhere', () => {
  const includes = includesOf({ '/book/child.crv': '{#tab}\n| t |\n' })
  const source = '{{ child.crv }}\n\nSee </#tab> and [Go](#tab).\n'
  assert.match(rendered(source, includes), /See &lt;\/#tab&gt; and <a href="#tab">Go<\/a>\./)
  const index = indexOf({ [ROOT]: source })
  assert.equal(definitionRequest(index, ROOT, source, on(source, '</#tab>', 4), includes), null)
  assert.deepEqual(referencesRequest(index, ROOT, source, on(source, '</#tab>', 4), { includeDeclaration: true }, includes), [])
  assert.equal(definitionRequest(index, ROOT, source, on(source, '[Go](#tab)', 6), includes)?.uri, childUri('child.crv'))
  const plain = '{#tab}\n| t |\n\nSee </#tab> and [Go](#tab).\n'
  assert.equal(definitionAt('file:///d.crv', plain, on(plain, '</#tab>', 4)), null)
})

test('a numbered block quote is a crossref target', () => {
  const includes = includesOf({ '/book/child.crv': 'Child.\n' })
  const source = '{{ child.crv }}\n\n{#X}\n> Block quote\n^ Quote #: Foo\n\nSee </#X>.\n'
  assert.match(rendered(source, includes), /See <a href="#X">Quote 1<\/a>\./)
  const index = indexOf({ [ROOT]: source })
  assert.equal(definitionRequest(index, ROOT, source, on(source, '</#X>', 4), includes)?.range.start.line, 3)
  const usage = on(source, '</#X>', 0)
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, on(source, '</#X>', 4), { includeDeclaration: false }, includes)), [[ROOT, usage.line, usage.character]])
  const hover = hoverAt(source, on(source, '</#X>', 4), includes)
  const text = typeof hover?.contents === 'object' && 'value' in hover.contents ? hover.contents.value : ''
  assert.match(text, /Resolves to \*\*Quote 1\*\* \(quote\)\./)
})

test('a link in an included snippet counts by the heading the expansion reaches', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: Title\n\n{$msg}: See [Title][].\n' })
  const source = '{{ child.crv }}\n\n# {{ $s }}\n\nUse {{ $msg }}.\n'
  assert.match(rendered(source, includes), /Use See <a href="#Title">Title<\/a>\./)
  assert.deepEqual(spots(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes)),
    [[childUri('child.crv'), 2, 12]])
})

test('a shadowed included snippet holds no usage', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: See </#A>.\n' })
  const source = '{$s}: plain\n\n{{ child.crv }}\n\n# A\n\nUse {{ $s }}.\n'
  assert.doesNotMatch(rendered(source, includes), /href="#A"/)
  assert.deepEqual(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 4, character: 2 }, { includeDeclaration: false }, includes), [])
})

test('a reference inside a heading answers for its own target, not the heading', () => {
  const includes = includesOf({ '/book/child.crv': 'Child.\n' })
  const source = '{{ child.crv }}\n\n# A\n\n# See [A][]\n\nSee </#A>.\n'
  const index = indexOf({ [ROOT]: source })
  const inner = on(source, '[A][]', 0)
  const xref = on(source, 'See </#A>', 4)
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, { line: inner.line, character: inner.character + 1 }, { includeDeclaration: true }, includes)),
    [[ROOT, 2, 0], [ROOT, inner.line, inner.character], [ROOT, xref.line, xref.character]])
})

test('a shadowed root snippet holds no usage', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: plain\n\n# A\n' })
  const source = '{{ child.crv }}\n\n{$s}: See [A][].\n\nUse {{ $s }}.\n'
  assert.doesNotMatch(rendered(source, includes), /Use See/)
  assert.deepEqual(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '[A][]', 1), { includeDeclaration: false }, includes), [])
})

test('block fragment targets follow anchor order', () => {
  const includes = includesOf({ '/book/child.crv': '[^a]: {#x}\n    Note.\n\n{#x}\nMain[^a].\n' })
  const source = '{{ child.crv }}\n\nSee [go](#x).\n'
  const location = definitionAt(ROOT, source, on(source, '[go](#x)', 6), includes)
  assert.equal(location?.uri, childUri('child.crv'))
  assert.equal(location?.range.start.line, 4)
})

test('a numbered display-math paragraph is a crossref target', () => {
  const includes = includesOf({ '/book/child.crv': 'Child.\n' })
  const source = '{{ child.crv }}\n\n{#eq}\n$$`x=1`\n^ Equation #: t\n\nSee </#eq>.\n'
  assert.match(rendered(source, includes), /See <a href="#eq">Equation 1<\/a>\./)
  const index = indexOf({ [ROOT]: source })
  assert.equal(definitionRequest(index, ROOT, source, on(source, '</#eq>', 4), includes)?.range.start.line, 3)
  const hover = hoverAt(source, on(source, '</#eq>', 4), includes)
  const text = typeof hover?.contents === 'object' && 'value' in hover.contents ? hover.contents.value : ''
  assert.match(text, /Resolves to \*\*Equation 1\*\* \(equation\)\./)
})

test('a reference in a shadowed root snippet reaches nothing', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: plain\n\n# A\n' })
  const source = '{{ child.crv }}\n\n{$s}: See [A][].\n\nUse {{ $s }} and </#A>.\n'
  const index = indexOf({ [ROOT]: source })
  assert.deepEqual(referencesRequest(index, ROOT, source, on(source, '[A][]', 1), { includeDeclaration: true }, includes), [])
  assert.equal(definitionRequest(index, ROOT, source, on(source, '[A][]', 1), includes), null)
})

test('a reference in the caption of a code include follows the render', () => {
  const files = { '/book/child.js': 'x = 1\n' }
  const includes = includesOf(files)
  const source = '# A\n\n{{ child.js @code:js }}\n^ Listing #: See [A][].\n'
  assert.match(rendered(source, includes), /Listing 1: See <a href="#A">A<\/a>\./)
  const usage = on(source, '[A][]', 0)
  assert.deepEqual(spots(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 0, character: 2 }, { includeDeclaration: true }, includes)),
    [[ROOT, 0, 0], [ROOT, usage.line, usage.character]])
  assert.equal(definitionAt(ROOT, source, on(source, '[A][]', 1), includes)?.range.start.line, 0)
})

test('an id inside an included snippet body anchors nothing', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: [here]{#p}\n' })
  const source = '{{ child.crv }}\n\nUse {{ $s }}. See [go](#p).\n'
  assert.doesNotMatch(rendered(source, includes), /id="p"/)
  assert.equal(definitionRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '[go](#p)', 6), includes), null)
})

test('an id on a code include declares the listing it becomes', () => {
  const files = { '/book/child.js': 'x = 1\n' }
  const includes = includesOf(files)
  const source = '{#p}\n{{ child.js @code:js }}\n^ Listing #: L\n\nSee </#p>.\n'
  assert.match(rendered(source, includes), /<figure id="p">/)
  const index = indexOf({ [ROOT]: source })
  const usage = on(source, '</#p>', 0)
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, { line: 0, character: 2 }, { includeDeclaration: false }, includes)), [[ROOT, usage.line, usage.character]])
  assert.ok(index.diagnostics(ROOT).every((diagnostic) => diagnostic.code !== 'workspace-unresolved-heading'))
})

test('a reference in a code include caption beats the directive', () => {
  const includes = includesOf({ '/book/child.js': 'x = 1\n' })
  const source = '# A\n\n{{ child.js @code:js }}\n^ Listing #: See [A][].\n'
  const location = definitionAt(ROOT, source, on(source, '[A][]', 1), includes)
  assert.equal(location?.uri, ROOT)
  assert.equal(location?.range.start.line, 0)
})

test('a reference in a code include caption reaches the heading a snippet names', () => {
  const includes = includesOf({ '/book/child.js': 'x = 1\n' })
  const source = '{$s}: Title\n\n# {{ $s }}\n\n{{ child.js @code:js }}\n^ Listing #: See [Title][].\n'
  assert.match(rendered(source, includes), /See <a href="#Title">Title<\/a>\./)
  const usage = on(source, '[Title][]', 0)
  assert.deepEqual(spots(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes)),
    [[ROOT, usage.line, usage.character]])
})

test('hover on a crossref in a shadowed snippet resolves nothing', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: plain\n\n{#x}\n| t |\n^ Table #: T\n' })
  const source = '{{ child.crv }}\n\n{$s}: See </#x>.\n\nUse {{ $s }}.\n'
  const hover = hoverAt(source, on(source, '</#x>', 4), includes)
  const text = typeof hover?.contents === 'object' && 'value' in hover.contents ? hover.contents.value : ''
  assert.doesNotMatch(text, /Resolves to/)
})

test('references on a reference inside a heading group other files by its own id', () => {
  const source = '# A\n\n# See [A][]\n'
  const other = 'file:///book/other.crv'
  const index = indexOf({ [ROOT]: source, [other]: 'Go to </#A> and </#See-A>.\n' })
  const inner = on(source, '[A][]', 0)
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, { line: inner.line, character: inner.character + 1 }, { includeDeclaration: false })),
    [[ROOT, inner.line, inner.character], [other, 0, 9]])
})

test('a code include that failed anchors nothing', () => {
  const includes = includesOf({ '/book/child.crv': '{#p}\n{{ missing.js @code:js }}\n' })
  const source = '{{ child.crv }}\n\n{#p}\nParagraph.\n\nSee [go](#p).\n'
  assert.match(rendered(source, includes), /<p id="p">Paragraph\.<\/p>/)
  const location = definitionAt(ROOT, source, on(source, '[go](#p)', 6), includes)
  assert.equal(location?.uri, ROOT)
  assert.equal(location?.range.start.line, 3)
})

test('a code include caption pairs its references past an expanded snippet', () => {
  const includes = includesOf({ '/book/child.js': 'x = 1\n' })
  const source = '{$s}: Hello *world*\n\n# A\n\n{{ child.js @code:js }}\n^ Listing #: {{ $s }} See [A][].\n'
  assert.match(rendered(source, includes), /See <a href="#A">A<\/a>\./)
  const location = definitionAt(ROOT, source, on(source, '[A][]', 1), includes)
  assert.equal(location?.uri, ROOT)
  assert.equal(location?.range.start.line, 2)
})

test('a crossref in an included snippet nobody expands is no usage', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: See </#A>.\n' })
  const source = '{{ child.crv }}\n\n# A\n'
  assert.doesNotMatch(rendered(source, includes), /href="#A"/)
  assert.deepEqual(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes), [])
})

test('a code include caption pairs its references past an undefined snippet', () => {
  const includes = includesOf({ '/book/child.js': 'x = 1\n' })
  const source = '{$s}: Title\n\n# {{ $s }}\n\n{{ child.js @code:js }}\n^ Listing #: {{ $missing }} See [Title][].\n'
  assert.match(rendered(source, includes), /See <a href="#Title">Title<\/a>\./)
  const location = definitionAt(ROOT, source, on(source, '[Title][]', 1), includes)
  assert.equal(location?.uri, ROOT)
  assert.equal(location?.range.start.line, 2)
})

test('references on a code include directive line answer for its listing', () => {
  const includes = includesOf({ '/book/child.js': 'x = 1\n' })
  const source = '{#p}\n{{ child.js @code:js }}\n^ Listing #: L\n\nSee </#p>.\n'
  const location = definitionAt(ROOT, source, on(source, '</#p>', 4), includes)
  assert.equal(location?.range.start.line, 1)
  const usage = on(source, '</#p>', 0)
  assert.deepEqual(spots(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 1, character: 4 }, { includeDeclaration: false }, includes)),
    [[ROOT, usage.line, usage.character]])
})

test('an included usage range skips a byte order mark', () => {
  const includes = includesOf({ '/book/child.crv': '\uFEFFSee </#A>.\n' })
  const source = '{{ child.crv }}\n\n# A\n'
  const locations = referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes)
  assert.deepEqual(locations?.map((location) => [location.range.start.character, location.range.end.character]), [[4, 9]])
})

test('a footnote reached only through an unexpanded snippet holds no usage', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: See[^b].\n\n[^b]: See </#A>.\n' })
  const source = '{{ child.crv }}\n\n# A\n'
  assert.doesNotMatch(rendered(source, includes), /href="#A"/)
  assert.deepEqual(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes), [])
})

test('a snippet expanded only in an unreferenced footnote holds no usage', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: See </#A>.\n' })
  const source = '{{ child.crv }}\n\n# A\n\n[^b]: Use {{ $s }}.\n'
  assert.doesNotMatch(rendered(source, includes), /href="#A"/)
  assert.deepEqual(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes), [])
})

test('a collapsed reference with attributes reaches its heading', () => {
  const includes = includesOf({ '/book/child.crv': '# A\n' })
  const source = '{{ child.crv }}\n\nSee [A][]{.highlight}.\n'
  assert.match(rendered(source, includes), /<a href="#A" class="highlight">A<\/a>/)
  const location = definitionAt(ROOT, source, on(source, '[A][]', 1), includes)
  assert.equal(location?.uri, childUri('child.crv'))
})

test('an unreferenced root footnote stays out when an include fails', () => {
  const includes = includesOf({ '/book/child.crv': '# A\n\n{{ missing.crv }}\n' })
  const source = '{{ child.crv }}\n\n[^n]: See [A][].\n'
  assert.doesNotMatch(rendered(source, includes), /href="#A"/)
  assert.deepEqual(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '[A][]', 1), { includeDeclaration: true }, includes), [])
})

test('a full reference keeps its authored label range for rename', async () => {
  const { prepareRename } = await import('./rename.js')
  const source = '[Foo Bar]: https://example.com\n\nSee [one][Foo  Bar].\n'
  const line = source.split('\n')[2]!
  const at = line.indexOf('Foo  Bar')
  const range = prepareRename(source, { line: 2, character: at + 1 })?.range
  assert.deepEqual(range && [range.start.character, range.end.character], [at, at + 'Foo  Bar'.length])
})

test('a footnote reference inside a literal collapsed reference still navigates', () => {
  const includes = includesOf(overriddenChild)
  const source = '{{ child.crv }}\n\n{$s}: Local\n\n# {{ $s }}\n\nSee [foo[^n]][].\n\n[^n]: note\n'
  assert.match(rendered(source, includes), /fnref/)
  const index = indexOf({ [ROOT]: source })
  const position = on(source, '[^n]', 2)
  assert.equal(definitionRequest(index, ROOT, source, position, includes)?.range.start.line, 8)
})

test('a shortcut reference keeps its label range for rename', async () => {
  const { prepareRename } = await import('./rename.js')
  const source = '[A]: https://a\n\nSee [A] and [B].\n\n[A]\n'
  const line = source.split('\n')[2]!
  const range = prepareRename(source, { line: 2, character: line.indexOf('[A]') + 1 })?.range
  assert.deepEqual(range && [range.start.character, range.end.character], [line.indexOf('[A]') + 1, line.indexOf('[A]') + 2])
  const alone = prepareRename(source, { line: 4, character: 1 })?.range
  assert.deepEqual(alone && [alone.start.character, alone.end.character], [1, 2])
})

test('a declaration around a literal collapsed reference does not take it over', () => {
  const includes = includesOf({ '/book/child.js': 'x = 1\n' })
  const source = '{{ child.crv }}\n\n{#listing}\n{{ child.js @code:js }}\n^ Listing #: See [Missing][].\n'
  const index = indexOf({ [ROOT]: source })
  assert.equal(definitionRequest(index, ROOT, source, on(source, '[Missing][]', 2), includes), null)
})

test('a multiline full reference label keeps its whole range', async () => {
  const { referenceModel } = await import('./reference-sites.js')
  const source = '[A B]: https://example.com\n\nSee [x][A\nB].\n'
  const usage = referenceModel(source).sites.find((site) => site.kind === 'linkref' && !site.declaration)
  const range = usage?.keyRange
  assert.deepEqual(range && [range.start.line, range.start.character, range.end.line, range.end.character], [2, 8, 3, 1])
})

test('a footnotes directive that places notes anchors nothing', () => {
  const includes = includesOf({ '/book/child.crv': 'Child.\n' })
  const source = '{{ child.crv }}\n\nText[^n].\n\n::: footnotes {#p}\n:::\n\n[^n]: note\n\nSee [go](#p).\n'
  assert.doesNotMatch(rendered(source, includes), /id="p"/)
  assert.equal(definitionRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '[go](#p)', 6), includes), null)
})

test('only the footnotes directive that places rendered notes loses its id', () => {
  const includes = includesOf({ '/book/child.crv': 'Child.\n' })
  const placed = '{{ child.crv }}\n\nText[^n].\n\n::: footnotes {#p}\n:::\n\n::: footnotes {#q}\n:::\n\n[^n]: note\n\nSee [go](#p) and [gq](#q).\n'
  const html = rendered(placed, includes)
  assert.doesNotMatch(html, /id="p"/)
  assert.match(html, /id="q"/)
  const index = indexOf({ [ROOT]: placed })
  assert.equal(definitionRequest(index, ROOT, placed, on(placed, '[go](#p)', 6), includes), null)
  assert.equal(definitionRequest(index, ROOT, placed, on(placed, '[gq](#q)', 6), includes)?.range.start.line, 7)
  const missing = '{{ child.crv }}\n\nText[^missing].\n\n::: footnotes {#p}\n:::\n\nSee [go](#p).\n'
  assert.match(rendered(missing, includes), /id="p"/)
  assert.equal(definitionRequest(indexOf({ [ROOT]: missing }), ROOT, missing, on(missing, '[go](#p)', 6), includes)?.range.start.line, 4)
})

test('a footnotes directive nested in a quote keeps its id', () => {
  const includes = includesOf({ '/book/child.crv': '> ::: footnotes {#q}\n> :::\n' })
  const source = '{{ child.crv }}\n\nText[^n].\n\n[^n]: note\n\nSee [gq](#q).\n'
  assert.match(rendered(source, includes), /id="q"/)
  assert.equal(definitionRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '[gq](#q)', 6), includes)?.uri, childUri('child.crv'))
})

test('references in the caption of a failed code include are no usages', () => {
  const includes = includesOf({ '/book/child.crv': '{{ missing.js @code:js }}\n^ Listing #: See </#A> and [A][].\n' })
  const source = '{{ child.crv }}\n\n# A\n'
  assert.doesNotMatch(rendered(source, includes), /href="#A"/)
  assert.deepEqual(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes), [])
})

test('a footnote reference inside a resolved collapsed reference navigates to its note', () => {
  const includes = includesOf({ '/book/child.crv': '# foo\n' })
  const source = '{{ child.crv }}\n\nSee [foo[^n]][].\n\n[^n]: note\n'
  assert.match(rendered(source, includes), /href="#foo"/)
  assert.equal(definitionRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '[^n]', 2), includes)?.range.start.line, 4)
})

test('a snippet used only in a failed code include caption holds no usage', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: See </#A>.\n\n{{ missing.js @code:js }}\n^ Listing #: See {{ $s }}.\n' })
  const source = '{{ child.crv }}\n\n# A\n'
  assert.doesNotMatch(rendered(source, includes), /href="#A"/)
  assert.deepEqual(referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes), [])
})

test('a snippet used only in an included caption holds a usage, as the render expands it (#817)', () => {
  const includes = includesOf({ '/book/child.crv': '{$msg}: See </#A>.\n\n> q\n^ Quote #: {{ $msg }}\n' })
  const source = '{{ child.crv }}\n\n# A\n'
  assert.match(rendered(source, includes), /href="#A"/)
  const found = referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 2 }, { includeDeclaration: false }, includes)
  assert.deepEqual(spots(found), [[childUri('child.crv'), 0, 12]])
})

test('a footnote a snippet brings into the caption of a failed code include is the one of the snippet\'s file', () => {
  const child = '{{ missing.js @code:js }}\n^ {{ $s }} #: Test\n\n[^n]: {#x}\n    # Child\n'
  const includes = includesOf({ '/book/child.crv': child })
  const source = '{$s}: Text[^n].\n\n{{ child.crv }}\n\n[^n]: {#x}\n    # Root\n\nSee </#x>.\n'
  assert.match(rendered(source, includes), /See <a href="#x">Root<\/a>/)
  const found = definitionAt(ROOT, source, on(source, '</#x>', 3), includes)
  assert.deepEqual([found?.uri, found?.range.start.line], [ROOT, 5])
})

test('an included multiline target ends on its own first line', () => {
  const includes = includesOf({ '/book/child.crv': '{#l}\n- a\n- a much longer second item\n' })
  const source = '{{ child.crv }}\n\n[go](#l)\n'
  assert.match(rendered(source, includes), /<ul id="l">/)
  const found = definitionRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '#l', 1), includes)
  assert.equal(found?.uri, childUri('child.crv'))
  assert.deepEqual(found?.range, { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } })
})

test('an included caption snippet expands once the document expands a snippet elsewhere', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: See </#A>.\n\n> q\n^ Quote #: {{ $s }}\n' })
  const source = '{$t}: x\n\n{{ $t }}\n\n{{ child.crv }}\n\n# A\n'
  assert.match(rendered(source, includes), /See <a href="#A">/)
  const found = referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '# A', 2), { includeDeclaration: false }, includes)
  assert.deepEqual(found?.map((location) => location.uri), [childUri('child.crv')])
})

test('a footnote referenced from a failed code include caption still anchors its heading', () => {
  const child = '{{ missing.js @code:js }}\n^ Listing #: See[^a].\n\n[^a]: # A\n'
  const includes = includesOf({ '/book/child.crv': child })
  const source = '{{ child.crv }}\n\nGo </#A>.\n'
  assert.match(rendered(source, includes), /<h1 id="A">/)
  assert.match(rendered(source, includes), /Go <a href="#A">/)
  const found = definitionRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '#A', 1), includes)
  assert.equal(found?.uri, childUri('child.crv'))
  assert.equal(found?.range.start.line, 3)
})

test('an included caption snippet expands when the only other snippet use is undefined', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: See </#A>.\n\n> q\n^ Quote #: {{ $s }}\n' })
  const source = '{{ $missing }}\n\n{{ child.crv }}\n\n# A\n'
  assert.match(rendered(source, includes), /See <a href="#A">/)
  const found = referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, on(source, '# A', 2), { includeDeclaration: false }, includes)
  assert.deepEqual(found?.map((location) => location.uri), [childUri('child.crv')])
})

test('a host nested in a numbered quote answers for itself on their shared line', () => {
  const source = '{#outer}\n> {#inner}\n> | t |\n> ^ Table #: T\n^ Quote #: Q\n\nSee </#outer> and </#inner>.\n'
  assert.match(render(source), /<table id="inner">/)
  const found = referencesRequest(indexOf({ [ROOT]: source }), ROOT, source, { line: 2, character: 4 }, { includeDeclaration: false })
  assert.deepEqual(found?.map((location) => location.range.start.character), [source.split('\n')[6]!.indexOf('</#inner>')])
})

test('a merge that renders a snippet-dependent id answers its references (#746)', () => {
  const source = '{{ child.crv }}\n\n{#x}\n{% hidden %}{{ $s }}\n\nSee [go](#x).\n\n{$s}: {% hi %}\n'
  const includes = includesOf({ '/book/child.crv': '{$s}: First\n' })
  assert.match(rendered(source, includes), /<p id="x">First<\/p>/)
  const index = indexOf({ [ROOT]: source })
  assert.deepEqual(spots(referencesRequest(index, ROOT, source, on(source, '{#x}'), { includeDeclaration: false }, includes)), [[ROOT, 5, 4]])
})

test('references on a child id only a parent renders keep the parent usage (#746)', () => {
  const child = '{#x}\n{% hidden %}{{ $s }}\n\n{$s}: {% hi %}\n'
  const parent = '{$s}: First\n\n{{ child.crv }}\n\nSee [go](#x).\n'
  const index = indexOf({ [ROOT]: parent, [childUri('child.crv')]: child })
  assert.deepEqual(spots(referencesRequest(index, childUri('child.crv'), child, { line: 0, character: 2 }, { includeDeclaration: false })), [[ROOT, 4, 10]])
})

test('definition on a snippet-dependent declaration keeps the index answer (#746)', () => {
  const source = '{{ child.crv }}\n\n{#x}\n{% hidden %}{{ $s }}\n\n{#x}\n# H\n\nSee [go](#x).\n\n{$s}: {% hi %}\n'
  const includes = includesOf({ '/book/child.crv': '{$s}: First\n' })
  const index = indexOf({ [ROOT]: source })
  assert.equal(definitionRequest(index, ROOT, source, { line: 2, character: 2 }, includes)?.range.start.line, 2)
})

test('references on a child id only a partial include renders keep the parent usage (#746)', () => {
  const child = '{#x}\n{% hidden\ncomment %}\n'
  const parent = '{{ child.crv @lines:1-2 }}\n\nSee [go](#x).\n'
  assert.match(rendered(parent, includesOf({ '/book/child.crv': child })), /<p id="x">/)
  const index = indexOf({ [ROOT]: parent, [childUri('child.crv')]: child })
  assert.deepEqual(spots(referencesRequest(index, childUri('child.crv'), child, { line: 0, character: 2 }, { includeDeclaration: false })), [[ROOT, 2, 10]])
})
