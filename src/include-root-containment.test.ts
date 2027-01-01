/**
 * End-to-end containment: what the BUILT SERVER does with the `includeRoot` a
 * client sends it, measured over stdio on a real tree.
 *
 * The defect this pins is not that a bad root is accepted - it is that a bad
 * root RESOLVES A FILE OUTSIDE THE WORKSPACE. `realpathSync('')` returns the
 * process working directory and does not throw, so a client forwarding an
 * unset editor setting roots containment wherever the server happens to have
 * been spawned. Measured on the bundled server from a workspace subdirectory
 * (markup-carve/intellij-carve#130), a blank root resolved a target two levels
 * above the workspace that the same server refused with the key omitted.
 *
 * So every assertion here goes through `textDocument/definition` and
 * `textDocument/diagnostic` on a running server, not through the settings
 * reader. A test that only asserts the reader drops a blank string proves the
 * guard exists; it cannot tell a guard that holds from includes being switched
 * off, which is a separate defect this file also pins (a whitespace-only root
 * used to disable the capability outright, because `realpathSync('   ')`
 * throws).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LspStdioClient } from './lsp-stdio-client.js'

const serverPath = fileURLToPath(new URL('./server.js', import.meta.url))

const OUTSIDE_DOC = '{{ ../../outside/secret.crv }}\n'
const INSIDE_DOC = '{{ ../shared/note.crv }}\n'

interface Tree {
  project: string
  workspace: string
  outsideDoc: string
  insideDoc: string
  secret: string
  note: string
}

/**
 * The layout the measurement used: the server is spawned from the PROJECT
 * directory, the way an editor spawns a bundled server from the project it
 * opened, while the workspace folder it reports is a subdirectory of it. The
 * escape target sits between the two - inside the working directory, outside
 * the workspace - so rooting at the working directory is observable and
 * rooting at the workspace is not merely "narrower", it is correct.
 */
function tree(): Tree {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'carve-lsp-root-')))
  const project = path.join(base, 'project')
  const workspace = path.join(project, 'ws')
  mkdirSync(path.join(workspace, 'deep'), { recursive: true })
  mkdirSync(path.join(workspace, 'shared'), { recursive: true })
  mkdirSync(path.join(project, 'outside'), { recursive: true })
  const outsideDoc = path.join(workspace, 'deep', 'main.crv')
  const insideDoc = path.join(workspace, 'deep', 'neighbor.crv')
  const secret = path.join(project, 'outside', 'secret.crv')
  const note = path.join(workspace, 'shared', 'note.crv')
  writeFileSync(outsideDoc, OUTSIDE_DOC)
  writeFileSync(insideDoc, INSIDE_DOC)
  writeFileSync(secret, '# Secret\n\nNot for the workspace.\n')
  writeFileSync(note, '# Note\n\nA neighbor inside the workspace.\n')
  test.after(() => rmSync(base, { recursive: true, force: true }))
  return { project, workspace, outsideDoc, insideDoc, secret, note }
}

interface Observation {
  /** Canonical path the include resolved to, or undefined when it did not. */
  target?: string
  /** Published include diagnostic codes, in order. */
  codes: string[]
}

interface Session {
  tree: Tree
  outside: Observation
  inside: Observation
  logs: string[]
}

async function observe(
  client: LspStdioClient,
  documentPath: string,
  text: string,
): Promise<Observation> {
  const uri = pathToFileURL(documentPath).toString()
  client.notify('textDocument/didOpen', {
    textDocument: { uri, languageId: 'carve', version: 1, text },
  })
  const report = (await client.request('textDocument/diagnostic', {
    textDocument: { uri },
  })) as { items?: Array<{ code?: unknown }> }
  const definition = (await client.request('textDocument/definition', {
    textDocument: { uri },
    // Inside the directive, past its opening braces.
    position: { line: 0, character: 5 },
  })) as { uri?: string } | null
  const codes = (report.items ?? [])
    .map((item) => String(item.code ?? ''))
    .filter((code) => code.startsWith('include'))
  return {
    ...(definition?.uri === undefined ? {} : { target: fileURLToPath(definition.uri) }),
    codes,
  }
}

/** Drive one server, configured from a fresh tree, over both documents. */
async function session(
  settings: (built: Tree) => Record<string, unknown>,
): Promise<Session> {
  const built = tree()
  const includes = settings(built)
  const client = LspStdioClient.spawnServer(serverPath, built.project)
  const workspaceUri = pathToFileURL(built.workspace).toString()
  await client.request('initialize', {
    processId: null,
    capabilities: {},
    rootUri: workspaceUri,
    workspaceFolders: [{ uri: workspaceUri, name: 'ws' }],
    initializationOptions: { workspaceTrusted: true, carve: { includes } },
  })
  client.notify('initialized', {})
  const outside = await observe(client, built.outsideDoc, OUTSIDE_DOC)
  const inside = await observe(client, built.insideDoc, INSIDE_DOC)
  const logs = client.logMessages().filter((message) => message.includes('includeRoot'))
  await client.stop()
  return { tree: built, outside, inside, logs }
}

