import assert from 'node:assert/strict'
import test from 'node:test'
import { carveGrammarSource } from './carve-grammar.js'
import { DEF_SEPARATOR, REF_SEPARATOR, LIST_MARKER_ONLY, LIST_PREFIX, QUOTE_PREFIX, semanticTokens, tokenTypeOf } from './semantic.js'

/*
 * A marker separator is a literal space.
 *
 * The grammar keeps `whitespace = ' ' | '\t'` and `space = ' '` apart on
 * purpose, and every marker below takes `space`. Seven patterns across three
 * functions matched them with `\s`, so the editor colored a checkbox, a quote
 * marker and a reference label on lines every engine renders as ordinary
 * paragraph text (carve-lsp#38, part of the sweep in carve#878).
 *
 * The patterns are asserted DIRECTLY. Only the definition markers are
 * observable through `semanticTokens`, because it prefers the AST path and the
 * pinned engine is old enough to still make `><TAB>q` a blockquote
 * (carve-lsp#37) - a test through it would measure the dependency rather than
 * the rule. The definition tests below go end-to-end for exactly that reason:
 * they are the half that can.
 */

const defRef = new RegExp(String.raw`^(\[)([^\]\n]+)(` + REF_SEPARATOR + String.raw`)(\S*)`)
const kinds = (source: string) => semanticTokens(source).map((t) => t.type).join(',')

test('a tab after a definition colon does not satisfy the separator', () => {
  assert.equal(defRef.exec('[a]:\t/u'), null)
})

test('a definition still needs its space at all', () => {
  // `\s*` matched NONE as well, so this direction was wrong too: every engine
  // renders `[a]:/u` as a paragraph.
  assert.equal(defRef.exec('[a]:/u'), null)
})

// An empty link definition has no spelling in 0.2 (writer.md CARVE-P11-070): `[r]:` is a paragraph.
test('a bare `[r]:` is prose, not an empty link definition', () => {
  const match = defRef.exec('[r]:')
  assert.equal(match?.[4], '')
  assert.ok(!kinds('[r]:').includes('type'))
})

test('a trailing tab after a bare `[r]:` stays prose', () => {
  assert.equal(defRef.exec('[r]:\t')?.[4], '')
  assert.ok(!kinds('[r]:\t').includes('type'))
  assert.equal(new RegExp(DEF_SEPARATOR).exec(']:\t'), null)
})

test('reserved bare labels stay prose', () => {
  assert.ok(!kinds('[@k]:').includes('operator'))
  assert.ok(!kinds('[^fn]:').includes('operator'))
  assert.ok(!kinds('*[X]:').includes('operator'))
})

test('further whitespace after the required space is still a definition', () => {
  // Measured against the engine: `[a]: <TAB>/u` DOES define. The rule is that
  // the separator STARTS with a literal space, not that the whole run is
  // spaces - which is where these markers differ from the task marker below.
  assert.ok(defRef.exec('[a]: \t/u'))
  assert.ok(defRef.exec('[a]:  /u'))
  assert.ok(defRef.exec('[a]: /u'))
})

test('a tab after a blockquote marker is not a quote', () => {
  assert.equal(QUOTE_PREFIX.exec('>\tq'), null)
})

test('a bare marker is still a blockquote line', () => {
  // `blockquote_line = '>', (newline | (space, inline_content, newline))` - the
  // space is optional only at end of line, which a plainly-required space would
  // have broken.
  assert.ok(QUOTE_PREFIX.exec('>'))
  assert.ok(QUOTE_PREFIX.exec('> q'))
  assert.ok(QUOTE_PREFIX.exec('\t> q'))
})

test('a tab after a task checkbox is not a task marker', () => {
  assert.equal(LIST_PREFIX.exec('- [ ]\ta')?.[3], undefined)
})

test('a space then a tab is not a task marker either', () => {
  // Measured: the engine renders `- [ ] <TAB>a` as a plain bullet whose content
  // is the literal text `[ ] <TAB>a`. The separator run is spaces and content
  // has to follow it.
  assert.equal(LIST_PREFIX.exec('- [ ] \ta')?.[3], undefined)
})

test('the space spelling is still a task marker', () => {
  assert.ok(LIST_PREFIX.exec('- [ ] a')?.[3])
  assert.ok(LIST_PREFIX.exec('- [ ]  a')?.[3])
})

