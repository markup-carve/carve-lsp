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
