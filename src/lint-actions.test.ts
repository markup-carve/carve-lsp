import test from 'node:test'
import assert from 'node:assert/strict'
import { render } from './engine.js'
import { analyzeCarve, fixOptions } from './analyze.js'
import { migrationCodeActions } from './migration-actions.js'
import { lintCodeActions } from './lint-actions.js'

const diagnostic = (code: string) => ({
  code,
  message: code,
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
})

test('offers safe lint quick fixes', () => {
  const quote = lintCodeActions('file:///a.crv', '>text\n', [diagnostic('blockquote-marker-without-space')])
  assert.equal(quote[0]?.edit?.changes?.['file:///a.crv']?.[0]?.newText, ' ')
})

test('creates missing footnote and link-reference definitions', () => {
  const footnote = lintCodeActions('file:///a.crv', 'See [^n].\n', [at('unresolved-footnote', 0, 4, 8)])
  assert.match(footnote[0]?.edit?.changes?.['file:///a.crv']?.[0]?.newText ?? '', /\[\^n\]:/)
  const link = lintCodeActions('file:///a.crv', 'See [x][r].\n', [at('unresolved-reference-link', 0, 4, 10)])
  assert.match(link[0]?.edit?.changes?.['file:///a.crv']?.[0]?.newText ?? '', /\[r\]:/)
})

test('a missing definition is created for the reference the finding points at', () => {
  const titles = (source: string) => lintCodeActions('file:///a.crv', source, analyzeCarve(source).diagnostics).map((action) => action.title)
  assert.deepEqual(titles('[bad][] then [good][ok]\n\n[ok]: /fine\n'), ['Create link definition “bad”'])
  assert.deepEqual(titles('[bad][]\n'), ['Create link definition “bad”'])
  assert.deepEqual(titles('> - 😀 *[one][a]* [two][b]\r\n'), ['Create link definition “a”', 'Create link definition “b”'])
  assert.deepEqual(titles('\ufeffSee [x][abc].\n'), ['Create link definition “abc”'])
  assert.deepEqual(titles('one\rSee [x][abc].\r'), ['Create link definition “abc”'])
  assert.deepEqual(titles('[See [page]{kbd}][]\n'), [])
  assert.deepEqual(titles('`[^code]` and [^x] and [^y]\n\n[^y]: note\n'), ['Create footnote definition “x”'])
})

test('offers both explicit intentions for a near colon closer', () => {
  const near = { ...diagnostic('colon-fence-length-mismatch'), data: { expectedWidth: 4 } }
  const actions = lintCodeActions('file:///a.crv', ':::\n', [near])
  assert.deepEqual(actions.map((action) => action.title), [
    'Resize to 4 colons and close the container',
    'Preserve the colon run as literal text',
  ])
  assert.equal(actions[0]?.edit?.changes?.['file:///a.crv']?.[0]?.newText, '::::')
  assert.equal(actions[1]?.edit?.changes?.['file:///a.crv']?.[0]?.newText, '\\')
})

const at = (code: string, line: number, start: number, end: number) => ({
  code, message: code, range: { start: { line, character: start }, end: { line, character: end } },
})

test('pads the alignment run the diagnostic points at', () => {
  const source = '| x |<c |>d |\n'
  const edits = [at('table-alignment-run-padding', 0, 5, 6), at('table-alignment-run-padding', 0, 9, 10)]
    .map((item) => lintCodeActions('file:///a.crv', source, [item])[0]?.edit?.changes?.['file:///a.crv']?.[0]?.range.start.character)
  assert.deepEqual(edits, [6, 10])
})

test('a created definition is separated from a trailing paragraph', () => {
  const newText = (source: string, code: string) => lintCodeActions('file:///a.crv', source, analyzeCarve(source).diagnostics.filter((item) => item.code === code))[0]?.edit?.changes?.['file:///a.crv']?.[0]?.newText
  assert.equal(newText('Some text[^x]', 'unresolved-footnote'), '\n\n[^x]: ')
  assert.equal(newText('Some text[^x]\n', 'unresolved-footnote'), '\n[^x]: ')
  assert.equal(newText('Some text[^x]\n\n', 'unresolved-footnote'), '[^x]: ')
  assert.equal(newText('See [x][r]', 'unresolved-reference-link'), '\n\n[r]: ')
  assert.equal(newText('Some text[^x]\r\n', 'unresolved-footnote'), '\r\n[^x]: ')
  assert.equal(newText('one\rSee [x][abc].\r', 'unresolved-reference-link'), '\r[abc]: ')
  assert.equal(newText('See [x][ ^fn].\n', 'unresolved-reference-link'), '\n[ ^fn]: ')
})

