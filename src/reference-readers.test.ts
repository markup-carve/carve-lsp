import assert from 'node:assert/strict'
import test from 'node:test'
import type { IncludeResolver } from './include-path.js'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'

function usages(book: Record<string, string>, line: number, character: number): string[] {
  const index = new WorkspaceIndex()
  for (const [file, text] of Object.entries(book)) index.update('file:///' + file, text, 1)
  const resolver: IncludeResolver = (written) => {
    const source = book[written]!
    return { ok: true, id: '/' + written, watch: '/' + written, source, bytes: source.length }
  }
  const found = referencesRequest(index, 'file:///doc.crv', book['doc.crv']!, { line, character },
    { includeDeclaration: false }, { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  return (found ?? []).map((loc) => loc.uri.slice(8) + ' ' + loc.range.start.line).sort()
}

test('a fallback-only anchor does not own a rendered link (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{#x}\n# Parent\n\n{{ b.crv }}',
    'b.crv': 'See </#x>.\n\n{$s}: Via[^n].\n\n[^n]: {#x}\n    # Hidden',
  }, 1, 3), ['b.crv 0'])
})

test('links found beyond partial selections keep their own standalone destinations (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{{ a.crv @lines:1-1 }}\n\nSee </#x>.',
    'a.crv': '# x\n\n{{ b.crv }}', 'b.crv': '# x\n\nSee </#x>.',
  }, 2, 7), ['doc.crv 2'])
})

test('a fragment bound to a paragraph excludes crossrefs to a same-ID heading (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{#x}\nText\n\n{#x}\n# Heading\n\n{$s}: See [go](#x).',
    'top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.', 'other.crv': 'See </#x>.',
  }, 6, 16), ['doc.crv 6'])
})

test('disabled includes need no filesystem identities (#773)', () => {
  const index = new WorkspaceIndex()
  index.update('file:///doc.crv', '# x', 1)
  index.update('file:///reader.crv', '{{ doc.crv }}', 1)
  referencesRequest(index, 'file:///doc.crv', '# x', { line: 0, character: 2 }, { includeDeclaration: false }, undefined,
    { includesFor: () => undefined, canonical: () => assert.fail('unexpected filesystem lookup') })
})

test('a parent spelling match cannot override an implicit link destination (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# A\n\n[A][]', 'top.crv': '# A\n\n{{ doc.crv }}\n\nSee </#A> and </#A-2>.',
  }, 2, 1), ['doc.crv 2', 'top.crv 4'])
})

test('the usage query also skips fallback-only anchors (#773)', () => {
  assert.deepEqual(usages({
    'top.crv': '{#x}\n# Parent\n\n{{ doc.crv }}\n\nAlso [Parent][].',
    'doc.crv': 'See </#x>.\n\n{$s}: Via[^n].\n\n[^n]: {#x}\n    # Hidden',
  }, 0, 7), ['doc.crv 0', 'top.crv 5'])
})

test('a paragraph cannot enable spelling fallback for a crossref (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': 'See </#A-2>.', 'p.crv': '{#A-2}\nText', 'h.crv': '# A',
    'top.crv': '# A\n\n{{ h.crv }}\n\nSee </#A-2>.',
  }, 0, 7), [])
})

test('enabled includes need no filesystem identities without readers (#773)', () => {
  const index = new WorkspaceIndex()
  index.update('file:///doc.crv', '# x', 1)
  const options = { resolver: () => assert.fail('unexpected read'), sourcePath: '/doc.crv', includeRoot: '/' }
  referencesRequest(index, 'file:///doc.crv', '# x', { line: 0, character: 2 }, { includeDeclaration: false }, options,
    { includesFor: () => options, canonical: () => assert.fail('unexpected filesystem lookup') })
})

test('unindexed edges reveal sibling readers of a newly discovered destination (#773)', () => {
  const book: Record<string, string> = {
    'doc.crv': '{{ f.crv }}\n\n{$s}: See </#x>.', 'f.crv': 'Plain.', 'h.crv': '# x',
    'other.crv': '{{ h.crv }}\n\nSee </#x>.', 'top.crv': '{{ part.txt }}\n\nUse {{ $s }}.',
  }
  const index = new WorkspaceIndex()
  for (const [file, text] of Object.entries(book)) index.update('file:///' + file, text, 1)
  book['part.txt'] = '{{ doc.crv }}\n\n{{ h.crv }}'
  const resolver: IncludeResolver = (written) => {
    const source = book[written]!
    return { ok: true, id: '/' + written, watch: '/' + written, source, bytes: source.length }
  }
  const found = referencesRequest(index, 'file:///doc.crv', book['doc.crv']!, { line: 2, character: 13 },
    { includeDeclaration: false }, { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found?.map((location) => location.uri).sort(), ['file:///doc.crv', 'file:///other.crv'])
})

test('renumbering inside one book cannot create an unrelated spelling group (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# A\n\n{$s}: See </#A-2>.', 'top.crv': '# A\n\n{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': 'See </#A-2>.',
  }, 2, 13), ['doc.crv 2'])
})

