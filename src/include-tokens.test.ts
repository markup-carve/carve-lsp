import assert from 'node:assert/strict'
import test from 'node:test'
import { resolvedDocument } from './parse-cache.js'
import { walkNodes } from './ast-walk.js'
import { semanticTokens } from './semantic.js'

const pieces = (source: string) => {
  const lines = source.split(/\r\n?|\n/)
  return semanticTokens(source).map((token) => [
    lines[token.line]!.slice(token.character, token.character + token.length), token.type,
  ])
}
const DIRECTIVE = [['{{', 'keyword'], ['f.crv', 'string'], ['}}', 'keyword']]

test('an include in a sentence, a heading or a cell is text (C2-N-002)', () => {
  assert.deepEqual(pieces('x {{ f.crv }} y'), [])
  // The heading text keeps its own color, as `# Title` does.
  assert.deepEqual(pieces('# {{ f.crv }}'), [['#', 'operator'], ['{{ f.crv }}', 'type']])
  assert.deepEqual(pieces('| {{ f.crv }} |'), [['|', 'operator'], ['|', 'operator']])
})

test('an include on a line of its own keeps its three tokens (C2-B-156)', () => {
  assert.deepEqual(pieces('{{ f.crv }}'), DIRECTIVE)
  assert.deepEqual(pieces('p\n\n{{ f.crv }}\n\nq'), DIRECTIVE)
  assert.deepEqual(pieces('> {{ f.crv }}'), [['>', 'operator'], ...DIRECTIVE])
  assert.deepEqual(pieces('- a\n\n  {{ f.crv }}'), [['-', 'operator'], ...DIRECTIVE])
  assert.deepEqual(pieces('{.a}\n{{ f.crv }}'), [['{.a}', 'property'], ...DIRECTIVE])
})

test('attributes above and a caption below leave the directive line in place', () => {
  const code = [['{{', 'keyword'], ['f.crv', 'string'], ['}}', 'keyword']]
  const directive = (source: string) => {
    const lines = source.split('\n')
    const at = lines.findIndex((line) => line.includes('@code'))
    return semanticTokens(source).filter((token) => token.line === at)
      .map((token) => [lines[at]!.slice(token.character, token.character + token.length), token.type])
  }
  for (const source of ['{{ f.crv @code }}\n^ Example', '{{ f.crv @code }}\n\n^ Example', '{.a}\n{#b}\n{{ f.crv @code }}\n^ Example', '> {{ f.crv @code }}\n> ^ Example',
    '{.a}\n%% c }}\n{{ f.crv @code }}', '{.a}\n%% {{ f.crv }}\n{{ f.crv @code }}\n^ see {{ x }}', '{t="}}"}\n{{ f.crv @code }}\n^ Example']) {
    assert.deepEqual(directive(source).filter(([text]) => text !== '>' && text !== '@code'), code, source)
  }
  assert.equal(pieces('{{ f.crv @code }}\n^ Example\n{{ g.crv }}').filter(([text]) => text === '{{').length, 2)
})

test('a directive line that continues a paragraph is text', () => {
  assert.deepEqual(pieces('p\n{{ f.crv }}'), [])
  assert.deepEqual(pieces('p\n{{ f.crv }}\nq'), [])
  assert.deepEqual(pieces('> p\n> {{ f.crv }}'), [['>', 'operator'], ['>', 'operator']])
})

test('a directive line that is text keeps the tokens of its inline markup', () => {
  for (const [body, text, type] of [
    ['f.crv #tag', '#tag', 'variable'], ['f.crv @lines:1-2', '@lines', 'variable'], ['*a*', '*a*', 'keyword'],
    ['[x](u)', '[x](u)', 'string'], ['`c`', '`c`', 'string'],
  ]) {
    assert.deepEqual(pieces(`p\n{{ ${body} }}`), [[text, type]], body)
    assert.deepEqual(pieces(`p\n{{ ${body} }}  \nq`), [[text, type]], body)
  }
})

