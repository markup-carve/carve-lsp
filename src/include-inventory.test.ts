import test from 'node:test'
import assert from 'node:assert/strict'
import type { IncludeOptions } from './includes.js'
import { renameRequest } from './rename-request.js'
import { workspaceGraph } from './workspace-graph.js'
import { WorkspaceIndex } from './workspace-index.js'

const a = 'file:///ws/a.crv'
const b = 'file:///ws/b.crv'

const includesFor = (uri: string): IncludeOptions => ({
  sourcePath: new URL(uri).pathname, includeRoot: '/ws',
  resolver: name => ({ ok: false, id: '/ws/' + name, denial: 'not-found' }),
})

test('an invalid include keeps a rename inside its own file (#798)', () => {
  const heading = '# X'
  const directives = ['{{ bad.crv @lines:10-1 }}', '> {{ bad.crv @lines:10-1 }}', '{{ bad.crv @code:js @lines:10-1 }}']
  for (const directive of directives) {
    const usage = directive + '\n\n</#X>'
    const index = new WorkspaceIndex()
    index.update(a, heading, 1)
    index.update(b, usage, 1)
    const graph = workspaceGraph(index, { includesFor })
    assert.deepEqual(graph.edges.map(edge => [edge.kind, edge.to]), [['reference', null]], directive)
    const fromHeading = renameRequest(index, a, heading, { line: 0, character: 2 }, 'Y', includesFor(a), includesFor)
    assert.deepEqual(Object.keys(fromHeading?.changes ?? {}), [a], directive)
    const fromUsage = renameRequest(index, b, usage, { line: 2, character: 3 }, 'Y', includesFor(b), includesFor)
    assert.equal(fromUsage?.changes?.[a], undefined, directive)
  }
})

test('braces without an include never ask for include options (#798)', () => {
  const sources = ['{{ name }', 'Use `{{ a.crv }}` here.', '```\n{{ a.crv }}\n```', '%%%\n{{ a.crv }}\n%%%', 'Text \\{{ a.crv }}']
  for (const source of sources) {
    const index = new WorkspaceIndex()
    index.update(a, '# X', 1)
    index.update(b, source, 1)
    const asked: string[] = []
    workspaceGraph(index, { includesFor: uri => { asked.push(uri); return includesFor(uri) } })
    assert.deepEqual(asked, [], source)
  }
})

test('aliases under two roots keep dependencies in source order (#798)', () => {
  const real = 'file:///outside/top.crv'
  const aliases = ['file:///a/top.crv', 'file:///z/top.crv']
  const source = 'Text\n{{ missing.crv }}\n{{ ch.crv }}\n\n[one](gone.crv) [two](/a/ch.crv)'
  const index = new WorkspaceIndex()
  for (const [i, uri] of aliases.entries()) index.update(uri, source, `disk:${i + 1}`)
  index.update('file:///a/ch.crv', '# Child', 1)
  const graph = workspaceGraph(index, {
    canonical: uri => aliases.includes(uri) ? real : uri,
    includesFor: uri => ({ ...includesFor(uri), includeRoot: uri.startsWith('file:///a/') ? '/a' : '/z' }),
  })
  assert.deepEqual(graph.edges.map(edge => [edge.kind, edge.key]), [
    ['document-link', 'gone.crv'], ['document-link', '/a/ch.crv'], ['include', 'missing.crv'], ['include', 'ch.crv'],
  ])
})