test('a reader selected only for plain text still supplies its complete render (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{{ a.crv }}\n\n{{ b.crv @lines:1-1 }}\n\nSee </#x>.', 'a.crv': '# x',
    'b.crv': 'Plain.\n\n{{ a.crv }}\n\n{$s}: See [x][].\n\nUse {{ $s }}.',
  }, 4, 7), ['b.crv 4', 'doc.crv 4'])
})

test('a separate reader can shadow an indexed spelling match (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# x', 'b.crv': '{{ f.crv }}\n\n{$s}: See </#x>.\n\nUse {{ $s }}.', 'f.crv': '{$s}: plain',
  }, 0, 2), [])
})

test('an unsaved parent supersedes disk spelling matches for its alias (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\n{$s}: See </#x>.'
  const parent = '{{ doc.crv }}\n\nUse {{ $s }}.'
  index.update('file:///doc.crv', source, 1)
  index.update('file:///top.crv', parent + '\n\nSee </#x>.', 'disk:1')
  index.update('file:///alias.crv', parent, 1)
  const resolver: IncludeResolver = () => ({ ok: true, id: '/doc.crv', watch: '/doc.crv', source, bytes: source.length })
  const options = { resolver, sourcePath: '/doc.crv', includeRoot: '/' }
  const found = referencesRequest(index, 'file:///doc.crv', source, { line: 2, character: 13 }, { includeDeclaration: false }, options, {
    includesFor: (uri) => ({ ...options, sourcePath: new URL(uri).pathname }),
    canonical: (uri) => uri.replace('/alias.crv', '/top.crv'),
    buffer: (uri) => uri.endsWith('/top.crv') ? { uri: 'file:///alias.crv', source: parent } : undefined,
  })
  assert.deepEqual(found?.map((loc) => loc.uri), ['file:///doc.crv'])
})

test('a resolved label validates readers using its destination ID (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{$s}: See [go][X].', 'h.crv': '{#y}\n# X',
    'top.crv': '{{ doc.crv }}\n\n{{ h.crv }}\n\nUse {{ $s }}.',
    'b.crv': '{{ f.crv }}\n\n{$t}: See </#y>.\n\nUse {{ $t }}.', 'f.crv': '{$t}: plain',
  }, 0, 15), ['doc.crv 0'])
})

test('an included crossref keeps its resolved NFC-equivalent heading ID (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# Café\n\n{$s}: See </#Cafe\u0301>.', 'top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': 'See </#Café>.',
  }, 2, 13), ['doc.crv 2', 'other.crv 0'])
})

test('a paragraph does not make a merged heading ID eligible for standalone crossrefs (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# A\n\n{$s}: See [go](#A-2).', 'top.crv': '# A\n\n{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': 'See </#A-2>.', 'p.crv': '{#A-2}\nText',
  }, 2, 16), ['doc.crv 2'])
})

test('snippet-only workspaces need no filesystem identities (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\nUse {{ $s }}.'
  index.update('file:///doc.crv', source, 1)
  const options = { resolver: () => assert.fail('unexpected read'), sourcePath: '/doc.crv', includeRoot: '/' }
  referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 2 }, { includeDeclaration: false }, options,
    { includesFor: () => options, canonical: () => assert.fail('unexpected filesystem lookup') })
})

test('unresolved fragment groups also exclude shadowed snippets (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '[go](#x)', 'f.crv': '{$s}: plain',
    'top.crv': '{{ f.crv }}\n\n{$s}: See [there](#x).\n\nUse {{ $s }}.',
  }, 0, 6), ['doc.crv 0'])
})

