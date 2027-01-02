import { definitionRequest } from './definition-request.js'
import { referencesRequest } from './references-request.js'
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
    const character = text.indexOf('Child')
    const range = { start: { line: 2, character }, end: { line: 2, character: character + 5 } }
    assert.deepEqual(graph.edges.filter(edge => edge.kind === 'reference'), [
      { kind: 'reference', from: root, to: child, key: 'Child', range },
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

test('a child usage follows the including table, not a workspace heading (#769)', () => {
  const { index, includes, source } = book('{#X}\n| t |\n^ Table #: T', 'See </#X>.')
  const other = 'file:///book/unrelated.crv'
  index.update(other, '# X', 1)
  const options = (uri: string) => uri === root ? includes : undefined
  const edit = renameRequest(index, root, source, { line: 2, character: 2 }, 'B', includes, options)
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), [child, root])
  const unrelated = renameRequest(index, other, '# X', { line: 0, character: 2 }, 'B', undefined, options)
  assert.deepEqual(Object.keys(unrelated?.changes ?? {}), [other])
})

test('incoming references and rename use the indexed alias of the included host (#769)', () => {
  const table = '{#X}\n| t |\n^ Table #: T'
  const { index, includes, source } = book('See </#X>.', table)
  const alias = 'file:///link/child.crv'
  const canonical = (file: string) => file.replace('/link/', '/book/')
  index.remove(child)
  index.update(alias, table, 1)
  index.update('file:///book/other.crv', '# X', 1)
  const includesFor = (file: string) => file === root ? includes : undefined
  const edit = renameRequest(index, root, source, { line: 2, character: 8 }, 'B', includes, includesFor, canonical)
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), [root, alias])
  const found = referencesRequest(index, alias, table, { line: 0, character: 2 }, { includeDeclaration: false }, undefined, { includesFor, canonical })
  assert.deepEqual(found?.map(location => location.uri), [root])
})

test('prepare refuses a citation with unsafe occurrences elsewhere (#790)', () => {
  const { index, source } = book(':cite[foo]', ':cite[foo :index[bar]; other]')
  assert.equal(prepareRenameRequest(index, root, source, { line: 2, character: 7 }), null)
})

test('one lookup per source, even with repeated merged usages (#769)', () => {
  const { index, includes, source } = book('See </#X>. '.repeat(1000), '# X')
  let reads = 0
  const tokens = index.tokens.bind(index)
  index.tokens = file => {
    reads++
    return tokens(file)
  }
  const edits = renameRequest(index, root, source, { line: 2, character: 8 }, 'B', includes)
  assert.equal(edits?.changes?.[root]?.length, 1000)
  assert.ok(reads < 10, String(reads))
})

test('a generated id shifted by an include still identifies its authored heading (#769)', () => {
  const { index, includes } = book('See </#Intro-2>.', '# Intro')
  const source = '# Intro\n\n{{ child.crv }}\n\nSee </#Intro-2>.'
  index.update(root, source, 2)
  const options = (uri: string) => uri === root ? includes : undefined
  const edit = renameRequest(index, child, '# Intro', { line: 0, character: 2 }, 'B', undefined, options)
  assert.equal(edit?.changes?.[root]?.[0]?.range.start.line, 4)
  assert.equal(edit?.changes?.[child]?.length, 1)
  assert.deepEqual(renameRequest(index, root, source, { line: 4, character: 8 }, 'B', includes), edit)
})

test('conflicting local and included ownership refuses an edit (#769)', () => {
  const contents = '# Intro\n\nSee </#Intro>.'
  const { index, includes } = book('', contents)
  index.update(root, '# Intro\n\n{{ child.crv }}', 2)
  const options = (uri: string) => uri === root ? includes : undefined
  for (const line of [0, 2]) {
    assert.equal(renameRequest(index, child, contents, { line, character: line ? 8 : 2 }, 'B', undefined, options), null)
  }
})

test('a missing included host does not veto an unrelated local rename (#769)', () => {
  const { index, includes } = book('See </#X>.', '# X')
  index.remove(child)
  const file = 'file:///book/local.crv'
  const source = '# X\n\nSee </#X>.'
  index.update(file, source, 1)
  const edit = renameRequest(index, file, source, { line: 0, character: 2 }, 'B', undefined, () => includes)
  assert.equal(edit?.changes?.[file]?.length, 2)
})

test('a dropped note and an expanded snippet in a child follow render ownership (#769)', () => {
  const contents = '{$m}: See </#Cafe\u0301>.\n\n{{ $m }}\n\n[^n]: See </#Cafe\u0301>.'
  const { index, includes, source } = book('# Café', contents)
  const edit = renameRequest(index, root, source, { line: 2, character: 2 }, 'B', includes)
  assert.deepEqual(edit?.changes?.[child]?.map(e => e.range.start.line), [0])
})

