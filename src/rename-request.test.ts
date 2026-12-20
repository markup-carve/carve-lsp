import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareRenameRequest, renameRequest } from './rename-request.js'
import { WorkspaceIndex } from './workspace-index.js'
import { render } from './engine.js'
import { v2IncludeConfig } from './includes.js'
import type { IncludeResolved, IncludeResolver } from './include-path.js'

function includesOf(files: Record<string, string>) {
  const resolver: IncludeResolver = (includePath): IncludeResolved => {
    const id = `/book/${includePath}`
    const source = files[id]
    return source === undefined
      ? { ok: false, id, denial: 'not-found' }
      : { ok: true, id, watch: id, source, bytes: Buffer.byteLength(source, 'utf8') }
  }
  return { resolver, sourcePath: '/book/main.crv', includeRoot: '/book' }
}

const ROOT = 'file:///book/main.crv'

function served(source: string, files: Record<string, string>) {
  const includes = includesOf(files)
  const index = new WorkspaceIndex()
  index.update(ROOT, source, 1)
  return {
    includes,
    prepare: (line: number, character: number) => prepareRenameRequest(index, ROOT, source, { line, character }, includes),
    rename: (line: number, character: number) => renameRequest(index, ROOT, source, { line, character }, 'B', includes),
  }
}

test('rename on a reference only an include resolves to a heading returns null (#772)', () => {
  for (const source of ['{{ child.crv }}\n\n# See [go][A]\n', '{{ child.crv }}\n\n# See [A][]\n', '{{ child.crv }}\n\nSee [go][A].\n']) {
    const files = { '/book/child.crv': '# A\n' }
    const server = served(source, files)
    assert.match(render(source, { includes: v2IncludeConfig(server.includes)! }), /<a href="#A">/, source)
    const line = source.split('\n')[2]!
    for (const character of [line.lastIndexOf('A'), line.indexOf('[') + 1]) {
      assert.equal(server.prepare(2, character), null, `${source} @${character}`)
      assert.equal(server.rename(2, character), null, `${source} @${character}`)
    }
  }
})

test('without the include the label still renames, and the heading around it too (#772)', () => {
  const server = served('{{ child.crv }}\n\n# See [go][A]\n\n[A]: /u\n', { '/book/child.crv': '# A\n' })
  assert.equal(server.prepare(2, 11)?.placeholder, 'A')
  assert.equal(server.rename(2, 11)?.changes?.[ROOT]?.length, 2)
  const heading = served('{{ child.crv }}\n\n# See [go][A] now\n', { '/book/child.crv': '# B\n' })
  assert.ok(heading.prepare(2, 15))
  assert.ok(heading.rename(2, 15))
})

test('a construct inside an include-resolved reference still renames on its own (#772)', () => {
  const source = '{{ child.crv }}\n\n[x[^n]][A]\n\n[^n]: note\n'
  const server = served(source, { '/book/child.crv': '# A\n' })
  assert.equal(server.prepare(2, 4)?.placeholder, 'n')
  assert.equal(server.rename(2, 4)?.changes?.[ROOT]?.length, 2)
})
