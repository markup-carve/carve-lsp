import test from 'node:test'
import assert from 'node:assert/strict'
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
  reindexRenamed(index, [rename('/p/docs', '/p/manual')], () => undefined)
  assert.deepEqual(index.uris().sort(), ['file:///p/docs-old/keep.crv', 'file:///p/manual/guide.crv'])
  const edit = fileRenameEdits(index, [rename('/p/index.crv', '/p/start.crv')])
  assert.deepEqual(Object.keys(edit?.changes ?? {}), ['file:///p/manual/guide.crv'])
})

test('two files can swap names', () => {
  const index = new WorkspaceIndex()
  index.update('file:///p/a.crv', 'A\n', 1)
  index.update('file:///p/b.crv', 'B\n', 1)
  reindexRenamed(index, [rename('/p/a.crv', '/p/b.crv'), rename('/p/b.crv', '/p/a.crv')], () => undefined)
  assert.equal(index.source('file:///p/a.crv'), 'B\n')
  assert.equal(index.source('file:///p/b.crv'), 'A\n')
})