test('the open buffer wins over a disk alias of the included heading (#769)', () => {
  const { index, includes, source } = book('See </#X>.', '# X')
  const alias = 'file:///link/child.crv'
  index.update(alias, '# X', 2)
  index.update(child, '# X', 'disk:1')
  const edit = renameRequest(index, root, source, { line: 2, character: 7 }, 'B', includes, undefined,
    uri => uri.replace('/link/', '/book/'))
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), [root, alias])
})

test('a shadowed child snippet keeps its valid standalone reference (#769)', () => {
  const contents = '# A\n\n{$s}: See </#A>.\n\nUse {{ $s }}.'
  const { index, includes } = book('', contents)
  index.update(root, '{$s}: First\n\n{{ child.crv }}', 2)
  const edit = renameRequest(index, child, contents, { line: 0, character: 2 }, 'B', undefined,
    uri => uri === root ? includes : undefined)
  assert.equal(edit?.changes?.[child]?.length, 2)
})

test('the open declaration wins over stale disk ranges without includes (#769)', () => {
  const index = new WorkspaceIndex()
  const alias = 'file:///link/child.crv'
  index.update(child, '# X', 'disk:1')
  index.update(alias, 'Text\n\n# X', 1)
  index.update(root, 'See </#X>.', 1)
  const edit = renameRequest(index, root, 'See </#X>.', { line: 0, character: 7 }, 'B', undefined, undefined,
    uri => uri.replace('/link/', '/book/'))
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), [root, alias])
  assert.equal(edit?.changes?.[alias]?.[0]?.range.start.line, 2)
})

test('nested hosts on one line retain separate incoming usages (#769)', () => {
  const { index, includes, source } = book('See </#X> and [g](#X).', '{#X}\n> {#X}\n> # X')
  for (const [character, line] of [[7, 1], [19, 0]] as const) {
    const edit = renameRequest(index, root, source, { line: 2, character }, 'B', includes)
    assert.equal(edit?.changes?.[child]?.[0]?.range.start.line, line)
    assert.equal(edit?.changes?.[root]?.length, 1)
  }
})

test('every column in a heading usage sees the same merged group (#769)', () => {
  const contents = '# See </#X>.'
  const { index, includes } = book('{#X}\n| t |\n^ Table #: T', contents)
  index.update('file:///book/unrelated.crv', '# X', 1)
  const incoming = { includesFor: (file: string) => file === root ? includes : undefined }
  for (const character of [6, 7, 8, 9]) {
    const found = referencesRequest(index, child, contents, { line: 0, character }, { includeDeclaration: true }, undefined, incoming)
    assert.deepEqual(found?.map(hit => hit.uri).sort(), [child, root])
  }
})

test('a nested includer resolves through its own merge before standalone lookup (#769)', () => {
  const main = '{{ mid.crv }}'
  const middle = '{{ child.crv }}\n\n# X\n\nSee </#X>.'
  const mid = 'file:///book/mid.crv'
  const index = new WorkspaceIndex()
  index.update(root, main, 1)
  index.update(mid, middle, 1)
  index.update(child, '# X', 1)
  const includesFor = (file: string): IncludeOptions => ({
    sourcePath: new URL(file).pathname, includeRoot: '/book',
    resolver: path => {
      const id = '/book/' + path
      const source = path === 'mid.crv' ? middle : '# X'
      return { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source) }
    },
  })
  const edit = renameRequest(index, child, '# X', { line: 0, character: 2 }, 'B', undefined, includesFor)
  assert.deepEqual(edit?.changes?.[mid]?.map(change => change.range.start.line), [4])
})

test('renaming a shifted heading cannot renumber a later link (#769)', () => {
  const source = '# A\n\n{{ a.crv }}\n\n{{ b.crv }}\n\nSee </#A-2> and </#A-3>.'
  const index = new WorkspaceIndex()
  index.update(root, source, 1)
  for (const name of ['a', 'b']) index.update(`file:///book/${name}.crv`, '# A', 1)
  const options: IncludeOptions = {
    sourcePath: '/book/top.crv', includeRoot: '/book',
    resolver: path => ({ ok: true, id: '/book/' + path, watch: '/book/' + path, source: '# A', bytes: 3 }),
  }
  assert.equal(renameRequest(index, root, source, { line: 6, character: 8 }, 'Z', options), null)
})

