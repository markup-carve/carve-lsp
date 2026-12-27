import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkspaceIndex, scanDocument } from './workspace-index.js'

test('indexes declarations and uses across Carve namespaces', () => {
  const tokens = scanDocument('file:///a.crv', '{#intro}\n# Intro\n\nSee </#intro> and [^n].\n\n[^n]: note\n')
  assert.deepEqual(tokens.map(({ kind, key, declaration }) => ({ kind, key, declaration })), [
    { kind: 'heading', key: 'intro', declaration: true },
    { kind: 'heading', key: 'intro', declaration: false },
    { kind: 'footnote', key: 'n', declaration: false },
    { kind: 'footnote', key: 'n', declaration: true },
  ])
})

test('finds references and renames headings across indexed documents', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '{#note}\n# Note\n', 1)
  index.update('file:///b.crv', 'Use </#note>.\n', 1)
  assert.equal(index.references('heading', 'note', true).length, 2)
  const edit = index.rename('file:///b.crv', { line: 0, character: 8 }, 'source')
  assert.deepEqual(Object.keys(edit?.changes ?? {}).sort(), ['file:///a.crv', 'file:///b.crv'])
})

test('a typing burst scans the edited document once, on the next query', () => {
  const scans: string[] = []
  const index = new WorkspaceIndex((uri, source) => {
    scans.push(source)
    return scanDocument(uri, source)
  })
  let source = '{#note}\n# Note\n\nSee </#note>.\n'
  for (let version = 1; version <= 20; version += 1) {
    source += 'x'
    index.update('file:///a.crv', source, version)
  }
  assert.deepEqual(index.uris(), ['file:///a.crv'])
  assert.deepEqual(scans, [])
  assert.equal(index.references('heading', 'note', true).length, 2)
  assert.equal(index.tokenAt('file:///a.crv', { line: 3, character: 7 })?.key, 'note')
  assert.deepEqual(scans, [source])
})

test('versioned updates replace stale tokens and removal clears them', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '[^old]: body\n', 1)
  index.update('file:///a.crv', '[^new]: body\n', 2)
  assert.equal(index.definitions('footnote', 'old').length, 0)
  assert.equal(index.definitions('footnote', 'new').length, 1)
  index.remove('file:///a.crv')
  assert.equal(index.tokens().length, 0)
})

test('indexes generated heading ids and materializes an explicit id when renamed', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '# Hello *World*\n', 1)
  index.update('file:///b.crv', 'See </#Hello-World>.\n', 1)

  assert.equal(index.definitions('heading', 'Hello-World')[0]?.label, 'Hello World')
  assert.deepEqual(index.rename('file:///b.crv', { line: 0, character: 9 }, 'greeting'), {
    changes: {
      'file:///a.crv': [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        newText: '{#greeting}\n',
      }],
      'file:///b.crv': [{
        range: { start: { line: 0, character: 7 }, end: { line: 0, character: 18 } },
        newText: 'greeting',
      }],
    },
  })
})

test('headings and captions share the document anchor namespace', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '{#plot}\n![Plot](plot.svg)\n', 1)
  index.update('file:///b.crv', 'See </#plot>.\n', 1)
  assert.equal(index.definitions('heading', 'plot')[0]?.kind, 'caption')
})

test('an id on a figure group opener is a declaration, ahead of the lines above it', () => {
  // Engine 0.2.3 reads a trailing attribute block on an opener (C2-A-148).
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '{#old}\n::: figure {#fig}\n![a](a.png)\n^ (a) A\n:::\n^ Figure #: g\n', 1)
  index.update('file:///c.crv', 'See </#fig>.\n', 1)
  assert.deepEqual(index.diagnostics('file:///c.crv').map(({ code }) => code), [])
  const [figure] = index.definitions('heading', 'fig')
  assert.deepEqual(figure?.range.start, { line: 1, character: 13 })
})

