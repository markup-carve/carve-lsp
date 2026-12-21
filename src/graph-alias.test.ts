import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkspaceIndex } from './workspace-index.js'
import { backlinks, rebuildImpact, workspaceGraph } from './workspace-graph.js'

test('file edges use the indexed alias only when it exists (#789)', () => {
  const index = new WorkspaceIndex()
  const top = 'file:///real/top.crv'
  const child = 'file:///link/child.crv'
  index.update(top, '{{ child.crv }}\n\n[x](child.crv) ![y](child.crv) ![z](absent.svg)', 1)
  index.update(child, '# Child', 1)
  const options = { canonical: (uri: string) => uri.replace('/link/', '/real/') }
  assert.equal(workspaceGraph(index).unresolved.length, 4)
  assert.deepEqual(workspaceGraph(index, options).unresolved.map(e => e.key), ['absent.svg'])
  assert.deepEqual(backlinks(index, child, options).map(e => e.kind), ['asset', 'document-link', 'include'])
  assert.deepEqual(rebuildImpact(index, child, options), [top])
})

test('disk links use the physical directory in either read order', () => {
  const index = new WorkspaceIndex()
  const real = 'file:///book/root.crv'
  const alias = 'file:///link/root.crv'
  const child = 'file:///book/child.crv'
  const options = { canonical: (uri: string) => uri === alias ? real : uri }
  index.update(child, '# Child', 'disk:1')
  for (const [i, uri] of [real, alias, real].entries()) {
    index.update(uri, '[go](child.crv) ![image](child.crv)', 'disk:' + (i + 2))
    assert.deepEqual(backlinks(index, child, options).map(edge => edge.kind), ['asset', 'document-link'])
    assert.deepEqual(rebuildImpact(index, child, options), [uri])
  }
})
