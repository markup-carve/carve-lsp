import { referencesRequest } from './references-request.js'
import { directives } from './incoming-files.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkspaceIndex } from './workspace-index.js'
import { documentHighlights } from './document-highlights.js'
import { prepareRenameRequest, renameRequest } from './rename-request.js'
import { workspaceGraph } from './workspace-graph.js'
import type { IncludeOptions } from './includes.js'

const a = 'file:///book/a.crv'
const b = 'file:///book/b.crv'
const c = 'file:///book/c.crv'
const alias = 'file:///link/b.crv'
const canonical = (file: string) => file === alias ? b : file

function project(first: string, second: string) {
  const index = new WorkspaceIndex()
  index.update(a, first, 1)
  index.update(b, second, 1)
  index.update(c, '# C', 1)
  const includesFor = (file: string): IncludeOptions => ({
    sourcePath: new URL(canonical(file)).pathname, includeRoot: '/book',
    resolver: name => {
      const id = '/book/' + name
      const source = name === 'b.crv' ? second : '# C'
      return { ok: true, id, watch: id, source, bytes: source.length }
    },
  })
  return { index, includesFor }
}

test('nested edges name only the active alias as source', () => {
  const { index, includesFor } = project('{{ b.crv }}', '{{ c.crv }}')
  index.update(b, 'Old', 'disk:2')
  index.update(alias, '{{ c.crv }}', 2)
  const graph = workspaceGraph(index, { includesFor, canonical, openUris: [alias] })
  assert.deepEqual(graph.edges.filter(edge => edge.to === c).map(edge => edge.from), [alias])
})

test('a depth-limited nested miss cannot invalidate a resolved direct dependency', () => {
  const { index, includesFor } = project('{{ b.crv }}', '{{ c.crv }}')
  const graph = workspaceGraph(index, { includesFor: file => ({ ...includesFor(file), maxDepth: 1 }) })
  assert.deepEqual(graph.unresolved, [])
  assert.equal(graph.edges.filter(edge => edge.from === b).length, 1)
})

test('partial inclusion and fallback share a highlight group', () => {
  const text = '</#X>\n\n</#X>'
  const { index, includesFor } = project('# X\n\n{{ b.crv @lines:1-1 }}', text)
  for (const line of [0, 2]) assert.equal(documentHighlights(b, text, { line, character: 3 }, index, { includesFor }).length, 2)
})

test('prepare checks citation ownership across all active occurrences', () => {
  const text = '[see:@doe][]\n\n[@doe]: /u'
  const { index, includesFor } = project('# see:@doe\n\n{{ b.crv }}', text)
  index.update(c, '{{ b.crv }}', 2)
  assert.equal(prepareRenameRequest(index, b, text, { line: 2, character: 2 }, undefined, { includesFor }), null)
})

test('unrelated snippet braces do not trigger realpath calls for local highlights', () => {
  const text = '# X\n\n</#X>'
  const { index, includesFor } = project(text, '{{ $snippet }}')
  let calls = 0
  documentHighlights(a, text, { line: 0, character: 2 }, index, { includesFor, canonical: file => { calls++; return file } })
  assert.equal(calls, 0)
})

test('a stale disk alias cannot split normalized standalone highlights', () => {
  const text = '</#Café> </#Cafe\u0301>'
  const { index } = project(text, '# Old')
  index.update(b, '{id="Cafe\u0301"}\n# Old', 'disk:2')
  index.update(alias, '# Café', 2)
  assert.equal(documentHighlights(a, text, { line: 0, character: 3 }, index, { canonical, openUris: [alias] }).length, 2)
})

test('same-file references include an id assigned by a parent', () => {
  const text = '# X\n\n</#X-2>'
  const { index, includesFor } = project('# X\n\n{{ b.crv }}', text)
  const refs = referencesRequest(index, b, text, { line: 0, character: 2 }, { includeDeclaration: false }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.range.start), [{ line: 2, character: 3 }])
})

test('fallback and selected owners remain distinct from either highlight cursor', () => {
  const text = '</#X>\n\n</#X>'
  const { index, includesFor } = project('# X', text)
  index.update(c, '# X\n\n{{ b.crv @lines:1-1 }}', 2)
  for (const line of [0, 2]) assert.equal(documentHighlights(b, text, { line, character: 3 }, index, { includesFor }).length, 1)
})

test('plain text avoids directive discovery and edits preserve unchanged inventories', () => {
  const { index } = project('Plain', '{{ c.crv }}')
  let calls = 0
  documentHighlights(a, 'Plain', { line: 0, character: 1 }, index, { includesFor: () => { calls++; return undefined } })
  assert.equal(calls, 0)
  const original = directives(index, '{{ c.crv }}')
  index.update(a, 'New text', 2)
  assert.equal(directives(index, '{{ c.crv }}'), original)
})

test('inactive anchor aliases cannot prepare even without includes', () => {
  const text = '# X\n\n</#X>'
  const { index } = project('# Other', text)
  index.update(alias, text, 1)
  for (const [line, character] of [[0, 2], [2, 3]] as const) {
    assert.equal(prepareRenameRequest(index, b, text, { line, character }, undefined, { canonical, openUris: [b, alias] }), null)
  }
})

test('local and merged references report one range per authored construct', () => {
  const text = '# X\n\nSee </#X>.\n\n[go](#X)'
  const { index, includesFor } = project('{{ b.crv }}', text)
  const refs = referencesRequest(index, b, text, { line: 0, character: 2 }, { includeDeclaration: false }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.range.start.line), [2, 4])
})

