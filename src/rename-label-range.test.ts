import assert from 'node:assert/strict'
import test from 'node:test'
import { renameEdits } from './rename.js'
import { render } from './engine.js'

const URI = 'file:///doc.crv'

function usageEdits(source: string, newName = 'z') {
  const definition = source.split('\n').findIndex((line) => line.startsWith('[foo]:'))
  const edits = renameEdits(URI, source, { line: definition, character: 2 }, newName)?.changes?.[URI] ?? []
  return edits.filter((edit) => edit.range.start.line !== definition)
    .map((edit) => `${edit.range.start.line}:${edit.range.start.character}-${edit.range.end.line}:${edit.range.end.character}`)
}

test('rename edits the bound label, not an attribute value that spells ][label]{...} (#767)', () => {
  assert.deepEqual(usageEdits('[x][foo]{title=][foo]{x}\n\n[foo]: /u'), ['0:4-0:7'])
})

test('the label range ignores label look-alikes in the attribute run of every reference form (#767)', () => {
  const cases: Array<[string, string]> = [
    ['![x][foo]{title=][foo]{x}\n\n[foo]: /u', '0:5-0:8'],
    ['[foo][]{title=][]{x}\n\n[foo]: /u', '0:1-0:4'],
    ['![foo][]{title=][]{x}\n\n[foo]: /u', '0:2-0:5'],
    ['[x][foo]{.c}{title=][foo]{x}\n\n[foo]: /u', '0:4-0:7'],
    ['[x][foo]{title="][foo]{x}"}\n\n[foo]: /u', '0:4-0:7'],
    ['[*x*][foo]{title=][foo]{x}\n\n[foo]: /u', '0:6-0:9'],
    ['[`][foo]{a}`][foo]{title=][foo]{x}\n\n[foo]: /u', '0:14-0:17'],
    ['- [x][foo]{title=][foo]{x}\n\n[foo]: /u', '0:6-0:9'],
    ['[x][foo]\n\n[foo]: /u', '0:4-0:7'],
  ]
  for (const [source, expected] of cases) assert.deepEqual(usageEdits(source), [expected], source)
})

test('the renamed reference still binds (#767)', () => {
  const source = '[x][foo]{title=][foo]{x}\n\n[foo]: /u'
  const edits = renameEdits(URI, source, { line: 2, character: 2 }, 'z')?.changes?.[URI] ?? []
  const lines = source.split('\n')
  for (const edit of [...edits].sort((a, b) => b.range.start.character - a.range.start.character)) {
    const line = lines[edit.range.start.line]!
    lines[edit.range.start.line] = line.slice(0, edit.range.start.character) + edit.newText + line.slice(edit.range.end.character)
  }
  assert.equal(lines.join('\n'), '[x][z]{title=][foo]{x}\n\n[z]: /u')
  assert.match(render(lines.join('\n')), /<a href="\/u" title="\]\[foo\]\{x">x<\/a>/)
})

test('an image label is found after the alt text, whatever the alt spells (#767)', () => {
  assert.deepEqual(usageEdits('![`][foo]{`][foo]{.c}\n\n[foo]: /u'), ['0:13-0:16'])
  assert.deepEqual(usageEdits('![x\\]][foo]{title=][foo]{x}\n\n[foo]: /u'), ['0:7-0:10'])
})

test('a multi-line image alt text is skipped as the parser reads it (#767)', () => {
  assert.deepEqual(usageEdits('![a\n  b`][foo]{`][foo]{.c}\n\n[foo]: /u'), ['1:14-1:17'])
  assert.deepEqual(usageEdits('> ![a\n> b`][foo]{`][foo]{.c}\n\n[foo]: /u'), ['1:14-1:17'])
})

test('a multi-line image alt text with trailing whitespace before the break keeps the label range (#767)', () => {
  assert.deepEqual(usageEdits('![a \nb][foo]{title=][foo]{x}\n\n[foo]: /u'), ['1:3-1:6'])
  assert.deepEqual(usageEdits('![a\t \nb][foo]{title=][foo]{x}\n\n[foo]: /u'), ['1:3-1:6'])
  assert.deepEqual(usageEdits('> ![a  \n> b][foo]{title=][foo]{x}\n\n[foo]: /u'), ['1:5-1:8'])
})

test('a quote marker after the container prefix is alt text, not prefix (#767)', () => {
  assert.deepEqual(usageEdits('> ![a\n> > b][foo]{title=][foo]{x}\n\n[foo]: /u'), ['1:7-1:10'])
  assert.deepEqual(usageEdits('> ![a\n>> b][foo]{title=][foo]{x}\n\n[foo]: /u'), ['1:6-1:9'])
})

test('an escaped backslash pair in an image alt text keeps the label range (#787)', () => {
  assert.deepEqual(usageEdits('![a\\\\z][foo]{title=][foo]{x}\n\n[foo]: /u'), ['0:8-0:11'])
  assert.deepEqual(usageEdits('![a\\\\\\\\z][foo]{title=][foo]{x}\n\n[foo]: /u'), ['0:10-0:13'])
})

test('the label range follows the parser in tables, nested containers and tab prefixes', () => {
  assert.deepEqual(usageEdits('| ![p\\|q][foo]{title=][foo]} | [x][foo] |\n\n[foo]: /u'), ['0:10-0:13', '0:35-0:38'])
  assert.deepEqual(usageEdits('> - ![a\n>   b][foo]{title=][foo]{x}\n\n[foo]: /u'), ['1:7-1:10'])
  assert.deepEqual(usageEdits('- item\n\n  ![a\n\tb][foo]{title=][foo]{x}\n\n[foo]: /u'), ['3:4-3:7'])
  assert.deepEqual(usageEdits('> [a][foo\n> ]{title=][foo]{x}\n\n[foo]: /u'), ['0:6-1:2'])
})

test('a multi-line image label holding an unescaped bracket is read whole', () => {
  const source = '![a\nb][foo\\][x]\n\n![ab][foo\\][x]\n'
  const edits = renameEdits(URI, source, { line: 1, character: 4 }, 'z')?.changes?.[URI] ?? []
  assert.deepEqual(edits.map((edit) => `${edit.range.start.line}:${edit.range.start.character}-${edit.range.end.line}:${edit.range.end.character}`), ['1:3-1:10', '3:6-3:13'])
})
