import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { LspStdioClient } from './lsp-stdio-client.js'

const root = fileURLToPath(new URL('..', import.meta.url))

test('the installed npm package starts its analysis worker and keeps only current diagnostics', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'carve-lsp-packed-worker-'))
  const archiveDir = join(scratch, 'archive')
  const consumer = join(scratch, 'consumer')
  mkdirSync(archiveDir)
  mkdirSync(consumer)
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', archiveDir], { cwd: root, stdio: 'pipe' })
  const archive = readdirSync(archiveDir).find((file) => file.endsWith('.tgz'))
  assert.ok(archive, 'npm pack did not produce an archive')
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', join(archiveDir, archive)], {
    cwd: consumer,
    stdio: 'pipe',
  })
  const dist = join(consumer, 'node_modules', '@markup-carve', 'carve-lsp', 'dist')
  assert.ok(existsSync(join(dist, 'analysis-worker.js')), 'the worker is missing from the installed package')

  const client = LspStdioClient.spawnServer(join(dist, 'server.js'), consumer)
  try {
    await client.request('initialize', {
      processId: null,
      capabilities: { textDocument: { diagnostic: {} }, workspace: { diagnostics: { refreshSupport: true } } },
      workspaceFolders: [],
    })
    client.notify('initialized', {})
    const uri = 'untitled:package-worker.crv'
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'carve', version: 1, text: '**old**\n' },
    })
    const first = await client.request('textDocument/diagnostic', { textDocument: { uri } }) as { items: unknown[] }
    assert.ok(first.items.length > 0)
    client.notify('textDocument/didChange', {
      textDocument: { uri, version: 2 }, contentChanges: [{ text: 'Clean text.\n' }],
    })
    const current = await client.request('textDocument/diagnostic', { textDocument: { uri } }) as { kind: string; items: unknown[] }
    assert.deepEqual([current.kind, current.items], ['full', []])
    assert.equal(
      client.logMessages().some((message) => message.includes('Analyzing on the main thread')),
      false,
      'the installed server fell back to synchronous analysis',
    )
  } finally {
    await client.stop()
  }
})
