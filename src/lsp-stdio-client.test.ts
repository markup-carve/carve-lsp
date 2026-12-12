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

test('a broken input pipe preserves later server exit details without throwing on stdout', async () => {
  const script = `
    const fs = require('node:fs')
    fs.closeSync(0)
    process.stderr.write('ready\\n')
    setTimeout(() => {
      const body = JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'client/registerCapability', params: {} })
      process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body)
    }, 20)
    setTimeout(() => { process.stderr.write('crash detail\\n'); process.exit(7) }, 50)
  `
  const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] })
  const client = new LspStdioClient(child)
  await new Promise<void>((resolve) => child.stderr.once('data', () => resolve()))
  let failure: Error | undefined
  try {
    await client.request('initialize', {})
  } catch (error) {
    if (error instanceof Error) failure = error
  }
  await new Promise<void>((resolve) => child.once('close', () => resolve()))
  assert.ok(failure)
  assert.match(failure.message, /LSP server closed \(code 7, signal null\)/)
  assert.match(failure.message, /crash detail/)
})
