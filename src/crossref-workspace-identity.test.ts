import assert from 'node:assert/strict'
import test from 'node:test'
import { type Location } from 'vscode-languageserver-types'
import { definitionRequest } from './definition-request.js'
import { documentHighlights } from './document-highlights.js'
import { referencesRequest } from './references-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import { workspaceGraph } from './workspace-graph.js'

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

test('a numbered duplicate id is the only crossref target from another file (#769 item 1)', () => {
  const host = '{#t}\n| a |\n^ Table: One\n\n{#t}\n| b |\n^ Table #: Two\n'
  const usage = 'See </#t>.\n'
  const index = indexOf({ [A]: host, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 7 })?.range.start.line, 4)
  assert.deepEqual(spots(referencesRequest(index, A, host, { line: 4, character: 2 }, { includeDeclaration: false })), ['b.crv 0:7'])
})

test('a decomposed crossref in a snippet reaches the heading and groups with it (#769 item 2)', () => {
  const source = '# Café\n\n{$msg}: See </#Cafe\u0301>.\n\n{{ $msg }}\n'
  const index = indexOf({ [A]: source })
  assert.equal(definitionRequest(index, A, source, { line: 2, character: 16 })?.range.start.line, 0)
  assert.ok(spots(referencesRequest(index, A, source, { line: 0, character: 3 }, { includeDeclaration: true })).includes('a.crv 2:12'))
})

test('a crossref in another file reaches a heading spelled in another normalization form (#769)', () => {
  const host = '# Café\n\n[valid](#Café)\n'
  const usage = 'See </#Cafe\u0301>.\n'
  const index = indexOf({ [A]: host, [B]: usage })
  assert.deepEqual(definitionRequest(index, B, usage, { line: 0, character: 8 })?.uri, A)
  assert.deepEqual(index.diagnostics(B), [])
  assert.deepEqual(spots(referencesRequest(index, B, usage, { line: 0, character: 8 }, { includeDeclaration: true })),
    ['a.crv 0:2', 'a.crv 2:9', 'b.crv 0:7'])
  assert.deepEqual(spots(referencesRequest(index, A, host, { line: 0, character: 3 }, { includeDeclaration: false })),
    ['a.crv 2:0', 'b.crv 0:7'])
})

test('rename from a decomposed crossref renames the heading id and every usage reaching it (#769 item 3)', () => {
  const host = '# Café\n\n[valid](#Café)\n'
  const usage = 'See </#Cafe\u0301>.\n'
  const index = indexOf({ [A]: host, [B]: usage })
  const edit = index.rename(B, { line: 0, character: 8 }, 'cafe')
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), [A, B])
  assert.equal(edit?.changes?.[A]?.length, 2)
  assert.equal(edit?.changes?.[B]?.length, 1)
})

test('a fragment link spelled in another normalization form does not join the heading group', () => {
  const host = '# Café\n\n[odd](#Cafe\u0301)\n'
  const usage = 'See </#Cafe\u0301>.\n'
  const index = indexOf({ [A]: host, [B]: usage })
  const edit = index.rename(B, { line: 0, character: 8 }, 'cafe')
  assert.equal(edit?.changes?.[A]?.length, 1)
})

test('both normalization forms of a crossref highlight together (#769 item 4)', () => {
  const source = 'See </#Cafe\u0301> and </#Café>.\n'
  assert.equal(documentHighlights(A, source, { line: 0, character: 8 }).length, 2)
  assert.equal(documentHighlights(A, source, { line: 0, character: 22 }).length, 2)
})

test('a workspace graph edge follows a crossref spelled in another normalization form to its file (#779, #769)', () => {
  const b = 'See </#Cafe\u0301> and [go](#nowhere).\n'
  const index = indexOf({ [A]: '# Café\n', [B]: b })
  const edges = workspaceGraph(index).edges.filter((edge) => edge.kind === 'reference')
  assert.deepEqual(edges.map(({ to, key }) => `${key.normalize('NFC')} -> ${to}`), [`Café -> ${A}`, 'nowhere -> null'])
})

test('a fragment link spelled in another normalization form does not rename a crossref reaching the heading (#769)', () => {
  const source = '# Café\n\n[odd](#Cafe\u0301)\n\nSee </#Café>.\n'
  const index = indexOf({ [A]: source })
  const edit = index.rename(A, { line: 2, character: 8 }, 'cafe')
  assert.deepEqual(edit?.changes?.[A]?.map(({ range }) => range.start.line), [2])
  assert.equal(documentHighlights(A, source, { line: 2, character: 8 }).length, 1)
})

test('a crossref resolved in its own document groups with its own heading, not an NFC twin elsewhere (#769)', () => {
  const elsewhere = '{id="Cafe\u0301"}\n# X\n'
  const own = '# Café\n\nSee </#Café>.\n'
  const index = indexOf({ [A]: elsewhere, [B]: own })
  const edit = index.rename(B, { line: 2, character: 8 }, 'cafe')
  assert.deepEqual(Object.keys(edit?.changes ?? {}), [B])
  assert.equal(edit?.changes?.[B]?.length, 2)
})

