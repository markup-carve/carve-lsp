import assert from 'node:assert/strict'
import test from 'node:test'
import { DiagnosticSeverity } from 'vscode-languageserver-types'
import { analyzeCarve, parseErrorRange, tolerantHeadingSymbols } from './analyze.js'
import { hoverAt } from './hover.js'
import { render } from './engine.js'
import { migrationCodeActions, migrationFixes } from './migration-actions.js'
import { semanticTokens } from './semantic.js'
import { CarveOptionError, lint, type LintOptions } from './engine.js'

// 0.2 C2-N-013: a target the resolver does not find reports `include-not-found` (0.1 `include-unresolved`).

test('a heading over several lines keeps its words apart in the outline', () => {
  for (const [source, name] of [['= Release\n  notes\n', 'Release notes'], ['= Café 🐈\r\n  menu\r\n', 'Café 🐈 menu'], ['= One\\\n  two\n', 'One two'], ['= 10\\ km\n', '10\u00a0km']] as const) {
    assert.equal(analyzeCarve(source).symbols[0]!.name, name)
  }
})

test('returns heading document symbols', () => {
  const result = analyzeCarve('# One\n\n## Two\n')
  assert.equal(result.symbols.length, 1)
  assert.equal(result.symbols[0]!.name, 'One')
  assert.equal(result.symbols[0]!.children?.[0]?.name, 'Two')
})

test('inline literal in a heading contributes to the document symbol name', () => {
  // An inline literal (§27) renders as visible prose, so its content must reach
  // the outline. Before it was handled, the node was skipped and the symbol
  // name came out as 'The  sound' with the literal silently dropped.
  const result = analyzeCarve('# The !`/kaet/` sound\n')
  assert.equal(result.symbols[0]!.name, 'The /kaet/ sound')
})

test('inline literal gets a string semantic token spanning the whole construct', () => {
  const result = semanticTokens('Say !`/kaet/` now.\n')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 4, 9, 'string']],
  )
})

test('both footnote forms get a variable token across the AST split', () => {
  // carve-js split `footnote` into `footnote_ref` and `inline_footnote`
  // (markup-carve/carve#405). Asserted through source text rather than the type
  // name, so it holds against the pinned engine and after the pin is raised -
  // which is what makes the split safe to release in either order.
  const tokens = semanticTokens('a[^r] and ^[n]\n\n[^r]: d\n').filter((t) => t.type === 'variable')

  assert.equal(tokens.length, 2)
})

test('a critic comment gets a comment token under either AST spelling', () => {
  // carve-js renamed this AST type from `critic-comment` to `critic_comment`
  // (carve#401). This asserts through the source text rather than the type
  // name, so it holds both against the currently pinned engine and after the
  // pin is raised - which is what makes the rename safe to land out of order.
  assert.deepEqual(
    semanticTokens('a {# note #} b\n').map((token) => [token.character, token.length, token.type]),
    [[2, 10, 'comment']],
  )
})

test('reports carve-breakage migration warnings', () => {
  const result = analyzeCarve('**bold**')
  assert.equal(result.diagnostics.length, 1)
  assert.equal(result.diagnostics[0]!.code, 'markdown-strong-double-star')
  assert.deepEqual(result.diagnostics[0]!.range, {
    start: { line: 0, character: 0 },
    end: { line: 0, character: 8 },
  })
})

test('does not diagnose djot-shift constructs (valid Carve)', () => {
  // `~x~` (strikethrough) and `{=x=}` (highlight) are valid Carve and raise no
  // diagnostic. See carve lint's default --from-djot gate.
  for (const src of ['H~2~O', '{=mark=}']) {
    assert.equal(
      analyzeCarve(src).diagnostics.length,
      0,
      `expected no diagnostic for ${JSON.stringify(src)}`,
    )
  }
  // 0.2 C2-I-046: a bare `_` pair is text; lint-rules.json replaces `markdown-italic-underline` with `deprecated-bare-underline`.
  // The djot- rows stay off under `upgrade` too (carve#6499); only `rules` turns one on.
  assert.deepEqual(analyzeCarve('_italic_', { lint: { upgrade: true } }).diagnostics.map((d) => d.code), ['deprecated-bare-underline'])
})

