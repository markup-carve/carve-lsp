import { scanDocument } from './workspace-index.js'
import { documentHighlights } from './document-highlights.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { definitionRequest } from './definition-request.js'
import type { IncludeOptions } from './includes.js'
import type { IncludeResolved } from './include-path.js'
import { referencesRequest } from './references-request.js'
import { prepareRenameRequest, renameRequest } from './rename-request.js'
import { rebuildImpact, workspaceGraph } from './workspace-graph.js'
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

test('nested fences do not hide an include after a code listing', () => {
  const { graph, definition } = workspace('{{ example.ts @code }}\n\n- ~~~\n  foo\n  ~~~\n\n{{ child.crv }}\n\n{#X}\n| t |\n^ Table #: T')
  assert.ok(graph().edges.some(edge => edge.kind === 'include' && edge.to === child))
  assert.equal(definition()?.uri, root)
})

test('an unindexed Carve intermediate can contribute a parent definition', () => {
  const { index } = workspace('{{ mid.crv }}\n\n{#X}\n| t |\n^ Table #: T')
  const includesFor = (): IncludeOptions => ({
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: name => {
      const source = name === 'mid.crv' ? '{{ child.crv }}' : contents
      const id = '/book/' + name
      return { ok: true, source, id, watch: id, bytes: Buffer.byteLength(source) }
    },
  })
  assert.equal(definitionRequest(index, child, contents, pos, undefined, undefined, undefined, includesFor)?.uri, root)
})

test('references retain a read-only external target', () => {
  const { index, includesFor } = workspace('{{ mid.txt }}')
  const refs = referencesRequest(index, child, contents, pos, { includeDeclaration: true }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.uri).sort(), [child, 'file:///book/notes.txt'])
})

test('selection can expose a directive inside a fenced example', () => {
  const { index } = workspace('{{ mid.crv @lines:2-2 }}\n\n{#X}\n| t |\n^ Table #: T')
  const middle = '~~~\n{{ child.crv }}\n~~~'
  index.update('file:///book/mid.crv', middle, 1)
  const includesFor = (): IncludeOptions => ({
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: name => {
      const source = name === 'mid.crv' ? middle : contents
      const id = '/book/' + name
      return { ok: true, source, id, watch: id, bytes: Buffer.byteLength(source) }
    },
  })
  assert.equal(definitionRequest(index, child, contents, pos, undefined, undefined, undefined, includesFor)?.uri, root)
})

test('merged legacy heading labels agree on the marker and the key', () => {
  const source = '{{ child.crv }}\n\n[see:@doe][]\n\n[@doe]: Entry.'
  const { index } = workspace(source)
  const title = '# see:@doe'
  index.update(child, title, 2)
  const id = '/book/child.crv'
  const includes: IncludeOptions = {
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, id, watch: id, source: title, bytes: title.length }),
  }
  for (const character of [5, 6]) {
    const found = referencesRequest(index, root, source, { line: 2, character }, { includeDeclaration: true }, includes)
    assert.deepEqual(found?.map(ref => ref.uri), [child, root])
  }
})

test('a selection without the explicit id is navigable but not editable', () => {
  const { index } = workspace('{{ mid.crv @lines:2-2 }}\n\n{{ child.crv }}')
  const middle = '{#Y}\n# X'
  const mid = 'file:///book/mid.crv'
  index.update(mid, middle, 1)
  const includesFor = (): IncludeOptions => ({
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: name => {
      const source = name === 'mid.crv' ? middle : contents
      const id = '/book/' + name
      return { ok: true, source, id, watch: id, bytes: Buffer.byteLength(source) }
    },
  })
  assert.equal(definitionRequest(index, child, contents, pos, undefined, undefined, undefined, includesFor)?.uri, mid)
  assert.equal(renameRequest(index, child, contents, pos, 'Z', undefined, includesFor), null)
})

test('a citation declaration and the graph omit merged heading labels', () => {
  const source = '{{ child.crv }}\n\n[see:@doe][]\n\n[@doe]: Entry.'
  const { index } = workspace(source)
  const title = '# see:@doe'
  index.update(child, title, 2)
  const id = '/book/child.crv'
  const includes: IncludeOptions = {
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, id, watch: id, source: title, bytes: title.length }),
  }
  assert.deepEqual(referencesRequest(index, root, source, { line: 4, character: 2 }, { includeDeclaration: false }, includes), [])
  assert.deepEqual(workspaceGraph(index, { includesFor: () => includes }).edges.filter(edge => edge.kind === 'citation'), [])
})

