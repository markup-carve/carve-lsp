import assert from 'node:assert/strict'
import test from 'node:test'
import { definitionRequest } from './definition-request.js'
import type { IncludeOptions } from './includes.js'
import { referencesRequest } from './references-request.js'
import { renameRequest } from './rename-request.js'
import { workspaceGraph } from './workspace-graph.js'
import { WorkspaceIndex } from './workspace-index.js'

const root = 'file:///book/root.crv'
const child = 'file:///book/child.crv'
const contents = 'See </#X>.'
const pos = { line: 0, character: 7 }

function workspace(source: string) {
  const index = new WorkspaceIndex()
  index.update(root, source, 1)
  index.update(child, contents, 1)
  const reads: string[] = []
  const includesFor = (uri: string): IncludeOptions => ({
    sourcePath: new URL(uri).pathname, includeRoot: '/book',
    resolver: name => {
      reads.push(name)
      const id = '/book/' + name
      const source = name === 'mid.txt' ? '{{ child.crv }}\n\n{{ notes.txt }}' : name === 'child.crv' ? contents : '# X'
      return { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source) }
    },
  })
  const definition = () => definitionRequest(index, child, contents, pos, undefined, undefined, undefined, includesFor)
  const graph = () => workspaceGraph(index, { includesFor })
  return { index, reads, includesFor, definition, graph }
}

test('a BOM before a fence does not hide a later dependency', () => {
  const { graph, definition } = workspace('\uFEFF~~~\r\ncode\r\n~~~\r\n\r\n{{ child.crv }}\r\n\r\n{#X}\r\n| t |\r\n^ Table #: T')
  assert.equal(graph().edges.find(edge => edge.kind === 'include')?.to, child)
  assert.equal(definition()?.uri, root)
})

test('external targets support navigation and keep competing parents ambiguous', () => {
  const { index, graph, definition, includesFor } = workspace('{{ mid.txt }}')
  assert.equal(definition()?.uri, 'file:///book/notes.txt')
  assert.equal(graph().edges.find(edge => edge.from === child)?.to, 'file:///book/notes.txt')
  assert.equal(renameRequest(index, child, contents, pos, 'Z', undefined, includesFor), null)
  index.update('file:///book/other.crv', '{{ child.crv }}\n\n# X', 1)
  assert.equal(definition(), null)
})

test('graph skips an inactive disk alias when other files have braces', () => {
  const { index, includesFor } = workspace('# X')
  const alias = 'file:///link/child.crv'
  index.update(alias, contents, 'disk:1')
  index.update('file:///book/other.crv', '{{ $snippet }}', 1)
  const graph = workspaceGraph(index, { includesFor, canonical: uri => uri.replace('/link/', '/book/'), openUris: [child] })
  assert.deepEqual(graph.edges.filter(edge => edge.kind === 'reference' && edge.key === 'X').map(edge => edge.from), [child])
})

test('unrelated code listings require no resolver calls during anchor requests', () => {
  const { index, reads, includesFor, definition } = workspace('# X')
  for (let i = 0; i < 500; i++) index.update(`file:///book/${i}.crv`, '{{ sample.ts @code }}', 1)
  assert.equal(definition()?.uri, root)
  assert.equal(referencesRequest(index, child, contents, pos, { includeDeclaration: true }, undefined, { includesFor })?.length, 2)
  assert.ok(renameRequest(index, child, contents, pos, 'Z', undefined, includesFor))
  assert.equal(reads.length, 0)
})