test('decoded fragments participate by their whole authored range (#773)', () => {
  const index = new WorkspaceIndex()
  const source = String.raw`[a](#he\(llo\)) and [b](#he(llo))`
  index.update('file:///doc.crv', source, 1)
  index.update('file:///h.crv', '{id="he(llo)"}\n# Heading', 1)
  const found = referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 6 }, { includeDeclaration: false })
  assert.deepEqual(found?.map((loc) => loc.range.start.character), [0, source.lastIndexOf('#') + 1])
  assert.equal(index.tokenAt('file:///doc.crv', { line: 0, character: 6 }), null)
})

test('a dormant link does not activate readers of unrelated IDs (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\n{$s}: See </#x>.'
  index.update('file:///doc.crv', source, 1)
  index.update('file:///other.crv', '# other', 1)
  index.update('file:///reader.crv', '{{ other.crv }}\n\nSee </#other>.', 1)
  referencesRequest(index, 'file:///doc.crv', source, { line: 2, character: 13 }, { includeDeclaration: false },
    { resolver: () => assert.fail('unrelated reader'), sourcePath: '/doc.crv', includeRoot: '/' })
})

test('a parent competing for the original ID is not a second declaration (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# A\n\n[A][]'
  index.update('file:///doc.crv', source, 1)
  index.update('file:///top.crv', '# A\n\n{{ doc.crv }}\n\nSee </#A> and </#A-2>.', 1)
  const resolver: IncludeResolver = () => ({ ok: true, id: '/doc.crv', watch: '/doc.crv', source, bytes: source.length })
  const found = referencesRequest(index, 'file:///doc.crv', source, { line: 2, character: 1 }, { includeDeclaration: true },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found?.map((loc) => loc.uri.slice(8) + ' ' + loc.range.start.line).sort(), ['doc.crv 0', 'doc.crv 2', 'top.crv 4'])
})

test('renaming a heading never replaces a whole decoded link (#773)', () => {
  const index = new WorkspaceIndex()
  index.update('file:///doc.crv', String.raw`[a](#he\(llo\))`, 1)
  index.update('file:///h.crv', '{id="he(llo)"}\n# Heading', 1)
  const edits = index.rename('file:///h.crv', { line: 0, character: 6 }, 'new')
  assert.ok(edits?.changes?.['file:///h.crv'])
  assert.equal(edits.changes['file:///doc.crv'], undefined)
})

test('a deferred reader cannot supply a fragment bound to another host (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{$s}: See [go][X].', 'top.crv': '# X\n\n{{ doc.crv }}\n\nUse {{ $s }}.',
    'p.crv': '{#X}\nText', 'other.crv': '{{ p.crv }}\n\n[go](#X)',
  }, 0, 15), ['doc.crv 0'])
})

test('a first-line BOM declaration shared by two renders appears once (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '\uFEFF# X\n\nSee </#X>.\n\n{$s}: See </#X>.'
  index.update('file:///doc.crv', source, 1)
  index.update('file:///top.crv', '{{ doc.crv }}\n\nUse {{ $s }}.', 1)
  const resolver: IncludeResolver = () => ({ ok: true, id: '/doc.crv', watch: '/doc.crv', source, bytes: source.length })
  const found = referencesRequest(index, 'file:///doc.crv', source, { line: 4, character: 13 }, { includeDeclaration: true },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found?.map((loc) => loc.range.start.line).sort(), [0, 2, 4])
})

test('many emitting readers share one workspace usage scan (#773)', () => {
  let scans = 0
  class CountingIndex extends WorkspaceIndex {
    override usageTokens(uri?: string) {
      if (!uri) scans++
      return super.usageTokens(uri)
    }
  }
  const index = new CountingIndex()
  const source = '# X\n\n{$s}: See </#X>.'
  index.update('file:///doc.crv', source, 1)
  for (let i = 0; i < 20; i++) index.update('file:///top' + i + '.crv', '{{ doc.crv }}\n\nUse {{ $s }}.', 1)
  const resolver: IncludeResolver = () => ({ ok: true, id: '/doc.crv', watch: '/doc.crv', source, bytes: source.length })
  referencesRequest(index, 'file:///doc.crv', source, { line: 2, character: 13 }, { includeDeclaration: true },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.equal(scans, 1)
})

test('a reader of a spelling match can resolve it to another heading (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{$s}: See </#y>.', 'top.crv': '# y\n\n{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': 'See </#y>.', 'book.crv': '# y\n\n{{ other.crv }}',
  }, 0, 13), ['doc.crv 0'])
})