const blank = await session(() => ({ enabled: 'on', includeRoot: '' }))
const whitespace = await session(() => ({ enabled: 'on', includeRoot: '   ' }))
const relative = await session(() => ({ enabled: 'on', includeRoot: '.' }))
const relativeEscape = await session(() => ({ enabled: 'on', includeRoot: '..' }))
const relativeNarrow = await session(() => ({ enabled: 'on', includeRoot: 'deep' }))
const relativeMissing = await session(() => ({ enabled: 'on', includeRoot: 'nowhere' }))
const omitted = await session(() => ({ enabled: 'on' }))
const absoluteWide = await session((built) => ({ enabled: 'on', includeRoot: built.project }))
const absoluteNarrow = await session((built) => ({
  enabled: 'on',
  includeRoot: path.join(built.workspace, 'deep'),
}))

test('a blank includeRoot does not resolve a target outside the workspace', () => {
  assert.equal(blank.outside.target, undefined)
})

test('a blank includeRoot refuses that target as a denial, not a missing file', () => {
  assert.deepEqual(blank.outside.codes, ['include-denied'])
})

test('a blank includeRoot still resolves a target INSIDE the workspace', () => {
  // Without this, "no leak" would also be satisfied by includes being off.
  assert.equal(blank.inside.target, blank.tree.note)
})

test('a blank includeRoot is reported as ignored rather than silently dropped', () => {
  assert.deepEqual(blank.logs, [
    'Carve: ignoring carve.includes.includeRoot because it is blank; falling back to the workspace root.',
  ])
})

test('a whitespace-only includeRoot does not resolve a target outside the workspace', () => {
  assert.equal(whitespace.outside.target, undefined)
})

test('a whitespace-only includeRoot leaves includes WORKING, not switched off', () => {
  // It used to throw out of `realpathSync` and yield no resolver at all, so
  // the capability vanished silently instead of falling back.
  assert.equal(whitespace.inside.target, whitespace.tree.note)
})

test('a relative includeRoot does not resolve a target outside the workspace', () => {
  assert.equal(relative.outside.target, undefined)
})

test('a relative includeRoot that names a workspace directory logs nothing', () => {
  assert.deepEqual(relative.logs, [])
})

test('a relative includeRoot narrows the root to that directory', () => {
  assert.equal(relativeNarrow.inside.target, undefined)
  assert.deepEqual(relativeNarrow.inside.codes, ['include-denied'])
  assert.deepEqual(relativeNarrow.logs, [])
})

test('a relative includeRoot that names no directory turns includes off with a warning', () => {
  assert.equal(relativeMissing.inside.target, undefined)
  assert.deepEqual(relativeMissing.inside.codes, [])
  assert.match(relativeMissing.logs[0]!, /includes are off/)
  assert.equal(relativeMissing.logs.length, 1)
  assert.match(relativeMissing.logs[0]!, /relative \("nowhere"\) and names no directory in the workspace folder/)
})

test('a relative includeRoot naming a parent does not widen the root either', () => {
  assert.equal(relativeEscape.outside.target, undefined)
  assert.equal(relativeEscape.inside.target, undefined)
  assert.match(relativeEscape.logs.join(), /leaves the workspace folder/)
})

test('a relative includeRoot still resolves a target inside the workspace', () => {
  assert.equal(relative.inside.target, relative.tree.note)
})

test('CONTROL: an omitted includeRoot still refuses the outside target', () => {
  assert.deepEqual(omitted.outside.codes, ['include-denied'])
})

test('CONTROL: an omitted includeRoot still resolves the inside target', () => {
  assert.equal(omitted.inside.target, omitted.tree.note)
})

test('CONTROL: an omitted includeRoot logs nothing about includeRoot', () => {
  assert.deepEqual(omitted.logs, [])
})

test('CONTROL: an absolute includeRoot wider than the workspace is still honored', () => {
  // The fix drops ambiguous roots; it does not clamp an explicit one. A host
  // that deliberately names a root above the workspace still gets it.
  assert.equal(absoluteWide.outside.target, absoluteWide.tree.secret)
})

test('CONTROL: an absolute includeRoot narrower than the workspace is still honored', () => {
  assert.deepEqual(absoluteNarrow.inside.codes, ['include-denied'])
})

test('CONTROL: an honored absolute includeRoot logs nothing about includeRoot', () => {
  assert.deepEqual(absoluteWide.logs, [])
})

