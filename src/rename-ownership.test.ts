import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareRenameRequest, renameRequest } from './rename-request.js'
import { scanDocument, WorkspaceIndex } from './workspace-index.js'

const uri = 'file:///book/main.crv'

test('unsafe citation refuses the enclosing label edit (#790)', () => {
  const source = '[go :cite[foo [bar](u)]][]'
  const index = new WorkspaceIndex()
  index.update(uri, source, 1)
  const position = { line: 0, character: 11 }
  assert.equal(prepareRenameRequest(index, uri, source, position), null)
  assert.equal(renameRequest(index, uri, source, position, 'B'), null)
  assert.ok(renameRequest(index, uri, source, { line: 0, character: 1 }, 'B'))
})

test('the nested crossref owns both requests without scanning other files (#791)', () => {
  for (const tail of ['', '{title=][]{x}']) {
    const source = `[go </#X>][]${tail}\n\n# X`
    const scanned: string[] = []
    const index = new WorkspaceIndex((file, text) => {
      scanned.push(file)
      return scanDocument(file, text)
    })
    index.update(uri, source, 1)
    index.update('file:///other.crv', '# Other', 1)
    const position = { line: 0, character: 7 }
    assert.deepEqual(prepareRenameRequest(index, uri, source, position), {
      range: { start: position, end: { line: 0, character: 8 } }, placeholder: 'X',
    })
    assert.deepEqual(scanned, [uri])
    assert.equal(renameRequest(index, uri, source, position, 'new.id'), null)
    assert.deepEqual(renameRequest(index, uri, source, position, 'B')?.changes?.[uri]?.map(e => e.newText), ['B', '{#B}\n'])
    assert.equal(prepareRenameRequest(index, uri, source, { line: 0, character: 1 })?.placeholder, 'go </#X>')
  }
})

test('focused preparation scans only the root and its merged files', () => {
  const scanned: string[] = []
  const index = new WorkspaceIndex((file, text) => {
    scanned.push(file)
    return scanDocument(file, text)
  })
  const source = '[go </#X>][]\n\n# X\n\n{{ b.crv }}'
  index.update(uri, source, 1)
  index.update('file:///book/b.crv', '# B', 1)
  index.update('file:///other.crv', '# Other', 1)
  const id = '/book/b.crv'
  const includes = { sourcePath: '/book/main.crv', includeRoot: '/book',
    resolver: () => ({ ok: true as const, id, watch: id, source: '# B', bytes: 3 }) }
  const result = prepareRenameRequest(index, uri, source, { line: 0, character: 7 }, includes, { includesFor: () => includes })
  assert.equal(result?.placeholder, 'X')
  assert.deepEqual(scanned, [uri, 'file:///book/b.crv'])
})