// C2-W-156: the `deprecated-*` migration rules fire only in lint upgrade mode.
const UPGRADE = { lint: { upgrade: true } }

function applyFirst(source: string, title?: string, options: Parameters<typeof analyzeCarve>[1] = UPGRADE): string | undefined {
  const diagnostics = analyzeCarve(source, options).diagnostics
  const actions = lintCodeActions('file:///a.crv', source, diagnostics)
  const action = title ? actions.find((candidate) => candidate.title.startsWith(title)) : actions[0]
  const edit = action?.edit?.changes?.['file:///a.crv']?.[0]
  if (!edit) return undefined
  const lines = source.split('\n')
  const line = lines[edit.range.start.line]!
  lines[edit.range.start.line] = line.slice(0, edit.range.start.character) + edit.newText + line.slice(edit.range.end.character)
  return lines.join('\n')
}

// C2-B-059 and C2-B-240: a plus without a following attachable block is
// refused; a plus that attaches the next block is no longer a deprecated marker.
test('a refused plus line gets no escape action', () => {
  for (const source of ['[^n]: a\n+\n', '- a\n+\n\n- b\n']) {
    assert.ok(analyzeCarve(source, UPGRADE).diagnostics.some((d) => d.code === 'deprecated-continuation-marker'), source)
    assert.equal(applyFirst(source, 'Escape the +'), undefined, source)
  }
  const attached = '- a\n+\n- b\n'
  // `plus-attach` is a style rule 0.2.3 lint keeps off until a severity opts in.
  assert.ok(!analyzeCarve(attached, UPGRADE).diagnostics.some((d) => d.code === 'plus-attach'))
  const plusAttach = { lint: { upgrade: true, severities: { 'plus-attach': 'warning' as const } } }
  assert.ok(analyzeCarve(attached, plusAttach).diagnostics.some((d) => d.code === 'plus-attach'))
  assert.equal(applyFirst(attached, 'Escape the +', plusAttach), undefined)
})

test('rewrites a deprecated alignment prefix in the braced spelling (carve#5091 D3)', () => {
  for (const [source, expected] of [
    ['|=> Price |= Name |\n| 1 | a |\n', '|={>} Price |= Name |\n| 1 | a |\n'],
    ['|= Price |= Name |\n| 1 |> a |\n', '|= Price |= Name |\n| 1 |{>} a |\n'],
    ['> |=<v Top |\n', '> |={<v} Top |\n'],
  ] as const) {
    const fixed = applyFirst(source, 'Write the alignment')
    assert.equal(fixed, expected, source)
    // 0.2 C2-B-171, C2-B-182: the old prefix is cell text, so the rewrite restores the 0.1 alignment
    // and the rendering changes; it no longer matches the unfixed source.
    assert.notEqual(render(fixed!), render(source), source)
    assert.deepEqual(analyzeCarve(fixed!, UPGRADE).diagnostics.filter((d) => d.code === 'deprecated-cell-alignment'), [], source)
  }
})

test('rewrites a deprecated alignment run with a glued brace block', () => {
  assert.equal(applyFirst('|=~{.x} Mid |\n', 'Write the alignment'), '|={~ .x} Mid |\n')
})

// 0.2 C2-B-171: a cell's text starts right after its prefix, so these runs are no findings
// and `table-marker-run-padding` reports only a block glued to an alignment mark.
test('a cell run glued to its text is no 0.2 finding and gets no action', () => {
  for (const source of ['|=>x |= b |\n', '|={>}x |= b |\n', '|=x |= b |\n', '| a |{.a}x |\n']) {
    assert.equal(applyFirst(source, 'Terminate'), undefined, source)
  }
})

test('moves a list marker below the content column to either column the engine names', () => {
  // 0.2 C2-B-025/C2-B-027: a marker short of the item's text with no nested list open is item
  // body (`list-item-body-below-content-column`), so the finding needs a nested list to sit between.
  assert.equal(applyFirst('- a\n  - b\n - c\n', 'Indent'), '- a\n  - b\n  - c\n')
  assert.equal(applyFirst('- a\n  - b\n - c\n', 'Outdent'), '- a\n  - b\n- c\n')
  assert.equal(applyFirst('> - a\n>   - b\n>  - c\n', 'Indent'), '> - a\n>   - b\n>   - c\n')
  assert.equal(applyFirst('> - a\n>   - b\n>  - c\n', 'Outdent'), '> - a\n>   - b\n> - c\n')
  for (const fixed of ['- a\n  - b\n  - c\n', '- a\n  - b\n- c\n', '> - a\n>   - b\n>   - c\n', '> - a\n>   - b\n> - c\n']) {
    assert.deepEqual(analyzeCarve(fixed).diagnostics.filter((d) => d.code === 'list-marker-below-content-column'), [], fixed)
  }
})

