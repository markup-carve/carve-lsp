import assert from 'node:assert/strict'
import test from 'node:test'
import { render } from './engine.js'
import { hoverAt } from './hover.js'
import { completionAt } from './completion.js'
import { v2IncludeConfig } from './includes.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

/*
 * A caption's snippet copy renders only when the document uses a snippet outside any caption (carve-js 6674, #741).
 * Every hover label below is checked against carve-js render first.
 */

function includesOf(files: Record<string, string>) {
  const resolver: IncludeResolver = (includePath): IncludeResolved => {
    const id = `/book/${includePath}`
    const source = files[id]
    return source === undefined
      ? { ok: false, id, denial: 'not-found' }
      : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  return { resolver, sourcePath: '/book/main.crv', includeRoot: '/book' }
}

type Includes = ReturnType<typeof includesOf>

function linkText(source: string, id: string, includes?: Includes): string | undefined {
  const html = includes ? render(source, { includes: v2IncludeConfig(includes)! }) : render(source, {})
  return html.match(new RegExp(`href="#${id}">([^<]*)</a>`))?.[1]
}

function hoverLabel(source: string, id: string, includes?: Includes): string | undefined {
  const lines = source.split('\n')
  const line = lines.findIndex((text) => text.includes(`</#${id}>`))
  const hover = hoverAt(source, { line, character: lines[line]!.indexOf(`</#${id}>`) + 3 }, includes)
  const text = typeof hover?.contents === 'object' && 'value' in hover.contents ? hover.contents.value : ''
  return text.match(/Resolves to \*\*(.*?)\*\*/)?.[1]
}

function agrees(source: string, id: string, expected: string, includes?: Includes): void {
  assert.equal(linkText(source, id, includes), expected)
  assert.equal(hoverLabel(source, id, includes), expected)
}

test('a quote caption drops its snippet copy when no snippet is used outside a caption', () => {
  agrees('{$s}: Foo\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n', 'x', '1')
})

test('a table caption drops its snippet copy', () => {
  agrees('{$s}: Foo\n\n{#t}\n| a |\n^ {{ $s }} #: Test\n\nSee </#t>.\n', 't', '1')
})

test('a figure caption drops its snippet copy', () => {
  agrees('{$s}: Foo\n\n{#f}\n![a](a.png)\n^ {{ $s }} #: Test\n\nSee </#f>.\n', 'f', '1')
})

test('a listing caption drops its snippet copy', () => {
  agrees('{$s}: Foo\n\n{#l}\n```\nx\n```\n^ {{ $s }} #: Test\n\nSee </#l>.\n', 'l', '1')
})

test('a dropped snippet copy does not join the next caption sequence', () => {
  agrees('{$s}: Table\n\n| a |\n^ {{ $s }} #: First\n\n{#t}\n| b |\n^ Table #: Second\n\nSee </#t>.\n', 't', 'Table 1')
})

test('an included caption drops its snippet copy and does not shift the root numbering', () => {
  const includes = includesOf({ '/book/child.crv': '{$s}: Table\n\n| a |\n^ {{ $s }} #: First\n' })
  agrees('{{ child.crv }}\n\n{#t}\n| b |\n^ Table #: Second\n\nSee </#t>.\n', 't', 'Table 1', includes)
})

test('a snippet used outside any caption keeps the caption copy', () => {
  agrees('{$s}: Foo\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>. {{ $s }}\n', 'x', 'Foo 1')
})

test('a snippet used in an included file outside any caption keeps the root caption copy', () => {
  const includes = includesOf({ '/book/child.crv': 'Text {{ $s }}.\n' })
  agrees('{$s}: Foo\n\n{{ child.crv }}\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n', 'x', 'Foo 1', includes)
})

const quoteChild = '{$s}: Foo\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'

test('a line selection that pulls a snippet definition from outside its range keeps the caption copy', () => {
  agrees('{{ child.crv @lines:3-5 }}\n\nSee </#x>.\n', 'x', 'Foo 1', includesOf({ '/book/child.crv': quoteChild }))
})

test('a region selection that pulls a snippet definition from outside its range keeps the caption copy', () => {
  const child = '{$s}: Foo\n\n%% #region q\n{#x}\n> q\n^ {{ $s }} #: Test\n%% #endregion q\n'
  agrees('{{ child.crv @region:q }}\n\nSee </#x>.\n', 'x', 'Foo 1', includesOf({ '/book/child.crv': child }))
})

test('a line selection holding its own snippet definition drops the caption copy', () => {
  agrees('{{ child.crv @lines:1-5 }}\n\nSee </#x>.\n', 'x', '1', includesOf({ '/book/child.crv': `${quoteChild}\nTail.\n` }))
})

test('a section counts a snippet use its file holds outside the section', () => {
  const child = '# A\n\nUse {{ $s }}.\n\n# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'
  agrees('{$s}: Foo\n\n{{ child.crv #B }}\n\nSee </#x>.\n', 'x', 'Foo 1', includesOf({ '/book/child.crv': child }))
})

test('a section whose file uses snippets only in captions drops the caption copy', () => {
  const child = '# A\n\n| a |\n^ {{ $s }} #: A\n\n# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'
  agrees('{$s}: Foo\n\n{{ child.crv #B }}\n\nSee </#x>.\n', 'x', '1', includesOf({ '/book/child.crv': child }))
})

test('a section use the including file turns into a link label does not count', () => {
  const child = '# A\n\n![{{ $s }}]\n\n# B\n\nb\n'
  const root = '{$s}: Foo\n\n[{{ $s }}]: img.png\n\n{{ child.crv #B }}\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n'
  agrees(root, 'x', '1', includesOf({ '/book/child.crv': child }))
})

test('crossref completion drops a caption snippet copy the render drops', () => {
  const source = '{$s}: Foo\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#'
  assert.equal(linkText(`${source}x>.\n`, 'x'), '1')
  const lines = source.split('\n')
  const items = completionAt(source, { line: lines.length - 1, character: lines.at(-1)!.length })
  assert.equal(items.find((item) => item.label === 'x')?.detail, '1 (quote)')
})

test('a line selection that pulls only a footnote holding a use keeps the caption copy dropped', () => {
  const child = '[^a]: {{ $s }}\n\n{#c}\n> q\n^ {{ $s }} #: Test\n'
  const root = '{$s}: Quote\n\n{{ child.crv @lines:3-5 }}\n\n{#x}\n> r\n^ Quote #: Next\n\nSee </#x> and </#c>.\n'
  const includes = includesOf({ '/book/child.crv': child })
  agrees(root, 'x', 'Quote 1', includes)
  agrees(root, 'c', '1', includes)
})

test('a section child ending in an unclosed fence keeps the inherited link label', () => {
  const child = '# A\n\n![{{ $s }}]\n\n# B\n\nb\n\n```\nopen\n'
  const root = '{$s}: Foo\n\n[{{ $s }}]: img.png\n\n{{ child.crv #B }}\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n'
  agrees(root, 'x', '1', includesOf({ '/book/child.crv': child }))
})

test('a section counts its file\'s uses while the root ends in an unclosed fence', () => {
  const child = '# A\n\nUse {{ $s }}.\n\n# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'
  const root = '{$s}: Foo\n\n{{ child.crv #B }}\n\nSee </#x>.\n\n```\nopen\n'
  agrees(root, 'x', 'Foo 1', includesOf({ '/book/child.crv': child }))
})

test('a section counts its file\'s uses below the root frontmatter', () => {
  const child = '# A\n\nUse {{ $s }}.\n\n# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'
  const root = '---\ntitle: T\n---\n\n{$s}: Foo\n\n{{ child.crv #B }}\n\nSee </#x>.\n'
  agrees(root, 'x', 'Foo 1', includesOf({ '/book/child.crv': child }))
})

test('a file the include budget refused does not open the gate', () => {
  const files = {
    '/book/a.crv': '# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n',
    '/book/big.crv': `${'x'.repeat(80)}\n`,
    '/book/c.crv': 'Use {{ $s }}.\n',
  }
  const includes = { ...includesOf(files), maxBytes: 60 }
  const root = '{$s}: Foo\n\n{{ a.crv #B }}\n\n{{ big.crv }}\n\n{{ c.crv }}\n\nSee </#x>.\n'
  assert.equal(hoverLabel(root, 'x', includes), '1')
})

test('a file included twice replays each read in its own place', () => {
  const files = { '/book/child.crv': 'Text {{ $s }}.\n\n# B\n\nb\n' }
  const root = '{$s}: Foo\n\n{{ child.crv @lines:1-1 }}\n\n{{ child.crv #B }}\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n'
  agrees(root, 'x', 'Foo 1', includesOf(files))
})

test('authored text that looks like probe output does not open the gate', () => {
  const child = '# A\n\n| a |\n^ {{ $s }} #: A\n\n# B\n\nlspprobemarklspprobevalue\n'
  const root = '{$s}: Foo\n\n{{ child.crv #B }}\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n'
  agrees(root, 'x', '1', includesOf({ '/book/child.crv': child }))
})

test('a resolver that throws keeps later reads of the same file in their place', () => {
  const base = includesOf({ '/book/child.crv': 'a\n\nb\n\nUse {{ $s }}.\n' })
  let calls = 0
  const includes = { ...base, resolver: ((path, context) => {
    calls += 1
    if (calls % 2 === 1) throw new Error('flaky')
    return base.resolver(path, context)
  }) as IncludeResolver }
  const root = '{$s}: Foo\n\n{{ child.crv @lines:1-1 }}\n\n{{ child.crv @lines:5-5 }}\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n'
  calls = 0
  const rendered = linkText(root, 'x', includes)
  calls = 0
  assert.equal(hoverLabel(root, 'x', includes), rendered)
  assert.equal(rendered, 'Foo 1')
})

test('a resolver that reuses its result object replays what each read returned', () => {
  const base = includesOf({
    '/book/child.crv': '# A\n\nUse {{ $s }}.\n\n# B\n\nb\n',
    '/book/plain.crv': 'Plain.\n',
  })
  const shared = {} as Record<string, unknown>
  const includes = { ...base, resolver: ((path, context) => {
    for (const key of Object.keys(shared)) delete shared[key]
    return Object.assign(shared, base.resolver(path, context))
  }) as IncludeResolver }
  const root = '{$s}: Foo\n\n{{ child.crv #B }}\n\n{{ plain.crv }}\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n'
  agrees(root, 'x', 'Foo 1', includes)
})

test('the probe leaves the line after the frontmatter as written', () => {
  const child = '# A\n\nUse {{ $s }}.\n\n# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'
  const root = '---\ntitle: T\n---\n--- Introduction\n\n{$s}: Foo\n\n{{ child.crv #B }}\n\nSee </#x>.\n'
  agrees(root, 'x', 'Foo 1', includesOf({ '/book/child.crv': child }))
})

test('a root with frontmatter and an unclosed fence at its end still gets an answer', () => {
  const child = '# A\n\nUse {{ $s }}.\n\n# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'
  const root = '---\ntitle: T\n---\n\n{$s}: Foo\n\n{{ child.crv #B }}\n\nSee </#x>.\n\n```\nopen\n'
  agrees(root, 'x', 'Foo 1', includesOf({ '/book/child.crv': child }))
})

test('the fallback probe leaves the line after the frontmatter as written', () => {
  const child = '# A\n\nUse {{ $s }}.\n\n# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'
  const root = '---\ntitle: T\n---\n--- Introduction\n\n{$s}: Foo\n\n{{ child.crv #B }}\n\nSee </#x>.\n\n```\nopen\n'
  agrees(root, 'x', 'Foo 1', includesOf({ '/book/child.crv': child }))
})

test('a compact root with frontmatter and an unclosed fence still gets an answer', () => {
  const child = '# A\n\nUse {{ $s }}.\n\n# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'
  const root = '---\ntitle: T\n---\n{$s}: Foo\n{{ child.crv #B }}\nSee </#x>.\n```\nopen\n'
  agrees(root, 'x', 'Foo 1', includesOf({ '/book/child.crv': child }))
})

function completionDetail(source: string, id: string, includes?: Includes): string | undefined {
  const at = source.indexOf(`</#${id}>`) + 3
  const lines = source.slice(0, at).split('\n')
  const items = completionAt(source, { line: lines.length - 1, character: lines.at(-1)!.length }, { includes })
  return items.find((item) => item.label === id)?.detail
}

function completionAgrees(source: string, id: string, label: string, detail: string, includes: Includes): void {
  agrees(source, id, label, includes)
  assert.equal(completionDetail(source, id, includes), detail)
}

test('crossref completion labels a caption through the included files (#745)', () => {
  const root = '{$s}: Foo\n\n{{ child.crv }}\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n'
  completionAgrees(root, 'x', 'Foo 1', 'Foo 1 (quote)', includesOf({ '/book/child.crv': 'Text {{ $s }}.\n' }))
})

test('crossref completion labels the included host that shadows a root id (#745)', () => {
  const root = '{{ child.crv }}\n\n{#x}\n> r\n^ Quote #: Root\n\nSee </#x>.\n'
  const includes = includesOf({ '/book/child.crv': '{#x}\n| a |\n^ Table #: Child\n' })
  completionAgrees(root, 'x', 'Table 1', 'Table 1 (table)', includes)
})

test('crossref completion offers a root host the merge numbers (#745)', () => {
  const root = '{{ child.crv }}\n\n{#x}\n> q\n^ {{ $s }} #: Test\n\nSee </#x>.\n'
  const includes = includesOf({ '/book/child.crv': '{$s}: Foo\n\nText {{ $s }}.\n' })
  completionAgrees(root, 'x', 'Foo 1', 'Foo 1 (quote)', includes)
})

test('crossref completion offers a root id an included heading wins (#745)', () => {
  const root = '{{ child.crv }}\n\n{#x}\n> q\n^ Quote #: Test\n\nSee </#x>.\n'
  const includes = includesOf({ '/book/child.crv': '{#x}\n# Intro\n' })
  assert.equal(linkText(root, 'x', includes), 'Intro')
  assert.equal(completionDetail(root, 'x', includes), 'Heading id')
})

test('a compact root with frontmatter followed by a dash line gets the render answer (#749)', () => {
  const child = '# A\n\nUse {{ $s }}.\n\n# B\n\n{#x}\n> q\n^ {{ $s }} #: Test\n'
  const root = '---\ntitle: T\n---\n--- Introduction\n***\n{$s}: Foo\n{{ child.crv #B }}\nSee </#x>.\n```\nopen\n'
  agrees(root, 'x', 'Foo 1', includesOf({ '/book/child.crv': child }))
})

test('crossref completion offers a root id an included numbered host wins over an unnumbered root host (#745)', () => {
  const root = '{{ child.crv }}\n\n{#x}\n> q\n^ plain caption\n\nSee </#x>.\n'
  const includes = includesOf({ '/book/child.crv': '{#x}\n| a |\n^ Table #: Child\n' })
  completionAgrees(root, 'x', 'Table 1', 'Table 1 (table)', includes)
})

test('a heading the merged render drops does not take a root caption id in completion (#745)', () => {
  const root = '{{ child.crv }}\n\n[^n]: {#x}\n    # H\n\n{#x}\n![a](a.png)\n^ Figure #: F\n\nSee </#x>.\n'
  completionAgrees(root, 'x', 'Figure 1', 'Figure 1 (figure)', includesOf({ '/book/child.crv': 'Plain.\n' }))
})

test('a root caption id the merge leaves unresolved is not offered from the workspace (#745)', () => {
  const root = '{{ child.crv }}\n\n{#x}\n> q\n^ plain caption\n\nSee </#x>.\n'
  const includes = includesOf({ '/book/child.crv': 'Plain.\n' })
  assert.equal(linkText(root, 'x', includes), undefined)
  const at = root.indexOf('</#x>') + 3
  const lines = root.slice(0, at).split('\n')
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }
  const workspaceTokens = [{ kind: 'caption' as const, key: 'x', uri: 'file:///book/other.crv', range, declaration: true }]
  const items = completionAt(root, { line: lines.length - 1, character: lines.at(-1)!.length }, { includes, workspaceTokens })
  assert.equal(items.find((item) => item.label === 'x'), undefined)
})
