import assert from 'node:assert/strict'
import test from 'node:test'
import type { IncludeResolver } from './include-path.js'
import { referencesRequest } from './references-request.js'
import { prepareRename } from './rename.js'
import { WorkspaceIndex } from './workspace-index.js'

function resolverFor(files: ReadonlyMap<string, string>, reads: string[]): IncludeResolver {
  return (name) => {
    reads.push(name)
    const source = files.get(name)
    if (source === undefined) return { ok: false, id: name, denial: 'not-found' }
    return { ok: true, id: '/' + name, watch: '/' + name, source, bytes: Buffer.byteLength(source) }
  }
}

const uri = 'file:///doc.crv'

test('a multiline footnote retains the whole rename placeholder and both references (#788)', () => {
  const source = '[^first\nsecond]\n\n[^first second]: note'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  const position = { line: 0, character: 3 }
  assert.deepEqual(prepareRename(source, position), {
    range: { start: { line: 0, character: 2 }, end: { line: 1, character: 6 } }, placeholder: 'first\nsecond',
  })
  const refs = referencesRequest(index, uri, source, position, { includeDeclaration: true })
  assert.deepEqual(refs?.map((loc) => loc.range.start.line), [0, 3])
})

test('the exact image key excludes the implicit heading label on the same line (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '{{ child.crv }}\n\n![pic][A] and [go][A]'
  index.update(uri, source, 1)
  const reads: string[] = []
  const resolver = resolverFor(new Map([['child.crv', '# A']]), reads)
  const refs = referencesRequest(index, uri, source, { line: 2, character: 3 }, { includeDeclaration: false },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(refs, [{ uri, range: { start: { line: 2, character: 7 }, end: { line: 2, character: 8 } } }])
  assert.deepEqual(reads, ['child.crv'])
})

test('the child resolver settles conflicting reader answers in either order (#773)', () => {
  const files = new Map([['doc.crv', '# x'], ['b.txt', 'See </#x>.\n\n{{ d.crv }}'], ['d.crv', '# x']])
  for (const denied of ['a.crv', 'z.crv']) {
    const index = new WorkspaceIndex()
    index.update(uri, '# x', 1)
    for (const name of ['a.crv', 'z.crv']) index.update('file:///' + name, '{{ doc.crv }}\n\n{{ b.txt }}', 1)
    const reads: string[] = []
    const resolver = resolverFor(files, reads)
    const restricted: IncludeResolver = (name, ctx) => name === 'd.crv' ? { ok: false, id: name, denial: 'outside-root' } : resolver(name, ctx)
    const includesFor = (file: string) => ({
      resolver: file.endsWith('/' + denied) ? restricted : resolver, sourcePath: new URL(file).pathname, includeRoot: '/',
    })
    assert.deepEqual(referencesRequest(index, uri, '# x', { line: 0, character: 2 }, { includeDeclaration: false },
      includesFor(uri), { includesFor }), [])
    assert.ok(reads.every((name) => files.has(name)))
  }
})

