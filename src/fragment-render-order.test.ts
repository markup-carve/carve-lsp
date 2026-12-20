import assert from 'node:assert/strict'
import test from 'node:test'
import { render } from '@markup-carve/carve'
import { definitionAt } from './definition.js'
import { referencesAt } from './references.js'
import { definitionRequest } from './definition-request.js'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'

// A fragment link goes to the first element the render gives its id, whatever block kind carries it (#738).
function fragmentTarget(source: string): number | undefined {
  const lines = source.split('\n')
  const line = lines.findIndex((text) => text.includes('(#x)'))
  return definitionAt('file:///d.crv', source, { line, character: lines[line]!.indexOf('(#x)') + 2 })?.range.start.line
}

test('a paragraph before a captioned quote with the same id takes the fragment link', () => {
  const source = '{#x}\nParagraph.\n\n{#x}\n> Quote\n^ Quote #: Q\n\nSee [go](#x).\n'
  assert.match(render(source), /^<p id="x">Paragraph\./)
  assert.equal(fragmentTarget(source), 1)
})

test('an uncaptioned fence before a figure with the same id takes the fragment link, the crossref keeps the figure', () => {
  const source = '```js {#x}\nx\n```\n\n{#x}\n![a](a.png)\n^ Figure #: A\n\nSee </#x> and [f](#x).\n'
  assert.match(render(source), /^<pre id="x">/)
  assert.equal(fragmentTarget(source), 0)
  assert.equal(definitionAt('file:///d.crv', source, { line: 8, character: 6 })?.range.start.line, 5)
})

test('a figure before an uncaptioned fence with the same id keeps the fragment link', () => {
  const source = '{#x}\n![a](a.png)\n^ Figure #: A\n\n```js {#x}\nx\n```\n\nSee [f](#x).\n'
  assert.equal(fragmentTarget(source), 1)
})

test('a paragraph before a heading with the same id takes the fragment link', () => {
  const source = '{#x}\nPara\n\n{#x}\n# Title\n\nSee [g](#x).\n'
  assert.match(render(source), /^<p id="x">Para<\/p>\n<section id="x">/)
  assert.equal(fragmentTarget(source), 1)
})

test('an uncaptioned quote before a captioned table with the same id takes the fragment link', () => {
  const source = '{#x}\n> q\n\n{#x}\n| a |\n^ Table #: T\n\nSee [g](#x).\n'
  assert.equal(fragmentTarget(source), 1)
})

test('a collapsed reference keeps the heading when an earlier paragraph renders its id', () => {
  const source = '{#x}\nPara\n\n{#x}\n# Title\n\nSee [Title][] and [g](#x).\n'
  assert.equal(definitionAt('file:///d.crv', source, { line: 6, character: 6 })?.range.start.line, 4)
  assert.deepEqual(referencesAt('file:///d.crv', source, { line: 4, character: 3 }, { includeDeclaration: true })?.map((l) => l.range.start.line), [4, 6])
})

test('a footnotes directive renders a note before a later block with the same id', () => {
  const source = 'Text[^n].\n\n::: footnotes\n:::\n\n{#x}\nPara\n\n[^n]: {#x}\n    Note para\n\nSee [go](#x).\n'
  assert.match(render(source), /<p id="x">Note para[\s\S]*<p id="x">Para/)
  assert.equal(fragmentTarget(source), 9)
})

test('a quote opening with a listing on its line keeps its fragment usages apart from the crossref', () => {
  const source = '{#x}\n> ```js {#x}\n> x\n> ```\n> ^ Listing #: L\n\nSee </#x> and [f](#x).\n'
  assert.equal(fragmentTarget(source), 1)
  assert.deepEqual(referencesAt('file:///d.crv', source, { line: 0, character: 2 }, { includeDeclaration: true })?.map((l) => [l.range.start.line, l.range.start.character]), [[1, 0], [6, 14]])
})

test('references on a listing nested in a quote with the same id keep only the crossref', () => {
  const source = '{#x}\n> ```js {#x}\n> x\n> ```\n> ^ Listing #: L\n\nSee </#x> and [f](#x).\n'
  assert.deepEqual(referencesAt('file:///d.crv', source, { line: 1, character: 10 }, { includeDeclaration: true })?.map((l) => [l.range.start.line, l.range.start.character]), [[1, 0], [6, 4]])
})

test('a footnotes directive renders its own content before the notes', () => {
  const source = 'Text[^n].\n\n::: footnotes\n{#x}\nInside\n:::\n\n[^n]: {#x}\n    Note para\n\nSee [go](#x).\n'
  assert.match(render(source), /<p id="x">Inside[\s\S]*<p id="x">Note para/)
  assert.equal(fragmentTarget(source), 4)
})

test('a note only an unused snippet references stays behind rendered content', () => {
  const source = '{$s}: Unused[^b].\n\nLive[^a].\n\n::: footnotes\n:::\n\n{#x}\nVisible\n\n[^a]: A note.\n\n[^b]: {#x}\n    Hidden\n\nSee [go](#x).\n'
  assert.doesNotMatch(render(source), /Hidden/)
  assert.equal(fragmentTarget(source), 8)
})

test('an unresolved code include yields its id to a heading that renders it', () => {
  const source = '{#x}\n{{ child.js @code:js }}\n\n{#x}\n# H\n\nSee [go](#x).\n'
  assert.doesNotMatch(render(source), /<p id="x"/)
  assert.equal(fragmentTarget(source), 4)
})

// An element the render writes without the id is never a fragment target (#746).
test('a bare image with its own id drops the paragraph id: no fragment target', () => {
  const source = '{#x}\n![a](a.png){#other}\n\nSee [go](#x).\n'
  assert.doesNotMatch(render(source), /id="x"/)
  assert.equal(fragmentTarget(source), undefined)
})

