import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkspaceIndex } from './workspace-index.js'
import { backlinks, workspaceGraph } from './workspace-graph.js'

const from = 'file:///ws/source.crv'
const to = 'file:///ws/a.crv'

function graphIndex(source: string): WorkspaceIndex {
  const index = new WorkspaceIndex()
  index.update(to, '= Intro\n\n[@doe]: Source\n', 1)
  index.update(from, source, 1)
  return index
}

function span(line: number, start: number, end: number) {
  return { start: { line, character: start }, end: { line, character: end } }
}

test('graph and backlinks retain the first source token per edge in existing order (#796)', () => {
  const index = graphIndex([
    '😀 </#Intro> [@doe].',
    '[go](a.crv#Intro) ![p](a.crv)',
    '{{ "a.crv" }}',
    '',
    '> {{ a.crv }}',
    '',
    '[again](a.crv#Intro) ![p](a.crv) </#Intro> [@doe].',
  ].join('\r\n'))
  const graph = workspaceGraph(index)
  assert.deepEqual(graph.edges.map(({ kind, range }) => [kind, range]), [
    ['reference', span(0, 6, 11)],
    ['citation', span(0, 15, 18)],
    ['asset', span(1, 18, 29)],
    ['document-link', span(1, 0, 17)],
    ['include', span(2, 0, 13)],
  ])
  assert.deepEqual(backlinks(index, to), graph.edges)
})

test('unresolved edges point into their source, including nested and quoted paths (#796)', () => {
  const index = graphIndex('> {{ "a b.crv" }}\n\n😀 [x](b.crv "title")\n')
  const graph = workspaceGraph(index)
  assert.deepEqual(graph.unresolved.map(({ key, range }) => [key, range]), [
    ['b.crv', span(2, 3, 21)],
    ['a b.crv', span(0, 2, 17)],
  ])
})

test('literal and comment examples do not contribute graph edges (#796)', () => {
  const sample = '[x](a.crv) ![p](a.crv) </#Intro> [@doe] {{ a.crv }}'
  for (const source of [
    '```\n' + sample + '\n```', '`' + sample + '`', '%%%\n' + sample + '\n%%%',
    'text %% ' + sample, 'text {% ' + sample + ' %}', '---\ntitle: ' + sample + '\n---',
  ]) {
    assert.deepEqual(workspaceGraph(graphIndex(source)).edges, [], source)
  }
})

test('a code include selects the directive without attributes or caption (#796)', () => {
  const index = graphIndex('{#listing}\n{{ a.js @code:js }}\n^ Example\n')
  assert.deepEqual(workspaceGraph(index).edges.map(edge => edge.range), [span(1, 0, 19)])
})

test('a linked image keeps separate destinations and source ranges (#796)', () => {
  const index = graphIndex('[![plot](plot.svg)](a.crv)')
  assert.deepEqual(workspaceGraph(index).edges.map(({ key, range }) => [key, range]), [
    ['plot.svg', span(0, 1, 18)],
    ['a.crv', span(0, 0, 26)],
  ])
})

test('a section selector stays inside the include range after attributes (#796)', () => {
  const directive = '{{ a.js#section @code:js }}'
  const index = graphIndex('> {#listing title="{{ a.js }}"}\n> ' + directive + '\n> ^ Example')
  assert.deepEqual(workspaceGraph(index).edges.map(edge => edge.range), [span(1, 2, 2 + directive.length)])
})

test('editing one buffer refreshes its edges without changing another source (#796)', () => {
  const index = graphIndex('[one](a.crv)')
  const first = workspaceGraph(index).edges[0]!
  index.update(to, '= Edited', 2)
  assert.deepEqual(workspaceGraph(index).edges, [first])
  index.update(from, '😀 [two](b.crv)', 2)
  assert.deepEqual(workspaceGraph(index).edges.map(({ key, range }) => [key, range]), [['b.crv', span(0, 3, 15)]])
})