test('a directive line that is text hands its own state to the lines below', () => {
  const source = 'p\n{{ “a {% b” }}\n*bold*\n%} end'
  const below = [['{% b” }}', 'comment'], ['*bold*', 'comment'], ['%}', 'comment']]
  assert.deepEqual(pieces(source), below)
  // From the cache: the same lines first as an include, then as text, then as an include again.
  const include = source.replace('p\n', '\n')
  const asInclude = [['{{', 'keyword'], ['“a {% b”', 'string'], ['}}', 'keyword'], ['*bold*', 'keyword']]
  assert.deepEqual(pieces(include), asInclude)
  assert.deepEqual(pieces(source), below)
  assert.deepEqual(pieces(include), asInclude)
})

test('an include keeps its tokens where the grammar still sees an open comment', () => {
  assert.deepEqual(pieces('> p {% x\n>\n> {{ f.crv }}\n> *b*').slice(-5), [...DIRECTIVE, ['>', 'operator'], ['*b*', 'keyword']])
})

test('a directive line that is text leaves the markers below it in place', () => {
  const at = (source: string, line: number) => {
    const text = source.split('\n')[line]!
    return semanticTokens(source).filter((token) => token.line === line)
      .map((token) => [text.slice(token.character, token.character + token.length), token.type])
  }
  for (const [above, below] of [['- a', '- b\n- c'], ['1. a', '2. b\n3. c'], ['- [ ] a', '- [x] b'], ['- a', '::: note\nx\n:::'], ['> - a', '> - b'], ['p', '```\nx\n```']]) {
    const quote = above!.startsWith('>') ? '> ' : ''
    const source = `${above}\n${quote}{{ f }}\n${below}`
    const plain = `${above}\n${quote}yes no\n${below}`
    assert.ok(at(source, 2).length > 0, source)
    for (let line = 2; line < source.split('\n').length; line++) assert.deepEqual(at(source, line), at(plain, line), source)
  }
})

test('inline markup right before a directive line that is text keeps its own tokens', () => {
  for (const [source, expected] of [
    ['*b*{{ f }}', [['*b*', 'keyword']]], ['/i/{{ f }}', [['/i/', 'keyword']]], ['*b*{{{ f }}', [['*b*', 'keyword']]],
    ['#tag{{ f }}', [['#tag', 'variable']]], ['x @user{{ f }}', [['@user', 'variable']]], ['a\n{{ f #S }}', []],
    ['a\n*b\nc*{{ f }}\nd e\n- g', [['*b', 'keyword'], ['c*', 'keyword']]],
  ] as const) assert.deepEqual(pieces(source), expected, source)
  // The braces of the line do not make it a block attribute line, after which `- b` would open a list.
  for (const line of ['{.a}{{ f }}', '{.a} {{ f }}', '{{ f }}{{ g }}', '{{{ f }}']) {
    assert.ok(!pieces(`${line}\n- b`).some(([text]) => text === '-'), line)
  }
})

test('an include below an open comment keeps the container around it', () => {
  assert.deepEqual(pieces('::: note\n> p {% x\n>\n> {{ f.crv }}\n\nq\n:::').slice(-4), [...DIRECTIVE, [':::', 'operator']])
  assert.deepEqual(pieces(':::: figure\n> p {% x\n>\n> {{ f.crv }}\n\n^ c\n::::').at(-1), ['::::', 'type'])
  // A list marker before the directive keeps its token too.
  assert.deepEqual(pieces('- a\n| \n*b\n1. {{ f.crv }}\n2. c').slice(-5), [['1.', 'operator'], ...DIRECTIVE, ['2.', 'operator']])
})

test('a directive in the caption of an include is text', () => {
  const directive = [['{{', 'keyword'], ['a', 'string'], ['@code', 'variable'], ['#S', 'type'], ['}}', 'keyword']]
  const caption = '^ Example\n  {{ “b c” }}'
  assert.deepEqual(pieces(`{{ a @code #S }}\n${caption}`), [...directive, ['^', 'operator']])
  assert.deepEqual(pieces(`{{ a @code #S }}\n%% {{ z }}\n${caption}`), [...directive, ['%% {{ z }}', 'comment'], ['^', 'operator']])
})