test('the declared id is the one the attribute block sets, quoted text aside', () => {
  const declared = (source: string) => {
    const index = new WorkspaceIndex()
    index.update('file:///a.crv', `${source}\nSee </#fig>.\n`, 1)
    assert.deepEqual(index.diagnostics('file:///a.crv').map(({ code }) => code), [], source)
    return index.definitions('heading', 'fig').map((definition) => definition.range.start)
  }
  const group = '![a](a.png)\n^ (a) A\n:::\n^ Figure #: g\n'
  assert.deepEqual(declared(`::: figure {title="See #fig here" #fig}\n${group}`), [{ line: 0, character: 35 }])
  assert.deepEqual(declared(`::: figure {id="fig"}\n${group}`), [{ line: 0, character: 16 }])
  assert.deepEqual(declared(`- ::: figure {#fig}\n  ${group.replaceAll('\n', '\n  ').trimEnd()}\n`), [{ line: 0, character: 15 }])
  assert.deepEqual(declared('{width=50% #fig}\n![a](a.png)\n^ Figure #: g\n'), [{ line: 0, character: 12 }])
  assert.deepEqual(declared('{#fig}\n# Title ::: {#fig}\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared('{#fig}\n%% {id=fig}\n# Heading\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared('{id=other ID=fig}\n# H\n'), [{ line: 0, character: 13 }])
  assert.deepEqual(declared('{#fig}\n```csv "{id=foo}" {table}\na,b\n```\n^ Table #: t\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared('{#fig}\n```js [example {#fig}] {foo}\nx\n```\n^ Listing #: L\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared("```js [don't] {#fig}\nx\n```\n^ Listing #: L\n"), [{ line: 0, character: 16 }])
  assert.deepEqual(declared('::: figure [C:\\] {#fig}\n![a](a.png)\n:::\n^ Figure #: g\n'), [{ line: 0, character: 19 }])
  assert.deepEqual(declared('{.x}\n  ```js {#fig}\n  x\n  ```\n^ Listing #: L\n'), [{ line: 1, character: 10 }])
  assert.deepEqual(declared('  {.foo}\n::: figure {#fig}\n![a](a.png)\n:::\n^ Figure #: g\n'), [{ line: 1, character: 13 }])
  // Blocks that are not one glued run ending the opener are no attributes.
  assert.deepEqual(declared('{#fig}\n::: note extra {#fig}\nbody\n:::\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared('{#fig}\n::: note {#fig}{_x}\nbody\n:::\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared('{#fig}\n::: note {#b} {.x}\nabc\n:::\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared('  {#fig}\n::: note {#inner}{}\nbody\n:::\n'), [{ line: 0, character: 4 }])
  assert.deepEqual(declared('{#fig}\n::: note {#inner}{title="oops}\nbody\n:::\n'), [{ line: 0, character: 2 }])
  // A nonbreaking space is value text, not a separator.
  assert.deepEqual(declared('::: figure {#fig width=50\u00a0%}\n![a](a.png)\n:::\n^ Figure #: g\n'), [{ line: 0, character: 13 }])
  assert.deepEqual(declared('{#fig title=a\u00a0#other}\n# H\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared('{#fig}\n::: note {#inner}{\u00a0}\nbody\n:::\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared('\uFEFF::: figure {#fig}\n![a](a.png)\n:::\n^ Figure #: g\n'), [{ line: 0, character: 14 }])
  assert.deepEqual(declared('{#fig title="a {b}"}\n![a](a.png)\n^ Figure #: g\n'), [{ line: 0, character: 2 }])
  assert.deepEqual(declared("{#fig title='Bob\\'s'}\n![a](a.png)\n^ Figure #: g\n"), [{ line: 0, character: 2 }])
  assert.deepEqual(declared('{title=a{b}\n::: figure {#fig}\n![a](a.png)\n:::\n^ Figure #: g\n'), [{ line: 1, character: 13 }])
  assert.deepEqual(declared('{title="Use {x}"}\n::: figure {#fig}\n![a](a.png)\n:::\n^ Figure #: g\n'), [{ line: 1, character: 13 }])
  assert.deepEqual(declared('\uFEFF{.x}\n```csv {table #fig aligns=left,left}\na,b\n```\n^ Table #: t\n'), [{ line: 1, character: 15 }])
  // 0.2 has no tilde fence: the escaped text is paragraph content.
  assert.deepEqual(declared('{#fig}\n~~~ \\{#fig}\n'), [{ line: 0, character: 2 }])
  // A captioned code block is a numbered listing, whichever line carries its id.
  assert.deepEqual(declared('```js {#fig}\nx\n```\n^ Listing #: Example\n'), [{ line: 0, character: 8 }])
  assert.deepEqual(declared('{#fig}\n```js\nx\n```\n^ Listing #: Example\n'), [{ line: 0, character: 2 }])
})

test('a generated heading id is not read from the heading above', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '# a \\{id=Fig}\n# Fig\n\nSee </#Fig>.\n', 1)
  assert.deepEqual(index.definitions('heading', 'Fig').map((definition) => [definition.range.start, definition.generated]),
    [[{ line: 1, character: 2 }, true]])
})

test('a comment block is no declaration; an uncaptioned code block is a fragment target', () => {
  const fragment = new WorkspaceIndex()
  fragment.update('file:///a.crv', '```js {#lst}\nx\n```\n\n[See example](#lst)\n', 1)
  assert.deepEqual(fragment.diagnostics('file:///a.crv'), [])
  for (const source of ['{#hidden}\n%%%\ntext\n%%%\n']) {
    const index = new WorkspaceIndex()
    index.update('file:///a.crv', source, 1)
    assert.deepEqual(index.definitions('heading', 'hidden'), [], source)
  }
})

test('a quote keeps its own id when a nested opener has another', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '{#outer}\n> ::: note {#inner}\n> body\n> :::\n', 1)
  assert.deepEqual(index.definitions('heading', 'outer').map((definition) => definition.range.start), [{ line: 0, character: 2 }])
  assert.deepEqual(index.definitions('heading', 'inner').map((definition) => definition.range.start), [{ line: 1, character: 13 }])
})

test('a quote keeps its id when its first child has attributes', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '{#outer}\n> {#inner}\n> # Heading\n\n[o](#outer)\n', 1)
  assert.deepEqual(index.diagnostics('file:///a.crv'), [])
  assert.deepEqual(index.definitions('heading', 'outer').map((definition) => definition.range.start), [{ line: 0, character: 2 }])
})

test('a quote does not take an id its first child\'s attribute line spells the same', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '{#outer}\n> {id=outer}\n> ::: note {#inner}\n> body\n> :::\n\n[o](#outer)\n', 1)
  assert.deepEqual(index.definitions('heading', 'outer').map((definition) => definition.range.start), [{ line: 0, character: 2 }])
})

test('a listing caption is markup: its references rename with the declaration', () => {
  const index = new WorkspaceIndex()
  const uri = 'file:///a.crv'
  index.update(uri, '```js {#one}\nx\n```\n^ Listing #: First\n\n```js {#two}\ny\n```\n^ Listing #: Compare </#one>.\n', 1)
  assert.deepEqual(index.diagnostics(uri), [])
  const edits = index.rename(uri, { line: 0, character: 8 }, 'uno')?.changes?.[uri]?.map((edit) => edit.range.start)
  assert.deepEqual(edits, [{ line: 0, character: 8 }, { line: 8, character: 24 }])
})

test('quote ownership of attribute lines follows quote depth, not indentation', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '  {#outer}\n> {id=outer}\n> ::: note {#inner}\n> body\n> :::\n\n[o](#outer)\n', 1)
  assert.deepEqual(index.definitions('heading', 'outer').map((definition) => definition.range.start), [{ line: 0, character: 4 }])
})

test('a fenced quote keeps the id above it, also inside a quote', () => {
  for (const source of ['{#outer}\n::: >\nbody\n:::\n\n[o](#outer)\n', '> {#outer}\n> ::: >\n> body\n> :::\n\n[o](#outer)\n']) {
    const index = new WorkspaceIndex()
    index.update('file:///a.crv', source, 1)
    assert.deepEqual(index.diagnostics('file:///a.crv'), [], source)
  }
})

test('a fence-like run in an indented paragraph is no opener', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '{#real}\n  :::> {#real}\n', 1)
  assert.deepEqual(index.definitions('heading', 'real').map((definition) => definition.range.start), [{ line: 0, character: 2 }])
})