// C2-W-156: the 0.1 migration rules run only when the lint upgrade setting is on.
test('lint upgrade mode turns on the deprecated-* migration rules', (t) => {
  const codes = (upgrade?: boolean) => analyzeCarve('|=> Price |\n', upgrade === undefined ? {} : { lint: { upgrade } })
    .diagnostics.map((d) => d.code)
  assert.ok(codes(true).includes('deprecated-cell-alignment'))
  try {
    lint('', { upgrade: true } as LintOptions)
  } catch (error) {
    if (!(error instanceof CarveOptionError)) throw error
    t.skip('the pinned engine predates the upgrade option and runs these rules unasked')
    return
  }
  assert.ok(!codes().includes('deprecated-cell-alignment'))
  assert.ok(!codes(false).includes('deprecated-cell-alignment'))
})

test('an engine Hint finding is published as a Hint', () => {
  const [hint] = analyzeCarve('a\n\n---\n\nb\n', { lint: { upgrade: true } }).diagnostics.filter((d) => d.code === 'thematic-break-spelling')
  assert.equal(hint?.severity, DiagnosticSeverity.Hint)
  assert.equal(analyzeCarve('See [x][r].\n').diagnostics[0]?.severity, DiagnosticSeverity.Warning)
})

test('surfaces lintCarve silent-failure warnings as diagnostics', () => {
  const result = analyzeCarve('# Intro\n\nSee </#nope>.')
  const lint = result.diagnostics.find((d) => d.code === 'broken-crossref')
  assert.ok(lint, 'expected a broken-crossref diagnostic')
  assert.equal(lint.source, 'carve')
  assert.equal(lint.range.start.line, 2)
})

test('returns quick fixes for migration warnings', () => {
  const source = '**bold** and ~~strike~~'
  const diagnostics = analyzeCarve(source).diagnostics
  const actions = migrationCodeActions('file:///demo.crv', source, diagnostics)

  // Two per-diagnostic quick fixes, plus the document-wide "fix all" action.
  assert.equal(actions.length, 3)
  assert.equal(actions[0]!.title, 'Convert to Carve syntax: *bold*')
  assert.deepEqual(actions[0]!.edit?.changes?.['file:///demo.crv']?.[0], {
    range: {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 8 },
    },
    newText: '*bold*',
  })

  const fixAll = actions.find((action) => action.title.startsWith('Fix all'))
  assert.ok(fixAll)
  // 0.2 U-066: a bare strike needs braces, so the fix writes `{~strike~}`.
  assert.equal(
    fixAll.edit?.changes?.['file:///demo.crv']?.[0]?.newText,
    '*bold* and {~strike~}',
  )
})