test('a disk alias resolves a selected listing from its physical directory', () => {
  const index = new WorkspaceIndex()
  const alias = 'file:///alias/root.crv'
  index.update(alias, '{{ child.crv @lines:1-1 @code }}', 'disk:1')
  index.update(child, '# X', 1)
  const canonical = (uri: string) => uri === alias ? root : uri
  const includesFor = (uri: string): IncludeOptions => ({
    sourcePath: new URL(uri).pathname, includeRoot: '/book',
    resolver: () => ({ ok: true, id: '/book/child.crv', watch: '/book/child.crv', source: '# X', bytes: 3 }),
  })
  assert.equal(workspaceGraph(index, { canonical, includesFor }).edges.find(edge => edge.kind === 'include')?.to, child)
  assert.equal(renameRequest(index, child, '# X', { line: 0, character: 2 }, 'Z', undefined, includesFor, canonical), null)
})

test('rename rejects an explicit ID collision even without a displaced usage', () => {
  const { index } = workspace('# Café\n\n{#Z}\n# Other')
  const source = 'See </#Cafe\u0301>.'
  index.update(child, source, 2)
  assert.equal(renameRequest(index, child, source, pos, 'Z'), null)
})

test('a citation edit cannot turn a collapsed reference into a heading link', () => {
  const source = '{{ child.crv }}\n\n[see:@doe][]\n\n[@doe]: Entry.'
  const { index } = workspace(source)
  const title = '# see:@smith'
  index.update(child, title, 2)
  const id = '/book/child.crv'
  const includes: IncludeOptions = {
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, id, watch: id, source: title, bytes: title.length }),
  }
  assert.equal(renameRequest(index, root, source, { line: 4, character: 2 }, 'smith', includes), null)
})

test('a later failed alias cannot erase a successful disk merge', () => {
  const index = new WorkspaceIndex()
  const top = 'file:///a/top.crv'
  const other = 'file:///z/top.crv'
  const target = 'file:///a/ch.crv'
  const source = '{{ ch.crv }}\n\nSee </#X>.'
  index.update(top, source, 'disk:1')
  index.update(other, source, 'disk:2')
  index.update(target, '# X', 1)
  const canonical = (uri: string) => uri === top || uri === other ? 'file:///outside/top.crv' : uri
  const includesFor = (uri: string): IncludeOptions | undefined => uri === top || uri === other ? {
    sourcePath: new URL(uri).pathname, includeRoot: uri === top ? '/a' : '/z',
    resolver: () => uri === top ? { ok: true, id: '/a/ch.crv', watch: '/a/ch.crv', source: '# X', bytes: 3 }
      : { ok: false, id: '/z/ch.crv', denial: 'not-found' },
  } : undefined
  assert.deepEqual(workspaceGraph(index, { canonical, includesFor }).edges.map(edge => edge.to), [target, target])
})

test('a rename cannot activate a missing section and redirect the parent', () => {
  const { index } = workspace('{{ child.crv #Z }}\n\n# Y\n\nSee </#Y>.')
  const source = '# Café\n\n## Y'
  index.update(child, source, 2)
  const other = 'file:///book/other.crv'
  const usage = 'See </#Cafe\u0301>.'
  index.update(other, usage, 1)
  const id = '/book/child.crv'
  const includesFor = (): IncludeOptions => ({
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, source, id, watch: id, bytes: Buffer.byteLength(source) }),
  })
  assert.equal(renameRequest(index, other, usage, pos, 'Z', undefined, includesFor), null)
})

test('one materialized listing counts as one explicit ID', () => {
  const source = '{#x}\n{{ example.ts @code:js }}\n^ Listing #: L\n\nSee </#x>.'
  const { index, includesFor } = workspace(source)
  assert.equal(renameRequest(index, root, source, { line: 0, character: 2 }, 'Z', includesFor(root))?.changes?.[root]?.length, 2)
})

test('a new explicit ID cannot collide with another workspace declaration', () => {
  const { index } = workspace('# Café')
  index.update('file:///book/other.crv', '{#Z}\n# Other', 1)
  const usage = 'See </#Cafe\u0301>.'
  index.update(child, usage, 2)
  assert.equal(renameRequest(index, child, usage, pos, 'Z'), null)
})

test('graph keeps code dependencies without reading the listed files', () => {
  const { index, reads, graph } = workspace('{{ example.ts @code }}')
  index.remove(child)
  assert.equal(graph().edges[0]?.key, 'example.ts')
  assert.equal(reads.length, 0)
})

test('a child label resolved by its parent is excluded from citation edits and graph edges', () => {
  const parent = '{{ child.crv }}\n\n# see:@doe\n\n[@doe]: Entry.'
  const { index } = workspace(parent)
  const source = '[see:@doe][]'
  index.update(child, source, 2)
  const id = '/book/child.crv'
  const includesFor = (): IncludeOptions => ({
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, source, id, watch: id, bytes: source.length }),
  })
  const edges = workspaceGraph(index, { includesFor }).edges.filter(edge => edge.from === child)
  assert.deepEqual(edges.map(edge => [edge.kind, edge.to]), [['reference', root]])
  const edits = renameRequest(index, root, parent, { line: 4, character: 2 }, 'smith', includesFor(), includesFor)
  assert.deepEqual(Object.keys(edits?.changes ?? {}), [root])
})