test('reports workspace-wide dead references and duplicate declarations', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '{#same}\n# A\n', 1)
  index.update('file:///b.crv', '{#same}\n# B\n\nSee </#missing>.\n', 1)
  const diagnostics = index.diagnostics('file:///b.crv')
  assert.deepEqual(diagnostics.map(({ code }) => code), [
    'workspace-duplicate-heading',
    'workspace-unresolved-heading',
  ])
  assert.equal(diagnostics[0]?.relatedInformation?.[0]?.location.uri, 'file:///a.crv')
})

test('every change bumps the generation and wakes a waiting listener once', () => {
  const index = new WorkspaceIndex()
  let woken = 0
  index.onceChanged(() => { woken += 1 })
  const before = index.generation
  index.update('file:///a.crv', '# A', 1)
  index.update('file:///a.crv', '# A', 1)
  assert.equal(index.generation, before + 1, 'an identical update is not a change')
  assert.equal(woken, 1)
  index.remove('file:///missing.crv')
  assert.equal(index.generation, before + 1, 'removing an unknown uri is not a change')
  const stop = index.onceChanged(() => { woken += 1 })
  stop()
  index.remove('file:///a.crv')
  assert.equal(index.generation, before + 2)
  assert.equal(woken, 1, 'a cancelled listener is not called')
})

