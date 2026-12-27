import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TextDocument } from 'vscode-languageserver-textdocument'
import type { CodeAction, TextEdit } from 'vscode-languageserver-types'
import { LspStdioClient } from './lsp-stdio-client.js'

const rendered = '# Title\n\nText\n'

/** Export twice into an unsaved buffer over an empty file; returns the buffer after each export. */
async function exportTwice(context: test.TestContext, sendsMarkdown: boolean, resolves: boolean): Promise<string[]> {
  const root = mkdtempSync(path.join(tmpdir(), 'carve-export-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(path.join(root, 'notes.md'), '')
  const uri = pathToFileURL(path.join(root, 'notes.crv')).href
  const target = pathToFileURL(path.join(root, 'notes.md')).href
  const client = LspStdioClient.spawnServer(fileURLToPath(new URL('./server.js', import.meta.url)))
  context.after(() => client.stop())
  await client.request('initialize', {
    processId: null,
    rootUri: null,
    capabilities: {
      workspace: { workspaceEdit: { documentChanges: true, resourceOperations: ['create'] } },
      textDocument: { codeAction: resolves ? { resolveSupport: { properties: ['edit'] } } : {} },
    },
  })
  client.notify('initialized', {})
  client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'carve', version: 1, text: rendered } })

  let buffer = TextDocument.create(target, 'markdown', 1, '')
  if (sendsMarkdown) client.notify('textDocument/didOpen', { textDocument: { uri: target, languageId: 'markdown', version: 1, text: '' } })
  const results: string[] = []
  for (let version = 2; version < 4; version++) {
    const start = { line: 0, character: 0 }
    const actions = await client.request('textDocument/codeAction', {
      textDocument: { uri }, range: { start, end: start }, context: { diagnostics: [], only: ['source.export'] },
    }) as CodeAction[]
    const offered = actions.find(action => action.title === 'Export as Markdown')!
    const action = resolves ? await client.request('codeAction/resolve', offered) as CodeAction : offered
    const changes = action.edit!.documentChanges!
    assert.equal(changes.length, 1)
    const edits = (changes[0] as { edits: TextEdit[] }).edits
    if (sendsMarkdown) assert.deepEqual(edits[0]!.range, { start, end: buffer.positionAt(buffer.getText().length) })
    const text = TextDocument.applyEdits(buffer, edits)
    buffer = TextDocument.create(target, 'markdown', version, text)
    if (sendsMarkdown) client.notify('textDocument/didChange', { textDocument: { uri: target, version }, contentChanges: [{ text }] })
    results.push(text)
  }
  return results
}

for (const sendsMarkdown of [false, true]) {
  for (const resolves of [true, false]) {
    test(`a second export replaces an unsaved first one (target sent: ${sendsMarkdown}, resolve: ${resolves})`, async context => {
      assert.deepEqual(await exportTwice(context, sendsMarkdown, resolves), [rendered, rendered])
    })
  }
}
