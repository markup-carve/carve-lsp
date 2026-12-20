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