test('both parent resolutions count for references while rename refuses the shared usage (#769)', () => {
  const index = new WorkspaceIndex()
  const contents = 'See </#X>.'
  index.update(child, contents, 1)
  const hosts = ['a', 'b']
  for (const name of hosts) {
    index.update(`file:///book/${name}.crv`, '# X', 1)
    index.update(`file:///book/top-${name}.crv`, `{{ ${name}.crv }}\n\n{{ child.crv }}`, 1)
  }
  const includesFor = (file: string): IncludeOptions => ({
    sourcePath: new URL(file).pathname, includeRoot: '/book',
    resolver: path => {
      const source = path === 'child.crv' ? contents : '# X'
      return { ok: true, id: '/book/' + path, watch: '/book/' + path, source, bytes: Buffer.byteLength(source) }
    },
  })
  for (const name of hosts) {
    const uri = `file:///book/${name}.crv`
    const pos = { line: 0, character: 2 }
    const refs = referencesRequest(index, uri, '# X', pos, { includeDeclaration: false }, undefined, { includesFor })
    assert.deepEqual(refs?.map(ref => ref.uri), [child])
    assert.equal(renameRequest(index, uri, '# X', pos, 'Z', undefined, includesFor), null)
  }
})

test('a hidden usage cannot enter workspace fallback by normalization (#769)', () => {
  const index = new WorkspaceIndex()
  index.update(root, '# Café', 1)
  index.update(child, '[^n]: See </#Cafe\u0301>.', 1)
  const position = { line: 0, character: 2 }
  assert.deepEqual(referencesRequest(index, root, '# Café', position, { includeDeclaration: false }), [])
  assert.deepEqual(Object.keys(renameRequest(index, root, '# Café', position, 'B')?.changes ?? {}), [root])
})

test('replay rejects edits that invalidate section or line selections (#769)', () => {
  for (const selector of ['#A', '@lines:1-1']) {
    const { index, includes } = book('', '# A')
    const source = `# A\n\n{{ child.crv ${selector} }}\n\nSee </#A-2>.`
    index.update(root, source, 2)
    assert.equal(renameRequest(index, root, source, { line: 4, character: 8 }, 'Z', includes), null)
  }
})

test('replay honors reservations by explicit ids and independent numeric headings (#769)', () => {
  for (const host of ['# Other', 'text', '| t |\n^ Table #: T']) {
    const { index, includes, source } = book(`{#A}\n${host}\n\nSee </#A-2>.`, '# A')
    assert.equal(renameRequest(index, root, source, { line: 2, character: 2 }, 'Z', includes), null)
  }
  const { index, includes } = book('', '# Chapter 1')
  const source = '# Chapter\n\n{{ child.crv }}\n\nSee </#Chapter-1>.'
  index.update(root, source, 2)
  assert.ok(renameRequest(index, root, source, { line: 0, character: 2 }, 'Z', includes))
})

test('a shared usage with one reachable host still reports that group (#769)', () => {
  const contents = 'See </#X>.'
  const { index, includes } = book('# X', contents)
  index.update('file:///book/second.crv', '{{ child.crv }}', 1)
  const includesFor = (file: string) => ({ ...includes, sourcePath: new URL(file).pathname })
  const pos = { line: 0, character: 7 }
  const refs = referencesRequest(index, child, contents, pos, { includeDeclaration: true }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.uri).sort(), [child, root])
  assert.equal(renameRequest(index, child, contents, pos, 'Z', undefined, includesFor), null)
})

test('local fallback heading wins before workspace lookup when merging is disabled (#769)', () => {
  const index = new WorkspaceIndex()
  const source = '{{ child.crv }}\n\n[^n]: {#x}\n    # Parent\n\nSee </#x>.'
  index.update(root, source, 1)
  index.update(child, '# x', 1)
  const edits = renameRequest(index, root, source, { line: 5, character: 7 }, 'Z')
  assert.deepEqual(edits?.changes?.[root]?.map(edit => edit.range.start.line), [2, 5])
  assert.equal(edits?.changes?.[child], undefined)
})

test('standalone links survive a shifted id rename or the edit is refused (#769)', () => {
  const { index, includes } = book('', '# A\n\n# A')
  const source = '# A\n\n{{ child.crv }}\n\nSee </#A-2>.'
  index.update(root, source, 2)
  index.update('file:///book/other.crv', 'See </#A-2>.', 1)
  assert.equal(renameRequest(index, root, source, { line: 4, character: 8 }, 'B', includes), null)
})

test('replay detects a switch to an identically shaped section (#769)', () => {
  const contents = '# A\n\nfirst\n\n# A\n\nsecond'
  const { index, includes } = book('', contents)
  index.update(root, '{{ child.crv #A }}', 2)
  const edit = renameRequest(index, child, contents, { line: 0, character: 2 }, 'B', undefined,
    uri => uri === root ? includes : undefined)
  assert.equal(edit, null)
})

test('a stale alias cannot initiate a partial rename (#769)', () => {
  const index = new WorkspaceIndex()
  const contents = '# X\n\nSee </#X>.'
  index.update(child, contents, 1)
  index.update('file:///link/child.crv', contents, 2)
  assert.equal(renameRequest(index, child, contents, { line: 0, character: 2 }, 'B', undefined, undefined,
    uri => uri.replace('/link/', '/book/')), null)
})

