import assert from 'node:assert/strict'
import test from 'node:test'
import { referencesAt } from './references.js'

const URI = 'file:///doc.crv'
const withDecl: import('vscode-languageserver/node.js').ReferenceContext = { includeDeclaration: true }
const noDecl: import('vscode-languageserver/node.js').ReferenceContext = { includeDeclaration: false }

// ---------------------------------------------------------------------------
// Heading / cross-reference
// ---------------------------------------------------------------------------

test('from heading line: finds all </#id> crossrefs', () => {
  const source = '# Intro\n\nSee </#Intro> and again </#Intro>.'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
  assert.ok(locs.every((l) => l.range.start.line === 2))
})

test('from heading line with includeDeclaration includes the heading', () => {
  const source = '# Intro\n\nSee </#Intro>.'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, withDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2) // heading + crossref
  assert.ok(locs.some((l) => l.range.start.line === 0))
  assert.ok(locs.some((l) => l.range.start.line === 2))
})

test('from crossref usage: finds all other crossrefs', () => {
  const source = '# Intro\n\n</#Intro> and </#Intro>.'
  const locs = referencesAt(URI, source, { line: 2, character: 3 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
})

test('a case-only spelling of an id is not a usage of it', () => {
  const source = '# Intro\n\n</#Intro> and </#intro> and [x](#INTRO) and [intro][].'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 1)
  assert.equal(locs[0]!.range.start.character, 0)
})

test('a collapsed reference counts only where the engine resolves it to the heading', () => {
  const claimed = '{#custom}\n# Intro\n\n[Intro]: https://example.com\n\n[Intro][]'
  assert.deepEqual(referencesAt(URI, claimed, { line: 1, character: 3 }, noDecl), [])
  const twice = '# Intro\n\n# Intro\n\n[Intro][]'
  assert.equal(referencesAt(URI, twice, { line: 0, character: 3 }, noDecl)?.length, 1)
  assert.deepEqual(referencesAt(URI, twice, { line: 2, character: 3 }, noDecl), [])
})

test('from fragment link [text](#id): finds all usages', () => {
  const source = '# Setup\n\n[link](#Setup) and [other](#Setup).'
  const locs = referencesAt(URI, source, { line: 2, character: 5 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
})

test('heading with no crossrefs returns empty array (noDecl)', () => {
  const source = '# Lonely\n\nsome text.'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 0)
})

// ---------------------------------------------------------------------------
// Footnote
// ---------------------------------------------------------------------------

test('from footnote reference: finds all usages', () => {
  const source = 'first[^fn] and second[^fn]\n\n[^fn]: text'
  const locs = referencesAt(URI, source, { line: 0, character: 7 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
  assert.ok(locs.every((l) => l.range.start.line === 0))
})

test('from footnote reference with includeDeclaration includes def', () => {
  const source = 'see[^fn]\n\n[^fn]: note'
  const locs = referencesAt(URI, source, { line: 0, character: 5 }, withDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
  assert.ok(locs.some((l) => l.range.start.line === 2))
})

test('from footnote definition line: finds all usages', () => {
  const source = 'see[^fn]\n\n[^fn]: note'
  const locs = referencesAt(URI, source, { line: 2, character: 3 }, noDecl)
  assert.ok(locs)
  // noDecl: only usages on line 0
  assert.equal(locs.length, 1)
  assert.equal(locs[0]!.range.start.line, 0)
})

test('footnote with no usages returns empty array (noDecl)', () => {
  const source = '[^fn]: an unused footnote'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 0)
})

// ---------------------------------------------------------------------------
// Citation
// ---------------------------------------------------------------------------

test('from citation usage: finds all usages', () => {
  const source = '[@smith2024]: citation\n\nsee [@smith2024] and [@smith2024].'
  const locs = referencesAt(URI, source, { line: 2, character: 8 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
  assert.ok(locs.every((l) => l.range.start.line === 2))
})

test('from citation definition: finds all usages with includeDeclaration', () => {
  const source = '[@key]: ref\n\n[@key] is cited here.'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, withDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
  assert.ok(locs.some((l) => l.range.start.line === 0))
})

test('citation with no usages returns empty array (noDecl)', () => {
  const source = '[@key]: a reference\n\nno citations here.'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 0)
})

// ---------------------------------------------------------------------------
// Link reference
// ---------------------------------------------------------------------------

test('from link-ref definition: finds all usages', () => {
  const source = '[carve]: https://example.com\n\n[site][carve] and [text][carve]'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
  assert.ok(locs.every((l) => l.range.start.line === 2))
})

test('from link-ref definition with includeDeclaration includes def', () => {
  const source = '[carve]: https://example.com\n\n[site][carve]'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, withDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
  assert.ok(locs.some((l) => l.range.start.line === 0))
})

test('from link-ref usage: finds all usages', () => {
  const source = '[ref]: https://example.com\n\n[a][ref] and [b][ref]'
  const locs = referencesAt(URI, source, { line: 2, character: 5 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
})

test('collapsed [ref][] usage is found', () => {
  const source = '[ref]: https://example.com\n\n[ref][] and [ref][]'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
})

test('link-ref with no usages returns empty array (noDecl)', () => {
  const source = '[ref]: https://example.com\n\nno refs here.'
  const locs = referencesAt(URI, source, { line: 0, character: 3 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 0)
})

// ---------------------------------------------------------------------------
// Wikilink
// ---------------------------------------------------------------------------

test('wikilink [[Page]]: finds usages with the exact page name only', () => {
  const source = '# Tigers\n\nSee [[Tigers]] and [[tigers]] and [[Tigers]].'
  const locs = referencesAt(URI, source, { line: 2, character: 6 }, noDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
})

test('wikilink with includeDeclaration includes heading', () => {
  const source = '# Tigers\n\nSee [[Tigers]].'
  const locs = referencesAt(URI, source, { line: 2, character: 6 }, withDecl)
  assert.ok(locs)
  assert.equal(locs.length, 2)
  assert.ok(locs.some((l) => l.range.start.line === 0))
})

// ---------------------------------------------------------------------------
// No-op cases
// ---------------------------------------------------------------------------

test('returns null on plain text with no navigable construct', () => {
  const locs = referencesAt(URI, 'just some text', { line: 0, character: 5 }, noDecl)
  assert.equal(locs, null)
})

test('returns null on empty line', () => {
  const locs = referencesAt(URI, 'line one\n\nline three', { line: 1, character: 0 }, noDecl)
  assert.equal(locs, null)
})

test('the line above a figure whose id sits on its opener declares nothing', () => {
  // Engine 0.2.3 reads `{#g}` on the opener, so the paragraph above is no attribute line.
  const source = 'Hello world.\n::: figure {#g}\n![a](a.png)\n:::\n^ Figure #: g\n\nSee </#g>.\n'
  assert.equal(referencesAt(URI, source, { line: 0, character: 2 }, withDecl), null)
  assert.equal(referencesAt(URI, source, { line: 1, character: 2 }, withDecl)?.length, 2)
})

test('a numbered listing\'s references are found from its opener and from a usage', () => {
  const source = '```js {#one}\nx\n```\n^ Listing #: L\n\nSee </#one>.\n'
  for (const position of [{ line: 0, character: 8 }, { line: 5, character: 7 }]) {
    const locs = referencesAt(URI, source, position, withDecl)
    assert.deepEqual(locs?.map((l) => l.range.start.line), [0, 5])
    assert.ok(locs![0]!.range.start.character <= 8 && locs![0]!.range.end.character >= 11)
    assert.ok(locs![1]!.range.start.character <= 7 && locs![1]!.range.end.character >= 10)
  }
})

test('a line inside a listing\'s code declares nothing', () => {
  const source = '```js {#one}\nx\n```\n^ Listing #: L\n\nSee </#one>.\n'
  assert.equal(referencesAt(URI, source, { line: 1, character: 0 }, withDecl), null)
})

test('inline code on a captioned host\'s line answers nothing', () => {
  const source = '{#t}\n| `abc` |\n^ Table #: T\n\nSee </#t>.\n'
  assert.equal(referencesAt(URI, source, { line: 1, character: 4 }, withDecl), null)
})

test('a listing\'s id on the attribute line above it finds its references', () => {
  const source = '{#one}\n```js\nx\n```\n^ Listing #: L\n\nSee </#one>.\n'
  assert.deepEqual(referencesAt(URI, source, { line: 0, character: 2 }, withDecl)?.map((l) => l.range.start.line), [1, 6])
})

test('a listing that opens a captioned quote answers for itself, not the quote', () => {
  const source = '{#g}\n::: figure\n{#q}\n> ```js {#l}\n> x\n> ```\n> ^ Listing #: L\n^ (a) Q\n:::\n^ Figure #: G\n\nSee </#q> </#l>.\n'
  assert.deepEqual(referencesAt(URI, source, { line: 3, character: 10 }, noDecl)?.map((l) => l.range.start), [{ line: 11, character: 10 }])
})

test('an id under the cursor wins over the panel that shares its line', () => {
  const source = '{#g}\n::: figure\n{#q}\n> ```csv {table #l}\n> a,b\n> ```\n> ^ Table #: L\n^ (a) Q\n:::\n^ Figure #: G\n\nSee </#q> </#l>.\n'
  assert.deepEqual(referencesAt(URI, source, { line: 3, character: 17 }, noDecl)?.map((l) => l.range.start), [{ line: 11, character: 10 }])
})

test('an uncaptioned fence reusing a figure id owns it for fragment links on its opener', () => {
  // The render gives the fence the id first, so a fragment link reaches it; the crossref still names the figure (#738).
  const source = '```js {#x}\nx\n```\n\n{#x}\n![a](a.png)\n^ Figure #: A\n\nSee </#x> and [f](#x).\n'
  assert.deepEqual(referencesAt(URI, source, { line: 0, character: 8 }, withDecl)?.map((l) => [l.range.start.line, l.range.start.character]), [[0, 0], [8, 14]])
})

test('a listing whose id a heading also claims answers nothing on its opener', () => {
  const source = '{#x}\n# Title\n\n```js {#x}\nx\n```\n^ Listing #: L\n\nSee </#x> and [Title][].\n'
  assert.equal(referencesAt(URI, source, { line: 3, character: 8 }, withDecl), null)
})

test('a paragraph id a heading also claims answers nothing', () => {
  const source = '{#x}\n# Title\n\n{#x}\nPlain text\n\nSee </#x> and [Title][].\n'
  assert.equal(referencesAt(URI, source, { line: 3, character: 2 }, withDecl), null)
})

test('a list item id on a listing opener line is not the listing', () => {
  const source = '-{#item} ```js {#x}\n  x\n  ```\n  ^ Listing #: L\n\nSee </#x>.\n'
  assert.equal(referencesAt(URI, source, { line: 0, character: 4 }, noDecl), null)
  assert.deepEqual(referencesAt(URI, source, { line: 0, character: 17 }, noDecl)?.map((l) => l.range.start.line), [5])
})

test('a list item id on a listing attribute line is not the listing', () => {
  const source = '-{#item} {#x}\n  ```js\n  x\n  ```\n  ^ Listing #: Demo\n\nSee </#x>.\n'
  assert.equal(referencesAt(URI, source, { line: 0, character: 4 }, noDecl), null)
  assert.deepEqual(referencesAt(URI, source, { line: 0, character: 11 }, noDecl)?.map((l) => l.range.start.line), [6])
})

test('a figure that lost its id to an earlier listing declares nothing on its lines', () => {
  const source = '```js {#x}\nx\n```\n^ Listing #: L\n\n{#x}\n![a](a.png)\n^ Figure #: A\n\nSee </#x>.\n'
  assert.equal(referencesAt(URI, source, { line: 6, character: 1 }, noDecl), null)
})