test('a selected nested include points into the original child file (#796)', () => {
  const index = graphIndex('{{ other.crv @lines:2-3 }}')
  const other = 'file:///ws/other.crv'
  const directive = '{{ a.crv #Missing }}'
  index.update(other, '```\n{#attr}\n' + directive + '\n```', 1)
  assert.deepEqual(backlinks(index, to), [])
  const edges = backlinks(index, to, {
    includesFor: uri => ({
      sourcePath: new URL(uri).pathname, includeRoot: '/ws',
      resolver: name => {
        const id = '/ws/' + name
        const source = index.source('file://' + id)!
        return { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source) }
      },
    }),
  })
  assert.deepEqual(edges.map(edge => [edge.from, edge.range]), [[other, span(2, 0, directive.length)]])
})

test('the first implicit label precedes a later explicit reference (#796)', () => {
  const index = new WorkspaceIndex()
  index.update(from, '# Intro\n\n[Intro][] and </#Intro>', 1)
  assert.deepEqual(backlinks(index, from).map(edge => edge.range), [span(2, 0, 9)])
})

test('multiple include roots preserve first resolved and missing uses (#796)', () => {
  const index = new WorkspaceIndex()
  const top = 'file:///a/top.crv'
  const alias = 'file:///z/top.crv'
  const source = '{{ ch.crv }}\n\n{{ ch.crv }}\n\n[one](gone.crv)\n[two](gone.crv)'
  index.update(top, source, 'disk:1')
  index.update(alias, source, 'disk:2')
  index.update('file:///a/ch.crv', '# X', 1)
  const graph = workspaceGraph(index, {
    canonical: uri => uri === top || uri === alias ? 'file:///outside/top.crv' : uri,
    includesFor: uri => uri === top || uri === alias ? {
      sourcePath: new URL(uri).pathname, includeRoot: uri === top ? '/a' : '/z',
      resolver: () => uri === top ? { ok: true, id: '/a/ch.crv', watch: '/a/ch.crv', source: '# X', bytes: 3 }
        : { ok: false, id: '/z/ch.crv', denial: 'not-found' },
    } : undefined,
  })
  assert.deepEqual(graph.edges.map(edge => edge.range), [span(0, 0, 12), span(4, 0, 15)])
})

test('simple and nested labels share complete parenthesized destinations (#796)', () => {
  const uri = 'file:///ws/a(1).crv'
  for (const prefix of ['', '!']) {
    for (const path of ['a(1).crv', 'a\\(1\\).crv']) {
      const first = prefix + '[a](' + path + ')'
      const index = graphIndex(first + ' ' + prefix + '[a [b]](a(1).crv)')
      index.update(uri, '= Target', 1)
      assert.deepEqual(workspaceGraph(index).unresolved, [])
      assert.deepEqual(backlinks(index, uri).map(edge => [edge.key, edge.range]), [
        ['a(1).crv', span(0, 0, first.length)],
      ])
    }
  }
})

test('nested include ranges honor the indexed BOM and reject stale resolver lines (#796)', () => {
  const other = 'file:///ws/other.crv'
  const directive = '{{ a.crv }}'
  for (const prefix of ['\uFEFF', 'hello\n\n']) {
    const index = graphIndex('{{ other.crv }}')
    index.update(other, prefix + directive, 1)
    const edges = backlinks(index, to, {
      includesFor: uri => uri === from ? {
        sourcePath: '/ws/source.crv', includeRoot: '/ws',
        resolver: name => {
          const id = '/ws/' + name
          const source = name === 'other.crv' ? directive : '= Intro'
          return { ok: true, id, watch: id, source, bytes: source.length }
        },
      } : undefined,
    })
    const expected = prefix.length === 1 ? span(0, 1, 1 + directive.length) : span(2, 0, directive.length)
    assert.deepEqual(edges.map(edge => [edge.from, edge.range]), [[other, expected]])
  }
})

test('comments and escaped openers cannot precede the first real include (#796)', () => {
  for (const prefix of ['{#test}\n%% {{ a.crv }}\n', '\\{{ a.crv }}\n\n']) {
    assert.deepEqual(backlinks(graphIndex(prefix + '{{ a.crv }}'), to).map(edge => edge.range), [span(2, 0, 11)])
  }
})

