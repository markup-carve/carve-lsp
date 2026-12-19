import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { LspStdioClient } from './lsp-stdio-client.js'

const root = fileURLToPath(new URL('..', import.meta.url))

test('the packed npm server starts its analysis worker and keeps only current diagnostics', async () => {
  const scratch = mkdtempSync(join(root, '_packed-worker-'))
  const archiveDir = join(scratch, 'archive')
  const consumer = join(scratch, 'consumer')
  mkdirSync(archiveDir)
  mkdirSync(consumer)
  // npm 10 runs `prepare` on pack despite --ignore-scripts, rebuilding dist/ under the test files running beside
  // this one. The staged copy has no scripts to run.
  const stage = join(scratch, 'stage')
  mkdirSync(stage)
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: unknown }
  delete manifest.scripts
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2))
  for (const entry of ['dist', 'README.md', 'LICENSE']) cpSync(join(root, entry), join(stage, entry), { recursive: true })
  execFileSync('npm', ['pack', '--ignore-scripts', '--pack-destination', archiveDir], { cwd: stage, stdio: 'pipe' })
  const archive = readdirSync(archiveDir).find((file) => file.endsWith('.tgz'))
  assert.ok(archive, 'npm pack did not produce an archive')
  execFileSync('tar', ['-xzf', join(archiveDir, archive), '-C', consumer])
  const packed = join(consumer, 'package')
  // The tarball supplies the server and worker. Dependencies come from the
  // checkout's existing install, avoiding a second 37 MB install per test.
  symlinkSync(join(root, 'node_modules'), join(packed, 'node_modules'), 'dir')
  const dist = join(packed, 'dist')
  assert.ok(existsSync(join(dist, 'analysis-worker.js')), 'the worker is missing from the npm tarball')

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
      'the packed server fell back to synchronous analysis',
    )
  } finally {
    await client.stop()
  }
})