test('an unindexed included document still owns its standalone link (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# A\n\n{{ sub.crv }}'
  index.update('file:///doc.crv', source, 1)
  const resolver: IncludeResolver = () => ({ ok: true, id: '/sub.crv', watch: '/sub.crv', source: '# A\n\nSee </#A>.', bytes: 15 })
  assert.deepEqual(referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' }), [])
})

test('sibling headings renumbered by a shared parent are separate declarations (#773)', () => {
  const index = new WorkspaceIndex()
  for (const name of ['a.crv', 'b.crv']) index.update('file:///' + name, '# x', 1)
  index.update('file:///top.crv', '{{ a.crv }}\n\n{{ b.crv }}\n\nSee </#x> and </#x-2>.', 1)
  const resolver: IncludeResolver = (name) => ({ ok: true, id: '/' + name, watch: '/' + name, source: '# x', bytes: 3 })
  for (const name of ['a.crv', 'b.crv']) {
    const found = referencesRequest(index, 'file:///' + name, '# x', { line: 0, character: 2 }, { includeDeclaration: true },
      { resolver, sourcePath: '/' + name, includeRoot: '/' })
    assert.deepEqual(found?.map((loc) => loc.uri.slice(8)).sort(), [name, 'top.crv'])
  }
})

test('the index cannot restore a fallback-only footnote heading (#773)', () => {
  const index = new WorkspaceIndex()
  const source = 'See </#x>.\n\n{$s}: Via[^n].\n\n[^n]: {#x}\n    # Hidden'
  index.update('file:///doc.crv', source, 1)
  assert.deepEqual(referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 7 }, { includeDeclaration: true }), [])
})

test('a resolved implicit spelling follows the other usage to its own reader (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{$s}: See [go][X].',
    'top.crv': '{#y}\n# X\n\n{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': 'See </#y>.',
    'book.crv': '# y\n\n{{ other.crv }}',
  }, 0, 15), ['doc.crv 0'])
})

test('an unrelated declaration cannot enable fallback for a renumbered heading (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# A\n\n{$s}: See </#A-2>.',
    'top.crv': '# A\n\n{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': '# A-2\n\nSee </#A-2>.',
  }, 2, 14), ['doc.crv 2'])
})

test('a merged reader that omitted the heading contributes no spelling match (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# x\n\n{$s}: See </#x>.',
    'top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': '{{ doc.crv @lines:3-3 }}\n\nSee </#x>.',
  }, 2, 13), ['doc.crv 2'])
})

test('querying a heading excludes readers whose merge omitted it (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# x\n\n{$s}: See </#x>.',
    'top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': '{{ doc.crv @lines:3-3 }}\n\nSee </#x>.',
  }, 0, 2), ['doc.crv 2'])
})

test('an unresolved crossref excludes merge-only spellings of other declarations (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': 'See </#A-2>.',
    'child.crv': '# A\n\n{$s}: See </#A-2>.',
    'top.crv': '# A\n\n{{ child.crv }}\n\nUse {{ $s }}.',
    'other.crv': '# A-2',
  }, 0, 7), ['doc.crv 0'])
})

test('an unused snippet cannot expose a table in a footnote through the index (#773)', () => {
  const index = new WorkspaceIndex()
  const source = 'See </#x>.\n\n{$s}: Via[^n].\n\n[^n]: {#x}\n    | a |\n    ^ Table #: T'
  index.update('file:///doc.crv', source, 1)
  assert.deepEqual(referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 7 }, { includeDeclaration: true }), [])
})

test('completion cannot restart a limited walk down an unindexed include chain (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# root\n\n{{ 1.crv }}'
  index.update('file:///doc.crv', source, 1)
  let calls = 0
  const resolver: IncludeResolver = (name) => {
    const n = ++calls
    const source = '# h' + n + '\n\nSee </#h' + n + '>.' + (n < 60 ? '\n\n{{ ' + (n + 1) + '.crv }}' : '')
    return { ok: true, id: '/' + name, watch: '/' + name, source, bytes: source.length }
  }
  assert.deepEqual(referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/', maxDepth: 1, maxResolverCalls: 1 }), [])
  assert.equal(calls, 1)
})

test('completion replays permitted reads without opening a new dependency (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# x\n\n{{ b.crv }}'
  index.update('file:///doc.crv', source, 1)
  const reads: string[] = []
  const resolver: IncludeResolver = (name) => {
    reads.push(name)
    const source = name === 'b.crv' ? 'See </#x>.\n\n{{ d.crv }}' : '# x'
    return { ok: true, id: '/' + name, watch: '/' + name, source, bytes: source.length }
  }
  const found = referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/', maxResolverCalls: 1 })
  assert.deepEqual(reads, ['b.crv'])
  assert.deepEqual(found?.map((location) => location.uri), ['file:///b.crv'])
})