test('0.2 citation keys navigate, reference and rename through named definition lists', () => {
  const uri = 'file:///cites.crv'
  const source = 'See :cite[doe; lee].\n\n::: references\n:: doe\n: Doe.\n:: lee\n: Lee.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  const uses = index.references('citation', 'lee', false)
  assert.deepEqual(uses, [{ uri, range: { start: { line: 0, character: 15 }, end: { line: 0, character: 18 } } }])
  assert.equal(index.definitions('citation', 'lee')[0]?.range.start.line, 5)
  assert.equal(index.tokenAt(uri, { line: 0, character: 16 })?.key, 'lee')
  assert.deepEqual(index.rename(uri, { line: 0, character: 16 }, 'ray')?.changes?.[uri], [
    { range: { start: { line: 0, character: 15 }, end: { line: 0, character: 18 } }, newText: 'ray' },
    { range: { start: { line: 5, character: 3 }, end: { line: 5, character: 6 } }, newText: 'ray' },
  ])
})

test('citation keys in code and ordinary definition lists do not enter the index', () => {
  const source = '`:cite[hidden]`\n\n```\n:cite[also-hidden]\n```\n\n:: plain\n: Text.\n\n:cite[visible]\n'
  const keys = scanDocument('file:///cites.crv', source).filter((token) => token.kind === 'citation')
  assert.deepEqual(keys.map((token) => [token.key, token.declaration]), [['visible', false]])
})

test('citation keys with spaces, escapes and attributed terms keep authored rename ranges', () => {
  const uri = 'file:///bibliography.crv'
  const source = 'See :cite[a\\:b; John Doe].\n\n::: bibliography\n:: [a:b]{author="A"}\n: First.\n:: John Doe\n: Second.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.equal(index.definitions('citation', 'a:b')[0]?.range.start.line, 3)
  assert.equal(index.definitions('citation', 'John Doe')[0]?.range.start.line, 5)
  assert.deepEqual(index.rename(uri, { line: 0, character: 11 }, 'new')?.changes?.[uri], [
    { range: { start: { line: 0, character: 10 }, end: { line: 0, character: 14 } }, newText: 'new' },
    { range: { start: { line: 3, character: 4 }, end: { line: 3, character: 7 } }, newText: 'new' },
  ])
  assert.equal(index.references('citation', 'John Doe').length, 1)
})

test('a nested definition list is outside the bibliography entries', () => {
  const source = '::: references\n::: note\n:: fake\n: Nested.\n:::\n:::\n'
  assert.deepEqual(scanDocument('file:///cites.crv', source).filter((token) => token.kind === 'citation'), [])
})

