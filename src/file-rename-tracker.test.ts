import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LspStdioClient } from './lsp-stdio-client.js'
import { fileRenameEdits } from './file-rename-links.js'
import { FileRenameTracker, reindexRenamed } from './file-rename-tracker.js'
import { WorkspaceIndex } from './workspace-index.js'

const rename = (from: string, to: string, scheme = 'file://') => ({ oldUri: scheme + from, newUri: scheme + to })

test('a confirmation pairs with its announcement whatever the spelling or batching', () => {
  const tracker = new FileRenameTracker()
  tracker.announce([rename('/p/a.crv', '/p/x/a.crv'), rename('/p/b.crv', '/p/x/b.crv')])
  assert.deepEqual(tracker.confirm([rename('/p/a.crv', '/p/x/a.crv', 'file:')]).unannounced, [])
  assert.deepEqual(tracker.confirm([rename('/p/b.crv', '/p/x/b.crv', 'file:')]).unannounced, [])
  assert.equal(tracker.confirm([rename('/p/b.crv', '/p/x/b.crv')]).unannounced.length, 1)
})

test('a folder URI with a trailing slash still moves the files in it', () => {
  const index = new WorkspaceIndex()
  index.update('file:///p/docs/guide.crv', '[i](../index.crv)\n', 1)
  const renames = new FileRenameTracker().announce([rename('/p/docs/', '/p/dest/docs')])
  assert.equal(fileRenameEdits(index, renames)?.changes?.['file:///p/docs/guide.crv']?.[0]?.newText, '../../index.crv')
})

test('documents in a renamed folder are found at their new place', () => {
  const index = new WorkspaceIndex()
  index.update('file:///p/docs/guide.crv', '[i](../index.crv)\n', 1)
  index.update('file:///p/docs-old/keep.crv', 'x\n', 1)
  reindexRenamed(index, [rename('/p/docs', '/p/manual')], () => undefined, () => undefined)
  assert.deepEqual(index.uris().sort(), ['file:///p/docs-old/keep.crv', 'file:///p/manual/guide.crv'])
  const edit = fileRenameEdits(index, [rename('/p/index.crv', '/p/start.crv')])
  assert.deepEqual(Object.keys(edit?.changes ?? {}), ['file:///p/manual/guide.crv'])
})

test('two files can swap names', () => {
  const index = new WorkspaceIndex()
  index.update('file:///p/a.crv', 'A\n', 1)
  index.update('file:///p/b.crv', 'B\n', 1)
  reindexRenamed(index, [rename('/p/a.crv', '/p/b.crv'), rename('/p/b.crv', '/p/a.crv')], () => undefined, () => undefined)
  assert.equal(index.source('file:///p/a.crv'), 'B\n')
  assert.equal(index.source('file:///p/b.crv'), 'A\n')
})

test('an announcement that is never confirmed expires', () => {
  let now = 0
  const tracker = new FileRenameTracker(() => now)
  tracker.announce([rename('/p/a.crv', '/p/b.crv')])
  now = 6 * 60_000
  assert.equal(tracker.confirm([rename('/p/a.crv', '/p/b.crv')]).unannounced.length, 1)
})

test('a closed document that stops being Carve leaves the index', () => {
  const index = new WorkspaceIndex()
  index.update('file:///p/a.crv', 'A\n', 1)
  reindexRenamed(index, [rename('/p/a.crv', '/p/a.txt')], () => undefined, () => ({ source: 'A\n', version: 2 }))
  assert.deepEqual(index.uris(), [])
})

async function server(context: { after: (stop: () => Promise<void>) => void }) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'file-rename-')))
  const client = LspStdioClient.spawnServer(fileURLToPath(new URL('./server.js', import.meta.url)))
  context.after(() => client.stop())
  await client.request('initialize', {
    processId: null, capabilities: {}, initializationOptions: { workspaceTrusted: true },
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'ws' }],
  })
  client.notify('initialized', {})
  const uri = (name: string) => pathToFileURL(path.join(root, name)).href
  return {
    client, uri,
    open(target: string, name: string, text: string) {
      writeFileSync(path.join(root, name), text)
      client.notify('textDocument/didOpen', { textDocument: { uri: target, languageId: 'carve', version: 1, text } })
    },
    async renameEdits(from: string, to: string): Promise<string[]> {
      const files = [{ oldUri: uri(from), newUri: uri(to) }]
      const edit = await client.request('workspace/willRenameFiles', { files }) as { changes?: object } | null
      return Object.keys(edit?.changes ?? {})
    },
  }
}

