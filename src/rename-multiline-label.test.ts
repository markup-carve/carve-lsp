import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareRename, renameEdits } from './rename.js'
import { prepareRenameRequest, renameRequest } from './rename-request.js'
import { WorkspaceIndex } from './workspace-index.js'

test('both lines of a normalized footnote label select the complete authored text (#788)', () => {
  const uri = 'file:///doc.crv'
  for (const label of ['first\nsecond', 'longer\na']) {
    const source = '[^' + label + ']\n\n[^' + label.replace('\n', ' ') + ']: note'
    const index = new WorkspaceIndex()
    index.update(uri, source, 1)
    for (const position of [{ line: 0, character: 3 }, { line: 1, character: 0 }]) {
      assert.equal(prepareRename(source, position)?.placeholder, label)
      assert.equal(prepareRenameRequest(index, uri, source, position)?.placeholder, label)
      assert.equal(renameEdits(uri, source, position, 'new')?.changes?.[uri]?.length, 2)
      assert.equal(renameRequest(index, uri, source, position, 'new')?.changes?.[uri]?.length, 2)
    }
  }
})