test('a section may follow an option (C2-B-206)', () => {
  // Options that stand next to each other share a token; a section between them splits it.
  const tokens = (source: string) => pieces(source).flatMap(([text, type]) => (type === 'variable' ? text!.split(/ +/) : [text]).map((part) => `${part} ${type}`))
  const options = ['@code', '@code:js', '@shift:1', '@lines:"1-2"', "@cols:'x #T'", '@x:a"b', '@cols:"a,b" @shift:-1']
  for (const path of ['a', '"a b"', '“a {% b”']) for (const option of options) for (const [open, close] of [[' ', ' '], [' ', '  @region:r '], ['  ', ' @region:r  ']]) {
    const late = `{{ ${path} ${option}${open}#S${close}}}\n*b*`
    const first = `{{ ${path} #S ${option}${open}${close}}}\n*b*`
    assert.deepEqual(tokens(late).sort(), tokens(first).sort(), late)
    assert.ok(tokens(late).includes('#S type') && tokens(late).includes('*b* keyword'), late)
  }
  // The value of an option may hold a `#`; two sections make the line text.
  assert.ok(!tokens('{{ a @code:c#S }}').some((token) => token.startsWith('#S')))
  assert.ok(!tokens('{{ a @code #S #T }}').includes('{{ keyword'))
})

test('percent signs and braces before the directive do not hide it', () => {
  const late = [['{{', 'keyword'], ['f.crv', 'string'], ['@code', 'variable'], ['#S', 'type'], ['}}', 'keyword']]
  for (const prefix of ['[^a%%b]: ', '-{t="%%"} ', '-{t="{{ x"} ', '-{t="{{ 😀 @code #T }}"} ']) {
    assert.deepEqual(pieces(`${prefix}{{ f.crv }}`).slice(-3), DIRECTIVE, prefix)
    assert.deepEqual(pieces(`${prefix}{{ f.crv @code #S }}`).slice(-5), late, prefix)
  }
})

test('a directive with many options is read in linear time', () => {
  const source = `{{ a ${'@x:"b" '.repeat(4000)}@code }}`
  const start = performance.now()
  assert.equal(pieces(source)[0]![0], '{{')
  assert.ok(performance.now() - start < 5000)
})

test('line breaks of every kind keep the include on its line', () => {
  for (const eol of ['\n', '\r\n', '\r']) {
    assert.deepEqual(pieces(['a', 'b', '', '{{ f.crv }}'].join(eol)), DIRECTIVE, JSON.stringify(eol))
  }
  assert.deepEqual(pieces('a\rb\n\n{{ f.crv }}'), DIRECTIVE)
})

test('include tokens appear exactly where the engine reads an include', () => {
  const directives = ['{{ f.crv }}', '{{ f.crv#S }}', '{{ "a b.crv" }}', '{{ f.crv @lines:1-2 }}', '{{ f.crv @code }}', '{{f.crv}}', '{{ f.crv @1 }}']
  const hosts = ['X', 'x X', 'X y', 'X{.a}', 'X %% c', '# X', '| X |', '^ X', ': X', ':: X', '*X*', '[X](u)', 'X X', '{.a}\nX',
    'p\nX', 'X\np', 'p\n\nX', 'X\nX', '```\nX\n```', '::: note\nX\n:::', '- a\n  X', '[^a]: X', '- [ ] X', '# h\nX', 'T\n: d\n\n  X', 'X\n^ c', '{.a}\nX\n^ c\nX', 'X\n\n^ c', '{.a}\n%% X\nX']
  const prefixes = ['', '  ', '\t', '> ', '>', '- ', '1. ', '> - ', '+ ']
  for (const directive of directives) for (const host of hosts) for (const prefix of prefixes) {
    const source = host.replaceAll('X', directive).split('\n').map((line) => prefix + line).join('\n')
    const spans: [number, number][] = []
    walkNodes(resolvedDocument(source), (node) => {
      if (node.type === 'include') spans.push([node.pos!.startLine! - 1, node.pos!.endLine! - 1])
    })
    const lines = source.split('\n')
    const marked = semanticTokens(source).filter((token) =>
      token.type === 'keyword' && lines[token.line]!.slice(token.character, token.character + token.length) === '{{')
    assert.equal(marked.length, spans.length, JSON.stringify(source))
    marked.forEach((token, at) => assert.ok(token.line >= spans[at]![0] && token.line <= spans[at]![1], JSON.stringify(source)))
  }
})