test('a stale root cannot hide another root’s selected directive (#796)', () => {
  const other = 'file:///ws/other.crv'
  for (const roots of [['old', 'current'], ['current', 'old']]) {
    const index = new WorkspaceIndex()
    for (const root of roots) index.update('file:///ws/' + root + '.crv', '{{ other.crv @lines:2-4 }}', 1)
    index.update(other, '```\n{#test}\n%% {{ decoy.crv }}\n{{ a.crv }}\n```', 1)
    index.update(to, '= A', 1)
    assert.deepEqual(backlinks(index, to), [])
    const edges = backlinks(index, to, {
      includesFor: uri => ({
        sourcePath: new URL(uri).pathname, includeRoot: '/ws',
        resolver: name => {
          const id = '/ws/' + name
          const source = uri.endsWith('/old.crv') && name === 'other.crv'
            ? '```\nold\ntext\nhere\n```' : index.source('file://' + id)!
          return { ok: true, id, watch: id, source, bytes: source.length }
        },
      }),
    })
    assert.deepEqual(edges.map(edge => [edge.from, edge.range]), [[other, span(3, 0, 11)]])
  }
})

test('partial includes expose child links, images and captioned directives at their own columns (#796)', () => {
  const other = 'file:///ws/other.crv'
  const index = graphIndex('{{ other.crv @lines:2-3 }}')
  const options = {
    includesFor: (uri: string) => ({
      sourcePath: new URL(uri).pathname, includeRoot: '/ws',
      resolver: (name: string) => {
        const id = '/ws/' + name
        const source = index.source('file://' + id)!
        return { ok: true as const, id, watch: id, source, bytes: source.length }
      },
    }),
  }
  index.update(other, '```\n[go](a.crv)\n![plot](plot.svg)\n```', 1)
  assert.deepEqual(backlinks(index, to, options).map(edge => [edge.from, edge.range]), [[other, span(1, 0, 11)]])
  assert.deepEqual(workspaceGraph(index, options).unresolved.map(edge => [edge.key, edge.range]),
    [['plot.svg', span(2, 0, 17)]])
  index.update(other, '```\n[^a]: {{ a.crv @code }}\n  ^ caption\n```', 2)
  assert.deepEqual(backlinks(index, to, options).map(edge => edge.range), [span(1, 6, 23)])
})

test('nested links and images resolve relative to the open alias only (#796)', () => {
  const index = new WorkspaceIndex()
  const alias = 'file:///alias/ch.crv'
  const child = 'file:///ws/ch.crv'
  const target = 'file:///alias/a.crv'
  const source = '[link](a.crv) ![img](a.crv)'
  index.update(from, '{{ ch.crv }}', 1)
  index.update(alias, source, 1)
  index.update(target, '= A', 1)
  const options = {
    openUris: [alias, from],
    canonical: (uri: string) => uri === alias ? child : uri,
    includesFor: () => ({
      sourcePath: '/ws/source.crv', includeRoot: '/ws',
      resolver: () => ({ ok: true as const, id: '/ws/ch.crv', watch: '/ws/ch.crv', source, bytes: source.length }),
    }),
  }
  assert.deepEqual(workspaceGraph(index, options).unresolved, [])
  index.update(to, '= Different', 1)
  assert.deepEqual(backlinks(index, to, options), [])
  assert.deepEqual(backlinks(index, target, options).map(edge => edge.from), [alias, alias])
})

test('Unicode separators stay inside comments and quoted include paths (#796)', () => {
  for (const separator of ['\u2028', '\u2029']) {
    const directive = '{{ "a' + separator + 'b.crv" @code }}'
    const source = '{#fig}\n%% note ' + separator + '{{ a.crv }}\n' + directive + '\n^ Caption'
    assert.deepEqual(workspaceGraph(graphIndex(source)).edges.map(edge => edge.range), [span(2, 0, directive.length)])
  }
})

test('legacy examples inside literals and editorial comments yield to a real citation (#796)', () => {
  for (const prefix of ['!`[@doe]` then ', '{# [@doe] #} then ']) {
    const source = prefix + ':cite[doe]'
    const start = source.lastIndexOf('doe')
    assert.deepEqual(backlinks(graphIndex(source), to).map(edge => edge.range), [span(0, start, start + 3)])
  }
})

