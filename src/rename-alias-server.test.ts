import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LspStdioClient } from './lsp-stdio-client.js'

test('prepareRename uses open aliases even without includes', { skip: process.platform === 'win32' }, async context => {
  const root = mkdtempSync(path.join(tmpdir(), 'rename-alias-'))
  const real = path.join(root, 'real.crv')
  const alias = path.join(root, 'alias.crv')
  writeFileSync(real, ':cite[foo :index[bar]; other]')
  symlinkSync(real, alias)
  const client = LspStdioClient.spawnServer(fileURLToPath(new URL('./server.js', import.meta.url)))
  context.after(() => client.stop())
  await client.request('initialize', {
    processId: null, capabilities: {}, initializationOptions: { workspaceTrusted: true },
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'ws' }],
  })
  client.notify('initialized', {})
  const open = (file: string, text: string) => {
    const uri = pathToFileURL(file).href
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'carve', version: 1, text } })
    return uri
  }
  open(alias, 'Edited')
  const uri = open(path.join(root, 'root.crv'), ':cite[foo]')
  const request = { textDocument: { uri }, position: { line: 0, character: 6 } }
  assert.ok(await client.request('textDocument/rename', { ...request, newName: 'smith' }))
  assert.ok(await client.request('textDocument/prepareRename', request))
})