test('from another file, a heading wins over a numbered host of the same NFC form (#769)', () => {
  const host = '{id="Cafe\u0301"}\n| t |\n^ Table #: T\n\n# Café\n'
  const index = indexOf({ [A]: host, [B]: 'See </#Café> and </#Cafe\u0301>.\n' })
  const usage = 'See </#Café> and </#Cafe\u0301>.\n'
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 8 })?.range.start.line, 4)
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 22 })?.range.start.line, 4)
})

test('two NFC-equivalent heading ids: a crossref inside and outside a snippet reaches the first (#769 comment)', () => {
  const source = '{id="re\u0301sumé"}\n# A\n\n{id="résumé"}\n# B\n\n{$m}: See </#résumé>.\n\n{{ $m }}\n\nOut </#résumé>.\n'
  const index = indexOf({ [A]: source })
  assert.equal(definitionRequest(index, A, source, { line: 6, character: 13 })?.range.start.line, 1)
  assert.equal(definitionRequest(index, A, source, { line: 10, character: 7 })?.range.start.line, 1)
})

const C = 'file:///ws/c.crv'

test('a crossref groups with the declaration spelled as written over an equally ranked NFC twin (#769)', () => {
  const index = indexOf({ [A]: '{id="Cafe\u0301"}\n# X\n', [B]: '# Café\n', [C]: '{{ b.crv }}\n\nSee </#Café>.\n' })
  const edit = index.rename(C, { line: 2, character: 8 }, 'cafe')
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), [B, C])
})

test('an unresolved crossref does not join a fragment link or an unnumbered host of its NFC form (#769)', () => {
  const host = '{id="Café"}\n| t |\n\n[go](#Café)\n'
  const usage = 'See </#Cafe\u0301>.\n'
  const index = indexOf({ [A]: host, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 8 }), null)
  assert.deepEqual(Object.keys(index.rename(B, { line: 0, character: 8 }, 'cafe')?.changes ?? {}), [B])
  assert.equal(index.diagnostics(B).length, 1)
})

test('of NFC-equivalent headings, the one its own render links is the crossref target from another file (#769)', () => {
  const host = 'Text[^n].\n\n[^n]: {id="Cafe\u0301"}\n    # In note\n\n# Café\n'
  const usage = 'See </#Café>.\n'
  const index = indexOf({ [A]: host, [B]: usage })
  assert.equal(definitionRequest(index, B, usage, { line: 0, character: 8 })?.range.start.line, 5)
})

test('a rendered numbered host wins an NFC form over a heading kept only as a fallback (#769)', () => {
  const source = '{id="Café"}\n| t |\n^ Table #: T\n\n[^n]: {id="Cafe\u0301"}\n    # Hidden\n\n{{ child.crv }}\n\nSee </#Café>.\n'
  const index = indexOf({ [A]: source })
  assert.equal(definitionRequest(index, A, source, { line: 9, character: 8 })?.range.start.line, 1)
})

test('rank picks the declaration even when the competing host spells the identical id (#769)', () => {
  const source = 'See </#Café>.'
  const index = indexOf({ [A]: '{id="Café"}\n| t |\n^ Table #: T\n', [B]: '# Café', [C]: source })
  assert.equal(definitionRequest(index, C, source, { line: 0, character: 8 })?.uri, B)
  assert.deepEqual(Object.keys(index.rename(C, { line: 0, character: 8 }, 'B')?.changes ?? {}), [B, C])
})

test('normalized crossref highlights do not absorb a same-spelling unresolved fragment', () => {
  const source = '</#Cafe\u0301> </#Café> [go](#Cafe\u0301)'
  const highlights = (character: number) => documentHighlights('file:///a.crv', source, { line: 0, character })
  assert.equal(highlights(3).length, 2)
  assert.deepEqual(highlights(3), highlights(source.indexOf('Café')))
  assert.equal(highlights(source.lastIndexOf('Cafe')).length, 1)
})

test('unresolved mixed-spelling fragments stay independent in both normalization orders', () => {
  for (const source of ['</#Cafe\u0301> [go](#Café)', '</#Café> [go](#Cafe\u0301)']) {
    for (const character of [3, source.lastIndexOf('Caf')]) {
      assert.equal(documentHighlights(A, source, { line: 0, character }).length, 1)
    }
  }
})

test('composed highlights consult an external decomposed heading independently of other tokens', () => {
  for (const tail of ['', '\n\n[^Cafe\u0301]: Other']) {
    const source = '</#Café> [go](#Café)' + tail
    const index = indexOf({ [A]: '{id="Cafe\u0301"}\n# Title', [B]: source })
    assert.equal(documentHighlights(B, source, { line: 0, character: 3 }, index).length, 1)
  }
})

test('external exact-spelling winners split crossref highlights', () => {
  const source = '</#Café> </#Cafe\u0301>'
  const file = 'file:///ws/third.crv'
  const index = indexOf({ [A]: '{id="Café"}\n# First', [B]: '{id="Cafe\u0301"}\n# Second', [file]: source })
  for (const character of [3, source.lastIndexOf('Caf')]) {
    assert.equal(documentHighlights(file, source, { line: 0, character }, index).length, 1)
  }
})
