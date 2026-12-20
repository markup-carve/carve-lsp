import assert from 'node:assert/strict'
import test from 'node:test'
import { completionAt } from './completion.js'
import { render } from './engine.js'
import { scanDocument } from './workspace-index.js'

// #755: the server passes the open document's own index tokens as workspace tokens, so a bare block id reached `</#`.
const offered = (source: string): string[] => {
  const lines = source.split('\n')
  const position = { line: lines.length - 2, character: lines.at(-2)!.length }
  return completionAt(source, position, { workspaceTokens: scanDocument('file:///a.crv', source) }).map((item) => item.label)
}

test('an uncaptioned code block id is no crossref completion (#755)', () => {
  const source = '```js {#sample}\nx\n```\n\nSee </#\n'
  assert.match(render('```js {#sample}\nx\n```\n\nSee </#sample>\n'), /&lt;\/#sample&gt;/)
  assert.deepEqual(offered(source), [])
})

test('other bare block ids are no crossref completion either', () => {
  for (const block of ['{#p}\npara', '::: {#d}\nx\n:::', '{#q}\n> quote', '{#t}\n| a |']) {
    assert.deepEqual(offered(`${block}\n\nSee </#\n`), [], block)
  }
})

test('a numbered listing is still offered', () => {
  const source = '{#l}\n```\nx\n```\n^ Listing #: A listing\n\nSee </#\n'
  assert.match(render(source.replace('</#\n', '</#l>\n')), /<a[^>]*href="#l"/)
  assert.deepEqual(offered(source), ['l'])
})

test('another document offers only its numbered hosts', () => {
  const other = scanDocument('file:///b.crv', '```js {#sample}\nx\n```\n\n{#t}\n| a |\n^ Table #: T\n')
  const items = completionAt('See </#\n', { line: 0, character: 7 }, { workspaceTokens: other })
  assert.deepEqual(items.map((item) => item.label), ['t'])
})
