import assert from 'node:assert/strict'
import test from 'node:test'
import { WorkspaceIndex } from './workspace-index.js'
import { prepareRenameRequest, renameRequest } from './rename-request.js'
import { referencesRequest } from './references-request.js'

const a = 'file:///book/a.crv'
const b = 'file:///book/b.crv'
const c = 'file:///book/c.crv'
const d = 'file:///book/d.crv'
const id = '/book/d.crv'
const includesFor = (uri: string) => uri === c ? {
  includeRoot: '/book', sourcePath: '/book/c.crv',
  resolver: () => ({ ok: true as const, id, watch: id, source: '# X', bytes: 3 }),
} : undefined

test('NFC rename leaves a standalone inline fragment owner intact (#769)', () => {
  const index = new WorkspaceIndex()
  index.update(a, '# Café', 1)
  index.update(b, '[A]{id="Café"} and [go](#Café)', 1)
  const source = '</#Cafe\u0301>'
  index.update(c, source, 1)
  const edit = renameRequest(index, c, source, { line: 0, character: 3 }, 'New')
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), [a, c])
})

test('implicit references initialize the merge even without explicit usages (#785)', () => {
  const index = new WorkspaceIndex()
  index.update(c, '{{ d.crv }}\n\n[go][X]', 1)
  index.update(d, '# X', 1)
  const refs = referencesRequest(index, d, '# X', { line: 0, character: 2 },
    { includeDeclaration: false }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.uri), [c])
})

test('nested crossref punctuation and key search the same merge group (#769)', () => {
  const index = new WorkspaceIndex()
  const source = '# See </#X>'
  index.update(a, source, 1)
  index.update(b, '# X', 1)
  index.update(c, '{{ d.crv }}\n\n</#X>', 1)
  index.update(d, '# X', 1)
  for (const character of [6, 9]) {
    const refs = referencesRequest(index, a, source, { line: 0, character },
      { includeDeclaration: true }, undefined, { includesFor })
    assert.deepEqual(refs?.map(ref => ref.uri).sort(), [a, b])
  }
})

test('local nested preparation avoids a workspace token scan with unrelated includes (#791)', () => {
  const index = new WorkspaceIndex()
  const source = '[go </#X>][]\n\n# X'
  index.update(a, source, 1)
  index.update(c, '{{ d.crv }}', 1)
  index.update(d, '# X', 1)
  const tokens = index.tokens.bind(index)
  index.tokens = (uri, opaque) => {
    assert.ok(uri)
    return tokens(uri, opaque)
  }
  assert.equal(prepareRenameRequest(index, a, source, { line: 0, character: 7 },
    undefined, { includesFor })?.placeholder, 'X')
})