test('a local fallback heading also owns exact fragment usages (#769)', () => {
  const source = '{{ child.crv }}\n\n[^n]: {#X}\n    # X\n\nSee [go](#X).'
  const index = new WorkspaceIndex()
  index.update(child, '# X', 1)
  index.update(root, source, 1)
  const edit = renameRequest(index, root, source, { line: 5, character: 10 }, 'Z')
  assert.deepEqual(edit?.changes?.[root]?.map(change => change.range.start.line), [2, 5])
  assert.equal(edit?.changes?.[child], undefined)
})

test('references from a shared usage report both reachable parents (#769)', () => {
  const contents = 'See </#X>.'
  const { index, includes, source } = book('# X', contents)
  const second = 'file:///book/second.crv'
  index.update(second, source, 1)
  const includesFor = (file: string) => ({ ...includes, sourcePath: new URL(file).pathname })
  const pos = { line: 0, character: 7 }
  const found = referencesRequest(index, child, contents, pos, { includeDeclaration: true }, undefined, { includesFor })
  assert.deepEqual(found?.map(location => location.uri).sort(), [child, second, root])
  assert.equal(renameRequest(index, child, contents, pos, 'Z', undefined, includesFor), null)
})

test('updated first-open alias cannot outrank the buffer used by the resolver (#769)', () => {
  const { index, includes, source } = book('See </#X>.', '# X')
  const alias = 'file:///link/child.crv'
  index.update(alias, '# X', 1)
  index.update(child, '# Other', 2)
  const edit = renameRequest(index, root, source, { line: 2, character: 7 }, 'B', includes, undefined,
    uri => uri.replace('/link/', '/book/'), [root, child, alias])
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), [root, alias])
})

test('rename refuses a new local winner at a standalone usage (#769)', () => {
  const index = new WorkspaceIndex()
  const source = '# Z\n\nSee </#Cafe\u0301>.'
  index.update(root, source, 1)
  index.update(child, '# Café', 1)
  assert.equal(renameRequest(index, root, source, { line: 2, character: 7 }, 'Z'), null)
})

test('line-selected code retains its contents when a heading gains an attribute (#769)', () => {
  const { index, includes, source } = book('See </#X>.', '# X')
  index.update('file:///book/code.crv', '{{ child.crv @lines:1-1 @code }}', 1)
  const edit = renameRequest(index, root, source, { line: 2, character: 7 }, 'B', includes,
    file => ({ ...includes, sourcePath: new URL(file).pathname }))
  assert.equal(edit, null)
})

test('replay canonicalizes once per file (#769)', () => {
  const { index, includes, source } = book('See </#X>. '.repeat(1000), '# X')
  let calls = 0
  const edit = renameRequest(index, root, source, { line: 2, character: 7 }, 'B', includes, undefined,
    file => { calls++; return file })
  assert.ok(edit)
  assert.equal(calls, 2)
})

test('partial selection cannot redirect the child usage when opened independently (#769)', () => {
  const { index, includes } = book('', '{#B}\n# Existing\n\nSee </#Cafe\u0301>.')
  const source = '{{ child.crv @lines:4-4 }}\n\n# Café'
  index.update(root, source, 2)
  assert.equal(renameRequest(index, root, source, { line: 2, character: 2 }, 'B', includes), null)
})

test('a shared parent can supply a declaration outside the child merge (#769)', () => {
  const index = new WorkspaceIndex()
  const files = new Map([
    [root, '{{ b.crv }}\n\n{{ child.crv }}'],
    [child, '# X'],
    ['file:///book/b.crv', '{{ d.crv }}\n\nSee </#X>.'],
    ['file:///book/d.crv', 'Hi'],
  ])
  for (const [file, text] of files) index.update(file, text, 1)
  const includesFor = (file: string): IncludeOptions => ({
    sourcePath: new URL(file).pathname, includeRoot: '/book',
    resolver: path => {
      const id = '/book/' + path
      const source = files.get('file://' + id)!
      return { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source) }
    },
  })
  const refs = referencesRequest(index, child, '# X', { line: 0, character: 2 }, { includeDeclaration: false }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.uri), ['file:///book/b.crv'])
})

test('nested non-heading hosts on the same line keep distinct incoming usages (#769)', () => {
  const contents = '{#X}\n> ```js {#X}\n> x\n> ```\n> ^ Listing #: L\n'
  const { index, includes } = book('See </#X> and [g](#X).', contents)
  const incoming = { includesFor: (file: string) => file === root ? includes : undefined }
  for (const [line, character, column] of [[0, 2, 19], [1, 10, 7]] as const) {
    const found = referencesRequest(index, child, contents, { line, character }, { includeDeclaration: false }, undefined, incoming)
    assert.deepEqual(found?.map(hit => hit.range.start.character), [column])
  }
})