test('a partial reader uses updated declarations, ownership and suppression together (#773)', () => {
  const paragraph = '{#x}\nText\n\n{#x}\n# Heading\n\nSee [live](#x).'
  for (const [source, sibling, line, character, expected] of [
    ['See </#x>.', 'Plain.\n\n{{ y.crv }}\n\n[^n]: {#x}\n    # Hidden', 0, 7, []],
    [paragraph, 'Plain.\n\nSee </#x>.', 6, 6, [uri, uri]],
    ['# x', '# x', 0, 2, [uri]],
  ] as const) {
    const index = new WorkspaceIndex()
    index.update(uri, source, 1)
    index.update('file:///h.crv', 'Plain.', 'disk:1')
    index.update('file:///top.crv', '{{ doc.crv }}\n\n{{ h.crv @lines:1-1 }}', 1)
    const files = new Map([['doc.crv', source], ['h.crv', sibling], ['y.crv', 'Plain.']])
    const reads: string[] = []
    const refs = referencesRequest(index, uri, source, { line, character }, { includeDeclaration: true },
      { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/' })
    assert.deepEqual(refs?.map((loc) => loc.uri), expected, sibling)
    assert.ok(reads.every((name) => files.has(name)))
  }
})

test('a later selected include keeps its answer when an earlier code include uses the same path (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\n{{ b.txt @lines:3-5 }}'
  index.update(uri, source, 1)
  const files = new Map([['b.txt', '{{ d.crv @code }}\n\nSee </#x>.\n\n{{ d.crv }}'], ['d.crv', '# x']])
  const reads: string[] = []
  assert.deepEqual(referencesRequest(index, uri, source, { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/' }), [])
  assert.deepEqual(reads, ['b.txt', 'd.crv'])
})

test('a thrown dependency and two successes use the child settings regardless of order (#773)', () => {
  const files = new Map([['doc.crv', '# x'], ['b.txt', '{{ d.crv @code }}\n\nSee </#x>.\n\n{{ d.crv }}'], ['d.crv', '# x']])
  for (const failed of ['a.crv', 'm.crv', 'z.crv']) {
    const index = new WorkspaceIndex()
    index.update(uri, '# x', 1)
    for (const name of ['a.crv', 'm.crv', 'z.crv']) index.update('file:///' + name, '{{ doc.crv }}\n\n{{ b.txt }}', 1)
    const reads: string[] = []
    const resolver = resolverFor(files, reads)
    const throwing: IncludeResolver = (name, ctx) => {
      if (name === 'd.crv') throw new Error('unreadable')
      return resolver(name, ctx)
    }
    const includesFor = (file: string) => ({
      resolver: file.endsWith('/' + failed) ? throwing : resolver, sourcePath: new URL(file).pathname, includeRoot: '/',
    })
    assert.deepEqual(referencesRequest(index, uri, '# x', { line: 0, character: 2 }, { includeDeclaration: false },
      includesFor(uri), { includesFor }), [])
    assert.ok(reads.every((name) => files.has(name)))
  }
})

test('nested partial selections cannot borrow an earlier code directive’s permitted read (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\n{{ b.txt @lines:1-1 }}\n\n{{ a.txt }}'
  index.update(uri, source, 1)
  const files = new Map([
    ['a.txt', 'See </#x>.\n\n{{ b.txt @lines:3-5 }}'],
    ['b.txt', '{{ d.crv @code }}\n\nPlain.\n\n{{ d.crv }}'], ['d.crv', '# x'],
  ])
  const reads: string[] = []
  const found = referencesRequest(index, uri, source, { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/', maxResolverCalls: 4 })
  assert.deepEqual(found?.map((loc) => loc.uri), ['file:///a.txt'])
  assert.deepEqual(reads, ['b.txt', 'd.crv', 'a.txt', 'b.txt'])
})

test('a merged heading no longer declares its old standalone spelling (#773)', () => {
  const index = new WorkspaceIndex()
  const source = 'See </#Hello-s>.'
  index.update(uri, source, 1)
  index.update('file:///top.crv', '{{ other.crv }}', 1)
  index.update('file:///other.crv', 'Old.', 'disk:1')
  const files = new Map([['other.crv', '{{ h.crv }}\n\n# Hello {{ $s }}'], ['h.crv', '{$s}: world']])
  const reads: string[] = []
  assert.deepEqual(referencesRequest(index, uri, source, { line: 0, character: 7 }, { includeDeclaration: true },
    { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/' }), [])
  assert.ok(reads.every((name) => files.has(name)))
})

test('current disk BOM controls first-line positions even for BOM-only changes (#773)', () => {
  for (const [old, current, column] of [
    ['Plain.', '\uFEFFSee </#x>.', 5], ['See </#x>.', '\uFEFFSee </#x>.', 5], ['\uFEFFSee </#x>.', 'See </#x>.', 4],
  ] as const) {
    const index = new WorkspaceIndex()
    const source = '# x\n\n{{ child.crv }}'
    index.update(uri, source, 1)
    index.update('file:///child.crv', old, 'disk:1')
    const reads: string[] = []
    const found = referencesRequest(index, uri, source, { line: 0, character: 2 }, { includeDeclaration: false },
      { resolver: resolverFor(new Map([['child.crv', current]]), reads), sourcePath: '/doc.crv', includeRoot: '/' })
    assert.deepEqual(found?.map((loc) => loc.range.start.character), [column])
    assert.deepEqual(reads, ['child.crv'])
  }
})

test('the dormant source uses only the expected fixture paths (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '{{ a.crv }}\n\n{$s}: See </#x>.'
  const files = new Map([
    ['a.crv', '# x'], ['s.crv', source], ['top.crv', '# x\n\n{{ s.crv }}\n\nUse {{ $s }}.'],
  ])
  for (const [name, text] of files) index.update('file:///' + name, text, 1)
  const reads: string[] = []
  const found = referencesRequest(index, 'file:///s.crv', source, { line: 2, character: 13 }, { includeDeclaration: true },
    { resolver: resolverFor(files, reads), sourcePath: '/s.crv', includeRoot: '/' })
  assert.deepEqual(found?.map((loc) => loc.uri).sort(), ['file:///s.crv', 'file:///top.crv'])
  assert.deepEqual(reads, ['a.crv', 's.crv', 'a.crv'])
})

test('out-of-order partial readers replay only the selected nested directive (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\n{{ a.txt @lines:3-5 }}\n\n{{ a.txt @lines:1-1 }}'
  index.update(uri, source, 1)
  const files = new Map([
    ['a.txt', '{{ b.txt @lines:1-1 }}\n\nSee </#x>.\n\n{{ b.txt @lines:3-3 }}'],
    ['b.txt', '{{ d.crv }}\n\n{{ d.crv @code }}'], ['d.crv', '# x'],
  ])
  const reads: string[] = []
  const found = referencesRequest(index, uri, source, { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/', maxResolverCalls: 5 })
  assert.deepEqual(found?.map((loc) => loc.uri), ['file:///a.txt'])
  assert.deepEqual(reads, ['a.txt', 'b.txt', 'd.crv', 'a.txt', 'b.txt'])
})

test('conflicting copies of one directive use the child resolver in both orders (#773)', () => {
  for (const denied of [1, 2]) {
    const index = new WorkspaceIndex()
    const source = '# x\n\n{{ b.txt }}\n\n{{ b.txt }}'
    index.update(uri, source, 1)
    const files = new Map([['b.txt', 'See </#x>.\n\n{{ d.crv }}'], ['d.crv', '# x']])
    const reads: string[] = []
    const read = resolverFor(files, reads)
    let calls = 0
    const resolver: IncludeResolver = (name, ctx) => {
      if (name === 'd.crv' && ++calls === denied) return { ok: false, id: name, denial: 'not-found' }
      return read(name, ctx)
    }
    const found = referencesRequest(index, uri, source, { line: 0, character: 2 }, { includeDeclaration: false },
      { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
    assert.deepEqual(found, [])
    assert.equal(calls, 3)
    assert.ok(reads.every((name) => files.has(name)))
  }
})

test('a cycle cannot replace an ancestor’s later dependency during replay (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\n{{ a.txt }}'
  index.update(uri, source, 1)
  const files = new Map([
    ['a.txt', 'See </#x>.\n\n{{ b.txt }}'], ['b.txt', '{{ c.txt }}\n\n{{ d.crv }}'],
    ['c.txt', '{{ b.txt }}'], ['d.crv', '# x'],
  ])
  const reads: string[] = []
  const found = referencesRequest(index, uri, source, { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found, [])
  assert.ok(reads.every((name) => files.has(name)))
})

test('a deferred reader can remove a stale matching declaration (#773)', () => {
  const index = new WorkspaceIndex()
  index.update(uri, '# x', 1)
  index.update('file:///a.crv', '# x', 'disk:1')
  index.update('file:///top.crv', '{{ a.crv }}', 1)
  const reads: string[] = []
  const found = referencesRequest(index, uri, '# x', { line: 0, character: 2 }, { includeDeclaration: true },
    { resolver: resolverFor(new Map([['a.crv', 'Plain.']]), reads), sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found?.map((loc) => loc.uri), [uri])
  assert.deepEqual(reads, ['a.crv'])
})

test('a full reference bound to a legacy citation definition follows its rename (#792)', () => {
  for (const label of ['[go][ @doe ]', '[go][@doe]', '![img][@doe]']) {
    const index = new WorkspaceIndex()
    const source = ':cite[doe]\n\n' + label + '\n\n[@doe]: /u'
    index.update(uri, source, 1)
    const changes = index.rename(uri, { line: 0, character: 6 }, 'smith')?.changes?.[uri]
    assert.deepEqual(changes?.map((edit) => edit.range.start.line), [0, 2, 4], label)
  }
})

test('depth-limited directives do not consume later recorded reads (#773)', () => {
  const files = new Map([
    ['deep.txt', '{{ b.txt @lines:1-1 }}'], ['b.txt', '{{ d.crv @code }}\n\nSee </#x>.\n\n{{ d.crv }}'], ['d.crv', '# x'],
  ])
  const directives = ['{{ deep.txt }}', '{{ b.txt @lines:3-5 }}']
  for (const order of [directives, [...directives].reverse()]) {
    const index = new WorkspaceIndex()
    const source = '# x\n\n' + order.join('\n\n')
    index.update(uri, source, 1)
    const reads: string[] = []
    const found = referencesRequest(index, uri, source, { line: 0, character: 2 }, { includeDeclaration: false },
      { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/', maxDepth: 2 })
    assert.deepEqual(found, [])
    assert.deepEqual(reads.sort(), ['b.txt', 'b.txt', 'd.crv', 'deep.txt'])
  }
})

test('an unindexed sibling uses the same BOM-free range as a direct include (#773)', () => {
  const index = new WorkspaceIndex()
  index.update(uri, '# x', 1)
  index.update('file:///top.crv', '{{ doc.crv }}\n\n{{ a.txt }}', 1)
  const files = new Map([['doc.crv', '# x'], ['a.txt', '\uFEFFSee </#x>.']])
  const reads: string[] = []
  const found = referencesRequest(index, uri, '# x', { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found, [{ uri: 'file:///a.txt', range: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } } }])
  assert.deepEqual(reads, ['doc.crv', 'a.txt'])
})

test('a merged miss skips independent disk readers (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '{{ f.crv }}\n\nSee </#missing>.'
  index.update(uri, source, 1)
  const files = new Map([['f.crv', 'Plain.'], ['other.crv', 'Other.']])
  for (const [file, text] of files) index.update('file:///' + file, text, 'disk:1')
  for (let i = 0; i < 5; i++) index.update('file:///book' + i + '.crv', '{{ other.crv }}', 'disk:1')
  const reads: string[] = []
  const found = referencesRequest(index, uri, source, { line: 2, character: 7 }, { includeDeclaration: false },
    { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found, [])
  assert.deepEqual(reads, ['f.crv'])
})

test('dormant fragments cannot collect unrelated live spelling matches (#773)', () => {
  const source = '[^n]: See [go](#x).\n\nText [ok](#x).'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  index.update('file:///top.crv', '{{ doc.crv }}', 1)
  const reads: string[] = []
  const resolver = resolverFor(new Map([['doc.crv', source]]), reads)
  for (const includeDeclaration of [true, false]) {
    const found = referencesRequest(index, uri, source, { line: 0, character: 15 }, { includeDeclaration },
      { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
    assert.deepEqual(found, [])
  }
  assert.deepEqual(reads, ['doc.crv', 'doc.crv'])
})

test('only an expanding reader activates a hidden table declaration (#773)', () => {
  const source = '{$s}: Via[^n].\n\n[^n]: {#x}\n    | a |\n    ^ Table #: T\n\nSee </#x>.'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  const position = { line: 2, character: 8 }
  for (const includeDeclaration of [true, false]) {
    assert.deepEqual(referencesRequest(index, uri, source, position, { includeDeclaration }), [])
  }
  index.update('file:///top.crv', '{{ doc.crv }}\n\nUse {{ $s }}.', 1)
  const reads: string[] = []
  const resolver = resolverFor(new Map([['doc.crv', source]]), reads)
  const found = referencesRequest(index, uri, source, position, { includeDeclaration: false },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found?.map((loc) => loc.range.start.line), [6])
  assert.deepEqual(reads, ['doc.crv'])
})

test('activated declarations are independent of local includes and usage edges (#773)', () => {
  for (const include of ['', '\n\n{{ f.crv }}']) for (const usage of ['', '\n\nSee </#x>.']) {
    const source = '{$s}: Via[^n].\n\n[^n]: {#x}\n    | a |\n    ^ Table #: T' + usage + include
    const index = new WorkspaceIndex()
    index.update(uri, source, 1)
    index.update('file:///top.crv', '{{ doc.crv }}\n\nUse {{ $s }}.', 1)
    const files = new Map([['doc.crv', source], ['f.crv', 'Plain.']])
    const reads: string[] = []
    for (const includeDeclaration of [true, false]) {
      const found = referencesRequest(index, uri, source, { line: 2, character: 8 }, { includeDeclaration },
        { resolver: resolverFor(files, reads), sourcePath: '/doc.crv', includeRoot: '/' })
      assert.deepEqual(found?.map((loc) => loc.range.start.line).sort(), [...(includeDeclaration ? [3] : []), ...(usage ? [6] : [])], source)
    }
    assert.ok(reads.every((name) => files.has(name)))
  }
})

test('a hidden heading and its explicit id agree without readers (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '{$s}: Via[^n].\n\n[^n]: {#x}\n    # Hidden'
  index.update(uri, source, 1)
  index.update('file:///other.crv', 'See </#x>.', 1)
  for (const position of [{ line: 2, character: 8 }, { line: 3, character: 7 }]) {
    assert.deepEqual(referencesRequest(index, uri, source, position, { includeDeclaration: false }), [])
  }
})

test('a nested link cannot remove a heading declaration sharing its range (#773)', () => {
  const index = new WorkspaceIndex()
  index.update(uri, 'See </#go>.', 1)
  index.update('file:///b.crv', '# [go](#y)\n\n# y\n\nSee </#go>.', 1)
  const found = referencesRequest(index, uri, 'See </#go>.', { line: 0, character: 7 }, { includeDeclaration: true })
  assert.deepEqual(found?.map((loc) => [loc.uri, loc.range.start.line]), [[uri, 0], ['file:///b.crv', 0], ['file:///b.crv', 4]])
})

test('an activated sibling points to the winning open buffer (#773)', () => {
  const index = new WorkspaceIndex()
  const source = 'New text.\n\n{$s}: See </#x>.'
  index.update(uri, '# x', 1)
  index.update('file:///b.crv', 'Plain.', 'disk:1')
  index.update('file:///alias.crv', source, 1)
  index.update('file:///top.crv', '{{ doc.crv }}\n\n{{ b.crv }}\n\nUse {{ $s }}.', 1)
  const files = new Map([['doc.crv', '# x'], ['b.crv', source]])
  const reads: string[] = []
  const resolver = resolverFor(files, reads)
  const found = referencesRequest(index, uri, '# x', { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' }, {
      includesFor: (file) => ({ resolver, sourcePath: new URL(file).pathname, includeRoot: '/' }),
      canonical: (file) => file.replace('/alias.crv', '/b.crv'),
      buffer: (file) => file.endsWith('/b.crv') ? { uri: 'file:///alias.crv', source } : undefined,
    })
  assert.deepEqual(found?.map((loc) => loc.uri), ['file:///alias.crv'])
  assert.deepEqual(reads, ['doc.crv', 'b.crv'])
})

test('fenced malformed directives do not participate in reader discovery (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\n{{ a.crv }}\n\nSee </#x>.'
  index.update(uri, source, 1)
  index.update('file:///fenced.crv', '```\n' + '{{ a '.repeat(8000) + '\n```', 1)
  const reads: string[] = []
  const resolver = resolverFor(new Map([['a.crv', 'Plain.']]), reads)
  for (let i = 0; i < 2; i++) {
    const found = referencesRequest(index, uri, source, { line: 4, character: 7 }, { includeDeclaration: false },
      { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
    assert.deepEqual(found?.map((loc) => loc.uri), [uri])
  }
  assert.deepEqual(reads, ['a.crv', 'a.crv'])
})

test('a stale intermediate can lead to a merged declaration (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\n{{ f.crv }}'
  index.update(uri, source, 1)
  index.update('file:///b.crv', 'Plain.', 'disk:1')
  index.update('file:///top.crv', '{{ b.crv }}\n\nSee </#x>.', 1)
  const files = new Map([['doc.crv', source], ['b.crv', '{{ doc.crv }}'], ['f.crv', 'Plain.']])
  const found = referencesRequest(index, uri, source, { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver: resolverFor(files, []), sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found?.map((loc) => loc.uri), ['file:///top.crv'])
})

test('merged link ranges preserve declarations and renamed hosts keep their readers (#773)', () => {
  for (const [source, child, parent] of [
    ['See </#go>.', '# A\n\n# [go][A]\n\nSee </#go>.\n\n{{ f.crv }}', 'Plain.'],
    ['See </#Hello-s>.', '# Hello {{ $s }}', '{$s}: world\n\n{{ child.crv }}\n\nSee </#Hello-world>.'],
  ] as const) {
    const index = new WorkspaceIndex()
    index.update(uri, source, 1)
    index.update('file:///child.crv', child, 1)
    index.update('file:///top.crv', parent, 1)
    const files = new Map([['child.crv', child], ['f.crv', 'Plain.']])
    const found = referencesRequest(index, uri, source, { line: 0, character: 7 }, { includeDeclaration: true },
      { resolver: resolverFor(files, []), sourcePath: '/doc.crv', includeRoot: '/' })
    assert.equal(found?.length, 3, source)
  }
})

test('unresolved fragments distinguish nested hosts on the same line (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '[go](#outer)'
  index.update(uri, source, 1)
  index.update('file:///b.crv', '{#outer}\n-{#inner} List\n\nSee [o](#outer) and [i](#inner).', 1)
  const found = referencesRequest(index, uri, source, { line: 0, character: 7 }, { includeDeclaration: false })
  assert.deepEqual(found?.map((loc) => [loc.uri, loc.range.start.character]), [[uri, 6], ['file:///b.crv', 9]])
})

test('resolved hosts skip unrelated disk readers (#773)', () => {
  const index = new WorkspaceIndex()
  index.update(uri, '# x', 1)
  index.update('file:///other.crv', '# other', 'disk:1')
  index.update('file:///reader.crv', '{{ other.crv }}\n\nSee </#other>.', 'disk:1')
  const reads: string[] = []
  referencesRequest(index, uri, '# x', { line: 0, character: 2 }, { includeDeclaration: true },
    { resolver: resolverFor(new Map(), reads), sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(reads, [])
})

test('retained partial include declarations use the open alias (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '{{ child.crv @lines:1-3 }}\n\nSee </#x>.'
  const child = '# x\n\nSee </#x>.'
  const alias = 'file:///alias.crv'
  index.update(uri, source, 1)
  index.update('file:///child.crv', 'Old.', 'disk:1')
  index.update(alias, child, 1)
  const resolver = resolverFor(new Map([['child.crv', child]]), [])
  const found = referencesRequest(index, uri, source, { line: 2, character: 7 }, { includeDeclaration: true },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' }, {
      includesFor: (file) => ({ resolver, sourcePath: new URL(file).pathname, includeRoot: '/' }),
      canonical: (file) => file.replace('/alias.crv', '/child.crv'),
      buffer: (file) => file.endsWith('/child.crv') ? { uri: alias, source: child } : undefined,
    })
  assert.deepEqual(found?.map((loc) => loc.uri).sort(), [alias, alias, uri])
})