test('a BOM on the selected first line counts once in the original child (#796)', () => {
  const other = 'file:///ws/other.crv'
  for (const prefix of ['', '😀 ']) {
    for (const selection of ['', ' @lines:2-2']) {
      const index = graphIndex('{{ other.crv' + selection + ' }}')
      const source = '😀\r\n\uFEFF' + prefix + '[x](a.crv)'
      index.update(other, source, 1)
      const edges = backlinks(index, to, {
        includesFor: () => ({
          sourcePath: '/ws/source.crv', includeRoot: '/ws',
          resolver: () => ({ ok: true, id: '/ws/other.crv', watch: '/ws/other.crv', source, bytes: Buffer.byteLength(source) }),
        }),
      })
      assert.deepEqual(edges.map(edge => edge.range), [span(1, 1 + prefix.length, 11 + prefix.length)])
    }
  }
})

test('a BOM after the first selected line stays counted across original line endings (#796)', () => {
  const other = 'file:///ws/other.crv'
  for (const bom of ['', '\uFEFF']) for (const eol of ['\n', '\r\n', '\r']) {
    for (const start of [2, 3]) {
      const index = graphIndex('{{ other.crv @lines:' + start + '-3 }}')
      const source = bom + ['```', 'text', '\uFEFF[a](a.crv)', '```'].join(eol)
      index.update(other, source, 1)
      const edges = backlinks(index, to, {
        includesFor: () => ({
          sourcePath: '/ws/source.crv', includeRoot: '/ws',
          resolver: () => ({ ok: true, id: '/ws/other.crv', watch: '/ws/other.crv', source, bytes: Buffer.byteLength(source) }),
        }),
      })
      assert.deepEqual(edges.map(edge => edge.range), [span(2, 1, 11)], JSON.stringify({ bom, eol, start }))
    }
  }
})

test('links and images keep source order across table continuation cells (#796)', () => {
  for (const prefix of ['', '!']) {
    const index = graphIndex('| note | ' + prefix + '[first](a.crv#A) |\n+ ' + prefix + '[second](a.crv#B) | more |')
    for (const edges of [workspaceGraph(index).edges, backlinks(index, to)]) {
      assert.deepEqual(edges.map(edge => [edge.key, edge.range.start.line]), [['a.crv#A', 0], ['a.crv#B', 1]])
    }
  }
})

test('partial and standalone dependencies share source order for each kind (#796)', () => {
  const other = 'file:///ws/other.crv'
  for (const prefix of ['', '!']) {
    const index = graphIndex('{{ other.crv @lines:2-2 }}')
    const source = '```\n' + prefix + '[first](a.crv#A)\n```\n' + prefix + '[second](a.crv#B)'
    index.update(other, source, 1)
    const options = {
      includesFor: () => ({
        sourcePath: '/ws/source.crv', includeRoot: '/ws',
        resolver: () => ({ ok: true as const, id: '/ws/other.crv', watch: '/ws/other.crv', source, bytes: source.length }),
      }),
    }
    assert.deepEqual(backlinks(index, to, options).map(edge => edge.key), ['a.crv#A', 'a.crv#B'])
  }
})

test('a malformed multiline include cannot claim a later directive range (#796)', () => {
  const index = graphIndex('Example {{\na.crv\n}}\n\n{{ a.crv }}')
  assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(4, 0, 11)])
})

test('only directive lines claim ranges and compact selectors work in continuations (#796)', () => {
  for (const line of ['Write {{ a.crv }} here.', '{{ a.crv }} here.', 'Write {{ a.crv }}']) {
    assert.deepEqual(backlinks(graphIndex(line + '\n\n{{ a.crv }}'), to).map(edge => edge.range), [span(2, 0, 11)])
  }
  for (const line of ['{{ a.crv#Intro }}', '{{ a.crv #Intro }}']) {
    const index = graphIndex('Text\n' + line + '\n\n{{ a.crv }}')
    assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(1, 0, line.length)])
  }
})

test('caption prose and invalid quote prefixes cannot create include edges (#796)', () => {
  for (const example of ['![p](x.svg)\n^ {{ a.crv#Intro }}', '>{{ a.crv#Intro }}', 'Text\n>> {{ a.crv }}']) {
    assert.deepEqual(backlinks(graphIndex(example), to), [])
    const index = graphIndex(example + '\n\n{{ a.crv }}')
    assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(example.split('\n').length + 1, 0, 11)])
  }
  assert.deepEqual(backlinks(graphIndex('> > Text\n> > {{ a.crv }}'), to).map(edge => edge.range), [span(1, 4, 15)])
})

