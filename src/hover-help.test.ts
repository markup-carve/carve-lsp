import assert from 'node:assert/strict'
import { test } from 'node:test'
import { completionAt } from './completion.js'
import { hoverAt } from './hover.js'

function help(marked: string): { title: string; text: string } | null {
  const before = marked.slice(0, marked.indexOf('¦')).split('\n')
  const hover = hoverAt(marked.replace('¦', ''), { line: before.length - 1, character: before.at(-1)!.length })
  if (!hover) return null
  const lines = marked.replace('¦', '').split('\n')
  return {
    title: /^\*\*(.+?)\*\*/.exec((hover.contents as { value: string }).value)![1]!,
    text: hover.range!.start.line === hover.range!.end.line ? lines[hover.range!.start.line]!.slice(hover.range!.start.character, hover.range!.end.character) : '',
  }
}

test('alignment marks, span marks and table keys get their own help inside a table', () => {
  for (const [marked, title, text] of [
    ['|={¦<} a |= b |\n| c | d |\n', 'Table alignment', '{<}'],
    ['|={<} a |={~¦^ .x} b |\n', 'Table alignment', '{~^'],
    ['|{¦>.c} a | b |\n', 'Table alignment', '{>'],
    ['| a |{.x} ¦< |\n', 'Table span', '<'],
    ['| é𝒳 |{¦>} b |\n', 'Table alignment', '{>}'],
    ['- | a | b |\n  | c |¦< |\n', 'Table span', '<'],
    ['``` csv {table wid¦ths="50,50"}\na,b\n```\n', 'Table columns', 'widths'],
    ['|{?¦v} a | b |\n', 'Table alignment', '{?v}'],
    ['> | a | b |\n> | c | ¦< |\n', 'Table span', '<'],
    ['| a | b |\n|¦^| c |\n', 'Table span', '^'],
    ['{al¦igns="left,right"}\n| a | b |\n', 'Table columns', 'aligns'],
    ['{.x foot¦er-rows=1}\n| a |\n| b |\n', 'Table groups', 'footer-rows'],
    ['{body-r¦ows}\n| a |\n| b |\n', 'Table groups', 'body-rows'],
  ] as const) assert.deepEqual(help(marked), { title, text }, marked)
})

test('text that only looks like a table mark keeps the help of what it is', () => {
  for (const [marked, title] of [
    ['|=¦< a | b |\n', 'Table'],
    ['| ¦< | b |\n', 'Table'],
    ['|{>}¦a| b |\n', 'Table'],
    ['| header-r¦ows=1 | b |\n', 'Table'],
    ['{title="¦aligns=x"}\n| a |\n', 'Table'],
    ['|{.c}{¦>} a | b |\n', 'Table'],
    ['| a \\|{¦<} | b |\n', 'Table'],
    ['| x `|{¦<}` | b |\n', 'Inline Code'],
    ['|{.x¦} a | b |\n', 'Table'],
    ['| a ¦*b* | c |\n', 'Bold'],
  ] as const) assert.equal(help(marked)?.title, title, marked)
})

test('a citation key is explained as a citation, a plain mention as a mention', () => {
  assert.deepEqual(help('See [@k¦nuth, p. 3].\n\n[@knuth]: x\n'), { title: 'Citation', text: '[@knuth, p. 3]' })
  assert.deepEqual(help('See [@kn¦uth][@doe].\n'), { title: 'Citation', text: '[@knuth]' })
  assert.equal(help('See [@kn¦uth [@other].\n')?.title, 'Mention')
  assert.equal(help('[@foo]¦@hi\n')?.title, 'Mention')
  assert.equal(help('Ask @k¦nuth.\n')?.title, 'Mention')
  assert.equal(help('Ask [@k¦nuth](u).\n')?.title, 'Mention')
})

test('table words in prose get no table help', () => {
  assert.equal(help('A body-r¦ows example\n'), null)
  assert.equal(help('Text | ¦< | other\n'), null)
})

test('heading help names the marker 0.2 writes', () => {
  const value = (hoverAt('== T\n', { line: 0, character: 1 })!.contents as { value: string }).value
  assert.match(value, /`=` through `======`/)
})

test('table attribute completion offers the body keys', () => {
  const labels = completionAt('{\n| a |\n', { line: 0, character: 1 }).map((item) => item.label)
  for (const key of ['body-rows=', 'body-header-rows=', 'body-header-cols=']) assert.ok(labels.includes(key), key)
})
