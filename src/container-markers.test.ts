import assert from 'node:assert/strict'
import test from 'node:test'
import { containerMarkers } from './container-markers.js'
import { resolvedDocument } from './parse-cache.js'
import { astColumnToCharacter } from './position.js'
import { semanticTokens } from './semantic.js'

/** The container markers among the semantic tokens of `source`, as `line:character text`. */
const markersOf = (source: string) => {
  const lines = source.split('\n')
  return semanticTokens(source).flatMap(({ line, character, length }) => {
    const text = lines[line]!.slice(character, character + length)
    return /^(?:>|[-*]|\d+\.|\[[ x>]\])$/.test(text) ? [`${line}:${character} ${text}`] : []
  })
}

test('a quote in an item or a footnote goes on at any indentation of its content', () => {
  assert.deepEqual(markersOf('- [ ] > a\n  > {{ f }}'), ['0:0 -', '0:2 [ ]', '0:6 >', '1:2 >'])
  assert.deepEqual(markersOf('-   > *b*{{ f }}\n  > a'), ['0:0 -', '0:4 >', '1:2 >'])
  assert.deepEqual(markersOf('[^n]: > a\n  > {{ f }}\n    > c'), ['0:6 >', '1:2 >', '2:4 >'])
  assert.deepEqual(markersOf('1.  > > {{ g h }}\n  > > a'), ['0:0 1.', '0:4 >', '0:6 >', '1:2 >', '1:4 >'])
})

test('a caption keeps the markers of the quotes around its host', () => {
  for (const host of ['![pic](u)', '| a |', '{{ g }}', '> q']) {
    const own = host === '> q' ? ['0:2 >'] : []
    assert.deepEqual(markersOf(`> ${host}\n> ^ Example\n>   {{ f }}`), ['0:0 >', ...own, '1:0 >', '2:0 >'], host)
  }
  // The quote the caption belongs to does not reach into it.
  assert.deepEqual(markersOf('> q\n^ Cap {{ f }}\n  > x'), ['0:0 >'])
})

test('a marker inside a construct over several lines is no part of it', () => {
  assert.deepEqual(markersOf('> - a {% b\n>   {{ f }}\n>   c %} d'), ['0:0 >', '0:2 -', '1:0 >', '2:0 >'])
  assert.deepEqual(markersOf('> `a\n> > {{ f }}\n> b`'), ['0:0 >', '1:0 >', '2:0 >'])
  assert.deepEqual(markersOf('> *a\n> b* {{ f }}'), ['0:0 >', '1:0 >'])
  assert.deepEqual(markersOf('> ```\n> > x\n> ```\n> %%% \n> > c\n> %%%'), ['0:0 >', '1:0 >', '2:0 >', '3:0 >', '4:0 >', '5:0 >'])
})

test('a `>` that is text gets no marker', () => {
  assert.deepEqual(markersOf('- one\n> q'), ['0:0 -'])
  assert.deepEqual(markersOf('> a {{ f }}\n> > b'), ['0:0 >', '1:0 >'])
  assert.deepEqual(markersOf('> -{t="> "} > a\n> [^b> c]: > d'), ['0:0 >', '0:2 -', '0:12 >', '1:0 >'])
  assert.deepEqual(markersOf('> [>] a\n>\n> - [>] b'), ['0:0 >', '1:0 >', '2:0 >', '2:2 -', '2:4 [>]'])
})

test('a `>` in an unclosed block or an image text is no marker', () => {
  for (const open of ['```', '``` =html', '%%%', '{.a}\n> ```']) {
    const below = open.split('\n').length
    const first = open.split('\n').map((_, line) => `${line}:0 >`)
    assert.deepEqual(markersOf(`> ${open}\n> > a`), [...first, `${below}:0 >`], open)
    assert.deepEqual(markersOf(`> ${open}\n> x\n> > a\n`), [...first, `${below}:0 >`, `${below + 1}:0 >`], open)
  }
  assert.deepEqual(markersOf('- ```\n  > a\n  > b'), ['0:0 -'])
  assert.deepEqual(markersOf('> ![x\n> > y](u) {{ f }}\n> z'), ['0:0 >', '1:0 >', '2:0 >'])
  assert.deepEqual(markersOf('- ![x\n  > y](u)'), ['0:0 -'])
  assert.deepEqual(markersOf('> a[^f\n> g] {{ f }}\n\n[^f g]: n'), ['0:0 >', '1:0 >'])
})