test('a lazy directive line that is text keeps the container around it', () => {
  const below = [['>', 'operator'], ['-', 'operator']]
  assert.deepEqual(pieces('> - a\n{{ f }}\n> - b\n> - c'), [...below, ...below, ...below])
  assert.deepEqual(pieces('> - a\nyes\n{{ f }}\nno\n> - b'), [...below, ...below])
  assert.deepEqual(pieces('> 1. a\n{{ f }}\n> 2. *b*').slice(-3), [['>', 'operator'], ['2.', 'operator'], ['*b*', 'keyword']])
  // A marker of the paragraph's own text is still text.
  assert.deepEqual(pieces('> - a\n{{ f }}\n- b\n> - c'), [...below, ...below])
  // A lazy `>` does not repeat a quote that opens behind the list marker.
  assert.deepEqual(pieces('- > a\n  {{ f }}\n> # b\n- c'), [['-', 'operator'], ['>', 'operator'], ['-', 'operator']])
})

test('a comment opened on a directive line that is text stays open across the lines of its paragraph', () => {
  const comment = [['{% b” }}', 'comment'], ['> *not bold*', 'comment'], ['%}', 'comment']]
  assert.deepEqual(pieces('- a\n{{ “a {% b” }}\n> *not bold*\n%} end'), [['-', 'operator'], ...comment])
  assert.deepEqual(pieces('- a\n{{ “a {% b” }}\n> *not bold*\n%} *c*\n- d'), [['-', 'operator'], ...comment, ['*c*', 'keyword'], ['-', 'operator']])
  assert.deepEqual(pieces('> - a\n*b*{{ “a {% b” }}\n> *not bold*\n%} end\n> - c'),
    [['>', 'operator'], ['-', 'operator'], ['*b*', 'keyword'], comment[0], ['>', 'operator'], ['*not bold*', 'comment'], comment[2], ['>', 'operator'], ['-', 'operator']])
  // One that never closes ends with its paragraph.
  assert.deepEqual(pieces('- a\n{{ “a {% b” }}\n- *c*').slice(-2), [['-', 'operator'], ['*c*', 'keyword']])
})

test('a lazy directive line that is text changes nothing below its paragraph, in any container and with anything open', () => {
  const at = (source: string, from: number) => semanticTokens(source).filter((token) => token.line >= from)
    .map((token) => [token.line - from, token.character, token.length, token.type])
  const containers = ['> ', '- ', '1. ', '- [ ] ', '-{.k} ', '> - ', '> 1. ', '> > ', '- - ', '- > ', '> - [ ] ', '[^n]: ']
  const directives = ['{{ f }}', '{{ f #S }}  ', '{{ “a {% b” }}', '*b*{{ “a {% b” }}', '{{ “a *b” }}', '{{ “a /b” }}', '{{ “a ``b” }}', '{{ “a [b” }}']
  const lines = ['', 'c', '> *c*', 'c %} *d*', '- c', 'c* /d/']
  const nexts = ['> - e', '- e', '> 2. e', '\n> e', '  - e', '> # e', '\n{{ g }}', '```\ne\n```']
  let compared = 0
  for (const open of ['', '::: note\n']) for (const container of containers) for (const directive of directives) for (const line of lines) {
    const head = `${open}${container}a`
    const text = `${head}\n${directive}${line && `\n${line}`}`
    for (const next of nexts) {
      const source = `${text}\n${next}\n`
      const first = text.split('\n').length
      const paragraphs: number[] = []
      let run = false
      walkNodes(resolvedDocument(source), (node) => {
        if (node.type === 'paragraph' && node.pos!.startLine === head.split('\n').length) {
          paragraphs.push(node.pos!.endLine!)
          run = (node.children as typeof node[]).some(({ type, pos }) => (type === 'comment' || type === 'strong') && pos!.endLine! > pos!.startLine!)
        }
      })
      if (paragraphs[0] !== first) continue
      compared++
      // Outside an open comment or bold run, a line that repeats the quote prefix is read as the grammar reads any such line.
      const plain = line.startsWith('>') && container.startsWith('>') && !run ? `${head}\n> x` : head
      assert.deepEqual(at(source, first), at(`${plain}\n${next}\n`, plain.split('\n').length), JSON.stringify(source))
    }
  }
  assert.ok(compared > 1000, String(compared))
})