test('a stale disk heading cannot win over an active numbered host (#769)', () => {
  const index = new WorkspaceIndex()
  const alias = 'file:///link/child.crv'
  const table = 'file:///book/table.crv'
  const canonical = (file: string) => file.replace('/link/', '/book/')
  index.update(child, '{id="Cafe\u0301"}\n# Old', 'disk:1')
  index.update(alias, 'Removed', 1)
  index.update(table, '{id="Café"}\n| t |\n^ Table #: T', 1)
  index.update(root, 'See </#Café>.', 1)
  assert.equal(definitionRequest(index, root, 'See </#Café>.', { line: 0, character: 7 }, undefined, canonical)?.uri, table)
  assert.equal(workspaceGraph(index, { canonical }).edges.find(edge => edge.from === root)?.to, table)
})

test('rename rejects resolver text that disagrees with the indexed host', () => {
  const { index, source, includes } = book('See </#Y>.', '# Y')
  index.update(child, '# X', 2)
  index.update('file:///other.crv', 'See </#X>.', 1)
  assert.equal(renameRequest(index, root, source, { line: 2, character: 7 }, 'B', includes), null)
})

test('partial includes preserve unchanged local bindings in the full child', () => {
  const index = new WorkspaceIndex()
  const contents = '{id="Café"}\n# First\n\n{#Z}\n# Existing\n\nSee </#Z>.'
  const { includes } = book('', contents)
  index.update(root, '{{ child.crv @lines:4-7 }}', 1)
  index.update(child, contents, 1)
  const uri = 'file:///other.crv'
  const source = 'See </#Cafe\u0301>.'
  index.update(uri, source, 1)
  assert.equal(renameRequest(index, uri, source, { line: 0, character: 7 }, 'Z', undefined,
    file => file === root ? includes : undefined), null)
})

test('a provisional listing does not displace a real workspace heading', () => {
  const index = new WorkspaceIndex()
  const source = '{#x}\n{{ example.js @code:js }}\n^ Listing #: L\n\nSee </#x>.'
  index.update(root, source, 1)
  index.update(child, '# x', 1)
  const position = { line: 4, character: 7 }
  const changes = renameRequest(index, root, source, position, 'B')?.changes
  assert.ok(changes?.[child])
  assert.deepEqual(changes[root]?.map(edit => edit.range.start), [position])
})

test('unresolved collapsed labels keep legacy citation references at both cursor positions', () => {
  const { index, source, includes } = book('[see:@doe][]\n\n[@doe]: Entry.', '# Other')
  for (const character of [5, 6]) {
    const found = referencesRequest(index, root, source, { line: 2, character }, { includeDeclaration: true }, includes)
    assert.equal(found?.length, 2)
  }
})

test('navigation from a child uses the same parent table as rename', () => {
  const contents = 'See </#X>.'
  const { index, includes } = book('{#X}\n| t |\n^ Table #: T', contents)
  index.update('file:///other.crv', '# X', 1)
  const includesFor = (uri: string) => uri === root ? includes : undefined
  assert.equal(definitionRequest(index, child, contents, { line: 0, character: 7 }, undefined, undefined, undefined, includesFor)?.uri, root)
  assert.equal(workspaceGraph(index, { includesFor }).edges.find(edge => edge.kind === 'reference')?.to, root)
})

test('an anchor edit cannot unbind an enclosing external reference', () => {
  const { index, includes } = book('', '# Intro')
  const source = '# Intro\n\n{{ child.crv }}\n\n[go </#Intro-2>][]\n\n[go </#Intro-2>]: /url'
  index.update(root, source, 2)
  assert.equal(renameRequest(index, root, source, { line: 4, character: 7 }, 'Z', includes), null)
})

test('renaming cannot promote an old NFC duplicate over an existing target', () => {
  const index = new WorkspaceIndex()
  const source = '{id="Café"}\n# A\n\n{id="Cafe\u0301"}\n# B'
  index.update(root, source, 1)
  index.update(child, '{id="Cafe\u0301"}\n# Other', 1)
  index.update('file:///other.crv', 'See </#Cafe\u0301>.', 1)
  assert.equal(renameRequest(index, root, source, { line: 0, character: 5 }, 'Z'), null)
})

test('an NFC equivalent local heading cannot capture an edited crossref', () => {
  const index = new WorkspaceIndex()
  const source = '{id="K"}\n# Local\n\nSee </#Cafe\u0301>.'
  index.update(root, source, 1)
  index.update(child, '# Café', 1)
  assert.equal(renameRequest(index, root, source, { line: 3, character: 7 }, 'K'), null)
})

test('explicit label destinations preserve numbered targets through a merge', () => {
  const { index, includes, source } = book('[go][r]\n\n[r]: #Café\n\nSee </#Cafe\u0301>.', '{id="Café"}\n| t |\n^ Table #: T')
  assert.equal(renameRequest(index, root, source, { line: 6, character: 7 }, 'Z', includes), null)
})

