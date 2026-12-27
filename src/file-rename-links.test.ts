import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { WorkspaceIndex } from './workspace-index.js'
import { fileRenameEdits } from './file-rename-links.js'

const uri = (name: string) => pathToFileURL('/project/' + name).toString()

function updated(source: string, from: string, oldName: string, newName: string): string {
  const index = new WorkspaceIndex()
  index.update(uri(from), source, 1)
  const edits = fileRenameEdits(index, [{ oldUri: uri(oldName), newUri: uri(newName) }])?.changes?.[uri(from)] ?? []
  const lines = source.split('\n')
  for (const edit of edits) {
    const line = lines[edit.range.start.line]!
    lines[edit.range.start.line] = line.slice(0, edit.range.start.character) + edit.newText + line.slice(edit.range.end.character)
  }
  return lines.join('\n')
}

test('renamed target updates links, images and includes without changing surrounding syntax', () => {
  const source = '[read](assets/a.png) ![alt](assets/a.png)\n\n{{ assets/a.png }}\n'
  assert.equal(updated(source, 'index.crv', 'assets/a.png', 'images/b.png'),
    '[read](images/b.png) ![alt](images/b.png)\n\n{{ images/b.png }}\n')
})

test('moving a source document rebases paths to stationary targets', () => {
  assert.equal(updated('[read](../target.crv)\n\n{{ ../target.crv }}\n', 'sub/page.crv', 'sub/page.crv', 'deep/page.crv'),
    '[read](../target.crv)\n\n{{ ../target.crv }}\n')
  assert.equal(updated('[read](target.crv)\n', 'page.crv', 'page.crv', 'deep/page.crv'), '[read](../target.crv)\n')
})

test('folder moves update references to files inside the folder', () => {
  assert.equal(updated('![a](assets/photo.png)\n', 'page.crv', 'assets', 'media'), '![a](media/photo.png)\n')
})

test('external links and code are untouched', () => {
  const source = '[web](https://site.test/a.png)\n\n`{{ assets/a.png }}`\n'
  assert.equal(updated(source, 'page.crv', 'assets/a.png', 'media/b.png'), source)
})

test('punctuation in paths is preserved', () => {
  assert.equal(updated('[x](old[1].crv)\n', 'page.crv', 'old[1].crv', 'new(2).crv'), '[x](new(2).crv)\n')
  assert.equal(updated('{{ \"old#1.crv\" }}\n', 'page.crv', 'old#1.crv', 'new#2.crv'), '{{ \"new#2.crv\" }}\n')
})

test('escaped quote in a quoted include remains escaped', () => {
  assert.equal(updated('{{ "old\\"name.crv" }}\n', 'page.crv', 'old"name.crv', 'new"name.crv'),
    '{{ "new\\"name.crv" }}\n')
})

test('1,000 relative target and source variants rebase across nesting depths', () => {
  for (let i = 0; i < 1000; i += 1) {
    const depth = i % 5
    const folder = Array.from({ length: depth }, (_, j) => `d${j}`).join('/')
    const prefix = folder ? folder + '/' : ''
    const sourceFile = `${prefix}page${i}.crv`
    const targetFile = `${prefix}asset${i}.png`
    const nextFile = `${prefix}renamed${i}.png`
    const source = `![image](asset${i}.png)\n`
    assert.equal(updated(source, sourceFile, targetFile, nextFile), `![image](renamed${i}.png)\n`)
  }
})

test('URL-encoded link paths match file URIs and remain parseable', () => {
  assert.equal(updated('[x](old%20name.crv)\n', 'page.crv', 'old name.crv', 'new name.crv'), '[x](new%20name.crv)\n')
  assert.equal(updated('[x](old.crv)\n', 'page.crv', 'old.crv', 'new name.crv'), '[x](new%20name.crv)\n')
})

