import assert from 'node:assert/strict'
import test from 'node:test'
import type { IncludeOptions } from './includes.js'
import { WorkspaceIndex } from './workspace-index.js'
import { workspaceGraph } from './workspace-graph.js'
import { prepareRenameRequest, renameRequest } from './rename-request.js'

const root = 'file:///book/top.crv'
const child = 'file:///book/child.crv'

function book(text: string, contents: string) {
  const index = new WorkspaceIndex()
  const source = `{{ child.crv }}\n\n${text}\n`
  index.update(root, source, 1)
  index.update(child, contents, 1)
  const id = '/book/child.crv'
  const includes: IncludeOptions = {
    includeRoot: '/book', sourcePath: '/book/top.crv',
    resolver: () => ({ ok: true, id, watch: id, source: contents, bytes: Buffer.byteLength(contents) }),
  }
  return { index, source, includes }
}

test('graph maps merged implicit sites back to full and collapsed labels (#785)', () => {
  for (const text of ['[Child][]', '[go][Child]', '> [go][Child]{.link}']) {
    const { index, includes } = book(text, '# Child\n')
    const graph = workspaceGraph(index, { includesFor: () => includes })
    assert.deepEqual(graph.edges.filter(edge => edge.kind === 'reference'), [
      { kind: 'reference', from: root, to: child, key: 'Child' },
    ])
  }
})

test('legacy patterns in a heading label stay out of citation edits (#786)', () => {
  for (const label of ['user@doe', 'see:@doe']) {
    const { index, source, includes } = book(`[go [@doe]][${label}]\n\n[@doe]: Entry.`, `# ${label}\n`)
    const edits = renameRequest(index, root, source, { line: 2, character: 6 }, 'B', includes)?.changes?.[root]
    assert.deepEqual(edits?.map(e => e.range.start), [{ line: 2, character: 6 }, { line: 4, character: 2 }])
  }
  for (const label of ['user@example.com', 'see:@doe']) {
    const { index, source, includes } = book(`[${label}][]`, `# ${label}\n`)
    const position = { line: 2, character: label.length - 1 }
    assert.equal(prepareRenameRequest(index, root, source, position, includes), null)
    assert.equal(renameRequest(index, root, source, position, 'B', includes), null)
  }
})

test('rename follows the included numbered target over an unrelated heading (#769)', () => {
  const { index, source, includes } = book('See </#Café>.', '{id="Café"}\n| t |\n^ Table #: T\n')
  index.update('file:///book/other.crv', '{id="Cafe\u0301"}\n# X\n', 1)
  const edit = renameRequest(index, root, source, { line: 2, character: 8 }, 'B', includes)
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), [child, root])
  index.remove(child)
  assert.equal(renameRequest(index, root, source, { line: 2, character: 8 }, 'B', includes), null)
})