test('a sibling included only by heading owns its omitted standalone link (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# x\n\n{$s}: See </#x>.',
    'top.crv': '{{ doc.crv }}\n\n{{ b.crv @lines:1-1 }}\n\nUse {{ $s }}.',
    'b.crv': '# x\n\nSee </#x>.',
  }, 2, 13), ['doc.crv 2'])
})

test('partial and full readers agree on an unindexed source in both orders (#773)', () => {
  const sources = new Map([['a.crv', '# x'], ['b.txt', 'See </#x>.\n\n{{ d.crv }}'], ['d.crv', '# x']])
  const resolver: IncludeResolver = (name) => {
    const source = sources.get(name)
    if (source === undefined) return { ok: false, id: name, denial: 'not-found' }
    return { ok: true, id: '/' + name, watch: '/' + name, source, bytes: source.length }
  }
  for (const order of [['partial', 'full'], ['full', 'partial']]) {
    const index = new WorkspaceIndex()
    index.update('file:///a.crv', '# x', 1)
    for (const name of order) index.update('file:///' + name + '.crv',
      '{{ a.crv }}\n\n{{ b.txt' + (name === 'partial' ? ' @lines:1-1' : '') + ' }}', 1)
    assert.deepEqual(referencesRequest(index, 'file:///a.crv', '# x', { line: 0, character: 2 },
      { includeDeclaration: false }, { resolver, sourcePath: '/a.crv', includeRoot: '/' }), [])
  }
})

test('an unresolved include can activate a heading in a root note (#773)', () => {
  const index = new WorkspaceIndex()
  const child = 'See </#x>[^n].'
  index.update('file:///main.crv', '{{ child.crv }}\n\n[^n]: Note.\n\n  {#x}\n  # Heading', 1)
  index.update('file:///child.crv', child, 1)
  const found = referencesRequest(index, 'file:///child.crv', child, { line: 0, character: 7 }, { includeDeclaration: true })
  assert.deepEqual(found?.map((loc) => loc.uri).sort(), ['file:///child.crv', 'file:///main.crv'])
})

test('a deferred reader uses its recorded dependency and skips unrelated readers (#773)', () => {
  const index = new WorkspaceIndex()
  const root = '# x\n\n{{ b.crv }}'
  const sources = new Map([['b.crv', '{{ d.crv }}\n\nSee </#x>.'], ['d.crv', '# x'], ['other.crv', 'Plain.']])
  index.update('file:///doc.crv', root, 1)
  for (const [name, source] of sources) index.update('file:///' + name, source, 1)
  index.update('file:///reader.crv', '{{ other.crv }}\n\nUse {{ $s }}.', 1)
  const reads: string[] = []
  const resolver: IncludeResolver = (name) => {
    reads.push(name)
    const source = sources.get(name)
    if (source === undefined) return { ok: false, id: name, denial: 'not-found' }
    return { ok: true, id: '/' + name, watch: '/' + name, source, bytes: source.length }
  }
  referencesRequest(index, 'file:///doc.crv', root, { line: 0, character: 2 },
    { includeDeclaration: false }, { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(reads, ['b.crv', 'd.crv', 'd.crv'])
})

test('unrelated readers make zero calls for dormant and live queries (#773)', () => {
  for (const [line, character] of [[2, 13], [0, 2]] as const) {
    const source = '# x\n\n{$s}: See </#x>.'
    const index = new WorkspaceIndex()
    index.update('file:///doc.crv', source, 1)
    index.update('file:///other.crv', '# other', 1)
    index.update('file:///reader.crv', '{{ other.crv }}\n\nSee </#other>. Use {{ $s }}.', 1)
    const calls: string[] = []
    const resolver: IncludeResolver = (id) => {
      calls.push(id)
      return { ok: false, id, denial: 'not-found' }
    }
    referencesRequest(index, 'file:///doc.crv', source, { line, character }, { includeDeclaration: false },
      { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
    assert.deepEqual(calls, [])
  }
})

test('completion drops a deleted disk usage when the resolver reads a newer source (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '{{ child.crv }}\n\nSee </#x>.'
  index.update('file:///doc.crv', source, 1)
  index.update('file:///child.crv', '# x\n\nSee </#x>.', 'disk:1')
  const resolver: IncludeResolver = () => ({ ok: true, id: '/child.crv', watch: '/child.crv', source: '# x', bytes: 3 })
  const found = referencesRequest(index, 'file:///doc.crv', source, { line: 2, character: 7 }, { includeDeclaration: false },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found?.map((loc) => loc.uri), ['file:///doc.crv'])
})

test('an independent paragraph owns its fragment even without a reader (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{$s}: See [go][X].',
    'top.crv': '# X\n\n{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': '{#X}\nPara\n\n[go](#X)',
  }, 0, 15), ['doc.crv 0'])
})

