import assert from 'node:assert/strict'
import test from 'node:test'
import { render } from '@markup-carve/carve'
import { definitionAt } from './definition.js'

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