test('a heading changed by an included snippet can release a legacy citation', () => {
  const source = '{{ child.crv }}\n\n{$s}: see:@doe\n\n# {{ $s }}\n\n[see:@doe][]\n\n[@doe]: Entry.'
  const { index } = workspace(source)
  const snippet = '{$s}: First'
  index.update(child, snippet, 2)
  const id = '/book/child.crv'
  const includes: IncludeOptions = {
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, id, watch: id, source: snippet, bytes: snippet.length }),
  }
  const edits = renameRequest(index, root, source, { line: 8, character: 2 }, 'smith', includes)
  assert.deepEqual(edits?.changes?.[root]?.map(edit => edit.range.start.line), [6, 8])
})

test('incoming full labels navigate and prepare consistently from text and label', async () => {
  const { prepareRenameRequest } = await import('./rename-request.js')
  const { index } = workspace('{{ child.crv }}\n\n# Child')
  const source = '[go][Child] and </#Child>.'
  index.update(child, source, 2)
  const id = '/book/child.crv'
  const includesFor = (): IncludeOptions => ({
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, source, id, watch: id, bytes: source.length }),
  })
  for (const character of [1, 6, 20]) {
    const position = { line: 0, character }
    assert.equal(definitionRequest(index, child, source, position, undefined, undefined, undefined, includesFor)?.uri, root)
    const group = referencesRequest(index, child, source, position, { includeDeclaration: true }, undefined, { includesFor })
    assert.deepEqual(group?.map(item => item.uri).sort(), [child, child, root])
    if (character < 20) assert.equal(prepareRenameRequest(index, child, source, position, undefined, { includesFor }), null)
  }
})

test('literal braces cannot release a legacy heading label', () => {
  const source = '# see:@doe\n\n[see:@doe][]\n\n[@doe]: Entry.\n\n{{ $s }}'
  const { index, includesFor } = workspace(source)
  const edit = renameRequest(index, root, source, { line: 4, character: 2 }, 'smith', includesFor(root))
  assert.deepEqual(edit?.changes?.[root]?.map(item => item.range.start.line), [4])
})

test('locally defined labels do not read unrelated includers', () => {
  const { index, includesFor, reads } = workspace('{{ child.crv }}')
  const source = '[go][id]\n\n[id]: /url'
  index.update(child, source, 2)
  const position = { line: 0, character: 5 }
  assert.equal(referencesRequest(index, child, source, position, { includeDeclaration: true }, undefined, { includesFor })?.length, 2)
  assert.ok(renameRequest(index, child, source, position, 'B', undefined, includesFor))
  assert.equal(reads.length, 0)
})

test('inherited fragment destinations cannot be orphaned by a table rename', () => {
  const parent = '{id="Café"}\n| t |\n^ Table #: Caption\n\n[r]: #Café\n\n{{ child.crv }}'
  const { index } = workspace(parent)
  const source = '[go][r]'
  index.update(child, source, 2)
  const id = '/book/child.crv'
  const includesFor = (): IncludeOptions => ({
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, source, id, watch: id, bytes: source.length }),
  })
  const other = 'file:///book/other.crv'
  const usage = 'See </#Cafe\u0301>.'
  index.update(other, usage, 1)
  assert.equal(renameRequest(index, other, usage, pos, 'Z', undefined, includesFor), null)
})

test('multiline citation keys may collapse before other merged anchors', () => {
  const parent = '{{ child.crv }}\n\n:cite[foo\nbar] and :cite[foo bar]\n\n# X\n\nSee </#X>.'
  const { index, includesFor } = workspace(parent)
  const edit = renameRequest(index, root, parent, { line: 2, character: 7 }, 'Z', includesFor(root))
  assert.equal(edit?.changes?.[root]?.length, 2)
})

test('ambiguous incoming heading labels report both parent groups', () => {
  const { index } = workspace('{{ child.crv }}\n\n# X')
  const source = '[go][X]'
  index.update(child, source, 2)
  index.update('file:///book/other.crv', '{{ child.crv }}\n\n# X', 1)
  const id = '/book/child.crv'
  const includesFor = (uri: string): IncludeOptions => ({
    sourcePath: new URL(uri).pathname, includeRoot: '/book',
    resolver: () => ({ ok: true, source, id, watch: id, bytes: source.length }),
  })
  const found = referencesRequest(index, child, source, { line: 0, character: 5 }, { includeDeclaration: true }, undefined, { includesFor })
  assert.equal(found?.length, 3)
})