test('formatted citation keys and keys without descriptions follow extension entry rules', () => {
  const uri = 'file:///formatted.crv'
  const source = 'See :cite[*doe*; orphan].\n\n::: references\n:: *doe*\n: Entry.\n:: orphan\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.equal(index.definitions('citation', 'doe')[0]?.range.start.line, 3)
  assert.equal(index.definitions('citation', 'orphan').length, 0)
  assert.deepEqual(index.rename(uri, { line: 0, character: 12 }, 'ray')?.changes?.[uri], [
    { range: { start: { line: 0, character: 10 }, end: { line: 0, character: 15 } }, newText: 'ray' },
    { range: { start: { line: 3, character: 4 }, end: { line: 3, character: 7 } }, newText: 'ray' },
  ])
})

test('citation rename admits internal spaces but refuses a new separator', () => {
  const uri = 'file:///names.crv'
  const source = 'See :cite[John Doe].\n\n::: bibliography\n:: John Doe\n: Entry.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.equal(index.rename(uri, { line: 0, character: 12 }, 'Jane Roe')?.changes?.[uri]?.length, 2)
  assert.equal(index.rename(uri, { line: 0, character: 12 }, 'Jane;Roe'), null)
})

test('mention keys are indexed without a second legacy citation token', () => {
  const uri = 'file:///mentions.crv'
  const source = 'See :cite[@doe].\n\n::: references\n:: @doe\n: Entry.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.deepEqual(index.tokens().filter((token) => token.kind === 'citation').map(({ key, declaration }) => [key, declaration]), [
    ['@doe', false], ['@doe', true],
  ])
  assert.deepEqual(index.diagnostics(uri), [])
})

test('legacy citation rename cannot introduce spaces that split its usage key', () => {
  const uri = 'file:///legacy.crv'
  const index = new WorkspaceIndex()
  index.update(uri, '[@doe]: Entry.\n\nSee [@doe].\n', 1)
  assert.equal(index.rename(uri, { line: 2, character: 7 }, 'Jane Roe'), null)
  assert.equal(index.rename(uri, { line: 2, character: 7 }, 'jane_roe')?.changes?.[uri]?.length, 2)
})

test('citation uses in bibliography descriptions are not active references', () => {
  const source = '::: references\n:: doe\n: See :cite[missing].\n:::\n'
  const tokens = scanDocument('file:///cites.crv', source).filter((token) => token.kind === 'citation')
  assert.deepEqual(tokens.map(({ key, declaration }) => [key, declaration]), [['doe', true]])
})

test('citation keys follow parser text for smart arrows and multiline whitespace', () => {
  const uri = 'file:///smart.crv'
  const source = 'See :cite[a --> b] and :cite[foo\nbar].\n\n::: references\n:: a → b\n: Arrow.\n:: foo bar\n: Break.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.equal(index.definitions('citation', 'a → b').length, 1)
  assert.equal(index.tokenAt(uri, { line: 1, character: 1 })?.key, 'foo bar')
  assert.equal(index.references('citation', 'foo bar').length, 1)
})

test('semicolons in markup attributes do not split a citation key', () => {
  const uri = 'file:///attrs.crv'
  const source = 'See :cite[[doe]{title="x;y"}].\n\n::: references\n:: doe\n: Entry.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.equal(index.references('citation', 'doe').length, 1)
  assert.equal(index.definitions('citation', 'doe').length, 1)
})

test('nested bracket groups in a citation produce no legacy citation token', () => {
  const source = ':cite[foo; [@bar](x)]\n'
  assert.deepEqual(scanDocument('file:///nested.crv', source).filter((token) => token.kind === 'citation')
    .map(({ key, declaration }) => [key, declaration]), [['foo', false], ['@bar', false]])
})

test('a legacy citation in a mixed document limits rename to legacy keys', () => {
  const uri = 'file:///mixed.crv'
  const source = 'See [text; @doe] and :cite[doe].\n\n::: references\n:: doe\n: Entry.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.equal(index.rename(uri, { line: 0, character: 27 }, 'Jane Roe'), null)
})

test('citation keys split inside code without editing its delimiters', () => {
  const uri = 'file:///code.crv'
  const source = ':cite[`foo; bar`]\n\n::: references\n:: foo\n: F.\n:: bar\n: B.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.deepEqual(index.references('citation', 'foo').map((item) => item.range.start.character), [7])
  assert.deepEqual(index.references('citation', 'bar').map((item) => item.range.start.character), [12])
  assert.deepEqual(index.rename(uri, { line: 0, character: 8 }, 'new')?.changes?.[uri]?.[0], {
    range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } }, newText: 'new',
  })
})