test('continuation directives keep container prefixes and trailing whitespace outside their ranges (#796)', () => {
  for (const prefix of ['', '- ', '1. ', '> ', '> - ']) {
    const index = graphIndex('Text\n' + prefix + '{{ a.crv }}  \t\n\n{{ a.crv }}')
    assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(1, prefix.length, prefix.length + 11)], prefix)
  }
})

test('invalid options cannot claim a continuation dependency (#796)', () => {
  const example = 'Text\n{{ a.crv @lines:10-1 }}'
  assert.deepEqual(backlinks(graphIndex(example), to), [])
  assert.deepEqual(backlinks(graphIndex(example + '\n\n{{ a.crv }}'), to).map(edge => edge.range), [span(3, 0, 11)])
})

test('selected paragraph continuations precede later standalone includes (#796)', () => {
  const other = 'file:///ws/other.crv'
  const index = graphIndex('{{ other.crv @lines:2-3 }}')
  const source = '```\nText\n{{ a.crv }}\n```\n\n{{ a.crv }}'
  index.update(other, source, 1)
  assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(5, 0, 11)])
  const edges = backlinks(index, to, {
    includesFor: uri => uri === from ? {
      sourcePath: '/ws/source.crv', includeRoot: '/ws',
      resolver: () => ({ ok: true, id: '/ws/other.crv', watch: '/ws/other.crv', source, bytes: source.length }),
    } : undefined,
  })
  assert.deepEqual(edges.map(edge => edge.range), [span(2, 0, 11)])
})

test('many include examples on one continuation line leave the next directive intact (#796)', () => {
  const index = graphIndex('Text\n' + '{{ a.crv }} *text* '.repeat(800) + '\n{{ a.crv }}')
  assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(2, 0, 11)])
})

test('a selected continuation in an open alias reaches only its editor-relative target (#796)', () => {
  const index = graphIndex('{{ ch.crv }}')
  const alias = 'file:///alias/ch.crv'
  const target = 'file:///alias/a.crv'
  const source = 'Text\n{{ a.crv }}'
  index.update(alias, source, 1)
  index.update(target, '= Alias', 1)
  const options = {
    openUris: [alias, from],
    canonical: (uri: string) => uri === alias ? 'file:///ws/ch.crv' : uri,
    includesFor: (uri: string) => uri === from ? {
      sourcePath: '/ws/source.crv', includeRoot: '/ws',
      resolver: () => ({ ok: true as const, id: '/ws/ch.crv', watch: '/ws/ch.crv', source, bytes: source.length }),
    } : undefined,
  }
  assert.deepEqual(backlinks(index, to, options), [])
  assert.deepEqual(backlinks(index, target, options).map(edge => [edge.from, edge.range]), [[alias, span(1, 0, 11)]])
})

test('link definition destinations and titles cannot claim a citation range (#796)', () => {
  for (const definition of ['[manual]: a.crv "[@doe]"', '[manual]: a.crv\n  "[@doe]"', '[manual]: files/[@doe]']) {
    const index = graphIndex(definition + '\n\nSee :cite[doe].')
    const line = definition.split('\n').length + 1
    assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(line, 10, 13)])
  }
})

test('a BOM in paragraph content cannot start a continuation directive (#796)', () => {
  const index = graphIndex('Text\n\uFEFF{{ a.crv }}\n\n{{ a.crv }}')
  assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(3, 0, 11)])
})

test('a separator inside a prefix comment leaves the citation declaration visible (#796)', () => {
  const index = new WorkspaceIndex()
  index.update(from, '{#ref}\n%% Format [id]: title\n[@doe]: Source\n\nSee :cite[doe].', 1)
  assert.deepEqual(backlinks(index, from).map(edge => edge.range), [span(4, 10, 13)])
})

