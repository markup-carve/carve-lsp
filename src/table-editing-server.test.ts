import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { LspStdioClient } from './lsp-stdio-client.js'

const source = '|= Name |= Qty |\n| pear | 3 |\n| apple | 10 |\n'
const uri = 'untitled:table-editing.crv'
type Action = { title: string; data?: unknown; edit?: { changes?: Record<string, { newText: string }[]> } }

async function start(context: { after: (fn: () => void) => void }, resolve: boolean): Promise<LspStdioClient> {
  const client = LspStdioClient.spawnServer(fileURLToPath(new URL('./server.js', import.meta.url)))
  context.after(() => client.stop())
  await client.request('initialize', {
    processId: null,
    capabilities: { textDocument: { codeAction: { resolveSupport: { properties: ['edit'] }, dataSupport: resolve } } },
    workspaceFolders: [],
  })
  client.notify('initialized', {})
  client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'carve', version: 1, text: source } })
  return client
}

const range = { start: { line: 1, character: 3 }, end: { line: 1, character: 3 } }
const expected = '|= Name |= Qty |\n| apple | 10   |\n| pear  | 3    |'

test('table editing actions resolve their edit when the client supports it', async context => {
  const client = await start(context, true)
  const actions = await client.request('textDocument/codeAction', { textDocument: { uri }, range, context: { diagnostics: [] } }) as Action[]
  const sort = actions.find(action => action.title === 'Sort table rows by column (ascending)')
  assert.ok(sort && sort.edit === undefined)
  const resolved = await client.request('codeAction/resolve', sort) as Action
  assert.equal(resolved.edit?.changes?.[uri]?.[0]?.newText, expected)
})

test('table editing actions carry their edit for clients without resolve support', async context => {
  const client = await start(context, false)
  const actions = await client.request('textDocument/codeAction', { textDocument: { uri }, range, context: { diagnostics: [] } }) as Action[]
  assert.equal(actions.find(action => action.title === 'Sort table rows by column (ascending)')?.edit?.changes?.[uri]?.[0]?.newText, expected)
  assert.ok(actions.some(action => action.title === 'Insert table row below'))
})