test('a lazy `>` in a construct over several lines is its text', () => {
  const item = ['0:0 -', '0:2 >']
  for (const [open, close] of [['![x', 'y](u)'], ['a[^f', 'g]'], ['`x', 'y`'], ['`x', 'y`{#i}'], ['!`x', 'y`'], ['$`x', 'y`'], ['{% x', 'y %}'], ['{# x', 'y #}']]) {
    assert.deepEqual(markersOf(`- > ${open}\n> ${close} {{ f }}`), item, open)
    assert.deepEqual(markersOf(`- > ${open}\n  > ${close} {{ f }}`), [...item, '1:2 >'], open)
    assert.deepEqual(markersOf(`> ${open}\n> > b\n> ${close} {{ f }}`), ['0:0 >', '1:0 >', '2:0 >'], open)
  }
})

test('a `>` in a label over several lines is no marker, and one at the end of a line hides none', () => {
  assert.deepEqual(markersOf('> a[^see also >\n> page 4] {{ f }}\n> z'), ['0:0 >', '1:0 >', '2:0 >'])
  assert.deepEqual(markersOf('> a[^x >\n> > y] b'), ['0:0 >', '1:0 >'])
  for (const open of ['[x][a', '![x][a', '[*x*][a']) {
    assert.deepEqual(markersOf(`> see ${open}\n> > b] {{ f }}`), ['0:0 >', '1:0 >'], open)
    assert.deepEqual(markersOf(`- > see ${open}\n> b] c`), ['0:0 -', '0:2 >'], open)
  }
  assert.deepEqual(markersOf('> [x\n> > y][a\n> > b]\n> ![x\n> > y][a\n> > b]'), [0, 1, 2, 3, 4, 5].map((line) => `${line}:0 >`))
})

test('a `>` in a cell of a delimited table is no marker', () => {
  assert.deepEqual(markersOf('> ```csv {table}\n> a,b\n> > x,y\n> ```'), ['0:0 >', '1:0 >', '2:0 >', '3:0 >'])
  assert.deepEqual(markersOf('> ```csv {table}\n> > x,y'), ['0:0 >', '1:0 >'])
})

const CONTAINERS = ['> ', '>  ', '- ', '-   ', '1. ', '- [>] ', '- [ ]   ', '-{t="> "} ', '[^n]: ']
const INDENT: Record<string, string[]> = { '> ': ['> ', '>', ''], '>  ': ['>  ', '> ', ''], '[^n]: ': ['  ', '    ', ''] }
const BODIES = [
  ['a', 'X'], ['a', 'X', 'b'], ['X', 'a'], ['X', '%% c'], ['a', '{{ f }}', '', 'c'], ['a', '', '{{ f }}'], ['::: note', 'a', 'X', ':::'],
  ['![p](u)', '^ C', '  X'], ['| a |', '^ C', '  X'], ['{{ f }}', '^ C', '  X', '  c'], ['a {% b', 'X', 'c %} d'], ['a `b', 'X', 'c` d'],
]

/** Documents with a directive line in every container up to two deep, each line behind a full, a shorter or no prefix. */
function* documents(): Generator<string> {
  const chains = [...CONTAINERS.map((only) => [only]), ...CONTAINERS.flatMap((outer) => ['> ', '- ', '-   ', '- [>] '].map((inner) => [outer, inner]))]
  for (const chain of chains) for (const body of BODIES) for (const x of ['{{ f }}', '*b*{{ “a {% b” }}']) for (const form of [0, 1, 2]) {
    const forms = chain.map((container) => INDENT[container] ?? [' '.repeat(container.length), '  ', ''])
    const prefix = forms.map((prefixes) => prefixes[form]!).join('')
    const lines = body.map((line, at) => (at === 0 ? chain.join('') : prefix) + line.replace('X', x))
    yield [...lines, `${chain.join('')}e`].join('\n')
  }
}

test('every container marker of the tree has its token, in any container', () => {
  let compared = 0
  for (const source of documents()) {
    const lines = source.split('\n')
    const { markers } = containerMarkers(resolvedDocument(source), lines, (line, column) => astColumnToCharacter(lines[line]!, column))
    // Neighbors of one type may share a token, such as `> :::`.
    const types = new Map<string, string>()
    for (const token of semanticTokens(source)) for (let at = 0; at < token.length; at++) types.set(`${token.line}:${token.character + at}`, token.type)
    for (const { line, character, length, type } of markers) {
      for (let at = character; at < character + length; at++) assert.equal(types.get(`${line}:${at}`), type, `${line}:${at} ${JSON.stringify(source)}`)
      compared++
    }
  }
  assert.ok(compared > 10000, String(compared))
})

test('the markers of long lines and deep quotes are read in linear time', () => {
  const start = performance.now()
  semanticTokens(`${'> '.repeat(150)}a {{ f }}\n`.repeat(40))
  semanticTokens(`> a {% b\n${`> ${'> '.repeat(4000)}\n`.repeat(5)}> %} {{ f }}`)
  assert.ok(performance.now() - start < 10000)
})
