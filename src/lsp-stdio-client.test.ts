import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import test from 'node:test'
import { LspStdioClient } from './lsp-stdio-client.js'

test('a server exit rejects pending and subsequent LSP requests', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(7)'], { stdio: ['pipe', 'pipe', 'pipe'] })
  const client = new LspStdioClient(child)
  await assert.rejects(client.request('initialize', {}), /LSP server closed \(code 7, signal null\)/)
  await assert.rejects(client.request('shutdown', null), /LSP server closed \(code 7, signal null\)/)
})

test('a server startup error rejects an LSP request', async () => {
  const child = spawn('/this/command/does/not/exist', [], { stdio: ['pipe', 'pipe', 'pipe'] })
  const client = new LspStdioClient(child)
  await assert.rejects(client.request('initialize', {}), /ENOENT/)
})