test('an unindexed reader replays dependencies by resolver ID even with a different watch path (#773)', () => {
  const source = '# x\n\n{{ a.txt }}'
  const index = new WorkspaceIndex()
  index.update('file:///doc.crv', source, 1)
  const resolver: IncludeResolver = (name) => {
    const source = name === 'a.txt' ? 'See </#x>.\n\n{{ b.txt }}' : '# x'
    return { ok: true, id: 'vfs:' + name, watch: '/' + name, source, bytes: source.length }
  }
  assert.deepEqual(referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 2 }, { includeDeclaration: false },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' }), [])
})

test('distinct spellings of a shared implicit label do not rescan the workspace per ID (#773)', () => {
  let scans = 0
  class CountingIndex extends WorkspaceIndex {
    override definitions(...args: Parameters<WorkspaceIndex['definitions']>) { scans++; return super.definitions(...args) }
    override references(...args: Parameters<WorkspaceIndex['references']>) { scans++; return super.references(...args) }
    override tokens(uri?: string) { if (!uri) scans++; return super.tokens(uri) }
  }
  const index = new CountingIndex()
  const source = '{$s}: See [go][X].'
  index.update('file:///doc.crv', source, 1)
  for (let n = 0; n < 50; n++) index.update('file:///top' + n + '.crv', '{#y' + n + '}\n# X\n\n{{ doc.crv }}\n\nUse {{ $s }}.', 1)
  const resolver: IncludeResolver = () => ({ ok: true, id: '/doc.crv', watch: '/doc.crv', source, bytes: source.length })
  const found = referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 15 }, { includeDeclaration: true },
    { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.equal(found?.length, 51)
  assert.ok(scans < 10, String(scans))
})

test('citation rename leaves link and attributed footnote definitions intact (#788, #792)', () => {
  for (const body of ['[go][x @doe]\n\n[x @doe]: /foo', '[^n @doe]\n\n{.foo}\n[^n @doe]: Note.']) {
    const index = new WorkspaceIndex()
    const uri = 'file:///doc.crv'
    index.update(uri, ':cite[doe]\n\n' + body, 1)
    const changes = index.rename(uri, { line: 0, character: 6 }, 'smith')?.changes
    assert.deepEqual(changes?.[uri]?.map((edit) => edit.range.start), [{ line: 0, character: 6 }])
  }
})

test('refreshing a partial sibling keeps its current standalone spelling matches (#773)', () => {
  const index = new WorkspaceIndex()
  index.update('file:///doc.crv', '# x', 1)
  index.update('file:///other.crv', 'Intro.\n\nSee </#x>.', 'disk:1')
  index.update('file:///top.crv', '{{ doc.crv }}\n\n{{ other.crv @lines:1-1 }}', 1)
  const resolver: IncludeResolver = (name) => {
    const source = name === 'doc.crv' ? '# x' : 'Changed.\n\nSee </#x>.'
    return { ok: true, id: '/' + name, watch: '/' + name, source, bytes: source.length }
  }
  const found = referencesRequest(index, 'file:///doc.crv', '# x', { line: 0, character: 2 },
    { includeDeclaration: false }, { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(found?.map((loc) => loc.uri), ['file:///other.crv'])
})

test('live and dormant cursors exclude fragments owned by another paragraph (#773)', () => {
  const book = {
    'doc.crv': '# X\n\n{$s}: See [go][X].\n\nSee [live][X].',
    'top.crv': '{{ doc.crv }}\n\nUse {{ $s }}.',
    'other.crv': '{#X}\nPara\n\n[go](#X)',
  }
  for (const [line, column] of [[0, 2], [2, 15], [4, 11]] as const) {
    assert.deepEqual(usages(book, line, column), ['doc.crv 2', 'doc.crv 4'])
  }
})

test('normalized note markers and bound collapsed labels survive citation rename (#788, #792)', () => {
  for (const body of ['[^n @doe]\n\n[^n  @doe]: Note.', '[go @doe][]\n\n[go @doe]: /foo', '[go @doe]\n\n[go @doe]: /foo']) {
    const index = new WorkspaceIndex()
    const uri = 'file:///doc.crv'
    index.update(uri, ':cite[doe]\n\n' + body, 1)
    assert.deepEqual(index.rename(uri, { line: 0, character: 6 }, 'smith')?.changes?.[uri]?.map((edit) => edit.range.start),
      [{ line: 0, character: 6 }], body)
  }
})

test('an unrelated include cannot change the ownership of a standalone fragment (#773)', () => {
  assert.deepEqual(usages({ 'doc.crv': '# X', 'other.crv': '{#X}\nPara\n\n[go](#X)' }, 0, 2), [])
})

test('a decoded fragment uses the paragraph crossref eligibility (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{#he(llo)}\nPara\n\n{#he(llo)}\n# Heading\n\n[live](#he\\(llo\\))',
    'other.crv': 'See </#he(llo)>.',
  }, 6, 8), ['doc.crv 6'])
})