test('a plus is not a bullet', () => {
  // `bullet_marker = '-' | '*'`. `+` is the list CONTINUATION marker, so a
  // `+ ` line is paragraph text and must not be colored as a list marker.
  assert.equal(LIST_PREFIX.exec('+ a'), null)
  assert.equal(LIST_MARKER_ONLY.exec('+ a'), null)
  assert.ok(LIST_PREFIX.exec('- a'))
  assert.ok(LIST_PREFIX.exec('* a'))
})

test('a tab after a bullet is not a list marker', () => {
  assert.equal(LIST_PREFIX.exec('-\ta'), null)
})

test('the states beyond x and X are still task markers', () => {
  // `task_state = ' ' | 'x' | 'X' | '-' | '_' | '/' | '!' | '>' | '?'`. The original four extended
  // states were absent from the old class, so those checkboxes were never colored.
  for (const state of [' ', 'x', 'X', '-', '_', '/', '!', '>', '?']) {
    assert.ok(LIST_PREFIX.exec(`- [${state}] a`)?.[3], `state ${JSON.stringify(state)}`)
  }
})

test('a tab-separated definition is not colored as one', () => {
  // The half that IS observable end-to-end, through the AST-gap scan.
  assert.notEqual(kinds('[a]:\t/u\n'), kinds('[a]: /u\n'))
  assert.notEqual(kinds('[^a]:\tn\n'), kinds('[^a]: n\n'))
  assert.notEqual(kinds('*[HTML]:\tHyperText\n'), kinds('*[HTML]: HyperText\n'))
})

test('the space spellings all still tokenize', () => {
  // The control. Nearly every assertion above is a negative, so a build that
  // emitted no tokens at all would pass them.
  for (const source of ['[a]: /u\n', '[^a]: n\n', '*[HTML]: H\n', '> q\n', '- [ ] a\n', '- a\n']) {
    assert.ok(semanticTokens(source).length > 0, source)
  }
})

test('an unclosed top-level comment fence hides the rest of the document (carve#5012)', () => {
  const tokens = semanticTokens('%%%\n\n# Hidden heading\n\n`hidden code`\n')

  assert.deepEqual(
    tokens.filter((token) => token.type === 'comment').map((token) => token.line),
    [0, 2, 4],
  )
  assert.ok(!tokens.some((token) => token.type === 'type' || token.type === 'string'))
})

test('classifies table pipes and two-axis alignment runs', () => {
  // 0.2 C2-B-182: the marks stand only in the brace block of a cell prefix; `|=~^ Item` holds the text `~^ Item`.
  const tokens = semanticTokens('|={~^} Item |={>} Qty |\n| a |{<v} b |\n')
  assert.ok(tokens.some((token) => token.type === 'operator' && token.length === 1))
  assert.ok(tokens.some((token) => token.type === 'keyword' && token.length === 2))
  assert.ok(!semanticTokens('|=~^ Item |=> Qty |\n| a |<v b |\n').some((token) => token.type === 'keyword'))
})

/*
 * A semantic token overrides the editor's grammar. A single `string` over a
 * code body turned every fenced language into one flat color in VS Code, so
 * the body carries no token and only the fence lines do.
 */
const at = (source: string, line: number) =>
  semanticTokens(source).filter((t) => t.line === line).map((t) => `${t.character}+${t.length}:${t.type}`)

test('consumed block attributes color only their key words', () => {
  for (const format of ['csv', 'tsv']) {
    // 0.2 U-031: an attribute line above a blank line attaches to nothing, so it sits directly on the block.
    const source = `{table #data}\n\`\`\`${format}\na,b\n1,2\n\`\`\``
    assert.ok(at(source, 0).includes('1+5:keyword'), format)
    assert.ok(at(source, 0).some((token) => token.endsWith(':property')), format)
  }
  for (const body of ['- one\n- two', ':: Term\n: definition']) {
    assert.ok(at(`{loose}\n${body}`, 0).includes('1+5:keyword'), body)
  }
  const table = '{header-rows=1 footer-rows=0 header-cols=1 aligns=lc valigns=tt widths=12 #x}\n| a | b |\n| c | d |'
  for (const name of ['header-rows', 'footer-rows', 'header-cols', 'aligns', 'valigns', 'widths']) {
    assert.ok(semanticTokens(table).some((token) => token.line === 0 && token.character === table.indexOf(name) && token.length === name.length && token.type === 'keyword'), name)
  }
})