test('inserting a heading ID cannot truncate the last selected paragraph', () => {
  const parent = '# A\n\n{{ child.crv @lines:1-4 }}\n\nSee </#A-2>.'
  const { index } = workspace(parent)
  const source = '# A\n\nfirst\nsecond'
  index.update(child, source, 2)
  const id = '/book/child.crv'
  const includes: IncludeOptions = {
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, source, id, watch: id, bytes: source.length }),
  }
  assert.equal(renameRequest(index, root, parent, { line: 4, character: 7 }, 'Z', includes), null)
})

test('literal inline code in link text has no workspace definition', () => {
  const source = '[go `code`][r]\n\n[r]: /url'
  const { index } = workspace(source)
  assert.equal(definitionRequest(index, root, source, { line: 0, character: 6 }, undefined, undefined, undefined, () => undefined), null)
})

test('definition prefers the incoming heading across a legacy citation label', () => {
  const { index } = workspace('{{ child.crv }}\n\n# see:@doe')
  const source = '[see:@doe][]\n\n[@doe]: /u'
  index.update(child, source, 2)
  const id = '/book/child.crv'
  const includesFor = (): IncludeOptions => ({
    sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, source, id, watch: id, bytes: source.length }),
  })
  for (const character of [1, 6]) {
    assert.equal(definitionRequest(index, child, source, { line: 0, character }, undefined, undefined, undefined, includesFor)?.uri, root)
  }
})

test('prepare refuses external targets and inconsistent parent resolution', () => {
  for (const external of [false, true]) {
    const { index, includesFor } = workspace(external ? '{{ mid.txt }}' : '{{ child.crv }}\n\n# X')
    if (!external) index.update('file:///book/unresolved.crv', '{{ child.crv }}', 1)
    assert.equal(prepareRenameRequest(index, child, contents, pos, undefined, { includesFor }), null)
  }
})

test('a stale disk child does not veto a successful root definition', () => {
  const source = '{{ child.crv }}\n\n[Title][]'
  const { index, includesFor } = workspace(source)
  index.update(child, '# Old', 'disk:2')
  const config = { ...includesFor(root), resolver: () => ({ ok: true as const, id: '/book/child.crv',
    watch: '/book/child.crv', source: '# Title', bytes: 7 }) }
  assert.equal(definitionRequest(index, root, source, { line: 2, character: 2 }, config, undefined, undefined, () => config)?.uri, child)
})

test('a child citation that a parent renders as a heading refuses a partial rename', () => {
  const { index } = workspace('# see:@doe\n\n{{ child.crv }}')
  const text = '{{ c.crv }}\n\n[see:@doe][]\n\n[@doe]: /u'
  index.update(child, text, 2)
  index.update('file:///book/c.crv', '# Other', 1)
  const includesFor = (file: string): IncludeOptions => ({
    sourcePath: new URL(file).pathname, includeRoot: '/book',
    resolver: name => {
      const id = '/book/' + name
      const source = name === 'child.crv' ? text : '# Other'
      return { ok: true, id, watch: id, source, bytes: source.length }
    },
  })
  assert.equal(renameRequest(index, child, text, { line: 4, character: 2 }, 'smith', includesFor(child), includesFor), null)
})

test('opaque child links cannot give an unrelated paragraph ownership', () => {
  const { index } = workspace('{{ child.crv }}')
  const text = '{#X}\nparagraph\n\n{#X}\n# Title\n\n[Title][]'
  index.update(child, text, 2)
  const id = '/book/child.crv'
  const config: IncludeOptions = { sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, id, watch: id, source: text, bytes: text.length }) }
  assert.ok(renameRequest(index, child, text, { line: 0, character: 2 }, 'Y', undefined, () => config))
})

test('a dropped implicit link in an included footnote has no graph target', () => {
  const { index } = workspace('{{ child.crv }}')
  const text = '# X\n\n[^n]: [X][]'
  index.update(child, text, 2)
  const id = '/book/child.crv'
  const config: IncludeOptions = { sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: () => ({ ok: true, id, watch: id, source: text, bytes: text.length }) }
  assert.equal(workspaceGraph(index, { includesFor: () => config }).edges.find(edge => edge.kind === 'reference')?.to, null)
})

test('signed markers in a nested legacy citation belong to its own declaration', () => {
  for (const sign of ['-', '+']) {
    const { index } = workspace('# Title\n\n{{ child.crv }}')
    const text = '[go [' + sign + '@doe]][Title]\n\n[@doe]: /u'
    index.update(child, text, 2)
    const id = '/book/child.crv'
    const config: IncludeOptions = { sourcePath: '/book/root.crv', includeRoot: '/book',
      resolver: () => ({ ok: true, id, watch: id, source: text, bytes: text.length }) }
    for (const character of [5, 6, 7]) {
      assert.equal(definitionRequest(index, child, text, { line: 0, character }, undefined, undefined, undefined, () => config)?.uri, child)
    }
  }
})