test('migration quick fixes use canonical single-char Carve delimiters', () => {
  // Guards the delimiter targets the carve-js library hands the LSP through
  // `warning.suggestion`. Carve highlight is a single `=`, and a *doubled*
  // `==x==` is literal text by the same-delimiter-adjacency rule. Subscript
  // and superscript are braced-only: there is no bare `,x,` / `^x^` form (a
  // bare comma or caret is always literal text), so the only spelling is the
  // brace-forced `{,x,}` / `{^x^}`. Suggestions are therefore `{=x=}` and
  // `{,x,}`, never a bare or doubled delimiter form.
  // Djot highlight `{=x=}` is also valid Carve highlight. 0.2 lint has no
  // `djot-highlight-braces` identity rule, so nothing is offered for it, and in
  // particular never a doubled `==x==` (which is literal).
  assert.deepEqual(migrationFixes('{=mark=}'), [])
  const cases: Array<{ source: string; code: string; newText: string }> = [
    // Djot subscript `~x~` would render as Carve strikethrough; the gated
    // `djot-subscript-tilde` rule rewrites it to the brace-forced subscript.
    { source: 'H~2~O', code: 'djot-subscript-tilde', newText: '{,2,}' },
  ]

  // These are djot-shift constructs, so `analyzeCarve` raises no diagnostic for
  // them by default. The suggestion text they carry still has to be canonical,
  // so assert it on `migrationFixes` (the full rule set) directly — that is
  // what feeds the --from-djot quick fixes.
  for (const { source, code, newText } of cases) {
    const fix = migrationFixes(source).find((f) => f.rule === code)
    assert.ok(fix, `expected a ${code} fix for ${JSON.stringify(source)}`)
    assert.equal(fix.suggestion, newText)
    // Never emit the literal doubled delimiter forms.
    assert.doesNotMatch(fix.suggestion, /==|,,/)
  }
})

test('offers a quick fix for + bullets (was missing from the old span map)', () => {
  const source = '+ item'
  // 0.2 lint-rules.json: `djot-plus-bullet` is opt-in (default off), so the setting turns it on.
  assert.deepEqual(analyzeCarve(source).diagnostics, [])
  const diagnostics = analyzeCarve(source, { lint: { severities: { 'djot-plus-bullet': 'warning' } } }).diagnostics
  assert.equal(diagnostics[0]!.code, 'djot-plus-bullet')
  const actions = migrationCodeActions('file:///demo.crv', source, diagnostics)
  const quickFix = actions.find((a) => a.title === 'Convert to Carve syntax: -')
  assert.ok(quickFix)
  assert.deepEqual(quickFix.edit?.changes?.['file:///demo.crv']?.[0], {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    newText: '-',
  })
})

test('hover help spells markup the engine renders', () => {
  const samples = { '{_u_}': 'underline', '{~s~}': 'strikethrough', '{=m=}': 'highlight', '{,s,}': 'subscript', '{^s^}': 'superscript', '*b*': 'bold', '/i/': 'italic' }
  for (const [source, name] of Object.entries(samples)) {
    const { value } = hoverAt(source, { line: 0, character: 2 })!.contents as { value: string }
    assert.match(value.toLowerCase(), new RegExp(name))
    const example = /`([^`]+)`/.exec(value)![1]!
    assert.notEqual(render(example).trim(), `<p>${example}</p>`)
  }
  const code = hoverAt('```\nx\n```', { line: 1, character: 0 })!.contents as { value: string }
  assert.doesNotMatch(code.value, /tilde/)
})

test('returns hover help for inline markup', () => {
  const hover = hoverAt('Use /italic/ text', { line: 0, character: 6 })

  assert.ok(hover)
  assert.equal(typeof hover.contents, 'object')
  assert.ok(!Array.isArray(hover.contents))
  assert.notEqual(typeof hover.contents, 'string')
  const contents = hover.contents as { value?: string }
  assert.match(contents.value ?? '', /Italic/)
})

test('returns semantic tokens for headings and inline markup', () => {
  const result = semanticTokens('# Title\n\nHi *bold* @mark {#id}\n')

  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [
      [0, 0, 1, 'operator'],
      [0, 2, 5, 'type'],
      [2, 3, 6, 'keyword'],
      [2, 10, 5, 'variable'],
      // 0.2 U-275 (C2-I-035): the unattached `{#id}` is one literal atom, no `#id` tag.
    ],
  )
})

test('highlights trailing %% comment from the marker to end of line', () => {
  const result = semanticTokens('Hello %% this is a comment\n')

  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 6, 20, 'comment']],
  )
})

test('does not treat %% without preceding space or tab as a comment', () => {
  const noSpace = semanticTokens('50%% off\n')
  assert.deepEqual(noSpace.map((t) => t.type), [])

  const midWord = semanticTokens('a%%b\n')
  assert.deepEqual(midWord.map((t) => t.type), [])
})

