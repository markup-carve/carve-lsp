import assert from 'node:assert/strict'
import test from 'node:test'
import { definitionRequest } from './definition-request.js'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'

// #740: the default render escapes an `=html` raw block into `<pre id="x">`, so its block id is a fragment target.
const uri = 'file:///d.crv'

function ask(source: string, usage: { line: number, character: number }, declaration: { line: number, character: number }) {
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  return {
    definition: definitionRequest(index, uri, source, usage)?.range.start.line ?? null,
    references: referencesRequest(index, uri, source, declaration, { includeDeclaration: false })?.map((location) => location.range.start.line) ?? null,
  }
}

test('a fragment link reaches the block id of an =html raw block (#740)', () => {
  assert.deepEqual(ask('{#x}\n```=html\n<b>x</b>\n```\n\n[go](#x)\n', { line: 5, character: 6 }, { line: 0, character: 2 }), { definition: 1, references: [5] })
})

test('an =html raw block inside a quote anchors its id too', () => {
  assert.deepEqual(ask('> {#x}\n> ```=html\n> <b>x</b>\n> ```\n\n[go](#x)\n', { line: 5, character: 6 }, { line: 0, character: 4 }), { definition: 1, references: [5] })
})

test('an earlier paragraph with the id still wins over the =html raw block', () => {
  const source = '{#x}\npara\n\n{#x}\n```=html\n<b>x</b>\n```\n\n[go](#x)\n'
  assert.equal(ask(source, { line: 8, character: 6 }, { line: 0, character: 2 }).definition, 1)
})

test('a raw block the render drops anchors nothing', () => {
  assert.deepEqual(ask('{#x}\n```=latex\n\\x\n```\n\n[go](#x)\n', { line: 5, character: 6 }, { line: 0, character: 2 }), { definition: null, references: null })
})