test('table attribute words in a cell are not keywords', () => {
  // 0.2 U-055: a GFM separator row is an ordinary row, so the sample has none.
  assert.ok(!semanticTokens('| header-rows=1 | b |\n| c | d |').some((token) => token.type === 'keyword'))
})

test('a consumed key reaches its block through a stacked attribute line', () => {
  assert.ok(at('{table}\n{#id}\n```csv\na,b\n```', 0).includes('1+5:keyword'))
  assert.ok(at('{loose}\n{.c}\n- one', 0).includes('1+5:keyword'))
})

test('structural words on other blocks remain properties', () => {
  assert.deepEqual(at('{table}\n\nparagraph', 0), ['0+7:property'])
  assert.deepEqual(at('{loose}\n\n> quote', 0), ['0+7:property'])
  assert.deepEqual(at('{header-rows=1}\n\nparagraph', 0), ['0+15:property'])
})

test('core semantic span names color only on span attributes', () => {
  for (const name of ['kbd', 'abbr', 'time']) {
    const source = `[Tab]{${name} #key}`
    assert.ok(semanticTokens(source).some((token) => token.character === 6 && token.length === name.length && token.type === 'keyword'), name)
    assert.deepEqual(at(`{${name}}\n\nparagraph`, 0), [`0+${name.length + 2}:property`])
  }
  assert.ok(!semanticTokens('[Tab]{samp}').some((token) => token.type === 'keyword'))
})

test('semantic-span extension colors only span attribute names', () => {
  const enabled = { extensions: ['semantic-span'] }
  for (const name of ['samp', 'var', 'cite', 'dfn']) {
    const source = `[ls -l]{${name}}`
    const character = source.indexOf(name)
    assert.ok(semanticTokens(source, enabled).some((token) =>
      token.character === character && token.length === name.length && token.type === 'keyword'), name)
    assert.ok(semanticTokens(source).some((token) =>
      token.character <= character && token.character + token.length >= character + name.length && token.type === 'property'), name)
    assert.ok(!semanticTokens(`{${name}}\n\nparagraph`, enabled).some((token) => token.type === 'keyword'), name)
  }
  for (const options of [{}, enabled]) {
    assert.ok(semanticTokens('[Tab]{kbd}', options).some((token) =>
      token.character === 6 && token.length === 3 && token.type === 'keyword'))
  }
})

test('a code body carries no semantic token', () => {
  const source = '```js\nconst a = 1\n[l](u) %% not a comment\n```\n'
  assert.deepEqual(at(source, 0), ['0+3:operator', '3+2:type'])
  assert.deepEqual(at(source, 1), [])
  assert.deepEqual(at(source, 2), [])
  assert.deepEqual(at(source, 3), ['0+3:operator'])
})

test('a code body inside a list item carries no semantic token', () => {
  const source = '- item\n\n  ```py\n  x = 1\n  ```\n'
  assert.deepEqual(at(source, 3), [])
  assert.ok(at(source, 2).includes('2+3:operator'))
  assert.ok(at(source, 4).includes('2+3:operator'))
})

test('a raw block body carries no semantic token', () => {
  const source = '```=html\n<b>x</b>\n```\n'
  assert.deepEqual(at(source, 1), [])
  assert.deepEqual(at(source, 0), ['0+3:operator', '3+5:type'])
})

test('the last line of an unclosed fence is still code', () => {
  const source = '```js\nconst a = 1\n[l](u) %% still code'
  assert.deepEqual(at(source, 2), [])
})

test('fence metadata is not scanned as inline markup', () => {
  const source = '```js "price $x$"\nconst a = 1\n```\n'
  assert.deepEqual(at(source, 0), ['0+3:operator', '3+2:type', '6+11:string'])
})