test('does not treat escaped %% as a trailing comment', () => {
  // backslash before %% prevents comment
  const result = semanticTokens('literal \x5c%% stuff\n')
  assert.deepEqual(result.filter((t) => t.type === 'comment'), [])
})

test('does not treat %% inside a backtick code span as a trailing comment', () => {
  const result = semanticTokens('\x60code %%\x60 text\n')
  // only the code span token, no comment token
  assert.equal(result.length, 1)
  assert.equal(result[0]!.type, 'string')
})

test('highlights trailing %% preceded by a tab', () => {
  const result = semanticTokens('Hello\t%% comment\n')

  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 6, 10, 'comment']],
  )
})

test('returns semantic tokens for fenced blocks', () => {
  const result = semanticTokens('``` js\nconst x = 1\n```\n')

  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [
      [0, 0, 3, 'operator'],
      [0, 4, 2, 'type'],
      [2, 0, 3, 'operator'],
    ],
  )
})

test('leaves CSV table bodies to the editor grammar', () => {
  const source = '{table}\n```csv\nPlan,Seats,Price per month\nStarter,1,"$0"\nTeam,10,"$49, billed yearly"\nA|B,"$1","$2",{=x=}\n```\n'

  assert.deepEqual(
    semanticTokens(source).map((token) => [token.line, token.character, token.length, token.type]),
    [
      [0, 0, 1, 'property'],
      [0, 1, 5, 'keyword'],
      [0, 6, 1, 'property'],
      [1, 0, 3, 'operator'],
      [1, 3, 3, 'type'],
      [6, 0, 3, 'operator'],
    ],
  )
})

test('leaves TSV table bodies to the editor grammar', () => {
  const source = '{table}\n```tsv\nName\tNote\nA|B\t"%% $1 {=x=}"\n```\n'

  assert.deepEqual(
    semanticTokens(source).map((token) => [token.line, token.character, token.length, token.type]),
    [
      [0, 0, 1, 'property'],
      [0, 1, 5, 'keyword'],
      [0, 6, 1, 'property'],
      [1, 0, 3, 'operator'],
      [1, 3, 3, 'type'],
      [4, 0, 3, 'operator'],
    ],
  )
})

test('leaves a CSV table body in a footnote to the editor grammar', () => {
  const source = 'a[^n]\n\n[^n]: x\n\n  {table}\n  ```csv\n  A|B,{=x=}\n  ```\n'
  const body = semanticTokens(source).filter((token) => token.line === 6)

  assert.deepEqual(body, [])
})

test('returns semantic tokens for critic insert markup', () => {
  const result = semanticTokens('{+ inserted text +}')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 0, 19, 'type']],
  )
})

test('returns semantic tokens for critic delete markup', () => {
  const result = semanticTokens('{- removed text -}')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 0, 18, 'comment']],
  )
})

test('returns semantic tokens for critic substitute markup', () => {
  const result = semanticTokens('{~ old ~>new ~}')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 0, 15, 'keyword']],
  )
})

test('returns semantic tokens for critic annotation markup', () => {
  const result = semanticTokens('{= highlight =}')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 0, 15, 'keyword']],
  )
})

test('returns semantic tokens for critic comment markup', () => {
  const result = semanticTokens('{# a note #}')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 0, 12, 'comment']],
  )
})

// 0.2 C2-I-019: math is `$` or `$$` glued before a code span; `$$E=mc2$$` is text.
test('returns semantic tokens for display math', () => {
  const result = semanticTokens('$$`E=mc2`')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 0, 9, 'string']],
  )
})

// 0.2 C2-I-019: math is `$` glued before a code span; `$x=1$` is text.
test('returns semantic tokens for inline math', () => {
  const result = semanticTokens('$`x=1`')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 0, 6, 'string']],
  )
})

