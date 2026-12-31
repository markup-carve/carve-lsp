import assert from 'node:assert/strict'
import test from 'node:test'
import { walkNodes } from './ast-walk.js'
import { containerMarkers } from './container-markers.js'
import { cachedSources, clearParseCache, resolvedDocument } from './parse-cache.js'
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

test('a `::: >` block has no marker on its lines, so a `>` in its code is code', () => {
  for (const opener of ['::: >', '{.k}\n::: >', '{t="a > b"}\n%% > c\n::: >']) {
    const at = opener.split('\n').length - 1
    const last = opener.split('\n')[at]!.length - 1
    assert.deepEqual(markersOf(`${opener}\n\`\`\`sh\n> log\n\`\`\`\n:::`), [`${at}:${last} >`], opener)
    assert.deepEqual(markersOf(`${opener}\n> \`\`\`\n> > log\n> \`\`\`\n:::`), [`${at}:${last} >`, ...[1, 2, 3].map((line) => `${at + line}:0 >`)], opener)
  }
  assert.deepEqual(markersOf('> {.k}\n> ::: >\n> %%%\n> > a\n> %%%\n> :::'), ['0:0 >', '1:0 >', '1:6 >', '2:0 >', '3:0 >', '4:0 >', '5:0 >'])
})

test('a label keeps the marker of a line that holds only `>`, and of the line below an escaped bracket', () => {
  for (const open of ['a[^x', '[t][x', '![t][x']) {
    assert.deepEqual(markersOf(`> ${open}\n> >\n> > y]`), ['0:0 >', '1:0 >', '2:0 >'], open)
    assert.deepEqual(markersOf(`> ${open}\n> a\\] > b\n> c]`), ['0:0 >', '1:0 >', '2:0 >'], open)
    // A lazy line has no marker, whatever the lines around it hold.
    assert.deepEqual(markersOf(`- > ${open}\n> >\n  > > y]`), ['0:0 -', '0:2 >', '2:2 >'], open)
  }
})

test('a line of an image text keeps its marker before an escape', () => {
  for (const text of ['\\\\> b', '\\> b', '\\\\\\> b', '> \\\\> b', '&gt; b']) assert.deepEqual(markersOf(`> ![a\n> ${text}](url)`), ['0:0 >', '1:0 >'], text)
})

test('a literal `>` behind the markers of two quotes is no part of their token', () => {
  assert.deepEqual(markersOf('> > a\n> > > b'), ['0:0 >', '0:2 >', '1:0 >', '1:2 >'])
})

test('a `>` behind a list marker in a label or an image text is no marker', () => {
  for (const [open, close] of [['a[^i', ']'], ['![i', '](u)'], ['[t][i', ']']]) for (const item of ['-', '1.']) {
    assert.deepEqual(markersOf(`::: note\n${open}\n${item} > b${close}\n:::`).filter((marker) => marker.endsWith('>')), [], open)
  }
})

test('text before a label or an image text opens no block when their lines are read', () => {
  assert.deepEqual(markersOf('> :::![x\n> > y](u)'), ['0:0 >', '1:0 >'])
  // An image in the label of a link, and three images that share lines.
  assert.deepEqual(markersOf('> :::[![x\n> > y](u)\n> z][a\n> > b]'), [0, 1, 2, 3].map((line) => `${line}:0 >`))
  assert.deepEqual(markersOf('> :::![x\n> > y](u) ![a\n> > b](v) ![c\n> > d](w)'), [0, 1, 2, 3].map((line) => `${line}:0 >`))
})

test('a backtick in a label or an image text closes no code before it', () => {
  for (const [open, close] of [['![a', '](u)'], ['[^a', ']'], ['[t][a', ']']]) for (const [before, inside] of [['`', '``'], ['``', '`'], ['$`', '``'], ['`', '`` c ``']]) {
    assert.deepEqual(markersOf(`> ${before} ${open}\n> > b${inside}${close}`), ['0:0 >', '1:0 >'], before + open + inside)
  }
})

test('a backslash at the end of the paragraph leaves the `>` of a label or an image text as text', () => {
  assert.deepEqual(markersOf('> [^a\n> > b] c\\\n\nz'), ['0:0 >', '1:0 >'])
  assert.deepEqual(markersOf('> ![a\n> > b](u)\\'), ['0:0 >', '1:0 >'])
  assert.deepEqual(markersOf('- > ![\n> > ](u)\\'), ['0:0 -', '0:2 >'])
  assert.deepEqual(markersOf('> a\\\n> > ![b\n> > c](u)'), ['0:0 >', '1:0 >', '2:0 >'])
})

test('a line with only markers below the content of a quote keeps them behind an unclosed construct', () => {
  assert.deepEqual(markersOf('::: >\n> *abc\n>\n:::'), ['0:4 >', '1:0 >', '2:0 >'])
  assert.deepEqual(markersOf('::: note\n> > *abc\n> >\n>\n:::'), ['1:0 >', '1:2 >', '2:0 >', '2:2 >', '3:0 >'])
  assert.deepEqual(markersOf('> *abc\n>\n> \n\nz'), ['0:0 >', '1:0 >', '2:0 >'])
  // Here the second `>` is the text of the paragraph.
  assert.deepEqual(markersOf('> abc\n> >\n>'), ['0:0 >', '1:0 >', '2:0 >'])
  assert.deepEqual(markersOf('- > *abc\n>\n- b'), ['0:0 -', '0:2 >', '2:0 -'])
})