test('shortcut references keep their destinations when a nested anchor changes', () => {
  const index = new WorkspaceIndex()
  index.update(root, '# Café\n\n[go </#Café>]\n\n[go </#Café>]: /url', 1)
  const source = 'See </#Cafe\u0301>.'
  index.update(child, source, 1)
  assert.equal(renameRequest(index, child, source, { line: 0, character: 7 }, 'Z'), null)
})

test('nested legacy citations keep their definition inside a fragment link', () => {
  const index = new WorkspaceIndex()
  const source = '[see @doe](#X)'
  index.update(root, source, 1)
  index.update(child, '# X\n\n[@doe]: Entry.', 1)
  assert.equal(definitionRequest(index, root, source, { line: 0, character: 7 })?.range.start.line, 2)
})

test('incoming navigation uses the indexed first-line BOM offset and refuses stale positions', () => {
  const contents = '\uFEFFSee </#X>.'
  const { index, includes, source } = book('{#X}\n| t |\n^ Table #: T', contents)
  const other = 'file:///other.crv'
  index.update(other, '# X\n\n# Y', 1)
  const includesFor = (uri: string) => uri === root ? includes : undefined
  const destination = () => workspaceGraph(index, { includesFor }).edges.find(edge => edge.from === child)?.to
  assert.equal(destination(), root)
  assert.equal(renameRequest(index, root, source, { line: 2, character: 2 }, 'Z', includes, includesFor)?.changes?.[child]?.[0]?.range.start.character, 8)
  index.update(child, '\uFEFFSee </#Y>.', 2)
  assert.equal(destination(), other)
})

test('a new local winner cannot capture a child usage supplied by a parent', () => {
  const contents = '{id="Café"}\n# First\n\nSee </#Z>.'
  const { includes } = book('', contents)
  const index = new WorkspaceIndex()
  index.update(child, contents, 1)
  index.update(root, '{{ child.crv @lines:4-4 }}\n\n# Z', 1)
  const other = 'file:///other.crv'
  const source = 'See </#Cafe\u0301>.'
  index.update(other, source, 1)
  assert.equal(renameRequest(index, other, source, { line: 0, character: 7 }, 'Z', undefined,
    uri => uri === root ? includes : undefined), null)
})

test('the root merge owns both usages when an include shifts a generated heading', () => {
  const { index, includes, source } = book('# A\n\nSee </#A> and </#A-2>.', '# A')
  const edits = renameRequest(index, root, source, { line: 4, character: 17 }, 'Z', includes)
  assert.deepEqual(edits?.changes?.[root]?.map(edit => edit.range.start.line), [2, 4])
})

test('the selected duplicate heading owns only its partial include references', () => {
  const contents = '{id="Café"}\n# One\n\n{id="Café"}\n# Two'
  const { index, includes } = book('', contents)
  index.update(root, '{{ child.crv @lines:4-5 }}\n\nSee </#Cafe\u0301>.', 2)
  index.update('file:///other.crv', 'See </#Café>.', 1)
  const incoming = { includesFor: (uri: string) => uri === root ? includes : undefined }
  const found = referencesRequest(index, child, contents, { line: 3, character: 5 }, { includeDeclaration: false }, undefined, incoming)
  assert.deepEqual(found?.map(location => location.uri), [root])
})

test('a definition miss skips unrelated include resolvers', () => {
  const { index, includes } = book('# X', 'See </#X>.')
  for (let i = 0; i < 500; i++) index.update(`file:///book/doc${i}.crv`, '{{ unrelated.crv }}', 1)
  const reads: string[] = []
  const includesFor = (uri: string) => { reads.push(uri); return includes }
  const found = definitionRequest(index, child, 'See </#X>.', { line: 0, character: 7 }, undefined, undefined, undefined, includesFor)
  assert.equal(found?.uri, root)
  assert.deepEqual(reads, [root])
})

test('a fragment repeated in the title is renamed in the destination only', () => {
  const index = new WorkspaceIndex()
  index.update(root, '# Café\n\n[go](#Café "title #Café")', 1)
  const contents = 'See </#Cafe\u0301>.'
  index.update(child, contents, 1)
  const edit = renameRequest(index, child, contents, { line: 0, character: 7 }, 'Z')
  assert.deepEqual(edit?.changes?.[root]?.map(({ range, newText }) => [range.start.line, range.start.character, range.end.character, newText]),
    [[0, 0, 0, '{#Z}\n'], [2, 6, 10, 'Z']])
})

test('a provisional listing with no other winner keeps its own crossref', () => {
  const index = new WorkspaceIndex()
  const source = '{#x}\n{{ example.js @code:js }}\n^ Listing #: L\n\nSee </#x>.'
  index.update(root, source, 1)
  const edits = renameRequest(index, root, source, { line: 0, character: 2 }, 'Z')
  assert.deepEqual(edits?.changes?.[root]?.map(edit => edit.range.start.line), [0, 4])
})