function includedText(text: string, parent = '{{ child.crv }}') {
  const { index } = workspace(parent)
  index.update(child, text, 2)
  const id = '/book/child.crv'
  const includesFor = (file: string): IncludeOptions => ({
    sourcePath: new URL(file).pathname, includeRoot: '/book',
    resolver: () => ({ ok: true, id, watch: id, source: text, bytes: Buffer.byteLength(text) }),
  })
  const other = 'file:///book/third.crv'
  const from = (usage: string) => {
    index.update(other, usage, 1)
    return referencesRequest(index, other, usage, { line: 0, character: usage.indexOf('X') }, { includeDeclaration: false },
      undefined, { includesFor })?.filter(ref => ref.uri === child).map(ref => ref.range.start.line)
  }
  return { index, includesFor, from }
}

test('nested snippet keys navigate independently inside a citation', () => {
  const text = ':cite[foo {{ $name }}]'
  const { index, includesFor } = includedText(text, '{$name}: Hello\n\n{{ child.crv }}')
  assert.equal(definitionRequest(index, child, text, { line: 0, character: 15 }, undefined, undefined, undefined, includesFor)?.uri, root)
})

test('an unrelated usage does not find a dropped opaque footnote link', () => {
  const { from } = includedText('# X\n\n[^n]: [X][]')
  assert.deepEqual(from('</#X>'), [])
})

test('an omitted implicit link belongs to the heading and never to the paragraph', () => {
  const { from } = includedText('{#X}\nparagraph\n\n{#X}\n# Title\n\n[Title][]', '{{ child.crv @lines:1-2 }}')
  assert.deepEqual(from('[go](#X)'), [])
  assert.deepEqual(from('</#X>'), [6])
})

test('a shadowed table cannot take an unrelated implicit heading usage', () => {
  const { index, includesFor } = includedText('# Other', '# x\n\n[x][]\n\n{{ child.crv }}')
  const tables = '{#x}\n| a |\n^ Table #: A\n\n{#x}\n| b |\n^ Table #: B'
  const uri = 'file:///book/tables.crv'
  index.update(uri, tables, 1)
  assert.deepEqual(referencesRequest(index, uri, tables, { line: 4, character: 2 }, { includeDeclaration: false }, undefined, { includesFor }), [])
})

test('image alt text selects only the image reference group', () => {
  const text = '[go][X] and ![pic][X]'
  const { index, includesFor } = includedText(text, '# X\n\n{{ child.crv }}')
  const refs = referencesRequest(index, child, text, { line: 0, character: 15 }, { includeDeclaration: true }, undefined, { includesFor })
  assert.equal(refs?.length, 1)
})

test('cold and warm preparation reject an unrendered anchor', () => {
  const text = '# X\n\n[^n]: See </#X>.'
  const index = new WorkspaceIndex()
  index.update(child, text, 1)
  const prepare = () => prepareRenameRequest(index, child, text, { line: 2, character: 13 })
  assert.equal(prepare(), null)
  index.tokens(child)
  assert.equal(prepare(), null)
})

test('collapsed heading text preserves nested image and footnote references', () => {
  for (const [label, definition, character] of [['go ![pic][img]', '[img]: pic.png', 6], ['go [^n]', '[^n]: Body', 5]] as const) {
    const text = '[' + label + '][]\n\n' + definition
    const { index, includesFor } = includedText(text, '# ' + label + '\n\n{{ child.crv }}')
    const refs = referencesRequest(index, child, text, { line: 0, character }, { includeDeclaration: true }, undefined, { includesFor })
    assert.deepEqual(refs?.map(ref => ref.uri), [child, child])
  }
})

test('a line selection can expose a hidden usage for all navigation requests', () => {
  const text = '[^n]: foo\n    See </#X>.'
  const { index, includesFor } = includedText(text, '# X\n\n{{ child.crv @lines:2-2 }}')
  const position = { line: 1, character: 11 }
  assert.equal(definitionRequest(index, child, text, position, undefined, undefined, undefined, includesFor)?.uri, root)
  assert.equal(workspaceGraph(index, { includesFor }).edges.find(edge => edge.kind === 'reference')?.to, root)
  const refs = referencesRequest(index, child, text, position, { includeDeclaration: true }, undefined, { includesFor })
  assert.ok(refs?.some(ref => ref.uri === root))
})

test('ordinary citations do not merge unrelated include roots', () => {
  const { index, includesFor, reads } = workspace('{{ child.crv }}')
  const text = '[@doe]\n\n[@doe]: /u'
  const uri = 'file:///book/citation.crv'
  index.update(uri, text, 1)
  assert.equal(referencesRequest(index, uri, text, { line: 0, character: 2 }, { includeDeclaration: true }, undefined, { includesFor })?.length, 2)
  assert.deepEqual(reads, [])
})