test('bare include paths become quoted when the new path needs it', () => {
  assert.equal(updated('{{ old.crv }}\n', 'page.crv', 'old.crv', 'new name.crv'), '{{ "new name.crv" }}\n')
  assert.equal(updated('{{ old.crv }}\n', 'page.crv', 'old.crv', 'new#name.crv'), '{{ "new#name.crv" }}\n')
})

test('did-only rename uses the old location for an already indexed moved source', () => {
  const index = new WorkspaceIndex()
  index.update(uri('deep/page.crv'), '[x](target.crv)\n', 1)
  const edit = fileRenameEdits(index, [{ oldUri: uri('page.crv'), newUri: uri('deep/page.crv') }], true)
  assert.equal(edit?.changes?.[uri('deep/page.crv')]?.[0]?.newText, '../target.crv')
})

const move = ['page.crv', 'page.crv', 'sub/page.crv'] as const
const rename = ['page.crv', 'old.crv', 'new.crv'] as const

test('text that only looks like a path stays as written', () => {
  for (const source of [
    '```\n{{ old.crv }}\n[a](old.crv)\n```\n', '%% {{ old.crv }}\n', '{% {{ old.crv }} %}\n', '\\{{ old.crv }}\n',
    'text {{ old.crv }} text\n', '---\na: "{{ old.crv }}"\n---\n',
  ]) assert.equal(updated(source, ...rename), source)
  for (const source of ['Use {{ $ver }}.\n', '{{ $ver }}\n', '[x](?q=1)\n', '[x](#top)\n']) {
    assert.equal(updated(source, ...move), source)
  }
})

test('only the destination changes when a label, title, query or attribute repeats it', () => {
  for (const [source, expected] of [
    ['[old.crv](old.crv "old.crv"){title="old.crv"}\n', '[old.crv](new.crv "old.crv"){title="old.crv"}\n'],
    ["![old.crv](old.crv 'old.crv')\n", "![old.crv](new.crv 'old.crv')\n"],
    ['[old.crv]: old.crv "old.crv"\n', '[old.crv]: new.crv "old.crv"\n'],
    ['[x](old.crv?q=old.crv#old.crv)\n', '[x](new.crv?q=old.crv#old.crv)\n'],
    ['{{ "old.crv" @shift:1 }}\n', '{{ "new.crv" @shift:1 }}\n'],
  ] as const) assert.equal(updated(source, ...rename), expected)
})

test('directory targets keep their trailing slash', () => {
  assert.equal(updated('[x](docs/)\n', ...move), '[x](../docs/)\n')
  assert.equal(updated('[x](./)\n', ...move), '[x](../)\n')
  assert.equal(updated('[x](docs/)\n', 'page.crv', 'docs', 'manual'), '[x](manual/)\n')
  assert.equal(updated('[x](..)\n', 'a/b/page.crv', 'a/b/page.crv', 'a/page.crv'), '[x](.)\n')
})

test('a new name cannot end the destination or read as a scheme', () => {
  assert.equal(updated('[x](old.crv)\n', 'page.crv', 'old.crv', 'new(2.crv'), '[x](new%282.crv)\n')
  assert.equal(updated('[x](old.crv)\n', 'page.crv', 'old.crv', 'new)(.crv'), '[x](new%29%28.crv)\n')
  assert.equal(updated('[x](old.crv)\n', 'page.crv', 'old.crv', 'a:b.crv'), '[x](./a:b.crv)\n')
  assert.equal(updated('[x](old.crv)\n', 'page.crv', 'old.crv', 'über.crv'), '[x](über.crv)\n')
  assert.equal(updated('[x](%C3%BC/old.crv)\n', 'page.crv', 'ü/old.crv', 'ü/new.crv'), '[x](%C3%BC/new.crv)\n')
})

test('a path that still reaches its target keeps its spelling', () => {
  assert.equal(updated('[x](a/../b.crv)\n', 'docs/page.crv', 'docs', 'manual'), '[x](a/../b.crv)\n')
})