test('silent index entries do not become citation key text', () => {
  const source = ':cite[foo :index[bar]]\n\n::: references\n:: foo\n: Entry.\n:::\n'
  const index = new WorkspaceIndex()
  index.update('file:///index.crv', source, 1)
  assert.equal(index.references('citation', 'foo').length, 1)
  assert.deepEqual(index.diagnostics('file:///index.crv'), [])
})

test('renaming one key inside code beside another key keeps both backticks', () => {
  const uri = 'file:///code-mixed.crv'
  const source = ':cite[`foo; bar`; baz]\n\n::: references\n:: foo\n: F.\n:: bar\n: B.\n:: baz\n: C.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.deepEqual(index.rename(uri, { line: 0, character: 8 }, 'new')?.changes?.[uri]?.[0], {
    range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } }, newText: 'new',
  })
  assert.deepEqual(index.rename(uri, { line: 0, character: 13 }, 'new')?.changes?.[uri]?.[0], {
    range: { start: { line: 0, character: 12 }, end: { line: 0, character: 15 } }, newText: 'new',
  })
})

test('an image destination semicolon does not split a visible citation key', () => {
  const uri = 'file:///image.crv'
  const source = ':cite[foo; ![bar](data:image/png;base64,xxx)]\n\n::: references\n:: foo\n: F.\n:: bar\n: B.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.equal(index.references('citation', 'foo').length, 1)
  assert.equal(index.references('citation', 'bar').length, 1)
})

test('consecutive bibliography terms share one following description', () => {
  const uri = 'file:///shared.crv'
  const source = ':cite[orphan; valid]\n\n::: references\n:: orphan\n:: valid\n: Entry.\n:::\n'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  assert.equal(index.definitions('citation', 'orphan').length, 1)
  assert.equal(index.definitions('citation', 'valid').length, 1)
})

test('citation rename preserves a link target and refuses noncontiguous decorated keys', () => {
  const uri = 'file:///decorated.crv'
  const index = new WorkspaceIndex()
  index.update(uri, ':cite[[foo](https://x)]\n\n::: references\n:: foo\n: Entry.\n:::\n', 1)
  const edit = index.rename(uri, { line: 0, character: 8 }, 'new')?.changes?.[uri]?.[0]
  assert.deepEqual(edit, { range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } }, newText: 'new' })
  index.update(uri, ':cite[foo :index[bar]; other]\n\n::: references\n:: foo\n: Entry.\n:::\n', 2)
  assert.equal(index.rename(uri, { line: 0, character: 7 }, 'new'), null)
  assert.equal(index.canRename(uri, { line: 3, character: 4 }), false)
})

test('escaped closing brackets do not hide separators in image alt text', () => {
  const uri = 'file:///alt.crv'
  const source = ':cite[foo; ![a\\]b;c](x)]\n'
  const keys = scanDocument(uri, source).filter((token) => token.kind === 'citation').map((token) => token.key)
  assert.deepEqual(keys, ['foo', 'a]b', 'c'])
})

test('autolink citation edits leave both angle brackets around neighboring keys', () => {
  const uri = 'file:///auto.crv'
  const index = new WorkspaceIndex()
  index.update(uri, ':cite[foo; <https://x;y>]\n', 1)
  assert.equal(index.rename(uri, { line: 0, character: 13 }, 'new'), null)
  assert.deepEqual(index.rename(uri, { line: 0, character: 22 }, 'new')?.changes?.[uri]?.[0], {
    range: { start: { line: 0, character: 22 }, end: { line: 0, character: 23 } }, newText: 'new',
  })
  const first = index.rename(uri, { line: 0, character: 13 }, 'https://new')?.changes?.[uri]?.[0]
  assert.deepEqual(first, { range: { start: { line: 0, character: 12 }, end: { line: 0, character: 21 } }, newText: 'https://new' })
})