test('heading and caption verbatim runs protect percent markers without hiding trailing comments', () => {
  for (const prefix of ['# a ', '> # a ', '![alt](x.png)\n^ cap ', '> ![alt](x.png)\n> ^ cap ']) {
    for (const body of ['`x %% b` c', '``x %% b`` c', '!`x %% b` c', '$`x %% b` c', '`x %% b']) {
      const source = prefix + body + '\n\nplain tail'
      const tokens = semanticTokens(source)
      const line = prefix.split('\n').length - 1
      const at = (prefix + body).split('\n')[line]!.indexOf('%%')
      const over = tokens.filter((token) => token.line === line && token.character <= at && at < token.character + token.length)
      assert.equal(over.length, 1, source)
      // 0.2 C2-I-017: an unclosed backtick run is text, so the `%%` after it starts a comment.
      assert.equal(over[0]!.type, body === '`x %% b' ? 'comment' : 'string', source)
      assert.ok(!tokens.some((token) => token.line === line + 2), source)
    }
    for (const gap of [' ', '\t']) {
      const source = prefix + '`x`' + gap + '%% hidden'
      const tokens = semanticTokens(source)
      assert.ok(tokens.some((token) => token.type === 'comment'), source)
      for (let i = 1; i < tokens.length; i++) {
        const prev = tokens[i - 1]!, next = tokens[i]!
        assert.ok(prev.line !== next.line || prev.character + prev.length <= next.character, source)
      }
    }
  }
})


test('heading comments respect delimiter widths and escaped openers', () => {
  for (const prefix of ['# a ', '![alt](x.png)\n^ cap ']) {
    for (const body of ['`` x ` y `` %% hidden', '\\`x %% hidden']) {
      assert.ok(semanticTokens(prefix + body).some((token) => token.type === 'comment'), body)
    }
    // 0.2 C2-I-017: a run with no closing run of its own length is text, so these `%%` start comments too.
    for (const body of ['` x `` y %% hidden', '\\\\`x %% hidden']) {
      assert.ok(semanticTokens(prefix + body).some((token) => token.type === 'comment'), body)
    }
  }
})

test('frontmatter with a format token is colored like bare frontmatter', () => {
  const lines = (source: string) => semanticTokens(source).filter((token) => token.type === 'string').map((token) => token.line)
  assert.deepEqual(lines('---\na: 1\n---\n# H\n'), [0, 1, 2])
  assert.deepEqual(lines('--- toml\na = 1\n---\n# H\n'), [0, 1, 2])
  assert.deepEqual(lines('---yaml\na: 1\n---\n# H\n'), [0, 1, 2])
  // A format token is letters and digits only (PART 2 frontmatter_format).
  assert.deepEqual(lines('--- foo_bar\na: 1\n---\n# H\n'), [])
  // A thematic break with text after it is no opener.
  assert.deepEqual(lines('--- a b\n\nx\n'), [])
})

test('braced table alignment symbols are keywords (carve#5091 D3)', () => {
  const source = '|={>} Price |={~^} Mid |\n|{<v .x} 1 |{.y} 2 |\n'
  const keywords = semanticTokens(source).filter((token) => token.type === 'keyword')
    .map((token) => source.split('\n')[token.line]!.slice(token.character, token.character + token.length))
  assert.deepEqual(keywords, ['>', '~^', '<v'])
})

test('an escaped pipe before braces is text, not braced alignment', () => {
  const tokens = semanticTokens('| a | \\|{>} text |\n')
  assert.ok(!tokens.some((token) => token.type === 'keyword'))
})

const spans = (source: string) => semanticTokens(source).map((t) => [t.line, t.character, t.length, t.type])

test('a leaf extension line colors its marker, name, brackets and attributes (C2-B-238)', () => {
  assert.deepEqual(spans('::youtube[ID]{width=640}'), [[0, 0, 2, 'keyword'], [0, 2, 7, 'type'], [0, 9, 1, 'keyword'], [0, 12, 1, 'keyword'], [0, 13, 11, 'property']])
  assert.deepEqual(spans('::youtube[ID] trailing'), [])
  assert.deepEqual(spans('Para\n::youtube[ID]'), [])
})

test('a glued div name opens the div like the spaced form (C2-B-119)', () => {
  assert.deepEqual(spans(':::note\nx\n:::'), [[0, 0, 3, 'operator'], [0, 3, 4, 'type'], [2, 0, 3, 'operator']])
})

test('no inline extension directly after a colon (C2-I-129)', () => {
  assert.deepEqual(spans('std::vec[0]'), [])
})

