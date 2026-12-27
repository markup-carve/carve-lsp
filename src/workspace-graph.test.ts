import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkspaceIndex } from './workspace-index.js'
import { backlinks, generatedNavigation, rebuildImpact, workspaceGraph } from './workspace-graph.js'

test('builds semantic, citation, asset, link, and include edges', () => {
  const index = new WorkspaceIndex()
  index.update('file:///ws/a.crv', '{#intro}\n# Introduction\n\n[@doe]: Source\n', 1)
  index.update('file:///ws/b.crv', 'See </#intro> [@doe].\n![Plot](plot.svg)\n[Next](c.crv)\n{{ "a.crv" }}\n', 1)
  index.update('file:///ws/c.crv', '# Next\n', 1)

  const graph = workspaceGraph(index)
  assert.deepEqual(graph.edges.map(({ kind, to }) => ({ kind, to })), [
    { kind: 'reference', to: 'file:///ws/a.crv' },
    { kind: 'citation', to: 'file:///ws/a.crv' },
    { kind: 'asset', to: null },
    { kind: 'document-link', to: 'file:///ws/c.crv' },
    { kind: 'include', to: 'file:///ws/a.crv' },
  ])
  assert.equal(graph.unresolved[0]?.key, 'plot.svg')
  assert.equal(backlinks(index, 'file:///ws/a.crv').length, 3)
})

test('generates navigation and computes transitive rebuild impact', () => {
  const index = new WorkspaceIndex()
  index.update('file:///ws/a.crv', '# Start\n', 1)
  index.update('file:///ws/b.crv', '{{ a.crv }}\n', 1)
  index.update('file:///ws/c.crv', '[B](b.crv)\n', 1)

  assert.deepEqual(generatedNavigation(index), [{
    uri: 'file:///ws/a.crv', id: 'Start', title: 'Start', line: 0,
  }])
  assert.deepEqual(rebuildImpact(index, 'file:///ws/a.crv'), ['file:///ws/b.crv', 'file:///ws/c.crv'])
})

test('a link destination is read as a URL path', () => {
  const index = new WorkspaceIndex()
  index.update('file:///ws/My%20Book.crv', '# Book\n', 1)
  index.update('file:///ws/My%2520Book.crv', '# Literal\n', 1)
  index.update('file:///ws/chapter.crv', '# Chapter\n', 1)
  index.update('file:///ws/main.crv', '[A](My%20Book.crv)\n\n[B](chapter.crv?v=1#Chapter)\n\n[top](?v=2)\n', 1)
  assert.deepEqual(workspaceGraph(index).edges.map(({ key, to }) => ({ key, to })), [
    { key: 'My%20Book.crv', to: 'file:///ws/My%20Book.crv' },
    { key: 'chapter.crv?v=1#Chapter', to: 'file:///ws/chapter.crv' },
  ])
  for (const name of ['My%20Book', 'chapter']) assert.deepEqual(rebuildImpact(index, `file:///ws/${name}.crv`), ['file:///ws/main.crv'])
})

test('an include path is a file name, not a URL', () => {
  const index = new WorkspaceIndex()
  index.update('file:///ws/a%2520b.crv', 'x\n', 1)
  index.update('file:///ws/main.crv', '{{ a%20b.crv }}\n', 1)
  assert.deepEqual(rebuildImpact(index, 'file:///ws/a%2520b.crv'), ['file:///ws/main.crv'])
})

test('a reference depends on the file its definition names', () => {
  const index = new WorkspaceIndex()
  index.update('file:///ws/chapter.crv', '# Chapter\n', 1)
  index.update('file:///ws/main.crv', '[Chapter][ref] ![Plot][pic]\n\n[ref]: chapter.crv\n[pic]: plot.svg\n', 1)
  assert.deepEqual(workspaceGraph(index).edges.filter(({ kind }) => kind !== 'reference').map(({ kind, key, to, range }) => ({ kind, key, to, at: range.start })), [
    { kind: 'asset', key: 'plot.svg', to: null, at: { line: 0, character: 15 } },
    { kind: 'document-link', key: 'chapter.crv', to: 'file:///ws/chapter.crv', at: { line: 0, character: 0 } },
  ])
  assert.deepEqual(rebuildImpact(index, 'file:///ws/chapter.crv'), ['file:///ws/main.crv'])
  assert.deepEqual(workspaceGraph(index).unresolved.map(({ key }) => key), ['plot.svg'])
})

test('an image on disk is a resolved dependency, a missing one is not', () => {
  const index = new WorkspaceIndex()
  const image = 'file:///ws/images/diagram.png'
  index.update('file:///ws/a.crv', '![Plot](images/diagram.png) ![Gone](images/gone.png)\n', 1)
  index.update('file:///ws/b.crv', '[A](a.crv)\n', 1)
  const options = { exists: (uri: string) => uri === image }
  assert.deepEqual(workspaceGraph(index, options).unresolved.map(({ key }) => key), ['images/gone.png'])
  assert.deepEqual(backlinks(index, image, options).map(({ from }) => from), ['file:///ws/a.crv'])
  assert.deepEqual(rebuildImpact(index, image, options), ['file:///ws/a.crv', 'file:///ws/b.crv'])
})

test('an included reference takes its destination from the file that defines it', () => {
  const files: Record<string, string> = {
    '/ws/main.crv': '[ref]: a.crv\n\n{{ sub/ch.crv }}\n', '/ws/sub/ch.crv': '[Go][ref] [Own][own]\n\n[own]: b.crv\n',
    '/ws/a.crv': '# A\n', '/ws/sub/b.crv': '# B\n',
  }
  const index = new WorkspaceIndex()
  for (const [at, source] of Object.entries(files)) index.update('file://' + at, source, 1)
  const resolver = (target: string) => ({ ok: true as const, id: '/ws/' + target, source: files['/ws/' + target]!, bytes: 1, watch: '/ws/' + target })
  const edges = workspaceGraph(index, {
    includesFor: (uri) => uri === 'file:///ws/main.crv' ? { resolver, sourcePath: '/ws/main.crv', includeRoot: '/ws' } : undefined,
  }).edges.filter(({ kind }) => kind === 'document-link')
  assert.deepEqual(edges.map(({ from, to }) => [from, to]), [
    ['file:///ws/sub/ch.crv', 'file:///ws/a.crv'], ['file:///ws/sub/ch.crv', 'file:///ws/sub/b.crv'],
  ])
})

test('a network path is no file of the workspace', () => {
  const index = new WorkspaceIndex()
  index.update('file:///ws/a.crv', '{{ //example.org/a.crv }}\n\n![plot][cdn] [x](//example.org/a.crv)\n\n[cdn]: //cdn.example.org/plot.svg\n', 1)
  assert.deepEqual(workspaceGraph(index).edges.filter(({ kind }) => kind !== 'reference'), [])
})