test('a changed disk declaration updates every crossref in its group (#773)', () => {
  for (const added of [true, false]) {
    const index = new WorkspaceIndex()
    const source = 'See </#x>.'
    index.update('file:///doc.crv', source, 1)
    index.update('file:///child.crv', added ? 'Plain.' : '# x', 'disk:1')
    index.update('file:///top.crv', '{{ child.crv }}\n\nSee </#x>.', 1)
    const resolver: IncludeResolver = () => ({ ok: true, id: '/child.crv', watch: '/child.crv', source: added ? '# x' : 'Plain.', bytes: 6 })
    const found = referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 7 }, { includeDeclaration: false },
      { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
    assert.deepEqual(found?.map((loc) => loc.uri).sort(), added ? ['file:///doc.crv', 'file:///top.crv'] : [])
  }
})

test('decoded fragments bound to an explicit paragraph ID exclude heading crossrefs (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '{id="he(llo)"}\nText\n\n{id="he(llo)"}\n# Heading\n\nSee [live](#he\\(llo\\)).',
    'other.crv': 'See </#he(llo)>.',
  }, 6, 4), ['doc.crv 6'])
})

test('a live declaration excludes another book’s renumbered heading usages (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': '# A-2', 'b.crv': 'See </#A-2>.', 'h.crv': '# A',
    'book.crv': '# A\n\n{{ h.crv }}\n\n{{ b.crv }}',
  }, 0, 2), [])
})

test('implicit heading labels and nested fragments use the target they reach (#773)', () => {
  const base = '{#x}\nText\n\n{#x}\n# Heading\n\n'
  assert.deepEqual(usages({ 'doc.crv': base + 'See [go][Heading].', 'other.crv': 'See </#x>.' }, 6, 6), ['doc.crv 6', 'other.crv 0'])
  assert.deepEqual(usages({ 'doc.crv': base + '# [go](#x)', 'other.crv': 'See </#x>.' }, 6, 3), ['doc.crv 6'])
})

test('an unbound link in a heading keeps its label group without includes (#773)', () => {
  const index = new WorkspaceIndex()
  const source = '# See [go][x]\n\nSee </#See-go>.\n\n[more][x]'
  index.update('file:///doc.crv', source, 1)
  for (const character of [7, 11]) {
    const found = referencesRequest(index, 'file:///doc.crv', source, { line: 0, character }, { includeDeclaration: false })
    assert.deepEqual(found?.map((loc) => loc.range.start.line), [0, 4])
  }
})

test('a competing reader reached through a spelling match resolves only once (#773)', () => {
  const index = new WorkspaceIndex()
  index.update('file:///doc.crv', '# x', 1)
  index.update('file:///b.crv', '{{ c.crv }}\n\nSee </#x>.', 1)
  index.update('file:///c.crv', '# x', 1)
  const reads: string[] = []
  const resolver: IncludeResolver = (name) => {
    reads.push(name)
    return { ok: true, id: '/c.crv', watch: '/c.crv', source: '# x', bytes: 3 }
  }
  assert.deepEqual(referencesRequest(index, 'file:///doc.crv', '# x', { line: 0, character: 2 },
    { includeDeclaration: false }, { resolver, sourcePath: '/doc.crv', includeRoot: '/' }), [])
  assert.deepEqual(reads, ['c.crv'])
})