test('moving a document leaves paths that name no file', () => {
  const index = new WorkspaceIndex()
  index.update(uri('page.crv'), '[route](guide/start) and [file](real.crv)\n', 1)
  const exists = (file: string): boolean => file.endsWith('real.crv')
  const edits = fileRenameEdits(index, [{ oldUri: uri('page.crv'), newUri: uri('sub/page.crv') }], false, exists)
  assert.deepEqual(edits?.changes?.[uri('page.crv')]?.map((edit) => edit.newText), ['../real.crv'])
})

test('includes with attributes, continuations and invalid options follow the parser', () => {
  assert.equal(updated('{#listing}\n{{ old.crv @code:js }}\n', ...rename), '{#listing}\n{{ new.crv @code:js }}\n')
  assert.equal(updated('text\n{{ old.crv }}\n', ...rename), 'text\n{{ new.crv }}\n')
  assert.equal(updated('{{ old.crv @bogus:2 }}\n', ...rename), '{{ old.crv @bogus:2 }}\n')
  assert.equal(updated('{{ old\u00a0name.crv }}\n', 'page.crv', 'old\u00a0name.crv', 'new.crv'), '{{ new.crv }}\n')
})

test('parentheses may balance across the path and its fragment', () => {
  assert.equal(updated('[x](old(.crv#section))\n', 'page.crv', 'old(.crv', 'sub/old(.crv'), '[x](sub/old(.crv#section))\n')
  assert.equal(updated('[x](old(.crv#section))\n', 'page.crv', 'old(.crv', 'new.crv'), '[x](new.crv#section%29)\n')
})

test('a suffix keeps its spelling unless the link would end early', () => {
  assert.equal(updated('[id]: old.crv?q=a)\n', ...rename), '[id]: new.crv?q=a)\n')
  assert.equal(updated('[x](old.crv?q=(a))\n', 'page.crv', 'old.crv', 'new(.crv'), '[x](new%28.crv?q=(a))\n')
})

test('a continuation that parses as a link gets one edit, and a quote can be a file name', () => {
  assert.equal(updated('text\n{{ old/[file](old/a) }}\n', 'page.crv', 'old', 'new'), 'text\n{{ old/[file](new/a) }}\n')
  assert.equal(updated('{{ ““” }}\n', 'page.crv', '“', 'new.crv'), '{{ "new.crv" }}\n')
})

test('a file name that looks like other syntax stays an include', () => {
  assert.equal(updated('{{ "#new guide.crv" }}\n', 'page.crv', '#new guide.crv', 'foo.crv'), '{{ "foo.crv" }}\n')
  assert.equal(updated('{{ "#/a.crv" }}\n', 'page.crv', '#/a.crv', 'a.crv'), '{{ "a.crv" }}\n')
  assert.equal(updated('{{ guide.crv }}\n', 'page.crv', 'guide.crv', '$ver'), '{{ "$ver" }}\n')
  assert.equal(updated('{{ "guide\\.crv" }}\n', 'page.crv', 'guide.crv', 'foo.crv'), '{{ "foo.crv" }}\n')
})

test('destinations with escaped parentheses follow a rename', () => {
  assert.equal(updated('[go](old\\(1\\).crv#a)\n\n[r]: old\\(1\\).crv\n', 'page.crv', 'old(1).crv', 'new.crv'), '[go](new.crv#a)\n\n[r]: new.crv\n')
  assert.equal(updated('[go](old\\).crv)\n', 'page.crv', 'old).crv', 'new).crv'), '[go](new%29.crv)\n')
  assert.equal(updated('[go](x\\(1\\)/a.crv?q=\\))\n', 'page.crv', 'x(1)', 'y'), '[go](y/a.crv?q=\\))\n')
  assert.equal(updated('[x](old(.crv#part\\)))\n', 'page.crv', 'old(.crv', 'new.crv'), '[x](new.crv#part\\)%29)\n')
})
