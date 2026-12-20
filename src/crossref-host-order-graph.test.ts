import assert from 'node:assert/strict'
import test from 'node:test'
import { type Location } from 'vscode-languageserver-types'
import { definitionRequest } from './definition-request.js'
import { documentHighlights } from './document-highlights.js'
import { referencesRequest } from './references-request.js'
import { completionAt } from './completion.js'
import { WorkspaceIndex } from './workspace-index.js'
import { lookupCache, usageLookups, workspaceGraph } from './workspace-graph.js'
import { usageDefinitions } from './definition.js'
import { lazyIncludeOptions, newAnalysisCaches, type IncludeGate } from './analysis-job.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

const A = 'file:///ws/a.crv'
const B = 'file:///ws/b.crv'

function indexOf(files: Record<string, string>): WorkspaceIndex {
  const index = new WorkspaceIndex()
  for (const [uri, source] of Object.entries(files)) index.update(uri, source, 1)
  return index
}

function spots(locations: Location[] | null | undefined): string[] {
  return (locations ?? []).map(({ uri, range }) => `${uri.slice(uri.lastIndexOf('/') + 1)} ${range.start.line}:${range.start.character}`).sort()
}

test('a numbered duplicate id is the only crossref target from another file', () => {
  const host = '{#t}\n| a |\n^ Table: One\n\n{#t}\n| b |\n^ Table #: Two\n'
  const usage = 'See </#t>.\n'
  const index = indexOf({ [A]: host, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 4)
  assert.deepEqual(spots(referencesRequest(index, A, host, { line: 4, character: 2 }, { includeDeclaration: false })), ['b.crv 0:7'])
})

test('a decomposed crossref in a snippet reaches the heading and groups with it', () => {
  const source = '# Café\n\n{$msg}: See </#Cafe\u0301>.\n\n{{ $msg }}\n'
  const index = indexOf({ [A]: source })
  assert.equal(definitionRequest(index, A, source, { line: 2, character: 16 })?.range.start.line, 0)
  assert.ok(spots(referencesRequest(index, A, source, { line: 0, character: 3 }, { includeDeclaration: true })).includes('a.crv 2:12'))
})

test('two NFC-equivalent heading ids: a crossref inside and outside a snippet reaches the first, as the engine links', () => {
  const source = '{id="re\u0301sumé"}\n# A\n\n{id="résumé"}\n# B\n\n{$m}: See </#résumé>.\n\n{{ $m }}\n\nOut </#résumé>.\n'
  const index = indexOf({ [A]: source })
  assert.equal(definitionRequest(index, A, source, { line: 6, character: 13 })?.range.start.line, 1)
  assert.equal(definitionRequest(index, A, source, { line: 10, character: 7 })?.range.start.line, 1)
})

test('a rendered numbered host wins an NFC form over a heading kept only as a fallback', () => {
  const source = '{id="Café"}\n| t |\n^ Table #: T\n\n[^n]: {id="Cafe\u0301"}\n    # Hidden\n\n{{ child.crv }}\n\nSee </#Café>.\n'
  const index = indexOf({ [A]: source })
  assert.equal(definitionRequest(index, A, source, { line: 9, character: 8 })?.range.start.line, 1)
})

test('the crossref fallback prefers a rendered numbered host over a numbered include in an unreferenced note (#777)', () => {
  const other = '[^n]: {#x}\n    {{ example.js @code:js }}\n    ^ Listing #: L\n\n{#x}\n| t |\n^ Table #: T\n\n{{ child.crv }}\n'
  const usage = 'See </#x>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 4)
})

test('a numbered include in the body still wins over a numbered host in an unreferenced note (#777)', () => {
  const other = '{#x}\n{{ example.js @code:js }}\n^ Listing #: L\n\n[^n]: {#x}\n    | t |\n    ^ Table #: T\n'
  const usage = 'See </#x>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 0)
})

test('of two fallback notes, the numbered host first in scope order wins over a later numbered include (#777)', () => {
  const other = 'Text.\n\n[^a]: {#x}\n    | t |\n    ^ Table #: T\n\n[^b]: {#x}\n    {{ example.js @code:js }}\n    ^ Listing #: L\n\n{{ child.crv }}\n'
  const usage = 'See </#x>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 2)
})

test('the numbered host that wins an id over a claiming include is the one a crossref completes (#777)', () => {
  const other = 'Text.\n\n[^a]: {#x}\n    | t |\n    ^ Table #: T\n\n[^b]: {#x}\n    {{ example.js @code:js }}\n    ^ Listing #: L\n\n{{ child.crv }}\n'
  const index = indexOf({ [A]: other })
  const xrefs = index.tokens(A).filter((token) => token.xref).map((token) => token.range.start.line)
  assert.deepEqual(xrefs, [2])
  const labels = completionAt('See </#', { line: 0, character: 7 }, { workspaceTokens: index.tokens() }).map((item) => item.label)
  assert.ok(labels.includes('x'), labels.join(' '))
})

test('a body code include written after a referenced note keeps the id over the table in the note (#777)', () => {
  const other = 'Text[^a].\n\n[^a]: {#x}\n    | t |\n    ^ Table #: T\n\n{#x}\n{{ example.js @code:js }}\n^ Listing #: L\n'
  const usage = 'See </#x>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 6)
})

test('numbered hosts of NFC-equivalent ids compete in scope order (#777)', () => {
  const other = 'Text[^a].\n\n[^a]: {id="Cafe\u0301"}\n    | t |\n    ^ Table #: T\n\n{id="Café"}\n{{ example.js @code:js }}\n^ Listing #: L\n'
  const usage = 'See </#Café>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 8 })?.range.start.line, 6)
})

test('a workspace graph crossref edge goes where go to definition goes (#779)', () => {
  const b = '# Intro\n\nSee </#Intro>.\n'
  const index = indexOf({ [A]: '# Intro\n', [B]: b })
  assert.equal(definitionRequest(index, B, b, { line: 2, character: 8 })?.uri, B)
  const edges = workspaceGraph(index).edges.filter((edge) => edge.kind === 'reference')
  assert.deepEqual(edges.map(({ from, to }) => `${from} -> ${to}`), [`${B} -> ${B}`])
})

test('a crossref and a fragment link to a heading in another file highlight together', () => {
  const b = 'See </#Intro> or [go](#Intro).\n'
  assert.equal(documentHighlights(B, b, { line: 0, character: 8 }).length, 2)
  assert.equal(documentHighlights(B, b, { line: 0, character: 24 }).length, 2)
})

test('a rendered numbered host wins an NFC form over a heading kept only as a fallback', () => {
  const source = '{id="Café"}\n| t |\n^ Table #: T\n\n[^n]: {id="Cafe\u0301"}\n    # Hidden\n\n{{ child.crv }}\n\nSee </#Café>.\n'
  const index = indexOf({ [A]: source })
  assert.equal(definitionRequest(index, A, source, { line: 9, character: 8 })?.range.start.line, 1)
})

test('the crossref fallback prefers a rendered numbered host over a numbered include in an unreferenced note (#777)', () => {
  const other = '[^n]: {#x}\n    {{ example.js @code:js }}\n    ^ Listing #: L\n\n{#x}\n| t |\n^ Table #: T\n\n{{ child.crv }}\n'
  const usage = 'See </#x>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 4)
})

test('a numbered include in the body still wins over a numbered host in an unreferenced note (#777)', () => {
  const other = '{#x}\n{{ example.js @code:js }}\n^ Listing #: L\n\n[^n]: {#x}\n    | t |\n    ^ Table #: T\n'
  const usage = 'See </#x>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 0)
})

test('of two fallback notes, the numbered host first in scope order wins over a later numbered include (#777)', () => {
  const other = 'Text.\n\n[^a]: {#x}\n    | t |\n    ^ Table #: T\n\n[^b]: {#x}\n    {{ example.js @code:js }}\n    ^ Listing #: L\n\n{{ child.crv }}\n'
  const usage = 'See </#x>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 2)
})

test('the numbered host that wins an id over a claiming include is the one a crossref completes (#777)', () => {
  const other = 'Text.\n\n[^a]: {#x}\n    | t |\n    ^ Table #: T\n\n[^b]: {#x}\n    {{ example.js @code:js }}\n    ^ Listing #: L\n\n{{ child.crv }}\n'
  const index = indexOf({ [A]: other })
  const xrefs = index.tokens(A).filter((token) => token.xref).map((token) => token.range.start.line)
  assert.deepEqual(xrefs, [2])
  const labels = completionAt('See </#', { line: 0, character: 7 }, { workspaceTokens: index.tokens() }).map((item) => item.label)
  assert.ok(labels.includes('x'), labels.join(' '))
})

test('a body code include written after a referenced note keeps the id over the table in the note (#777)', () => {
  const other = 'Text[^a].\n\n[^a]: {#x}\n    | t |\n    ^ Table #: T\n\n{#x}\n{{ example.js @code:js }}\n^ Listing #: L\n'
  const usage = 'See </#x>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 6)
})

test('numbered hosts of NFC-equivalent ids compete in scope order (#777)', () => {
  const other = 'Text[^a].\n\n[^a]: {id="Cafe\u0301"}\n    | t |\n    ^ Table #: T\n\n{id="Café"}\n{{ example.js @code:js }}\n^ Listing #: L\n'
  const usage = 'See </#Café>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 8 })?.range.start.line, 6)
})

test('a workspace graph crossref edge goes where go to definition goes (#779)', () => {
  const b = '# Intro\n\nSee </#Intro>.\n'
  const index = indexOf({ [A]: '# Intro\n', [B]: b })
  assert.equal(definitionRequest(index, B, b, { line: 2, character: 8 })?.uri, B)
  const edges = workspaceGraph(index).edges.filter((edge) => edge.kind === 'reference')
  assert.deepEqual(edges.map(({ from, to }) => `${from} -> ${to}`), [`${B} -> ${B}`])
})

test('a crossref and a fragment link to a heading in another file highlight together', () => {
  const b = 'See </#Intro> or [go](#Intro).\n'
  assert.equal(documentHighlights(B, b, { line: 0, character: 8 }).length, 2)
  assert.equal(documentHighlights(B, b, { line: 0, character: 24 }).length, 2)
})

test('the workspace graph stays linear in distinct crossref targets (#779)', () => {
  const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(8)
  const timed = (count: number): number => {
    let source = ''
    for (let i = 0; i < count; i++) source += `# Heading ${i}\n\n${filler}See </#Heading-${i}>.\n\n`
    workspaceGraph(indexOf({ [A]: source }))
    let best = Infinity
    // A fresh index per sample: a reused one answers from its lookup cache and never locates a target.
    for (let run = 0; run < 5; run++) {
      const index = indexOf({ [A]: source })
      const started = performance.now()
      workspaceGraph(index)
      best = Math.min(best, performance.now() - started)
    }
    return best
  }
  const small = timed(250)
  const large = timed(2000)
  // Eight times the targets: linear work grows about 8x, a source split per target about 64x.
  assert.ok(large < small * 16, `250 targets ${small.toFixed(0)} ms, 2000 targets ${large.toFixed(0)} ms`)
})

test('a rendered numbered host wins its id over a heading in an unreferenced note, as the engine links', () => {
  const source = '{#x}\n| t |\n^ Table #: T\n\n[^n]: {#x}\n    # Hidden\n\n{{ child.crv }}\n\nOut </#x>.\n'
  const index = indexOf({ [A]: source })
  assert.equal(definitionRequest(index, A, source, { line: 9, character: 7 })?.range.start.line, 1)
})

test('a crossref in a snippet body keeps the rendered winner of its NFC form', () => {
  const source = '{id="Cafe\u0301"}\n| t |\n^ Table #: T\n\n[^n]: {id="Cafe\u0301"}\n    # Hidden\n\n{{ child.crv }}\n\n{$m}: See </#Café>.\n\n{{ $m }}\n'
  const index = indexOf({ [A]: source })
  assert.equal(definitionRequest(index, A, source, { line: 9, character: 13 })?.range.start.line, 1)
})

test('a locally resolved definition does not read the workspace token', () => {
  const source = '# Intro\n\nSee </#Intro>.\n'
  const index = indexOf({ [A]: source })
  index.tokenAt = () => { throw new Error('the workspace token was read') }
  assert.equal(definitionRequest(index, A, source, { line: 2, character: 8 })?.range.start.line, 0)
})

test('a graph edge to an included file names it by the uri the index holds (#779)', () => {
  const files: Record<string, string> = { 'top.crv': '{{ child.crv }}\n\nSee </#Child>.\n', 'child.crv': '# Child\n' }
  // The workspace is opened through /link, the resolver reports the real path under /real.
  const resolver: IncludeResolver = (includePath): IncludeResolved => {
    const source = files[includePath]
    const id = `/real/${includePath}`
    return source === undefined ? { ok: false, id, denial: 'not-found' }
      : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const top = 'file:///link/top.crv'
  const child = 'file:///link/child.crv'
  const index = indexOf({ [top]: files['top.crv']!, [child]: files['child.crv']! })
  const graph = workspaceGraph(index, {
    includesFor: (uri) => uri === top ? { resolver, sourcePath: '/real/top.crv', includeRoot: '/real' } : undefined,
    canonical: (uri) => uri.replace('file:///link/', 'file:///real/'),
  })
  const edges = graph.edges.filter((edge) => edge.kind === 'reference').map(({ from, to }) => `${from} -> ${to}`)
  assert.deepEqual(edges, [`${top} -> ${child}`])
})

test('a figure group panel wins its id over a code include in the group body, as the group registers its panels first (#777)', () => {
  const other = '{#g}\n::: figure\n{#x}\n{{ example.js @code:js }}\n^ Listing #: L\n\n{#x}\n|t|\n^ (b) T\n:::\n^ Figure #: G\n\n{{ child.crv }}\n'
  const usage = 'See </#x>.\n'
  const index = indexOf({ [A]: other, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 6)
  assert.deepEqual(index.tokens(A).filter((token) => token.xref).map((token) => token.range.start.line), [0, 6])
})

test('a graph edge keeps an indexed target uri when another alias of the file is indexed too (#779)', () => {
  const real = 'file:///real/a.crv'
  const link = 'file:///link/a.crv'
  const index = indexOf({ [real]: '# Intro\n\nSee </#Intro>.\n', [link]: '# Other\n' })
  const graph = workspaceGraph(index, { canonical: (uri) => uri.replace('file:///link/', 'file:///real/') })
  const edges = graph.edges.filter((edge) => edge.kind === 'reference').map(({ from, to }) => `${from} -> ${to}`)
  assert.deepEqual(edges, [`${real} -> ${real}`])
})

test('a graph canonicalizes indexed uris only once a target misses the index, each once', () => {
  const calls: string[] = []
  const canonical = (uri: string): string => { calls.push(uri); return uri.replace('file:///link/', 'file:///real/') }
  const index = indexOf({ [A]: '# Intro\n\nSee </#Intro>.\n', [B]: 'See </#Intro>.\n' })
  workspaceGraph(index, { canonical })
  assert.deepEqual(calls, [])

  const files: Record<string, string> = { 'top.crv': '{{ child.crv }}\n\nSee </#Child>.\n\nAnd </#Child>.\n', 'child.crv': '# Child\n' }
  const resolver: IncludeResolver = (includePath): IncludeResolved => {
    const source = files[includePath]
    const id = `/real/${includePath}`
    return source === undefined ? { ok: false, id, denial: 'not-found' }
      : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  const top = 'file:///link/top.crv'
  const child = 'file:///link/child.crv'
  const linked = indexOf({ [top]: files['top.crv']!, [child]: files['child.crv']!, [A]: '# Intro\n' })
  calls.length = 0
  const edges = workspaceGraph(linked, {
    includesFor: (uri) => uri === top ? { resolver, sourcePath: '/real/top.crv', includeRoot: '/real' } : undefined,
    canonical,
  }).edges.filter((edge) => edge.kind === 'reference').map(({ to }) => to)
  assert.deepEqual(edges, [child])
  const indexed = calls.filter((uri) => linked.uris().includes(uri))
  assert.deepEqual([...indexed].sort(), [child, top, A])
})

test('a graph asks for include options only for a document that can hold an include', () => {
  const asked: string[] = []
  const index = indexOf({ [A]: '# Intro\n\nSee </#Intro>.\n', [B]: '{{ child.crv }}\n\nSee </#Intro>.\n' })
  workspaceGraph(index, { includesFor: (uri) => { asked.push(uri); return undefined } })
  assert.deepEqual(asked, [B])
})

test('a graph builds the include gate only once a document can include, and once per request', () => {
  let built = 0
  // Building a gate realpaths and reads every open buffer, so a request builds it only when a document needs it.
  const gate = (): IncludeGate => { built++; return { settings: { enabled: 'on' }, workspaceTrusted: true, workspaceRoots: ['/ws'], openDocuments: [] } }
  const plain = indexOf({ [A]: '# Intro\n\nSee </#Intro>.\n', [B]: 'See </#Intro>.\n' })
  workspaceGraph(plain, { includesFor: lazyIncludeOptions(gate, newAnalysisCaches()) })
  assert.equal(built, 0)

  const including = indexOf({ [A]: '{{ c.crv }}\n\nSee </#Intro>.\n', [B]: '{{ c.crv }}\n\nSee </#Intro>.\n' })
  workspaceGraph(including, { includesFor: lazyIncludeOptions(gate, newAnalysisCaches()) })
  assert.equal(built, 1)
})

test('a graph parses an unchanged document without a merge once, not on every request', () => {
  const parsed: string[] = []
  const compute: typeof usageDefinitions = (uri, source, includes) => { parsed.push(uri); return usageDefinitions(uri, source, includes) }
  const source = '# Intro\n\nSee </#Intro>.\n'
  const index = indexOf({ [A]: source })
  const known = new Set([A])
  const first = usageLookups(lookupCache(index, known), { uri: A, source }, undefined, compute)
  assert.equal(usageLookups(lookupCache(index, known), { uri: A, source }, undefined, compute), first)
  assert.deepEqual(parsed, [A])

  // An edited source is read again; a merge reads other files, so it is never reused.
  usageLookups(lookupCache(index, known), { uri: A, source: `${source}\nAgain </#Intro>.\n` }, undefined, compute)
  const resolver: IncludeResolver = (includePath) => ({ ok: false, id: includePath, denial: 'not-found' })
  const merged = { uri: A, source: `{{ child.crv }}\n\n${source}` }
  usageLookups(lookupCache(index, known), merged, { resolver, sourcePath: '/ws/a.crv', includeRoot: '/ws' }, compute)
  usageLookups(lookupCache(index, known), merged, { resolver, sourcePath: '/ws/a.crv', includeRoot: '/ws' }, compute)
  assert.deepEqual(parsed, [A, A, A, A])

  // A document the index dropped leaves the cache.
  const cache = lookupCache(index, new Set())
  assert.equal(cache.size, 0)
})

test('a graph reuses lookups of a document whose braces are no include, with includes configured', () => {
  const parsed: string[] = []
  const compute: typeof usageDefinitions = (uri, source, includes) => { parsed.push(uri); return usageDefinitions(uri, source, includes) }
  const resolver: IncludeResolver = (includePath) => ({ ok: false, id: includePath, denial: 'not-found' })
  const includes = { resolver, sourcePath: '/ws/a.crv', includeRoot: '/ws' }
  const index = indexOf({ [A]: '', [B]: '' })
  const known = new Set([A, B])
  // A snippet use and literal braces in code hold `{{` but no include node, so no merge reads another file.
  const snippet = { uri: A, source: '{$m}: See </#Intro>.\n\n{{ $m }}\n\n# Intro\n' }
  const code = { uri: B, source: '# Intro\n\nUse `{{ x }}` and </#Intro>.\n' }
  for (let round = 0; round < 2; round++) {
    usageLookups(lookupCache(index, known), snippet, includes, compute)
    usageLookups(lookupCache(index, known), code, includes, compute)
  }
  assert.deepEqual(parsed, [A, B])
})
