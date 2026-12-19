import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeCarve } from './analyze.js'

const ARITY_ON = { lint: { severities: { 'table-column-arity': 'warning' as const } } }
const FENCE = '```csv {table aligns=left,right,center}\na,b\n```\n'
const arity = (source: string) => analyzeCarve(source, ARITY_ON).diagnostics.filter((d) => d.code === 'table-column-arity').length

test('lint control comments cover the server\'s surplus arity finding (C2-B-215, C2-B-216)', () => {
  assert.equal(arity(FENCE), 1)
  assert.equal(arity('%% carve-lint-disable-next-line table-column-arity\n' + FENCE), 0)
  assert.equal(arity('%% carve-lint-disable\n' + FENCE), 0)
  assert.equal(arity('%% carve-lint-disable table-column-arity\n%% carve-lint-enable\n' + FENCE), 1)
  assert.equal(arity('%% carve-lint-disable other-rule\n' + FENCE), 1)
})

test('a control comment behind content counts', () => {
  assert.equal(arity('Intro %% carve-lint-disable table-column-arity\n\n' + FENCE), 0)
})

test('text shaped like a control comment controls nothing', () => {
  // Two spaces after `%%`, and a control inside a code block.
  assert.equal(arity('%%  carve-lint-disable\n' + FENCE), 1)
  assert.equal(arity('```\n%% carve-lint-disable\n```\n\n' + FENCE), 1)
  assert.equal(arity('`%% carve-lint-disable` %%carve-lint-disable\n\n' + FENCE), 1)
})