test('a relative includeRoot that goes away stays off across a settings change, and comes back with the directory', async (context) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'carve-lsp-root-')))
  test.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(path.join(dir, 'book'))
  const text = '{{ out.crv }}\n\n{{ book/in.crv }}\n'
  const uri = pathToFileURL(path.join(dir, 'main.crv')).href
  writeFileSync(path.join(dir, 'main.crv'), text)
  writeFileSync(path.join(dir, 'out.crv'), 'Out.\n')
  writeFileSync(path.join(dir, 'book/in.crv'), 'In.\n')
  const carve = { includes: { enabled: 'on', includeRoot: 'book' } }
  const client = LspStdioClient.spawnServer(serverPath)
  context.after(() => client.stop())
  await client.request('initialize', {
    processId: null, capabilities: {}, rootUri: pathToFileURL(dir).href,
    workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'ws' }], initializationOptions: { carve },
  })
  client.notify('initialized', {})
  client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'carve', version: 1, text } })
  const target = async (line: number) =>
    (await client.request('textDocument/definition', { textDocument: { uri }, position: { line, character: 5 } }) as { uri?: string } | null)?.uri
  const codes = async () => ((await client.request('textDocument/diagnostic', { textDocument: { uri } })) as { items: Array<{ code?: unknown }> })
    .items.map((item) => String(item.code)).filter((code) => code.startsWith('include'))
  const preview = () => client.request('workspace/executeCommand', { command: 'carve.previewHtml', arguments: [uri] })
  const inside = pathToFileURL(path.join(dir, 'book/in.crv')).href
  const moved = (type: number) => client.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: inside, type }] })

  assert.deepEqual([await target(0), await target(2)], [undefined, inside])
  assert.deepEqual(await codes(), ['include-denied'])
  renameSync(path.join(dir, 'book'), path.join(dir, 'gone'))
  moved(3)
  assert.equal(await target(0), undefined)
  assert.deepEqual(await codes(), [])
  client.notify('workspace/didChangeConfiguration', { settings: { carve } })
  assert.equal(await target(0), undefined)
  assert.match(String(await preview()), /\{\{ out\.crv \}\}/)
  renameSync(path.join(dir, 'gone'), path.join(dir, 'book'))
  moved(1)
  assert.deepEqual([await target(0), await target(2)], [undefined, inside])
  assert.deepEqual(await codes(), ['include-denied'])
})

test('a relative includeRoot that is missing at the start is watched, and the first one that appears is kept', async (context) => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'carve-lsp-root-')))
  test.after(() => rmSync(dir, { recursive: true, force: true }))
  const text = '{{ out.crv }}\n'
  const uri = pathToFileURL(path.join(dir, 'main.crv')).href
  writeFileSync(path.join(dir, 'main.crv'), text)
  const client = LspStdioClient.spawnServer(serverPath)
  context.after(() => client.stop())
  await client.request('initialize', {
    processId: null, capabilities: {}, rootUri: pathToFileURL(dir).href,
    workspaceFolders: [{ uri: pathToFileURL(dir).href, name: 'ws' }],
    initializationOptions: { carve: { includes: { enabled: 'on', includeRoot: 'parts/book' } } },
  })
  client.notify('initialized', {})
  client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'carve', version: 1, text } })
  const codes = async () => ((await client.request('textDocument/diagnostic', { textDocument: { uri } })) as { items: Array<{ code?: unknown }> })
    .items.map((item) => String(item.code)).filter((code) => code.startsWith('include'))
  assert.deepEqual(await codes(), [])

  type Registration = { registrations: Array<{ registerOptions?: { watchers?: Array<{ globPattern: unknown }> } }> }
  const watched = client.notifications.filter((item) => item.method === 'client/registerCapability')
    .flatMap((item) => (item.params as Registration).registrations).flatMap((entry) => entry.registerOptions?.watchers ?? [])
  const baseUri = pathToFileURL(dir).href
  for (const pattern of ['parts', 'parts/book']) {
    assert.ok(watched.some(({ globPattern }) => JSON.stringify(globPattern) === JSON.stringify({ baseUri, pattern })), pattern)
  }
  const changed = (name: string, type: number) =>
    client.notify('workspace/didChangeWatchedFiles', { changes: [{ uri: pathToFileURL(path.join(dir, name)).href, type }] })

  // An empty directory is enough: the include is now refused instead of ignored.
  mkdirSync(path.join(dir, 'parts/book'), { recursive: true })
  changed('parts', 1)
  assert.deepEqual(await codes(), ['include-denied'])
  renameSync(path.join(dir, 'parts'), path.join(dir, 'gone'))
  changed('parts', 3)
  assert.deepEqual(await codes(), [])
  // Another directory under that name is not the root that was kept.
  mkdirSync(path.join(dir, 'parts'))
  symlinkSync(path.join(dir, 'gone'), path.join(dir, 'parts/book'))
  changed('parts/book', 1)
  assert.deepEqual(await codes(), [])
})