test('graph skips listing reads for shortcuts and reference images', () => {
  for (const label of ['[doc]', '![pic][doc]']) {
    const { graph, reads } = workspace('{{ sample.ts @code }}\n\n' + label + '\n\n[doc]: /url')
    graph()
    assert.deepEqual(reads, [])
  }
})

test('a selected line can expose a dependency hidden in a fenced example', () => {
  const { index } = workspace('{{ other.crv @lines:2-2 }}')
  const other = 'file:///book/other.crv'
  index.update(other, '~~~\n{{ child.crv }}\n~~~', 1)
  const includesFor = (file: string): IncludeOptions => ({
    sourcePath: new URL(file).pathname, includeRoot: '/book',
    resolver: name => {
      const id = '/book/' + name
      const source = index.source('file://' + id)!
      return { ok: true, id, watch: id, source, bytes: source.length }
    },
  })
  assert.deepEqual(rebuildImpact(index, child, { includesFor }), [other, root])
})

test('graph shares workspace anchor fallback across repeated crossrefs', () => {
  let inventories = 0
  class CountingIndex extends WorkspaceIndex {
    override tokens(uri?: string, includeOpaque = false) {
      if (!uri) inventories++
      return super.tokens(uri, includeOpaque)
    }
  }
  const index = new CountingIndex()
  index.update(child, '# Intro', 1)
  index.update(root, 'See </#Intro>. '.repeat(100), 1)
  assert.equal(workspaceGraph(index).edges[0]?.to, child)
  assert.ok(inventories <= 1, String(inventories))
})

test('ambiguous exposed crossrefs retain both incoming reference groups', () => {
  const text = '[^n]: foo\n    See </#X>.'
  const parent = '# X\n\n{{ child.crv @lines:2-2 }}'
  const { index, includesFor } = includedText(text, parent)
  const other = 'file:///book/other.crv'
  index.update(other, parent, 1)
  const refs = referencesRequest(index, child, text, { line: 1, character: 11 }, { includeDeclaration: true }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.uri).sort(), [child, other, root])
})

test('nested crossref markup selects the key group throughout a collapsed link', () => {
  const text = '[go </#X>][]'
  const { index, includesFor } = includedText(text, '# go </#X>\n\n# X\n\n{{ child.crv }}')
  const refs = (character: number) => referencesRequest(index, child, text, { line: 0, character },
    { includeDeclaration: true }, undefined, { includesFor })
  const expected = refs(7)
  assert.ok(expected?.length)
  for (const character of [4, 5, 6]) assert.deepEqual(refs(character), expected)
})

test('mixed literal and heading parents cannot silently split a citation group', () => {
  const text = '[see:@doe][]\n\n[@doe]: /u'
  const { index, includesFor } = includedText(text, '# see:@doe\n\n{{ child.crv }}')
  index.update('file:///book/literal.crv', '{{ child.crv }}', 1)
  assert.equal(renameRequest(index, child, text, { line: 2, character: 2 }, 'smith', undefined, includesFor), null)
})

test('nested punctuation cannot offer the collapsed heading label for rename', () => {
  const text = '[go [^n]][]\n\n[^n]: Body'
  const { index, includesFor } = includedText(text, '# go [^n]\n\n{{ child.crv }}')
  const position = { line: 0, character: 5 }
  assert.equal(prepareRenameRequest(index, child, text, position, undefined, { includesFor }), null)
  assert.equal(renameRequest(index, child, text, position, 'B', undefined, includesFor), null)
})

test('snippet punctuation in incoming link text selects the local snippet', () => {
  const text = '[go {{ $s }}][X]\n\n{$s}: hello'
  const { index, includesFor } = includedText(text, '# X\n\n{{ child.crv }}')
  for (const character of [4, 5, 7, 8]) {
    assert.equal(definitionRequest(index, child, text, { line: 0, character }, undefined, undefined, undefined, includesFor)?.uri, child)
  }
})

test('unbound labels do not read unrelated indexed leaves', () => {
  const { index, reads, includesFor } = workspace('{{ child.crv }}')
  for (let i = 0; i < 100; i++) index.update('file:///book/' + i + '.crv', '{{ child.crv }}', 1)
  const file = 'file:///book/missing.crv'
  const text = '[go][Missing]'
  index.update(file, text, 1)
  assert.ok(referencesRequest(index, file, text, pos, { includeDeclaration: true }, undefined, { includesFor })?.length)
  assert.ok(renameRequest(index, file, text, pos, 'New', undefined, includesFor))
  assert.deepEqual(reads, [])
})