test('indents a description separator below its list to the column the engine names', () => {
  assert.equal(applyFirst('- a\n\n  :: term\n : detail\n', 'Indent'), '- a\n\n  :: term\n  : detail\n')
  assert.equal(applyFirst('- a\n\n  :: term\n: detail\n', 'Indent'), '- a\n\n  :: term\n  : detail\n')
  assert.deepEqual(analyzeCarve('- a\n\n  :: term\n  : detail\n').diagnostics.filter((d) => d.code === 'description-separator-below-content-column'), [])
})

test('replaces a near-miss consumed key in a fence opener\'s attribute block', () => {
  for (const [source, expected] of [
    ['```csv {tabel}\na,b\n```\n', '```csv {table}\na,b\n```\n'],
    ['{.x}\n```csv {tabel}\na,b\n```\n', '{.x}\n```csv {table}\na,b\n```\n'],
    ['> ```csv {tabel}\n> a,b\n> ```\n', '> ```csv {table}\n> a,b\n> ```\n'],
  ] as const) assert.equal(applyFirst(source, 'Change "tabel"', {}), expected, source)
  assert.equal(applyFirst('- ```csv {tabel}\n  a,b\n  ```\n', 'Change "tabel"', {}), '- ```csv {table}\n  a,b\n  ```\n')
  // The key across a comment line, not the same word inside the opener's quoted title.
  assert.equal(applyFirst("{tabel}\n%% c\n```csv {title='a tabel b'}\na,b\n```\n", 'Change "tabel"', {}),
    "{table}\n%% c\n```csv {title='a tabel b'}\na,b\n```\n")
  // The same word on the list marker line and on the opener: no single place to change.
  assert.equal(applyFirst('- {tabel}\n  ```csv {tabel}\n  a,b\n  ```\n', 'Change "tabel"', {}), undefined)
  // A sibling item's line is not the block's: the opener's key is the only one.
  assert.equal(applyFirst('- {tabel}\n- ```csv {tabel}\n  a,b\n  ```\n', 'Change "tabel"', {}), '- {tabel}\n- ```csv {table}\n  a,b\n  ```\n')
  assert.equal(applyFirst('-{.wide} ```csv "{tabel %}" {tabel}\n  a,b\n  ```\n', 'Change "tabel"', {}), '-{.wide} ```csv "{tabel %}" {table}\n  a,b\n  ```\n')
  // Stacked container prefixes still hold the block's attribute line.
  assert.equal(applyFirst('- > {tabel}\n  > ```csv\n  > a,b\n  > ```\n', 'Change "tabel"', {}), '- > {table}\n  > ```csv\n  > a,b\n  > ```\n')
  assert.equal(applyFirst('- > {tabel}\n  > ```csv {tabel}\n  > a,b\n  > ```\n', 'Change "tabel"', {}), undefined)
  // Attributes of another container or of a list item are not the fence's.
  assert.equal(applyFirst('- > {tabel}\n```csv {tabel}\na,b\n```\n', 'Change "tabel"', {}), '- > {tabel}\n```csv {table}\na,b\n```\n')
  assert.equal(applyFirst('- -{tabel} {.foo}\n    ```csv {tabel}\n    a,b\n    ```\n', 'Change "tabel"', {}), '- -{tabel} {.foo}\n    ```csv {table}\n    a,b\n    ```\n')
  // Attachment follows the parser: another indent in the same quote, a quoted brace before the key.
  assert.equal(applyFirst('>  {tabel}\n> ```csv\n> a,b\n> ```\n', 'Change "tabel"', {}), '>  {table}\n> ```csv\n> a,b\n> ```\n')
  assert.equal(applyFirst('> {x="{tabel}" tabel}\n> ```csv\n> a,b\n> ```\n', 'Change "tabel"', {}), '> {x="{tabel}" table}\n> ```csv\n> a,b\n> ```\n')
  // Two fences with the same typo: each finding gets the edit on its own opener.
  const twoFences = '> ```csv {tabel}\n\n```csv {tabel}\na,b\n```\n'
  const findings = analyzeCarve(twoFences).diagnostics.filter((d) => d.code === 'consumed-key-near-miss')
  assert.equal(findings.length, 2)
  assert.deepEqual(findings.map((finding) => lintCodeActions('file:///a.crv', twoFences, [finding])[0]?.edit?.changes?.['file:///a.crv']?.[0]?.range.start.line),
    findings.map((finding) => finding.range.start.line))
  // A run of attribute and comment lines longer than the scan may hide a second key.
  assert.equal(applyFirst('{tabel}\n' + '%% c\n'.repeat(16) + '```csv {tabel}\na,b\n```\n', 'Change "tabel"', {}), undefined)
  assert.equal(applyFirst('\n' + '%% c\n'.repeat(16) + '```csv {tabel}\na,b\n```\n', 'Change "tabel"', {}), '\n' + '%% c\n'.repeat(16) + '```csv {table}\na,b\n```\n')
  // The same word above and on the opener: no single place to change.
  assert.equal(applyFirst('{tabel}\n```csv {tabel}\na,b\n```\n', 'Change "tabel"', {}), undefined)
})