test('only a `>` that may be the text of a label or an image needs a second tree', () => {
  const parses = (source: string) => {
    clearParseCache()
    const tree = resolvedDocument(source)
    const lines = source.split('\n')
    containerMarkers(tree, lines, (line, column) => astColumnToCharacter(lines[line]!, column))
    return cachedSources() - 1
  }
  for (const source of ['> [see the\n> details](url)', '> [a > b\n> > c](url)', '> a[^x\n> y]', '> ![x\n> y](u)']) assert.equal(parses(source), 0, source)
  assert.equal(parses('> a[^x\n> > y]'), 1)
})

const WRAPPERS = [['> ', '> '], ['> > ', '> > '], ['- ', '  '], ['- > ', '  > '], ['> - ', '>   '], ['[^n]: > ', '  > '], ['', '']]
const TEXTS = ['x', '>', '> >', '> > y', 'a\\] > b', '> a\\] > b', '\\> c', '\\\\> d', '> \\\\> e', '\u{1F600} > f']
const CODE = ['> log', '> > x', '>', 'a > b', '- a', '> - [ ] b']

/** Where the `>` before the text of each line are, as `line:character`. */
const leadingQuotes = (lines: readonly string[]) =>
  lines.flatMap((text, line) => [.../^[ \t>]*/.exec(text)![0]].flatMap((char, at) => char === '>' ? [`${line}:${at}`] : []))

test('labels and image texts over several lines have the markers they were written with', () => {
  for (const [first, further] of WRAPPERS) for (const [open, close] of [['a[^x', ']'], ['[t][x', ']'], ['![x', '](u)'], ['![x', '][k]']]) {
    for (const one of TEXTS) for (const two of ['x', '> >', '> a\\] > b', '\\\\> d']) {
      const source = `${first}${open}\n${further}${one}\n${further}${two}${close} z`
      const operators = new Set(semanticTokens(source).flatMap(({ line, character, length, type }) =>
        type === 'operator' ? Array.from({ length }, (_, at) => `${line}:${character + at}`) : []))
      assert.deepEqual(leadingQuotes(source.split('\n')).filter((at) => operators.has(at)), leadingQuotes([first!, further!, further!]), JSON.stringify(source))
    }
  }
})

const OPENERS = [':::', '::: note', '# h', '- y', '1. y', '| y |', '```', '^ y', '%% y', '---', '{.k}', ': y', '+', 'a`', '`` b', '`c``']

test('block openers around the text of a label or an image do not move its markers', () => {
  let compared = 0
  for (const [first, further] of WRAPPERS) for (const [open, close] of [['[^x', ']'], ['[t][x', ']'], ['![x', '](u)']]) {
    for (const before of [':::', '#', '-', '|', '```', '{', '::: ', '- ', '` ', '`` ']) for (const one of OPENERS) {
      const source = `${first}${before}${open}\n${further}> ${one}\n${further}> y${close} z`
      let whole = false
      walkNodes(resolvedDocument(source), ({ type, pos }) => {
        if ((type === 'footnote_ref' || type === 'link' || type === 'image') && pos?.startLine === 1 && pos.endLine === 3) whole = true
      })
      if (!whole) continue
      compared++
      const quotes = markersOf(source).filter((marker) => marker.endsWith('>')).map((marker) => marker.split(' ')[0])
      assert.deepEqual(quotes, leadingQuotes([first!.replace(/[^>]/g, ' '), further!, further!]), JSON.stringify(source))
    }
  }
  assert.ok(compared > 1000, String(compared))
})

test('lines with only markers have them below any text and in any block', () => {
  for (const [first, further] of WRAPPERS.filter(([opener]) => opener!.includes('>'))) for (const fence of ['', '::: >', '::: note']) {
    if (fence && first!.startsWith('[')) continue
    for (const text of ['*abc', '_abc', '[abc', '`abc', '![a', 'a[^x', '{% a', '{=a', '# h']) for (const below of [[further!], [further!.trimEnd(), further!]]) {
      const body = [first!, ...below]
      const source = [...(fence ? [fence] : []), first + text, ...below, ...(fence ? [':::'] : [])].join('\n')
      const quotes = markersOf(source).filter((marker) => marker.endsWith('>')).map((marker) => marker.split(' ')[0])
      const wanted = leadingQuotes([...(fence ? [''] : []), ...body.map((prefix) => prefix.replace(/[^>]/g, ' '))])
      assert.deepEqual(quotes, [...(fence === '::: >' ? ['0:4'] : []), ...wanted], JSON.stringify(source))
    }
  }
})

test('the body of a code block in a `::: >` block has the tokens it has alone', () => {
  const bodyTokens = (source: string, first: number, shift: number) =>
    semanticTokens(source).filter(({ line, character }) => line >= first && line < first + 2 && character >= shift)
      .map(({ line, character, length, type }) => `${line - first}:${character - shift}+${length} ${type}`)
  for (const [first, further] of WRAPPERS) for (const quote of ['', '> ']) for (const language of ['', 'sh', 'js', '=html']) for (const one of CODE) for (const two of CODE) {
    const fenced = ['```' + language, one, two, '```']
    const source = [`${first}::: >`, ...fenced.map((line) => further + quote + line), `${further}:::`].join('\n')
    assert.deepEqual(bodyTokens(source, 2, (further + quote).length), bodyTokens(fenced.join('\n'), 1, 0), JSON.stringify(source))
  }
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