test('citation rename reads back identically in prose and code contexts', () => {
  const uri = 'file:///readback.crv'
  const index = new WorkspaceIndex()
  index.update(uri, ':cite[foo] and :cite[`foo`]\n\n::: references\n:: foo\n: Entry.\n:::\n', 1)
  assert.equal(index.rename(uri, { line: 0, character: 7 }, 'a\\:b'), null)
  assert.equal(index.rename(uri, { line: 0, character: 7 }, 'a --> b'), null)
  assert.equal(index.rename(uri, { line: 0, character: 7 }, 'bar')?.changes?.[uri]?.length, 3)
})

test('a nested first quote\'s attribute lines do not set the outer quote\'s depth', () => {
  const index = new WorkspaceIndex()
  const uri = 'file:///a.crv'
  index.update(uri, '{#outer}\n> {id=outer}\n> {#inner}\n> > hello\n\n[o](#outer)\n', 1)
  assert.deepEqual(index.definitions('heading', 'outer').map((definition) => definition.range.start), [{ line: 0, character: 2 }])
  const edits = index.rename(uri, { line: 5, character: 6 }, 'o2')?.changes?.[uri]?.map((edit) => edit.range.start)
  assert.deepEqual(edits, [{ line: 0, character: 2 }, { line: 5, character: 5 }])
})

test('a `>` inside a footnote label is no quote marker', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '[^a>b]: {#outer}\n  > {id=outer}\n  > {#inner}\n  > hi\n\nSee [^a>b] [o](#outer).\n', 1)
  assert.deepEqual(index.definitions('heading', 'outer').map((definition) => definition.range.start), [{ line: 0, character: 10 }])
})

test('a spaced `>` inside a footnote label is no quote marker either', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '[^a > b]: {#outer}\n  > {id=outer}\n  > {#inner}\n  > hi\n\nSee [^a > b] [o](#outer).\n', 1)
  assert.deepEqual(index.definitions('heading', 'outer').map((definition) => definition.range.start), [{ line: 0, character: 12 }])
})

test('a `>` inside a list marker\'s attribute value is no quote marker', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '-{title="x > y"} {#outer}\n  > {id=outer}\n  > {#inner}\n  > hi\n\n[o](#outer)\n', 1)
  assert.deepEqual(index.definitions('heading', 'outer').map((definition) => definition.range.start), [{ line: 0, character: 19 }])
})

test('an unclosed footnote opener in a marker title keeps the quote prefix scan linear', () => {
  const index = new WorkspaceIndex()
  const started = performance.now()
  index.update('file:///a.crv', `-{title="${'[^'.repeat(8000)}"} {#outer}\n  > {id=outer}\n  > {#inner}\n  > hi\n\n[o](#outer)\n`, 1)
  assert.equal(index.definitions('heading', 'outer')[0]?.range.start.line, 0)
  assert.ok(performance.now() - started < 1000)
})

test('a fence-like run in a quoted title does not hide the opener behind a stale column', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '     {.x}\n::: "::: demo" {#x}\nbody\n:::\n\n[x](#x)\n', 1)
  assert.deepEqual(index.diagnostics('file:///a.crv').map(({ code }) => code), [])
  assert.deepEqual(index.definitions('heading', 'x').map((definition) => definition.range.start), [{ line: 1, character: 17 }])
})

test('declaration lookups follow every change of the index', () => {
  const index = new WorkspaceIndex()
  index.update('file:///a.crv', '[t][k]\n\n[k]: /a\n\nSee </#Cafe\u0301>.\n', 1)
  index.update('file:///b.crv', '[t][k]\n', 1)
  const codes = (name: string) => index.diagnostics(`file:///${name}.crv`).map(({ code }) => code)
  assert.deepEqual([codes('a'), codes('b')], [['workspace-unresolved-heading'], ['workspace-unresolved-linkref']])
  index.update('file:///b.crv', '# Caf\u00e9\n\n[t][k]\n\n[k]: /b\n', 2)
  assert.deepEqual([codes('a'), codes('b')], [[], []])
  assert.equal(index.definitions('linkref', 'k').length, 2)
  assert.equal(index.definitions('linkref', 'k', 'file:///a.crv').length, 1)
  index.remove('file:///b.crv')
  assert.equal(index.definitions('linkref', 'k').length, 1)
  assert.deepEqual(codes('a'), ['workspace-unresolved-heading'])
})