test('near-miss fixes in one request share a lint budget', () => {
  const source = '```csv {tabel}\na,b\n```\n\n'.repeat(200)
  const findings = analyzeCarve(source).diagnostics.filter((d) => d.code === 'consumed-key-near-miss')
  assert.equal(findings.length, 200)
  const actions = lintCodeActions('file:///a.crv', source, findings)
  assert.ok(actions.length > 0 && actions.length <= 6, String(actions.length))
})

test('Fix All rewrites a style rule only when the settings turn it on', () => {
  const source = '- +\ntext\n'
  const fixAll = (lint: NonNullable<Parameters<typeof analyzeCarve>[1]>['lint']) => migrationCodeActions(
    'file:///a.crv', source, analyzeCarve(source, { lint }).diagnostics, fixOptions(lint),
  ).find((action) => action.title.startsWith('Fix all'))
  assert.equal(fixAll({}), undefined)
  assert.equal(fixAll({ severities: { 'plus-attach': 'off' } }), undefined)
  assert.equal(fixAll({ severities: { 'plus-attach': 'warning' } })?.edit?.changes?.['file:///a.crv']?.[0]?.newText, '- text\n')
  // With the extension on, the engine declines a rewrite that would move a semantic attribute off its span.
  const semantic = '_hello_{samp}\n'
  const lint = { extensions: ['semantic-span'], severities: { 'djot-emphasis-underscore': 'warning' as const } }
  const action = migrationCodeActions('file:///a.crv', semantic, analyzeCarve(semantic, { lint }).diagnostics, fixOptions(lint))
    .find((candidate) => candidate.title.startsWith('Fix all'))
  assert.equal(action, undefined)
})

test('replaces a near-miss consumed key with the key the engine suggests', () => {
  const csv = '```csv\na,b\n1,2\n```\n'
  assert.equal(applyFirst(`{tabel}\n${csv}`, 'Change'), `{table}\n${csv}`)
  assert.equal(applyFirst(`{#t tables .wide}\n${csv}`, 'Change'), `{#t table .wide}\n${csv}`)
  assert.equal(applyFirst(`{tabel title="a tabel b"}\n${csv}`, 'Change'), `{table title="a tabel b"}\n${csv}`)
  assert.deepEqual(analyzeCarve(`{table}\n${csv}`).diagnostics.filter((d) => d.code === 'consumed-key-near-miss'), [])
})

test('a created definition is never swallowed by a block that stays open to the end', () => {
  for (const open of ['```js\nlet a = 1', '{.wide}\n```js\nlet a = 1\n', '- item\n\n  ```\n  code', '%%%\nhidden', '::: note\n```\ncode\n', '```\ncode\r\nmore']) {
    for (const [use, definition] of [['See [^note].', '[^note]: '], ['See [x][note].', '[note]: ']] as const) {
      for (const gap of ['\n\n', '\n\nText\n']) {
        const source = use + gap + open
        const actions = lintCodeActions('file:///a.crv', source, analyzeCarve(source).diagnostics)
        const edit = actions.find((action) => action.title.startsWith('Create'))?.edit?.changes?.['file:///a.crv']?.[0]
        assert.ok(edit, source)
        assert.ok(edit.newText.includes(definition), source)
        const lines = source.replace(/\r\n/g, '\n').split('\n')
        const { line, character } = edit.range.start
        lines[line] = lines[line]!.slice(0, character) + edit.newText.replace(definition, `${definition}/index`) + lines[line]!.slice(character)
        const codes = analyzeCarve(lines.join('\n')).diagnostics.map((item) => item.code)
        assert.ok(!codes.some((code) => String(code).startsWith('unresolved-')), lines.join('\n'))
      }
    }
  }
})

test('a defined label spelled like the placement check does not vouch for a place inside a fence', () => {
  for (const label of ['definition-probe', 'Definition-probexx']) {
    const source = `See [^note].\n\n[^${label}]: body\n\n\`\`\`\nabc`
    const actions = lintCodeActions('file:///a.crv', source, analyzeCarve(source).diagnostics)
    const edit = actions.find((action) => action.title.startsWith('Create'))?.edit?.changes?.['file:///a.crv']?.[0]
    assert.equal(edit?.range.start.line, 4, label)
  }
})