test('returns semantic tokens for reference definition', () => {
  const result = semanticTokens('[carve]: https://example.com')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [
      [0, 0, 1, 'operator'],
      [0, 1, 5, 'type'],
      // The grammar's `punctuation.separator` ends at the colon; the space after it is not part of the marker.
      [0, 6, 2, 'operator'],
      [0, 9, 19, 'string'],
    ],
  )
})

test('returns semantic tokens for footnote definition', () => {
  const result = semanticTokens('[^fn]: footnote text')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [
      [0, 0, 2, 'operator'],
      [0, 2, 2, 'type'],
      // As for a link definition, the separator token ends at the colon.
      [0, 4, 2, 'operator'],
    ],
  )
})

test('returns semantic tokens for abbreviation definition', () => {
  const result = semanticTokens('*[HTML]: HyperText Markup Language')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [[0, 0, 34, 'property']],
  )
})

test('returns semantic tokens for YAML frontmatter', () => {
  const result = semanticTokens('---\ntitle: Test\n---\n')
  assert.deepEqual(
    result.map((token) => [token.line, token.character, token.length, token.type]),
    [
      [0, 0, 3, 'string'],
      [1, 0, 11, 'string'],
      [2, 0, 3, 'string'],
    ],
  )
})

// ---------------------------------------------------------------------------
// Include resolution (PART 9 §19)
// ---------------------------------------------------------------------------

test('includes are OFF by default: the directive stays literal and nothing is read', () => {
  // §19 requires opt-in. `analyzeCarve` with no include options must not
  // construct a capability, so a resolver is never consulted and no include
  // diagnostic appears - the directive is just text.
  const result = analyzeCarve('See {{ secret.crv }} here.\n')
  assert.deepEqual(
    result.diagnostics.filter((d) => String(d.code ?? '').startsWith('include-')),
    [],
  )
  assert.deepEqual(result.dependencies, [])
})

test('include options carrying no resolver are still inert', () => {
  const result = analyzeCarve('{{ child.crv }}\n', { includes: { sourcePath: '/doc.crv' } })
  assert.deepEqual(result.dependencies, [])
  assert.deepEqual(
    result.diagnostics.filter((d) => String(d.code ?? '').startsWith('include-')),
    [],
  )
})

test('an enabled include publishes its warning as a diagnostic on the directive range', () => {
  const source = 'intro\n\n{{ absent.crv }}\n'
  const result = analyzeCarve(source, {
    includes: {
      resolver: (includePath) => ({ ok: false, id: includePath, denial: 'not-found' }),
      sourcePath: '/doc.crv',
    },
  })
  const diagnostic = result.diagnostics.find((d) => d.code === 'include-not-found')
  assert.ok(diagnostic, 'expected an include-not-found diagnostic')
  assert.deepEqual(diagnostic.range, {
    start: { line: 2, character: 0 },
    end: { line: 2, character: 16 },
  })
  assert.equal(diagnostic.source, 'carve')
  assert.deepEqual(result.dependencies, [{ id: 'absent.crv', resolved: false }])
  assert.equal(result.diagnostics.filter((d) => d.code === 'include-not-found').length, 1)
})

