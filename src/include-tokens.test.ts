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

test('include tokens appear only on lines where the engine reads an include', () => {
  const directives = ['{{ f.crv }}', '{{ f.crv#S }}', '{{ "a b.crv" }}', '{{ f.crv @lines:1-2 }}', '{{f.crv}}', '{{ f.crv @1 }}']
  const hosts = ['X', 'x X', 'X y', 'X{.a}', 'X %% c', '# X', '| X |', '^ X', ': X', ':: X', '*X*', '[X](u)', 'X X', '{.a}\nX',
    'p\nX', 'X\np', 'p\n\nX', 'X\nX', '```\nX\n```', '::: note\nX\n:::', '- a\n  X', '[^a]: X', '- [ ] X', '# h\nX', 'T\n: d\n\n  X']
  const prefixes = ['', '  ', '\t', '> ', '>', '- ', '1. ', '> - ', '+ ']
  for (const directive of directives) for (const host of hosts) for (const prefix of prefixes) {
    const source = host.replaceAll('X', directive).split('\n').map((line) => prefix + line).join('\n')
    const engine = new Set<number>()
    walkNodes(resolvedDocument(source), (node) => {
      if (node.type === 'include') engine.add(node.pos!.endLine! - 1)
    })
    const lines = source.split('\n')
    for (const token of semanticTokens(source)) {
      if (token.type !== 'keyword' || lines[token.line]!.slice(token.character, token.character + token.length) !== '{{') continue
      assert.ok(engine.has(token.line), JSON.stringify(source))
    }
  }
})
