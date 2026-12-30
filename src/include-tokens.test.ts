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