test('a watched file has one entry whichever way the client spells its URI', async (context) => {
  const { client, uri, open, renameEdits } = await server(context)
  const short = uri('a.crv').replace('file:///', 'file:/')
  writeFileSync(fileURLToPath(uri('a.crv')), '[c](c.crv)\n')
  client.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: uri('a.crv'), type: 1 }] })
  open(short, 'a.crv', '[c](c.crv)\n')
  client.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: short, type: 2 }, { uri: uri('a.crv'), type: 2 }] })
  assert.deepEqual(await renameEdits('c.crv', 'd.crv'), [short])
})

test('open documents that swap names keep their own text', async (context) => {
  const { client, uri, open, renameEdits } = await server(context)
  open(uri('a.crv'), 'a.crv', '[c](c.crv)\n')
  open(uri('b.crv'), 'b.crv', 'plain\n')
  const files = [{ oldUri: uri('a.crv'), newUri: uri('b.crv') }, { oldUri: uri('b.crv'), newUri: uri('a.crv') }]
  client.notify('workspace/didRenameFiles', { files })
  assert.deepEqual(await renameEdits('c.crv', 'd.crv'), [uri('b.crv')])
})

test('a document reopened under a short URI before the confirmation keeps one entry', async (context) => {
  const { client, uri, open, renameEdits } = await server(context)
  open(uri('a.crv'), 'a.crv', '[c](c.crv)\n')
  const files = [{ oldUri: uri('a.crv'), newUri: uri('b.crv') }]
  await client.request('workspace/willRenameFiles', { files })
  const short = uri('b.crv').replace('file:///', 'file:/')
  open(short, 'b.crv', '[c](c.crv)\n')
  client.notify('workspace/didRenameFiles', { files })
  assert.deepEqual(await renameEdits('c.crv', 'd.crv'), [short])
})

test('closing one spelling keeps the buffer open under the other', async (context) => {
  const { client, uri, open, renameEdits } = await server(context)
  open(uri('a.crv'), 'a.crv', '[c](c.crv)\n')
  const short = uri('a.crv').replace('file:///', 'file:/')
  open(short, 'a.crv', '[c](c.crv)\n')
  writeFileSync(fileURLToPath(uri('a.crv')), 'saved\n')
  writeFileSync(fileURLToPath(uri('b.crv')), 'saved\n')
  client.notify('textDocument/didClose', { textDocument: { uri: short } })
  client.notify('workspace/didRenameFiles', { files: [{ oldUri: uri('a.crv'), newUri: uri('b.crv') }] })
  assert.deepEqual(await renameEdits('c.crv', 'd.crv'), [uri('b.crv')])
})

test('a file closed under a short URI has one entry, which a deletion removes', async (context) => {
  const { client, uri, open, renameEdits } = await server(context)
  const short = uri('a.crv').replace('file:///', 'file:/')
  open(short, 'a.crv', '[c](c.crv)\n')
  client.notify('textDocument/didClose', { textDocument: { uri: short } })
  assert.deepEqual(await renameEdits('c.crv', 'd.crv'), [uri('a.crv')])
  client.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: short, type: 3 }] })
  assert.deepEqual(await renameEdits('c.crv', 'd.crv'), [])
})

test('edits to a saved file do not count its byte order mark', () => {
  const index = new WorkspaceIndex()
  index.update('file:///p/a.crv', '\uFEFF[c](c.crv)\n', 'disk:1')
  const edit = fileRenameEdits(index, [rename('/p/c.crv', '/p/d.crv')])
  assert.deepEqual(edit?.changes?.['file:///p/a.crv']?.[0]?.range.start, { line: 0, character: 4 })
})
