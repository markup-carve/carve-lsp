import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeCarve } from './analyze.js'
import { DiagnosticSeverity } from 'vscode-languageserver-types'
import { tableDiagnostics } from './table-diagnostics.js'

const ARITY_ON = { lint: { severities: { 'table-column-arity': 'warning' as const } } }
const codes = (source: string, options?: Parameters<typeof analyzeCarve>[1]) =>
  analyzeCarve(source, options).diagnostics.map((item) => item.code).filter((code) => String(code).startsWith('table-'))

test('reports each #1344 table diagnostic once, from the engine or this pass', () => {
  // 0.2 C2-B-171, C2-B-182: the 0.1.13 `|=>` and `|>` prefixes are cell text, so the shapes use the braced
  // marks, and padding is a block glued to a mark (lint-rules.json `table-marker-run-padding`).
  // `table-column-arity` is a style rule 0.2.3 lint keeps off until a severity opts in.
  assert.deepEqual(codes('{aligns="left" widths="60,50"}\n|={>} Head |= Other |\n|{.c}>body | x |\n', ARITY_ON).sort(),
    ['table-column-arity', 'table-column-overlap', 'table-marker-run-padding', 'table-width-total'])
  assert.deepEqual(codes('| x |{.a}<c |{.b}>d |\n'), ['table-marker-run-padding', 'table-marker-run-padding'])
})

test('the surplus arity check follows the engine rule opt-in', () => {
  const surplus = '{aligns="left,right,center"}\n| a | b |\n'
  assert.deepEqual(codes(surplus), [])
  assert.deepEqual(codes(surplus, { lint: { severities: { 'table-column-arity': 'off' } } }), [])
  const [arity, ...rest] = analyzeCarve(surplus, ARITY_ON).diagnostics.filter((item) => item.code === 'table-column-arity')
  assert.equal(rest.length, 0)
  assert.equal(arity?.severity, DiagnosticSeverity.Warning)
  assert.deepEqual(arity?.range.start, { line: 0, character: 1 })
})