test('incoming definitions follow quoted hashes and unindexed intermediate documents', () => {
  for (const path of ['old#1.crv', 'mid.txt']) {
    const index = new WorkspaceIndex()
    const contents = 'See </#X>.'
    const uri = 'file:///book/old%231.crv'
    index.update(root, '{{ "' + path + '" }}\n\n{#X}\n| t |\n^ Table #: T', 1)
    index.update(uri, contents, 1)
    index.update('file:///other.crv', '# X', 1)
    const includes: IncludeOptions = {
      includeRoot: '/book', sourcePath: '/book/top.crv',
      resolver: name => {
        const id = '/book/' + name
        const source = name === 'mid.txt' ? '{{ "old#1.crv" }}' : contents
        return { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source) }
      },
    }
    const includesFor = (file: string) => file === root ? includes : undefined
    assert.equal(definitionRequest(index, uri, contents, { line: 0, character: 7 }, undefined, undefined, undefined, includesFor)?.uri, root)
    if (path === 'old#1.crv') assert.equal(workspaceGraph(index, { includesFor }).edges.find(edge => edge.kind === 'include')?.to, uri)
  }
})

test('a graph reads the same parent once for links in both directions', () => {
  const { index, includes } = book('# Parent\n\nSee </#Child>.', '# Child\n\nSee </#Parent>.')
  let calls = 0
  const resolver: NonNullable<IncludeOptions['resolver']> = (...args) => { calls++; return includes.resolver!(...args) }
  const graph = workspaceGraph(index, { includesFor: uri => uri === root ? { ...includes, resolver } : undefined })
  assert.equal(graph.edges.filter(edge => edge.kind === 'reference' && edge.to).length, 2)
  assert.equal(calls, 1)
})

test('nested footnote punctuation keeps its own definition and references', () => {
  const contents = '[go [^n]][Title]\n\n[^n]: Note.'
  const { index, includes } = book('# Title', contents)
  const includesFor = () => includes
  for (const character of [4, 5, 6, 7]) {
    const pos = { line: 0, character }
    assert.equal(definitionRequest(index, child, contents, pos, undefined, undefined, undefined, includesFor)?.uri, child)
    const refs = referencesRequest(index, child, contents, pos, { includeDeclaration: true }, undefined, { includesFor })
    assert.deepEqual(refs?.map(ref => ref.uri), [child, child])
  }
})

test('the requesting merge owns a citation-like heading label with an indexed child', () => {
  const { index, includes, source } = book('[see:@doe][]\n\n[@doe]: Entry.', '# see:@doe')
  for (const character of [2, 5, 6]) {
    assert.equal(definitionRequest(index, root, source, { line: 2, character }, includes, undefined, undefined, () => includes)?.uri, child)
  }
})

test('whole code listings reflect safe edits to the displayed file', () => {
  const contents = '{#X}\n# Title\n\nSee </#X>.'
  const { index, includes } = book('', contents)
  index.update(root, '{{ child.crv @code }}', 2)
  const edit = renameRequest(index, child, contents, { line: 3, character: 7 }, 'Y', undefined, () => includes)
  assert.deepEqual(edit?.changes?.[child]?.map(change => change.newText), ['Y', 'Y'])
})

test('prepare rejects a shared crossref with competing parent declarations', () => {
  const contents = 'See </#X>.'
  const { index, includes, source } = book('# X', contents)
  const incoming = { includesFor: (file: string) => ({ ...includes, sourcePath: new URL(file).pathname }) }
  const prepare = () => prepareRenameRequest(index, child, contents, { line: 0, character: 7 }, undefined, incoming)
  assert.equal(prepare()?.placeholder, 'X')
  index.update('file:///book/other.crv', source, 1)
  assert.equal(prepare(), null)
})

test('a stale disk citation cannot mask heading capture in the active buffer', () => {
  const { index, includes, source } = book('# see:@smith\n\n[@doe]: /u', '[see:@doe][]\n\nHello world')
  const alias = 'file:///link/child.crv'
  index.update(alias, 'Old\n\n[@doe]', 'disk:2')
  const rename = (name: string) => renameRequest(index, root, source, { line: 4, character: 2 }, name,
    includes, () => includes, file => file === alias ? child : file, [root, child])
  assert.equal(rename('smith'), null)
  assert.deepEqual(Object.keys(rename('brown')?.changes ?? {}).sort(), [child, root])
})

test('nested legacy citation markers keep the local citation definition', () => {
  const contents = '[go [@doe]][Title]\n\n[@doe]: /u'
  const { index, includes } = book('# Title', contents)
  for (const character of [5, 6]) {
    const found = definitionRequest(index, child, contents, { line: 0, character }, undefined, undefined, undefined, () => includes)
    assert.equal(found?.uri, child)
    assert.equal(found?.range.start.line, 2)
  }
})

