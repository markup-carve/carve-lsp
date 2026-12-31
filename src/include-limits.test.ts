import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { analyzeCarve } from './analyze.js'
import { parseWithDiagnostics } from './engine.js'
import { readIncludeSettings } from './include-settings.js'
import { ENGINE_MAX_BYTES, ENGINE_MAX_DEPTH, ENGINE_MAX_INCLUDES, resolveIncludes, v2IncludeConfig } from './includes.js'
import { LspStdioClient } from './lsp-stdio-client.js'

const serverPath = fileURLToPath(new URL('./server.js', import.meta.url))
const SOURCE = '**b**\n\n{{ child.crv }}\n'

const read = (includes: Record<string, unknown>) => {
  const logged: string[] = []
  return { settings: readIncludeSettings({ carve: { includes } }, (message) => logged.push(message)), logged }
}

test('the ceilings are the ones the engine enforces', () => {
  const run = (limits: { bytes?: number; depth?: number }) => () =>
    parseWithDiagnostics('x', { includes: { resolver: () => ({ error: 'not-found' }), ...limits } })
  assert.doesNotThrow(run({ bytes: ENGINE_MAX_BYTES, depth: ENGINE_MAX_DEPTH }))
  assert.throws(run({ bytes: ENGINE_MAX_BYTES + 1 }))
  assert.throws(run({ depth: ENGINE_MAX_DEPTH + 1 }))
  const refused = (count: number) => parseWithDiagnostics('{{ child.crv }}\n\n'.repeat(count), { includes: { resolver: () => ({ text: 'c\n', id: 'child.crv' }) } })
    .diagnostics.filter((entry) => entry.code === 'include-budget').length
  assert.equal(refused(ENGINE_MAX_INCLUDES), 0)
  assert.equal(refused(ENGINE_MAX_INCLUDES + 1), 1)
})

test('a limit above its ceiling counts as the ceiling and is logged', () => {
  assert.deepEqual(read(JSON.parse('{"maxBytes":1e999}')).logged,
    ['Carve: carve.includes.maxBytes is Infinity, above the maximum; using 8388608.'])
  assert.deepEqual(read({ maxBytes: 8388609, maxDepth: 100, maxResolverCalls: 2000 }), {
    settings: { enabled: 'auto', maxBytes: 8388608, maxDepth: 16, maxResolverCalls: 1000 },
    logged: [
      'Carve: carve.includes.maxDepth is 100, above the maximum; using 16.',
      'Carve: carve.includes.maxBytes is 8388609, above the maximum; using 8388608.',
      'Carve: carve.includes.maxResolverCalls is 2000, above the maximum; using 1000.',
    ],
  })
})

test('a limit that is not a whole number from 0 up is ignored and logged', () => {
  for (const name of ['maxDepth', 'maxBytes', 'maxResolverCalls']) {
    for (const value of [-1, 0.5, 1.5, '4', true]) {
      assert.deepEqual(read({ [name]: value }), {
        settings: { enabled: 'auto' },
        logged: [`Carve: ignoring carve.includes.${name} because ${JSON.stringify(value)} is not a whole number of 0 or more; using the default.`],
      })
    }
  }
})

test('a usable or unset limit is taken as given and logs nothing', () => {
  assert.deepEqual(read({ maxDepth: 0, maxBytes: 8388608, maxResolverCalls: 1000 }), {
    settings: { enabled: 'auto', maxDepth: 0, maxBytes: 8388608, maxResolverCalls: 1000 }, logged: [],
  })
  assert.deepEqual(read({ maxDepth: null, maxBytes: undefined }), { settings: { enabled: 'auto' }, logged: [] })
})

test('limits given to the library directly cannot stop the analysis either', () => {
  const resolver = () => ({ ok: true as const, id: '/child.crv', source: 'child\n', bytes: 6 })
  for (const limits of [
    { maxBytes: 8388609 }, { maxBytes: -1 }, { maxBytes: 0.5 }, { maxBytes: NaN }, { maxBytes: Infinity },
    { maxDepth: 1.5 }, { maxDepth: -1 }, { maxDepth: 100 }, { maxResolverCalls: -1 }, { maxResolverCalls: NaN },
  ]) {
    const includes = { resolver, sourcePath: '/main.crv', ...limits }
    assert.deepEqual(analyzeCarve(SOURCE, { includes }).diagnostics.map((entry) => entry.code),
      ['markdown-strong-double-star'], JSON.stringify(limits))
    assert.deepEqual(resolveIncludes(SOURCE, includes).documents.map((child) => child.id), ['/child.crv'], JSON.stringify(limits))
  }
  assert.equal(v2IncludeConfig({ resolver, maxBytes: 10 })?.bytes, 10)
  const many = '{{ child.crv }}\n\n'.repeat(1005)
  for (const maxResolverCalls of [undefined, 1000, 2000, Infinity]) {
    const { warnings } = resolveIncludes(many, { resolver, sourcePath: '/main.crv', maxResolverCalls })
    assert.deepEqual(warnings.map((warning) => warning.rule), Array(5).fill('include-budget'), String(maxResolverCalls))
  }
})

test('the server publishes diagnostics and logs the limit it did not take', async () => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'carve-lsp-limits-')))
  test.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(path.join(directory, 'main.crv'), SOURCE)
  writeFileSync(path.join(directory, 'child.crv'), 'child\n')
  const uri = pathToFileURL(path.join(directory, 'main.crv')).href
  const rootUri = pathToFileURL(directory).href
  const observe = async (limits: Record<string, unknown>) => {
    const client = LspStdioClient.spawnServer(serverPath, directory)
    await client.request('initialize', {
      processId: null, capabilities: {}, rootUri, workspaceFolders: [{ uri: rootUri, name: 'ws' }],
      initializationOptions: { carve: { includes: { enabled: 'on', ...limits } } },
    })
    client.notify('initialized', {})
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'carve', version: 1, text: SOURCE } })
    const report = await client.request('textDocument/diagnostic', { textDocument: { uri } }) as { items: Array<{ code?: unknown }> }
    const logs = client.logMessages().filter((message) => message.includes('carve.includes.'))
    await client.stop()
    return { codes: report.items.map((item) => item.code), logs: logs.length }
  }
  const cases = [{ maxBytes: 8388609 }, { maxBytes: -1 }, { maxBytes: 0.5 }, { maxDepth: 1.5 }]
  const seen = await Promise.all([...cases, { maxBytes: 8388608 }].map(observe))
  assert.deepEqual(seen.slice(0, -1), cases.map(() => ({ codes: ['markdown-strong-double-star'], logs: 1 })))
  assert.deepEqual(seen.at(-1), { codes: ['markdown-strong-double-star'], logs: 0 })
})