test('an additional root usage shares the ambiguity of its declaration', () => {
  const source = '# X\n\n</#X>\n\n{{ b.crv }}'
  const { index, includesFor } = project(source, '</#X>')
  index.update(c, '# X\n\n{{ b.crv }}', 2)
  assert.equal(prepareRenameRequest(index, a, source, { line: 2, character: 3 }, includesFor(a), { includesFor }), null)
})

test('implicit and explicit links share highlights through selection and fallback', () => {
  const text = '[go][X]\n\n</#X>'
  const { index, includesFor } = project('# X\n\n{{ b.crv @lines:1-1 }}', text)
  for (const [line, character] of [[0, 5], [2, 3]] as const) {
    assert.equal(documentHighlights(b, text, { line, character }, index, { includesFor }).length, 2)
  }
})

test('an unresolved highlight cannot take a resolved shifted heading usage', () => {
  const text = '# A\n\n</#A-2>\n\n</#A-2>'
  const { index, includesFor } = project('# A\n\n{{ b.crv @lines:1-3 }}', text)
  const hits = documentHighlights(b, text, { line: 4, character: 3 }, index, { includesFor })
  assert.deepEqual(hits.map(hit => hit.range.start.line), [4])
})

test('anchor rename skips disconnected include roots', () => {
  const { index, includesFor } = project('# Local', 'Plain')
  for (let i = 0; i < 100; i++) index.update('file:///book/' + i + '.crv', '{{ b.crv }}', 1)
  let calls = 0
  assert.ok(renameRequest(index, a, '# Local', { line: 0, character: 2 }, 'New', undefined,
    file => { calls++; return includesFor(file) }))
  assert.equal(calls, 0)
})

test('fallback usage preparation checks competing owners of shared descendants', () => {
  const parent = '# X\n\n{{ b.crv }}'
  const { index, includesFor } = project(parent, '</#X>')
  index.update(c, parent, 2)
  const other = 'file:///book/other.crv'
  index.update(other, '</#X>', 1)
  assert.equal(prepareRenameRequest(index, other, '</#X>', { line: 0, character: 3 }, undefined, { includesFor }), null)
})

test('repeated expansions count one authored explicit id', () => {
  const source = '{{ b.crv }}\n\n{{ b.crv }}\n\n</#X>'
  const { index, includesFor } = project(source, '{#X}\n# X')
  const edit = renameRequest(index, a, source, { line: 4, character: 3 }, 'Z', includesFor(a), includesFor)
  assert.equal(edit?.changes?.[b]?.length, 1)
})

test('implicit highlight inventory uses the resolved id for multiword labels', () => {
  const text = '[go][My Title]\n\n</#My-Title>'
  const { index, includesFor } = project('# My Title\n\n{{ b.crv @lines:1-1 }}', text)
  for (const [line, character] of [[0, 5], [2, 3]] as const) {
    assert.equal(documentHighlights(b, text, { line, character }, index, { includesFor }).length, 2)
  }
})

function connectedProject(texts: string[]) {
  const index = new WorkspaceIndex()
  texts.forEach((text, i) => index.update('file:///book/' + i + '.crv', text, 1))
  const includesFor = (file: string): IncludeOptions => ({
    sourcePath: new URL(file).pathname, includeRoot: '/book',
    resolver: name => {
      const id = '/book/' + name
      const source = index.source('file://' + id)!
      return { ok: true, id, watch: id, source, bytes: source.length }
    },
  })
  return { index, includesFor }
}

test('shifted heading rename cannot capture an unrelated parent usage', () => {
  const text = '# X\n\n{{ 0.crv }}\n\n</#X-2>'
  const { index, includesFor } = connectedProject(['# X', text, '# X\n\n{{ 3.crv }}', '</#X>'])
  const file = 'file:///book/1.crv'
  const edit = renameRequest(index, file, text, { line: 4, character: 3 }, 'Z', includesFor(file), includesFor)
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), ['file:///book/0.crv', file])
})

test('same-file fallback preparation checks shared descendants', () => {
  const text = '# X\n\n</#X>'
  const { index, includesFor } = connectedProject([text, '{{ 0.crv @lines:1-1 }}\n\n{{ 3.crv }}', '# X\n\n{{ 3.crv }}', '</#X>'])
  assert.equal(prepareRenameRequest(index, 'file:///book/0.crv', text, { line: 2, character: 3 }, undefined, { includesFor }), null)
})

test('standalone implicit sites participate in workspace references', () => {
  const text = '</#Cafe\u0301>'
  const { index } = project('# Café\n\n[go][Café]', text)
  const refs = referencesRequest(index, b, text, { line: 0, character: 3 }, { includeDeclaration: false })
  assert.ok(refs?.some(ref => ref.uri === a && ref.range.start.line === 2))
})

test('local heading references skip unrelated include roots', () => {
  const text = '# X\n\n</#X>'
  const { index, includesFor } = project(text, '# Y')
  for (let i = 0; i < 100; i++) index.update('file:///book/' + i + '.crv', '{{ b.crv }}', 1)
  let calls = 0
  referencesRequest(index, a, text, { line: 0, character: 2 }, { includeDeclaration: false }, undefined,
    { includesFor: file => { calls++; return includesFor(file) } })
  assert.equal(calls, 0)
})