test('the arity check reads the attributes that take effect, fence openers included', () => {
  const surplus = (source: string) => analyzeCarve(source, ARITY_ON).diagnostics
    .filter((item) => item.code === 'table-column-arity').map((item) => [item.range.start, item.message])
  assert.deepEqual(surplus('```csv {table aligns="left,right,center"}\na,b\n1,2\n```\n'),
    [[{ line: 0, character: 14 }, 'aligns has 3 entries for a 2-column table.']])
  assert.deepEqual(surplus('> ```csv {table widths="1,2,3"}\n> a,b\n> ```\n'),
    [[{ line: 0, character: 16 }, 'widths has 3 entries for a 2-column table.']])
  // The opener's block and a later attribute line override the surplus value above them.
  assert.deepEqual(surplus('{aligns="left,right,center"}\n```csv {table aligns="right,left"}\na,b\n```\n'), [])
  assert.deepEqual(surplus('{aligns="left,right,center"}\n{aligns="right,left"}\n| a | b |\n'), [])
  assert.deepEqual(surplus('- ```csv {table aligns="left,right,left"}\n  a,b\n  ```\n'),
    [[{ line: 0, character: 16 }, 'aligns has 3 entries for a 2-column table.']])
  // Only the keys themselves count: not a prefixed key, not text in a quoted value.
  assert.deepEqual(surplus('```csv {table data-widths="1,2,3"}\na,b\n```\n'), [])
  assert.deepEqual(surplus('{title="aligns=1,2,3"}\n| a | b |\n'), [])
  assert.deepEqual(surplus('```csv "{aligns=1,2,3}" {table}\na,b\n```\n'), [])
  // Keys merge in any case and keep the first spelling; only lowercase keys are read.
  assert.deepEqual(surplus('```csv {table aligns=left,right ALIGNS=right,left,right}\na,b\n```\n'),
    [[{ line: 0, character: 32 }, 'aligns has 3 entries for a 2-column table.']])
  assert.deepEqual(surplus('{ALIGNS=right,left,left}\n| a | b |\n'), [])
  assert.deepEqual(surplus('```csv {table ALIGNS aligns=left,left,left}\na,b\n```\n'), [])
  assert.deepEqual(surplus('```csv {table aligns}\n```\n'), [])
  // An invalid list is ignored by the table and reported as table-attribute-invalid alone.
  assert.deepEqual(surplus('```csv {table aligns=left,right,bogus}\na,b\n```\n'), [])
  assert.deepEqual(surplus('{aligns=left,right,bogus widths=1,2,3}\n| a | b |\n'),
    [[{ line: 0, character: 25 }, 'widths has 3 entries for a 2-column table.']])
  assert.deepEqual(analyzeCarve('```csv {table aligns=left,right,bogus}\na,b\n```\n',
    { lint: { severities: { 'table-column-arity': 'warning', 'table-attribute-invalid': 'off' } } }).diagnostics, [])
  // Only spaces and tabs pad an opener: after a nonbreaking space the run is text.
  assert.deepEqual(surplus('{table}\n```csv {aligns=left,left,left}\u00a0\na,b\n```\n'), [])
  // A run the parser rejects counts for nothing; a BOM before a first-line opener is no obstacle.
  assert.deepEqual(surplus('{table}\n```csv extra {aligns=left,right,left}\na,b\n```\n'), [])
  assert.deepEqual(surplus('\uFEFF```csv {table aligns=left,right,left}\na,b\n```\n'),
    [[{ line: 0, character: 15 }, 'aligns has 3 entries for a 2-column table.']])
  assert.deepEqual(surplus('```csv {table aligns=""}\n```\n'), [])
  assert.deepEqual(surplus('-{ALIGNS} {aligns=left,left,left}\n  | a | b |\n'),
    [[{ line: 0, character: 11 }, 'aligns has 3 entries for a 2-column table.']])
  // A comment line sets nothing; the opener may sit indented below its attributes.
  assert.deepEqual(surplus('{aligns=left,right,left}\n%% {aligns=right,left}\n| a | b |\n'),
    [[{ line: 0, character: 1 }, 'aligns has 3 entries for a 2-column table.']])
  assert.deepEqual(surplus('{.x}\n  ```csv {table aligns=left,right,left}\n  a,b\n  ```\n'),
    [[{ line: 1, character: 16 }, 'aligns has 3 entries for a 2-column table.']])
  assert.deepEqual(surplus('```csv {width=50% table aligns=left,right,left}\na,b\n```\n'),
    [[{ line: 0, character: 24 }, 'aligns has 3 entries for a 2-column table.']])
  assert.deepEqual(surplus('{aligns="left,right,center"}\n{data-aligns="left,right"}\n| a | b |\n'),
    [[{ line: 0, character: 1 }, 'aligns has 3 entries for a 2-column table.']])
})

test('flags more positional entries than columns', () => {
  const [arity] = tableDiagnostics('{aligns="left,right,center"}\n| a | b |\n')
  assert.equal(arity?.code, 'table-column-arity')
  assert.deepEqual(arity?.range, { start: { line: 0, character: 1 }, end: { line: 0, character: 27 } })
})

test('reads tables from the AST: code spans, quotes, fences and comments', () => {
  // A pipe in a code span is cell content, not a column.
  assert.equal(tableDiagnostics('{aligns="left,right"}\n| a | `x|y` |\n').length, 0)
  assert.equal(tableDiagnostics('> {aligns="left,right,center"}\n> | a | b |\n')[0]?.range.start.character, 3)
  assert.deepEqual(tableDiagnostics('```\n{aligns="left,right,center"}\n| a | b |\n```\n'), [])
  assert.deepEqual(tableDiagnostics('%%%\n{aligns="left,right,center"}\n| a | b |\n%%%\n'), [])
  assert.deepEqual(codes('```\n| x |<c |\n```\n'), [])
})