test('lints a CSV code include at its directive', () => {
  // 0.2 C2-B-180/C2-B-181: only an unclosed quote makes a delimited table malformed.
  const child = 'Plan,Seats,Price\nStarter,1,"$0"\nTeam,10,"$49 billed yearly\n'
  const source = '{table}\n{{ data/plans.csv @code:csv }}\n'
  const options = {
    includes: {
      resolver: (includePath: string) => ({ ok: true as const, id: includePath, source: child, bytes: Buffer.byteLength(child, 'utf8') }),
      sourcePath: 'doc.crv',
    },
  }
  const diagnostic = analyzeCarve(source, options).diagnostics
  assert.equal(diagnostic.length, 1)
  assert.equal(diagnostic[0]!.code, 'delimited-table-malformed')
  assert.deepEqual(diagnostic[0]!.range, {
    start: { line: 1, character: 0 },
    end: { line: 1, character: 30 },
  })
  assert.match(diagnostic[0]!.message, /data\/plans\.csv:3\)$/)
  assert.equal(diagnostic[0]!.relatedInformation, undefined)
  assert.equal(analyzeCarve(source, { ...options, lint: { severities: { 'delimited-table-malformed': 'error' } } }).diagnostics[0]!.severity, 1)
  assert.equal(analyzeCarve(source).diagnostics.some((d) => d.code === 'delimited-table-malformed'), false)
  assert.equal(analyzeCarve(source, { includes: { sourcePath: 'doc.crv' } }).diagnostics.some((d) => d.code === 'delimited-table-malformed'), false)
})

test('lints Carve content in a child and links a watched file', () => {
  const source = '{{ child.crv }}\n'
  const child = '>quoted\n'
  const diagnostics = analyzeCarve(source, {
    includes: {
      resolver: (includePath) => ({ ok: true, id: `/book/${includePath}`, watch: `/book/${includePath}`, source: child, bytes: Buffer.byteLength(child, 'utf8') }),
      sourcePath: '/book/doc.crv',
      includeRoot: '/book',
    },
  }).diagnostics
  const diagnostic = diagnostics.find((d) => d.code === 'blockquote-marker-without-space')
  assert.ok(diagnostic)
  assert.deepEqual(diagnostic.range, { start: { line: 0, character: 0 }, end: { line: 0, character: 15 } })
  assert.match(diagnostic.message, /child\.crv:1\)$/)
  assert.deepEqual(diagnostic.relatedInformation?.[0]?.location, {
    uri: 'file:///book/child.crv',
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
  })
  assert.equal(analyzeCarve(source).diagnostics.some((d) => d.code === 'blockquote-marker-without-space'), false)
})

test('a denial class never reaches the published diagnostic message', () => {
  // §19 I7: the message names the failure class in the processor's OWN words.
  // The internal token (`outside-root`) is not author text. The class itself is
  // published - as the `include-denied` code and prose wording, see
  // include-denial.test.ts - because it discloses nothing about the host.
  const result = analyzeCarve('{{ ../secret.crv }}\n', {
    includes: {
      resolver: (includePath) => ({ ok: false, id: includePath, denial: 'outside-root' }),
      sourcePath: '/doc.crv',
    },
  })
  const diagnostic = result.diagnostics.find((d) => d.code === 'include-denied')
  assert.ok(diagnostic)
  assert.ok(!diagnostic.message.includes('outside-root'))
})

test('a nested warning names the child relative to the include root, not absolutely', () => {
  const files: Record<string, string> = {
    '/ws/a.crv': 'child\n\n{{ absent.crv }}',
  }
  const result = analyzeCarve('{{ a.crv }}\n', {
    includes: {
      resolver: (includePath) => {
        const id = includePath.startsWith('/') ? includePath : `/ws/${includePath}`
        const source = files[id]
        if (source === undefined) return { ok: false, id, denial: 'not-found' }
        return { ok: true, id, source, bytes: Buffer.byteLength(source, 'utf8') }
      },
      sourcePath: '/ws/doc.crv',
      includeRoot: '/ws',
    },
  })
  const diagnostic = result.diagnostics.find((d) => d.code === 'include-not-found')
  assert.ok(diagnostic)
  assert.ok(diagnostic.message.includes('(in a.crv)'), diagnostic.message)
  assert.ok(!diagnostic.message.includes('/ws/a.crv'))
})

test('locates parser errors that carry a line and column', () => {
  assert.deepEqual(parseErrorRange('one\ntwo\n', 'Parse error at 2:3'), {
    start: { line: 1, character: 2 },
    end: { line: 1, character: 3 },
  })
})

