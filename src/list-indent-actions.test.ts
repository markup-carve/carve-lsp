import assert from 'node:assert/strict'
import test from 'node:test'
import { listIndentCodeActions } from './list-indent-actions.js'
import { listIndentEdits } from './format.js'

const uri = 'file:///list.crv'

test('offers Nest list item under a previous sibling', () => {
  const source = '- a\n- b\n'
  const actions = listIndentCodeActions(uri, source, 1)
  assert.deepEqual(actions.map((action) => action.title), ['Nest list item'])
  assert.deepEqual(actions[0]!.edit!.changes![uri], listIndentEdits(source, 1, 'indent'))
})

test('offers Un-nest list item on a nested item', () => {
  const source = '- a\n  - b\n'
  assert.deepEqual(listIndentCodeActions(uri, source, 1).map((action) => action.title), ['Un-nest list item'])
})

test('offers both when the item can move either way', () => {
  const source = '- a\n  - b\n  - c\n'
  assert.deepEqual(listIndentCodeActions(uri, source, 2).map((action) => action.title), ['Nest list item', 'Un-nest list item'])
})

test('offers nothing on the first top-level item or outside a list', () => {
  assert.deepEqual(listIndentCodeActions(uri, '- a\n- b\n', 0), [])
  assert.deepEqual(listIndentCodeActions(uri, 'text\n', 0), [])
})

test('offers it on a quoted and on a bare marker line', () => {
  assert.deepEqual(listIndentCodeActions(uri, '> - a\n> - b\n', 1).map((action) => action.title), ['Nest list item'])
  assert.deepEqual(listIndentCodeActions(uri, '1. a\n2. \n', 1).map((action) => action.title), ['Nest list item'])
})