test('continuations use the configured include base even when exposed by a parent (#796)', () => {
  const index = graphIndex('{{ ch.crv }}')
  const alias = 'file:///alias/ch.crv'
  const source = 'Text\n{{ a.crv }}\n\n{{ another.crv }}'
  index.update(alias, source, 1)
  index.update('file:///alias/a.crv', '= Alias', 1)
  const options = {
    openUris: [alias, from],
    canonical: (uri: string) => uri === alias ? 'file:///ws/ch.crv' : uri,
    includesFor: (uri: string) => ({
      sourcePath: uri === from ? '/ws/source.crv' : '/ws/ch.crv', includeRoot: '/ws',
      resolver: (name: string) => name === 'ch.crv'
        ? { ok: true as const, id: '/ws/ch.crv', watch: '/ws/ch.crv', source, bytes: source.length }
        : { ok: false as const, id: name, denial: 'not-found' as const },
    }),
  }
  assert.deepEqual(backlinks(index, 'file:///alias/a.crv', options), [])
  assert.deepEqual(backlinks(index, to, options).map(edge => edge.range), [span(1, 0, 11)])
})

test('a fragment range excludes repetitions outside the destination (#796)', () => {
  for (const link of ['[go](#Intro)#Intro', '[go](#Intro "#Intro")', '[go](#Intro){title="#Intro"}']) {
    const index = graphIndex('# Intro\n\n' + link)
    assert.deepEqual(backlinks(index, from).map(edge => edge.range), [span(2, 6, 11)], link)
  }
})

test('a selected-only continuation gets its configured base without a standalone merge (#796)', () => {
  const index = graphIndex('{{ ch.crv @lines:2-3 }}')
  const alias = 'file:///alias/ch.crv'
  const source = '```\nText\n{{ a.crv }}\n```'
  index.update(alias, source, 1)
  index.update('file:///alias/a.crv', '= Alias', 1)
  const options = {
    openUris: [alias, from],
    canonical: (uri: string) => uri === alias ? 'file:///ws/ch.crv' : uri,
    includesFor: (uri: string) => ({
      sourcePath: uri === from ? '/ws/source.crv' : '/ws/ch.crv', includeRoot: '/ws',
      resolver: () => ({ ok: true as const, id: '/ws/ch.crv', watch: '/ws/ch.crv', source, bytes: source.length }),
    }),
  }
  assert.deepEqual(backlinks(index, 'file:///alias/a.crv', options), [])
  assert.deepEqual(backlinks(index, to, options).map(edge => edge.range), [span(2, 0, 11)])
})

test('standalone continuations resolve from the configured source path (#796)', () => {
  const index = graphIndex('Text\n{{ a.crv }}')
  const target = 'file:///other/a.crv'
  index.update(target, '= Other', 1)
  const options = {
    includesFor: () => ({
      sourcePath: '/other/source.crv', includeRoot: '/other',
      resolver: () => ({ ok: false as const, id: 'a.crv', denial: 'not-found' as const }),
    }),
  }
  assert.deepEqual(backlinks(index, target, options).map(edge => edge.range), [span(1, 0, 11)])
})

test('decoded fragments never select half an escape (#796)', () => {
  const source = '[link](#foo\\\\)'
  assert.deepEqual(workspaceGraph(graphIndex(source)).edges.map(edge => edge.range), [span(0, 0, source.length)])
})

test('Unicode separators in comments leave citation declarations visible (#796)', () => {
  for (const separator of ['\u2028', '\u2029']) {
    const index = new WorkspaceIndex()
    index.update(from, `{#ref}\n%% Format [id]: title${separator}\n[@doe]: Source\n\nSee :cite[doe].`, 1)
    assert.deepEqual(backlinks(index, from).map(edge => edge.range), [span(4, 10, 13)])
  }
})

test('invalid include options yield to the first valid use (#796)', () => {
  const index = graphIndex('{{ a.crv @lines:10-1 }}\n\n{{ a.crv }}')
  assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(2, 0, 11)])
})

test('definition attributes cannot claim a citation range (#796)', () => {
  const index = graphIndex('{title="[@doe]"}\n[manual]: a.crv\n\nSee :cite[doe].')
  assert.deepEqual(backlinks(index, to).map(edge => edge.range), [span(3, 10, 13)])
})