// Each token as `text:type`, so a row reads like the source.
const colored = (source: string) => {
  const lines = source.split('\n')
  return semanticTokens(source).map((t) => `${lines[t.line]!.slice(t.character, t.character + t.length)}:${t.type}`)
}

test('every part of a construct carries a token', () => {
  const cases: [string, string[]][] = [
    ['x :kbd[Ctrl]', ['::keyword', 'kbd:type', '[:keyword', ']:keyword']],
    ['[a][r]', ['[a][r]:string']],
    ['![i][r]', ['![i][r]:string']],
    ['[a](/u "T")', ['[a](/u:string', '"T"):string']],
    ['[r]: /u {title="A B"}', ['[:operator', 'r:type', ']::operator', '/u:string', '{title="A B"}:property']],
    ['::: note "A *b* c"\nx\n:::', ['::::operator', 'note:type', '"A:string', '*b*:keyword', 'c":string', '::::operator']],
    ['[r]: /u "T" {.c}', ['[:operator', 'r:type', ']::operator', '/u "T":string', '{.c}:property']],
    ['::: note "Title" {.c}\nx\n:::', ['::::operator', 'note:type', '"Title":string', '{.c}:property', '::::operator']],
    ['::: note [Label]\nx\n:::', ['::::operator', 'note:type', '[Label]:string', '::::operator']],
    ['``` js "Title" [L]\nx\n```', ['```:operator', 'js:type', '"Title":string', '[L]:string', '```:operator']],
    ['[@smith2020, p. 3; @b]', ['[:keyword', '@smith2020:variable', ';:operator', '@b:variable', ']:keyword']],
    ['{{ a.crv #sec @opt }}', ['{{:keyword', 'a.crv:string', '#sec:type', '@opt:variable', '}}:keyword']],
    ['`x`{=html}', ['`x`{=:string', 'html:type', '}:string']],
    ['a -- b... (tm)', ['--:operator', '...:operator', '(tm):operator']],
  ]
  for (const [source, expected] of cases) assert.deepEqual(colored(source), expected, source)
})

test('every grammar scope maps to a token type or is listed as text', () => {
  // Scopes around a construct or its prose, whose markers have scopes of their own.
  const text = [
    'meta.', 'markup.heading', 'markup.quote', 'markup.caption', 'markup.citation', 'markup.callout', 'markup.fenced_code', 'markup.other.raw',
    'markup.bold.table', 'string.unquoted.extension', 'invalid.illegal',
    // The editor grammar colors code bodies.
    'markup.raw.code',
    // Always inside a scope that has a type.
    'entity.other.attribute-name', 'string.unquoted.carve', 'support.constant.attribute', 'entity.name.abbreviation', 'string.unquoted.abbreviation',
    // The document tree colors snippets.
    'variable.other.snippet',
  ]
  const names = new Set<string>()
  JSON.parse(carveGrammarSource, (key, value) => {
    if ((key === 'name' || key === 'contentName') && typeof value === 'string') for (const name of value.split(' ')) names.add(name)
    return value
  })
  const carve = [...names].filter((name) => name.endsWith('.carve'))
  assert.ok(carve.length > 100)
  assert.deepEqual(carve.filter((name) => !text.some((prefix) => name.startsWith(prefix)) && !tokenTypeOf([name], 'x')), [])
})

test('snippet tokens are the same in a file with CRLF line endings', () => {
  for (const source of [
    '{$y}: 1\n\n{{ $y }}\n',
    '# Tïtle 😀\n\n{$long-name}: a *b* c\n\ntext {{ $long-name }} and *bold {{ $long-name }} text*\n\n> {{ $long-name }}\n',
    '{.x}\n{$y}: 1\n\n- a\n- {{ $y }}\n',
  ]) {
    const expected = semanticTokens(source)
    assert.ok(expected.some((token) => token.type === 'variable'), source)
    assert.deepEqual(semanticTokens(source.replaceAll('\n', '\r\n')), expected, source)
  }
  assert.deepEqual(semanticTokens('{$y}: 1\r\n\r\n{{ $y }}\r\n').filter(({ line }) => line === 2)
    .map(({ character, length, type }) => `${character}+${length}:${type}`), ['0+2:operator', '3+2:variable', '6+2:operator'])
})