test('keeps a usable heading outline when resolved analysis is unavailable', () => {
  assert.deepEqual(tolerantHeadingSymbols('# One\n\n## Two\n').map((symbol) => symbol.name), ['One', 'Two'])
})

test('duplicate diagnostics point back to the first declaration', () => {
  const uri = 'file:///document.crv'
  const heading = analyzeCarve('{#same}\n# One\n\n{#same}\n# Two\n', { uri })
  // 0.2 lint-rules.json: `duplicate-heading-id` is renamed `duplicate-id` (C2-A-039).
  const headingDuplicate = heading.diagnostics.find((item) => item.code === 'duplicate-id')
  assert.deepEqual(headingDuplicate?.relatedInformation, [{
    location: { uri, range: { start: { line: 0, character: 2 }, end: { line: 0, character: 6 } } },
    message: 'First declaration is here.',
  }])

  const footnote = analyzeCarve('[^same]: one\n\n[^same]: two\n', { uri })
  assert.equal(footnote.diagnostics.find((item) => item.code === 'duplicate-footnote-definition')
    ?.relatedInformation?.[0]?.location.range.start.line, 0)
})

test('every repeat of an id or footnote points back to the same first declaration', () => {
  const uri = 'file:///document.crv'
  const source = ['{#same}', '# One', '', '[^n]: one', '', '{#same}', '# Two', '', '[^n]: two', '', '{#same}', '# Three', ''].join('\r\n')
  const related = analyzeCarve(source, { uri }).diagnostics
    .filter((item) => item.code === 'duplicate-id' || item.code === 'duplicate-footnote-definition')
    .map((item) => [item.code, item.relatedInformation?.[0]?.location.range.start])
  assert.deepEqual(related, [
    ['duplicate-id', { line: 0, character: 2 }],
    ['duplicate-footnote-definition', { line: 3, character: 2 }],
    ['duplicate-id', { line: 0, character: 2 }],
  ])
})

test('diagnostic severity overrides can promote or suppress individual rules', () => {
  const source = '{widths="70,60"}\n| a | b |\n'
  const promoted = analyzeCarve(source, { lint: { severities: { 'table-width-total': 'error' } } })
  assert.equal(promoted.diagnostics.find((item) => item.code === 'table-width-total')?.severity, 1)
  const hidden = analyzeCarve(source, { lint: { severities: { 'table-width-total': 'off' } } })
  assert.equal(hidden.diagnostics.some((item) => item.code === 'table-width-total'), false)
})

test('a bare empty definition resolves its reference in the diagnostics too (carve#2878)', () => {
  // Completion and semantic tokens read `[r]:` as a definition; the engine has
  // to agree, which needs carve-js 0.1.12 or later.
  // 0.2 C2-B-083: `[r]:` with no destination is text and defines no link, so `[t][r]` is unresolved.
  const result = analyzeCarve('[t][r]\n\n[r]:\n')
  assert.deepEqual(result.diagnostics.map((d) => [d.code, d.range.start.line]), [['unresolved-reference-link', 0], ['empty-reference-definition', 2]])
})

test('migration actions are computed only for the kinds the client asks for', () => {
  const source = 'This **bold** word.\n\nAnd **more**.\n'
  const { diagnostics } = analyzeCarve(source, { lint: { upgrade: true } })
  const titles = (only?: string[], some = diagnostics) => migrationCodeActions('file:///demo.crv', source, some, undefined, only).map((action) => action.kind)
  assert.deepEqual(titles(), ['quickfix', 'quickfix', 'source.fixAll'])
  assert.deepEqual(titles(['quickfix']), ['quickfix', 'quickfix'])
  assert.deepEqual(titles(['source.fixAll']), ['source.fixAll'])
  assert.deepEqual(titles(['source']), ['source.fixAll'])
  assert.deepEqual(titles(['source.export']), [])
  assert.deepEqual(titles(undefined, diagnostics.slice(1)), ['quickfix', 'source.fixAll'])
})