test('standalone anchor edits cannot duplicate an inline span id', () => {
  const index = new WorkspaceIndex()
  const usage = '</#Cafe\u0301>'
  index.update(root, 'See [this]{#Z}.\n\n# Café\n\n[go](#Café)', 1)
  index.update(child, usage, 1)
  assert.equal(renameRequest(index, child, usage, { line: 0, character: 3 }, 'Z'), null)
})

test('inherited references to inline fragments retain their href during replay', () => {
  const source = '# Café\n\nSee [here]{#here}.\n\n[go </#Cafe\u0301>]: #here\n\n{{ child.crv }}'
  const { index, includesFor } = includedText('[go </#Cafe\u0301>][]', source)
  assert.equal(renameRequest(index, root, source, { line: 0, character: 2 }, 'Z', includesFor(root), includesFor), null)
})

test('visible and partially exposed usages in the same file return the same references', () => {
  const text = 'See </#X>.\n\n[^n]: foo\n    See </#X>.'
  const { index, includesFor } = includedText(text, '# X\n\n{{ child.crv @lines:4-4 }}')
  const refs = (line: number, character: number) => referencesRequest(index, child, text, { line, character },
    { includeDeclaration: false }, undefined, { includesFor })
  assert.equal(refs(3, 11)?.length, 2)
  assert.deepEqual(refs(0, 7), refs(3, 11))
})

test('citation rename does not replay roots unrelated to the edited files', () => {
  const { index, includesFor, reads } = workspace('{{ child.crv }}')
  for (let i = 0; i < 100; i++) index.update('file:///book/' + i + '.crv', '{{ child.crv }}', 1)
  const text = '[@doe]\n\n[@doe]: /u'
  const file = 'file:///book/notes.crv'
  index.update(file, text, 1)
  assert.equal(renameRequest(index, file, text, { line: 0, character: 2 }, 'smith', undefined, includesFor)?.changes?.[file]?.length, 2)
  assert.deepEqual(reads, [])
})

test('links inside a citation extension resolve through their parent', () => {
  const text = ':cite[[go][Title]]'
  const { index, includesFor } = includedText(text, '# Title\n\n{{ child.crv }}')
  for (const character of [7, 11]) {
    assert.equal(definitionRequest(index, child, text, { line: 0, character }, undefined, undefined, undefined, includesFor)?.uri, root)
  }
})

test('a nested dependency exposed by selection remains visible on a resolver miss', () => {
  const { index } = workspace('{{ child.crv @lines:2-2 }}')
  const text = '~~~\n{{ missing.crv }}\n~~~'
  index.update(child, text, 2)
  const id = '/book/child.crv'
  const includesFor = (): IncludeOptions => ({ sourcePath: '/book/root.crv', includeRoot: '/book',
    resolver: name => name === 'child.crv' ? { ok: true, id, watch: id, source: text, bytes: text.length }
      : { ok: false, id: name, denial: 'not-found' } })
  assert.deepEqual(workspaceGraph(index, { includesFor }).unresolved, [
    { kind: 'include', from: child, to: null, key: 'missing.crv',
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 17 } } },
  ])
})

test('citation preparation ignores an unsafe occurrence in a stale alias', () => {
  const index = new WorkspaceIndex()
  const alias = 'file:///link/child.crv'
  const text = ':cite[foo]'
  index.update(root, text, 1)
  index.update(child, 'Edited', 1)
  index.update(alias, ':cite[foo :index[bar]; other]', 'disk:2')
  const canonical = (file: string) => file === alias ? child : file
  const options = { canonical, openUris: [root, child] }
  const pos = { line: 0, character: 6 }
  assert.ok(renameRequest(index, root, text, pos, 'smith', undefined, undefined, canonical, options.openUris))
  assert.equal(prepareRenameRequest(index, root, text, pos, undefined, options)?.placeholder, 'foo')
})

test('a references request reads the focused parent once', () => {
  const text = '[go][X]'
  const { index, includesFor } = includedText(text, '# X\n\n{{ child.crv }}')
  let reads = 0
  const incoming = { includesFor: (file: string): IncludeOptions => {
    const config = includesFor(file)
    return { ...config, resolver: (name, context) => { reads++; return config.resolver!(name, context) } }
  } }
  const refs = referencesRequest(index, child, text, { line: 0, character: 5 }, { includeDeclaration: true }, undefined, incoming)
  assert.equal(refs?.length, 2)
  assert.equal(reads, 1)
})

test('a missing section still depends on the indexed file read by a nested include', () => {
  const { index } = workspace('{{ other.crv @lines:2-2 }}')
  index.update(child, '# Existing', 2)
  const other = 'file:///book/other.crv'
  index.update(other, '~~~\n{{ child.crv #Missing }}\n~~~', 1)
  const includesFor = (file: string): IncludeOptions => ({
    sourcePath: new URL(file).pathname, includeRoot: '/book',
    resolver: name => {
      const id = '/book/' + name
      const source = index.source('file://' + id)!
      return { ok: true, id, watch: id, source, bytes: source.length }
    },
  })
  assert.deepEqual(rebuildImpact(index, child, { includesFor }), [other, root])
  assert.deepEqual(workspaceGraph(index, { includesFor }).unresolved, [])
})