test('nested image text keeps the local image definition and reference group', () => {
  const contents = '[![pic][img]][X]\n\n[img]: pic.png'
  const { index, includes } = book('# X', contents)
  const includesFor = () => includes
  const pos = { line: 0, character: 4 }
  assert.equal(definitionRequest(index, child, contents, pos, undefined, undefined, undefined, includesFor)?.uri, child)
  const refs = referencesRequest(index, child, contents, pos, { includeDeclaration: true }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.uri), [child, child])
})

test('references on a root heading link read only its own merge', () => {
  const { index, includes, source } = book('[go][First]', '# First')
  for (let i = 0; i < 100; i++) index.update('file:///book/' + i + '.crv', '{{ other.crv }}', 1)
  let calls = 0
  const config: IncludeOptions = { ...includes, resolver: (name, context) => {
    calls++
    return includes.resolver!(name, context)
  } }
  const refs = referencesRequest(index, root, source, { line: 2, character: 5 }, { includeDeclaration: true }, config, { includesFor: () => config })
  assert.ok(refs?.some(ref => ref.uri === child))
  assert.equal(calls, 1)
})

test('a shadowed standalone heading link follows the merged owner without becoming editable', () => {
  const { index, includes, source } = book('# X\n\n[go][X]', '# X')
  const includesFor = () => includes
  const edge = workspaceGraph(index, { includesFor }).edges.find(item => item.kind === 'reference')
  assert.equal(edge?.to, child)
  const refs = referencesRequest(index, child, '# X', { line: 0, character: 2 }, { includeDeclaration: false }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.uri), [root])
  assert.equal(prepareRenameRequest(index, root, source, { line: 4, character: 5 }, includes, { includesFor }), null)
})

test('declarations sharing an ambiguously owned child cannot prepare a rename', () => {
  const { index, includes, source } = book('# X', 'See </#X>.')
  const other = 'file:///book/other.crv'
  index.update(other, source, 1)
  const includesFor = (file: string) => ({ ...includes, sourcePath: new URL(file).pathname })
  for (const uri of [root, other]) {
    assert.equal(prepareRenameRequest(index, uri, source, { line: 2, character: 2 }, includesFor(uri), { includesFor }), null)
  }
})

test('opaque implicit links remain heading-only when a paragraph owns the fragment', () => {
  const contents = '{#X}\n# Title'
  const { index, includes } = book('', contents)
  index.update(root, '{#X}\nparagraph\n\n{{ child.crv }}\n\n# Title\n\n[Title][]', 2)
  const includesFor = () => includes
  assert.equal(workspaceGraph(index, { includesFor }).edges.find(edge => edge.kind === 'reference')?.to, child)
  const refs = referencesRequest(index, child, contents, { line: 0, character: 2 }, { includeDeclaration: false }, undefined, { includesFor })
  assert.deepEqual(refs?.map(ref => ref.uri), [root])
})

test('disabled includes preserve the standalone heading label across citation operations', () => {
  const index = new WorkspaceIndex()
  const source = '# see:@doe\n\n[see:@doe][]\n\n[@doe]: /u\n\n{{ b.crv }}'
  index.update(root, source, 1)
  const edit = renameRequest(index, root, source, { line: 4, character: 2 }, 'smith')
  assert.deepEqual(edit?.changes?.[root]?.map(change => change.range.start.line), [4])
  assert.deepEqual(workspaceGraph(index).edges.filter(edge => edge.kind === 'citation'), [])
})

test('citation extension punctuation does not navigate to the enclosing incoming heading', () => {
  const contents = '[go :cite[foo; bar]][Intro]'
  const { index, includes } = book('# Intro', contents)
  for (const character of [4, 5, 9, 14]) {
    assert.equal(definitionRequest(index, child, contents, { line: 0, character }, undefined, undefined, undefined, () => includes), null)
  }
})

test('retained standalone heading labels never prepare as citations', () => {
  const { index, includes, source } = book('# see:@doe\n\n[see:@doe][]\n\n[@doe]: /u', '# Other')
  const pos = { line: 4, character: 6 }
  assert.equal(prepareRenameRequest(index, root, source, pos, includes, { includesFor: () => includes }), null)
  assert.equal(prepareRenameRequest(index, root, source, pos), null)
})

test('file-local image references exclude a same-key incoming heading link', () => {
  const contents = '[go][X] and ![pic][X]'
  const { index, includes } = book('# X', contents)
  const pos = { line: 0, character: contents.lastIndexOf('X') }
  const refs = referencesRequest(index, child, contents, pos, { includeDeclaration: true }, undefined, { includesFor: () => includes })
  assert.deepEqual(refs?.map(ref => ref.range.start), [pos])
})