test('updated disk readers gain and lose authority over spelling misses (#773)', () => {
  const plain = 'Plain.\n\nSee </#x>.'
  const reader = 'Plain.\n\n{{ y.crv }}\n\nSee </#x>.'
  for (const merged of [true, false]) {
    const index = new WorkspaceIndex()
    index.update('file:///doc.crv', '# x', 1)
    index.update('file:///top.crv', '{{ doc.crv }}\n\n{{ h.crv @lines:1-1 }}', 1)
    index.update('file:///h.crv', merged ? plain : reader, 'disk:1')
    index.update('file:///y.crv', 'Plain.', 1)
    const resolver: IncludeResolver = (name) => {
      const source = name === 'doc.crv' ? '# x' : name === 'y.crv' ? 'Plain.' : merged ? reader : plain
      return { ok: true, id: '/' + name, watch: '/' + name, source, bytes: source.length }
    }
    const found = referencesRequest(index, 'file:///doc.crv', '# x', { line: 0, character: 2 },
      { includeDeclaration: false }, { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
    assert.deepEqual(found?.map((loc) => loc.uri), merged ? [] : ['file:///h.crv'])
  }
})

test('an image label stays separate from a merged implicit heading link (#773)', () => {
  const book = { 'doc.crv': '{{ child.crv }}\n\n![pic][A] and [go][A]', 'child.crv': '# A' }
  for (const column of [2, 7]) assert.deepEqual(usages(book, 2, column), ['doc.crv 2'])
})

test('a completed merge excludes a fallback-only footnote heading (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': 'See </#x>.', 'h.crv': '{{ y.crv }}\n\n[^n]: {#x}\n    # Hidden', 'y.crv': 'Plain.',
  }, 0, 7), [])
})

test('an unresolved workspace crossref excludes an independent paragraph fragment (#773)', () => {
  assert.deepEqual(usages({
    'doc.crv': 'See </#x>.', 'h.crv': '# x', 'p.crv': '{#x}\nText\n\n[go](#x)',
  }, 0, 7), ['doc.crv 0'])
})

test('unresolved fragments use the final declaration inventory for crossrefs (#773)', () => {
  for (const added of [true, false]) {
    const index = new WorkspaceIndex()
    const source = '[go](#x)'
    index.update('file:///doc.crv', source, 1)
    index.update('file:///xref.crv', 'See </#x>.', 1)
    index.update('file:///child.crv', added ? 'Plain.' : '# x', 'disk:1')
    index.update('file:///top.crv', '{{ child.crv }}', 1)
    const resolver: IncludeResolver = () => ({ ok: true, id: '/child.crv', watch: '/child.crv', source: added ? '# x' : 'Plain.', bytes: 6 })
    const found = referencesRequest(index, 'file:///doc.crv', source, { line: 0, character: 6 }, { includeDeclaration: false },
      { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
    assert.deepEqual(found?.map((loc) => loc.uri).sort(), added ? ['file:///doc.crv', 'file:///xref.crv'] : ['file:///doc.crv'])
  }
  assert.deepEqual(usages({
    'doc.crv': '[go](#x)', 'xref.crv': 'See </#x>.', 'h.crv': '{{ y.crv }}\n\n[^n]: {#x}\n    # Hidden', 'y.crv': 'Plain.',
  }, 0, 6), ['doc.crv 0'])
})

test('fallback labels exclude occurrences resolved in a partial reader (#773)', () => {
  for (const label of ['[two][A]', '![two][A]']) {
    const book = { 'doc.crv': '[one][A]\n\n' + label, 'top.crv': '# A\n\n{{ doc.crv @lines:1-1 }}' }
    assert.deepEqual(usages(book, 2, 3), ['doc.crv 2'])
  }
})

test('plain citation and local label queries do not read unrelated includes (#788, #792)', () => {
  const index = new WorkspaceIndex()
  const source = ':cite[doe] and [go][A]. See [^n].\n\n[A]: /foo\n\n[^n]: Note.\n\n{{ other.crv }}'
  index.update('file:///doc.crv', source, 1)
  const reads: string[] = []
  const resolver: IncludeResolver = (id) => {
    reads.push(id)
    return { ok: false, id, denial: 'not-found' }
  }
  for (const character of [6, 20]) referencesRequest(index, 'file:///doc.crv', source, { line: 0, character },
    { includeDeclaration: false }, { resolver, sourcePath: '/doc.crv', includeRoot: '/' })
  assert.deepEqual(reads, [])
})