test('merged highlights ignore unrelated exact-spelling declarations', () => {
  const text = '{{ child.crv }}\n\n</#Café> </#Cafe\u0301>'
  const { index, includesFor } = includedText('# Café', text)
  index.update('file:///book/other.crv', '{id="Cafe\u0301"}\n# Other', 1)
  assert.equal(documentHighlights(root, text, { line: 2, character: 3 }, index, { includesFor }).length, 2)
})

test('incoming heading highlights select the same group from either occurrence', () => {
  const text = '[go][X] and </#X> and ![img][X]'
  const { index, includesFor } = includedText(text, '# X\n\n{{ child.crv }}')
  const highlights = (character: number) => documentHighlights(child, text, { line: 0, character }, index, { includesFor })
  assert.equal(highlights(5).length, 2)
  assert.deepEqual(highlights(5), highlights(text.indexOf('#X') + 1))
  assert.equal(highlights(text.lastIndexOf('X')).length, 1)
})

test('local highlights do not canonicalize or scan unrelated snapshots', () => {
  let scans = 0
  let identities = 0
  const index = new WorkspaceIndex((file, source) => { scans++; return scanDocument(file, source) })
  const text = '# Intro\n\nSee </#Intro>.'
  index.update(child, text, 1)
  for (let i = 0; i < 200; i++) index.update('file:///book/' + i + '.crv', '# Other', 1)
  const found = documentHighlights(child, text, { line: 0, character: 2 }, index, { canonical: file => { identities++; return file } })
  assert.equal(found.length, 2)
  assert.equal(scans, 1)
  assert.equal(identities, 0)
})

test('an invalid include builds no merge for a heading its own document resolves', () => {
  const invalid = '{{ bad.crv @lines:10-1 }}'
  const run = (text: string, other: string, line: number,
    file: IncludeResolved = { ok: false, id: 'x', denial: 'not-found' }) => {
    let identities = 0
    let reads = 0
    const index = new WorkspaceIndex()
    index.update(child, text, 1)
    for (let i = 0; i < 200; i++) index.update('file:///book/' + i + '.crv', other, 1)
    const includesFor = () => ({ from: '/book/child.crv', resolver: () => { reads++; return file } })
    const found = documentHighlights(child, text, { line, character: 5 }, index,
      { includesFor, canonical: file => { identities++; return file } })
    return { lines: found.map(item => item.range.start.line), identities, reads }
  }
  const local = '# Intro\n\n</#Intro>\n\n{{ sample.ts @code }}\n\n' + invalid
  assert.deepEqual(run(local, '# Other', 0), { lines: [0, 2], identities: 0, reads: 0 })
  assert.deepEqual(run(local, '# Other', 2), { lines: [0, 2], identities: 0, reads: 0 })
  assert.deepEqual(run('![A](a.png)\n^ See #123\n\n' + local, '# Other', 3), { lines: [3, 5], identities: 0, reads: 0 })
  // A reference in an unused footnote does not render, so it is no highlight.
  assert.deepEqual(run('# Intro\n\n[^n]: </#Intro>\n\n' + invalid, '# Other', 0).lines, [0])
  // Neither does a heading in one, or the caption of a code include that fails.
  assert.deepEqual(run(invalid + '\n\n[^n]: {#Intro}\n    # intro\n\n</#Intro>', '# Other', 5).lines, [])
  assert.deepEqual(run('# Intro\n\n{{ m.js @code:js }}\n^ see </#Intro>\n\n' + invalid, '# Other', 0).lines, [0])
  // A code include that resolves can take the ID of a heading, which renumbers the headings after it.
  const taken = '# Intro\n\n# Intro\n\n</#Intro-2>\n\n{#Intro}\n{{ m.js @code:js }}\n\n' + invalid
  assert.deepEqual(run(taken, '# Other', 4, { ok: true, id: 'm', source: 'let a', bytes: 5 }).lines, [0, 4])
  // The two references stay open here, and an open reference does not highlight another one.
  assert.deepEqual(run(invalid + '\n\n</#Intro>\n\n</#Intro>', '# Intro', 2).lines, [])
})

test('standalone implicit links contribute graph edges without any include', () => {
  const index = new WorkspaceIndex()
  index.update(child, '# X\n\n[go][X]', 1)
  assert.deepEqual(workspaceGraph(index).edges, [{ kind: 'reference', from: child, to: child, key: 'X',
    range: { start: { line: 2, character: 0 }, end: { line: 2, character: 7 } } }])
})
