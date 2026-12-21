import test from 'node:test'
import assert from 'node:assert/strict'
import { definitionRequest } from './definition-request.js'
import { documentHighlights } from './document-highlights.js'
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

test('an invalid include adds no reads to a definition request elsewhere (#798)', () => {
  const index = new WorkspaceIndex()
  const usage = '</#X>'
  index.update(a, '# X', 1)
  index.update(b, usage, 1)
  index.update('file:///ws/c.crv', '# C', 1)
  for (const [i, option] of ['@lines:10-1', '#part @lines:10-1', '@nope:1'].entries()) {
    index.update(`file:///ws/parent${i}.crv`, `{{ missing.crv ${option} }}\n\n{{ c.crv }}`, 1)
  }
  const reads: string[] = []
  const counted = (uri: string): IncludeOptions => ({
    ...includesFor(uri), resolver: name => { reads.push(name); return { ok: false, id: name, denial: 'not-found' } },
  })
  const found = definitionRequest(index, b, usage, { line: 0, character: 3 }, counted(b), undefined, undefined, counted)
  assert.equal(found?.uri, a)
  assert.deepEqual(reads, [])
})

test('an invalid include beside a listing adds no listing reads (#798)', () => {
  for (const invalid of ['{{ a.crv @code:js @lines:10-1 }}', '{{ a.crv @lines:10-1 }}']) {
    const index = new WorkspaceIndex()
    index.update(a, '# X', 1)
    index.update(b, '{{ sample.ts @code }}\n\n' + invalid, 1)
    const reads: string[] = []
    const counted = (uri: string): IncludeOptions => ({
      ...includesFor(uri), resolver: name => { reads.push(name); return { ok: false, id: name, denial: 'not-found' } },
    })
    workspaceGraph(index, { includesFor: counted })
    const edit = renameRequest(index, a, '# X', { line: 0, character: 2 }, 'Y', counted(a), counted)
    assert.deepEqual(Object.keys(edit?.changes ?? {}), [a], invalid)
    assert.deepEqual(reads, [], invalid)
  }
})

test('an invalid include elsewhere leaves local highlights without filesystem work (#798)', () => {
  const index = new WorkspaceIndex()
  const source = '# X\n\n</#X>'
  index.update(a, source, 1)
  index.update(b, '{{ bad.crv @lines:10-1 }}', 1)
  let calls = 0
  const canonical = (uri: string) => { calls++; return uri }
  assert.equal(documentHighlights(a, source, { line: 0, character: 2 }, index, { includesFor, canonical }).length, 2)
  assert.equal(calls, 0)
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