test('a bare image with its own id leaves the fragment link to a later heading', () => {
  const source = '{#x}\n![a](a.png){#other}\n\n{#x}\n# H\n\nSee [go](#x).\n'
  assert.match(render(source), /^<img src="a.png" alt="a" id="other">\n<section id="x">/)
  assert.equal(fragmentTarget(source), 4)
})

test('a comment-only paragraph leaves the fragment link to a later heading', () => {
  const source = '{#x}\n{% hidden %}\n\n{#x}\n# H\n\nSee [go](#x).\n'
  assert.match(render(source), /^<section id="x">/)
  assert.equal(fragmentTarget(source), 4)
})

test('a paragraph of several comments renders nothing: no fragment target', () => {
  const source = '{#x}\n{% a %}\n{% b %}\n\nSee [go](#x).\n'
  assert.doesNotMatch(render(source), /id="x"/)
  assert.equal(fragmentTarget(source), undefined)
})

test('a bare image without an id carries the paragraph id and keeps the fragment link', () => {
  const source = '{#x}\n![a](a.png)\n\n{#x}\n# H\n\nSee [go](#x).\n'
  assert.match(render(source), /^<img src="a.png" alt="a" id="x">/)
  assert.equal(fragmentTarget(source), 1)
})

test('a dropped id before a later paragraph and figure goes to the paragraph', () => {
  const source = '{#x}\n![a](a.png){#o}\n\n{#x}\nPara\n\n{#x}\n![b](b.png)\n^ Figure #: B\n\nSee [go](#x).\n'
  assert.match(render(source), /<p id="x">Para/)
  assert.equal(fragmentTarget(source), 4)
})

test('a comment-only paragraph in a quote leaves the fragment link to a later heading', () => {
  const source = '> {#x}\n> {% c %}\n>\n> q\n\n{#x}\n# H\n\nSee [go](#x).\n'
  assert.equal((render(source).match(/id="x"/g) ?? []).length, 1)
  assert.equal(fragmentTarget(source), 6)
})

test('the workspace index does not hand a dropped id back to a request', () => {
  for (const block of ['{% hidden %}', '![a](a.png){#other}']) {
    const source = `{#x}\n${block}\n\nSee [go](#x).\n`
    const index = new WorkspaceIndex()
    index.update('file:///d.crv', source, 1)
    assert.equal(definitionRequest(index, 'file:///d.crv', source, { line: 3, character: 10 }), null, block)
    assert.deepEqual(referencesRequest(index, 'file:///d.crv', source, { line: 0, character: 2 }, { includeDeclaration: false }), [], block)
  }
})

test('a snippet that expands to a comment drops the paragraph id', () => {
  const source = '{#x}\n{% hidden %}{{ $s }}\n\n{#x}\n# H\n\nSee [go](#x).\n\n{$s}: {% hi %}\n'
  assert.match(render(source), /^<section id="x">/)
  assert.equal(fragmentTarget(source), 4)
})

test('a visible hard break keeps a comment paragraph and its id', () => {
  const source = '{#x}\n\\\n\\\n{% hidden %}\n\n{#x}\n# H\n\nSee [go](#x).\n'
  assert.match(render(source), /^<p id="x"><br>/)
  assert.equal(fragmentTarget(source), 1)
})

test('the workspace index keeps an id a snippet decides, since an including file may define it', () => {
  const source = '{#x}\n{% hidden %}{{ $s }}\n\nSee [go](#x).\n\n{$s}: {% hi %}\n'
  const index = new WorkspaceIndex()
  index.update('file:///d.crv', source, 1)
  assert.equal(index.definitions('caption', 'x').length, 1)
})

test('a snippet-dropped id answers no request in its own document', () => {
  const uri = 'file:///d.crv'
  const alone = '{#x}\n{% hidden %}{{ $s }}\n\nSee [go](#x).\n\n{$s}: {% hi %}\n'
  const later = '{#x}\n{% hidden %}{{ $s }}\n\n{#x}\n# H\n\nSee [go](#x).\n\n{$s}: {% hi %}\n'
  const index = new WorkspaceIndex()
  index.update(uri, alone, 1)
  assert.equal(definitionRequest(index, uri, alone, { line: 3, character: 10 }), null)
  assert.deepEqual(referencesRequest(index, uri, alone, { line: 0, character: 2 }, { includeDeclaration: false }), [])
  index.update(uri, later, 2)
  assert.equal(definitionRequest(index, uri, later, { line: 6, character: 10 })?.range.start.line, 4)
  assert.deepEqual(referencesRequest(index, uri, later, { line: 0, character: 2 }, { includeDeclaration: false }), [])
  assert.deepEqual(referencesRequest(index, uri, later, { line: 3, character: 2 }, { includeDeclaration: false })?.map((l) => l.range.start.line), [6])
})

test('references from a link to a snippet-dropped id leave out the dropped declaration', () => {
  const uri = 'file:///d.crv'
  const source = '{#x}\n{% hidden %}{{ $s }}\n\nSee [go](#x).\n\n{$s}: {% hi %}\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.deepEqual(referencesRequest(index, uri, source, { line: 3, character: 10 }, { includeDeclaration: true })?.map((l) => l.range.start.line), [3])
})

test('a dropped id in another file answers no usage fallback', () => {
  const source = '{#x}\n{% hidden %}\n\nSee [go](#x).\n'
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', source, 1)
  index.update('file:///b.crv', source, 1)
  assert.equal(definitionRequest(index, 'file:///a.crv', source, { line: 3, character: 10 }), null)
})