test('the text of a paragraph with a directive line is read as text on every line', () => {
  const mark = ['>', 'operator']
  assert.deepEqual(pieces('> a\n> {.x}\n> {{ f }}'), [mark, mark, mark])
  assert.deepEqual(pieces('> a {{ f }}\n> {#id}\n> *b*'), [mark, mark, mark, ['*b*', 'keyword']])
  assert.deepEqual(pieces('> a\n> %% c\n> {{ f }}'), [mark, mark, ['%% c', 'comment'], mark])
  assert.deepEqual(pieces('- > a\n  > *b*\n  > {{ f }}').slice(2), [mark, ['*b*', 'keyword'], mark])
  // A bare `>` is text here and ends nothing.
  assert.deepEqual(pieces('a\n>\n# *b* {{ f }}'), [['*b*', 'keyword']])
  assert.deepEqual(pieces('a {{ f }}\n>\n> b'), [])
  assert.deepEqual(pieces('a\n>%% cc *x*\n{{ f }}'), [['*x*', 'keyword']])
  assert.deepEqual(pieces('> a\n>*b*{{ f }}'), [mark, ['*b*', 'keyword']])
  // Without a quote around the paragraph its `>` is text.
  assert.deepEqual(pieces('- a\n{{ f }}\n> b'), [['-', 'operator']])
  assert.ok(!pieces('[^1]: a\n{{ f }}\n> b').some(([text]) => text === '>'))
})

test('an opener that nothing closes ends at its line', () => {
  for (const [source, line] of [['- costs 2 *3\n  {{ f }}\n  more text\n\nend', 1], ['1. *o\n{{ f }}\nq', 1], ['- a {% c\n  {{ f }}\n  d', 1], ['p\n{{ “a *b” }}\nq r', 2]] as const) {
    assert.deepEqual(semanticTokens(source).filter((token) => token.line >= line), [], source)
  }
})

test('blocks around a paragraph with a directive line keep their tokens', () => {
  const mark = ['>', 'operator']
  const item = [mark, ['-', 'operator']]
  assert.deepEqual(pieces('> - a {{ f }}\n> %% c\n> - [x] b').slice(-3), [...item, ['[x]', 'keyword']])
  assert.deepEqual(pieces('> - a\n> # b\n> {{ f }}'), [...item, mark, mark])
  assert.deepEqual(pieces('![pic](u)\n^ Example\n  {{ f }}'), [['![pic](u)', 'string'], ['^', 'operator']])
  const div = [[':::', 'operator'], ['note', 'type'], [':::', 'operator']]
  assert.deepEqual(pieces('{{ two words }}\n::: note\ntext\n:::'), div)
  assert.deepEqual(pieces('p\n{{ f }}\n::: note\ntext\n:::'), div)
  // A lazy `>` ends no quote in an item, also below the line that holds the list marker.
  assert.deepEqual(pieces('- > a\n  >\n  > b\n> - {{ f }}\n- [ ] c\n- d').slice(-3), [['-', 'operator'], ['[ ]', 'keyword'], ['-', 'operator']])
  assert.deepEqual(pieces('1. > # h\n   > b {{ f }}\n> - x\n2. c').slice(-1), [['2.', 'operator']])
  assert.deepEqual(pieces('  > a\n> b {{ f }}'), [mark, mark])
  assert.deepEqual(pieces('> q\n^ Cap {{ f }}\n  > x'), [mark, ['^', 'operator']])
  // A byte order mark is no part of the line.
  assert.deepEqual(pieces('\uFEFF- a\n{{ f }}\n- b'), [['-', 'operator'], ['-', 'operator']])
  assert.deepEqual(pieces('\uFEFF> a\n> {{ f }}\n> *b*'), [mark, mark, mark, ['*b*', 'keyword']])
})
