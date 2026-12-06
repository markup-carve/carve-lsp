import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_INCLUDE_SETTINGS } from './include-settings.js'
import { newAnalysisCaches, runAnalysisJob, type AnalysisJob } from './analysis-job.js'
import { AnalysisRunner, SupersededError } from './analysis-runner.js'

const workerUrl = new URL('./analysis-worker.js', import.meta.url)

function job(uri: string, source: string): AnalysisJob {
  return {
    uri,
    source,
    lint: {},
    includeGate: { settings: DEFAULT_INCLUDE_SETTINGS, workspaceTrusted: false, workspaceRoots: [], openDocuments: [] },
  }
}

const SAMPLE = [
  '== Title {#top}',
  '',
  'See [Intro](#intro) and [^note].',
  '',
  '[^note]: A note.',
  '',
  '{#top}',
  'Duplicate id above.',
  '',
  '| a | b |',
  '',
].join('\n')

function bigDocument(bytes: number): string {
  const parts: string[] = []
  let size = 0
  for (let i = 0; size < bytes; i++) {
    const block = `== Section ${i} {#s${i}}\n\nParagraph ${i} with _emphasis_, a [link](#s${Math.max(0, i - 1)}) and a footnote[^n${i}].\n\n[^n${i}]: Note ${i}.\n\n- item one\n- item two\n\n`
    parts.push(block)
    size += block.length
  }
  return parts.join('')
}

test('the worker reports what an inline analysis reports', async () => {
  const runner = new AnalysisRunner({ workerUrl })
  try {
    assert.equal(runner.threaded, true)
    const sources = [SAMPLE, '', 'plain text\n', bigDocument(20_000)]
    for (const [index, source] of sources.entries()) {
      const threaded = await runner.analyze(job(`file:///doc${index}.crv`, source))
      const inline = runAnalysisJob(job(`file:///doc${index}.crv`, source), newAnalysisCaches())
      assert.deepEqual(threaded, JSON.parse(JSON.stringify(inline)))
    }
  } finally {
    runner.dispose()
  }
})

test('versioned edit jobs keep worker results identical to fresh analysis', async () => {
  const runner = new AnalysisRunner({ workerUrl })
  const uri = 'file:///versioned.crv'
  let source = '# One\n\nA plain line.\n\n# Two\n\nA <span> tag.\n'
  try {
    await runner.analyze({ ...job(uri, source), version: 1 })
    for (let version = 2; version <= 20; version++) {
      const start = source.indexOf('A plain') + 1
      const edit = { fromVersion: version - 1, toVersion: version, start, end: start, text: 'x',
        startPosition: { line: 2, character: 1 }, endPosition: { line: 2, character: 1 } }
      source = `${source.slice(0, start)}x${source.slice(start)}`
      const actual = await runner.analyze({ ...job(uri, source), version, edit })
      const expected = runAnalysisJob(job(uri, source), newAnalysisCaches())
      assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)), `version ${version}`)
    }
    source += 'z'
    const invalidEdit = { fromVersion: 20, toVersion: 21, start: 0, end: 1_000_000, text: 'z',
      startPosition: { line: 0, character: 0 }, endPosition: { line: 0, character: 0 } }
    const retried = await runner.analyze({ ...job(uri, source), version: 21, edit: invalidEdit })
    assert.deepEqual(retried, JSON.parse(JSON.stringify(runAnalysisJob(job(uri, source), newAnalysisCaches()))))
    source = source.replace('# One', '# Three')
    const inaccurate = { fromVersion: 21, toVersion: 22, start: 2, end: 3, text: 'T',
      startPosition: { line: 0, character: 2 }, endPosition: { line: 0, character: 3 } }
    const corrected = await runner.analyze({ ...job(uri, source), version: 22, edit: inaccurate })
    assert.deepEqual(corrected, JSON.parse(JSON.stringify(runAnalysisJob(job(uri, source), newAnalysisCaches()))))
  } finally {
    runner.dispose()
  }
})

test('large edits send exact unchanged and changed result deltas', async () => {
  const runner = new AnalysisRunner({ workerUrl })
  const uri = 'file:///large-delta.crv'
  let source = bigDocument(70_000)
  const paragraphStart = source.indexOf('Paragraph') + 1
  try {
    await runner.analyze({ ...job(uri, source), version: 1 })
    for (let version = 2; version <= 4; version++) {
      const start = version < 4 ? paragraphStart : source.indexOf('Section')
      const startPosition = version < 4 ? { line: 2, character: 1 } : { line: 0, character: 3 }
      const edit = { fromVersion: version - 1, toVersion: version, start, end: start, text: 'x',
        startPosition, endPosition: startPosition }
      source = `${source.slice(0, start)}x${source.slice(start)}`
      const actual = await runner.analyze({ ...job(uri, source), version, edit })
      const fresh = runAnalysisJob(job(uri, source), newAnalysisCaches())
      assert.deepEqual(actual, JSON.parse(JSON.stringify(fresh)), `version ${version}`)
    }
    source = source.replace('Section', 'Heading')
    const inaccurate = { fromVersion: 4, toVersion: 5, start: 3, end: 4, text: 'X',
      startPosition: { line: 0, character: 3 }, endPosition: { line: 0, character: 4 } }
    const retried = await runner.analyze({ ...job(uri, source), version: 5, edit: inaccurate })
    assert.deepEqual(retried, JSON.parse(JSON.stringify(runAnalysisJob(job(uri, source), newAnalysisCaches()))))
  } finally {
    runner.dispose()
  }
})

test('a queued job is replaced by a newer one for the same document', async () => {
  const runner = new AnalysisRunner({ workerUrl })
  try {
    const running = runner.analyze(job('file:///a.crv', bigDocument(50_000)))
    const stale = runner.analyze(job('file:///b.crv', 'old {#x}\n\n{#x}\nagain\n'))
    const other = runner.analyze(job('file:///c.crv', SAMPLE))
    const fresh = runner.analyze(job('file:///b.crv', 'new text\n'))
    await assert.rejects(stale, SupersededError)
    await running
    assert.deepEqual((await fresh).diagnostics, [])
    assert.ok((await other).diagnostics.length > 0)
  } finally {
    runner.dispose()
  }
})

test('a missing worker script falls back to analyzing inline', async () => {
  const reasons: string[] = []
  const runner = new AnalysisRunner({
    workerUrl: new URL('./no-such-analysis-worker.js', import.meta.url),
    onFallback: (reason) => reasons.push(reason),
  })
  try {
    assert.equal(runner.threaded, false)
    assert.equal(reasons.length, 1)
    const analysis = await runner.analyze(job('file:///doc.crv', SAMPLE))
    assert.deepEqual(analysis, runAnalysisJob(job('file:///doc.crv', SAMPLE), newAnalysisCaches()))
  } finally {
    runner.dispose()
  }
})

test('the event loop keeps turning while the worker analyzes', async () => {
  const runner = new AnalysisRunner({ workerUrl })
  try {
    await runner.analyze(job('file:///warm.crv', SAMPLE))
    const source = bigDocument(400_000)
    const started = performance.now()
    let last = started
    let longest = 0
    const timer = setInterval(() => {
      const now = performance.now()
      longest = Math.max(longest, now - last)
      last = now
    }, 5)
    await runner.analyze(job('file:///big.crv', source))
    clearInterval(timer)
    const finished = performance.now()
    longest = Math.max(longest, finished - last)
    const elapsed = finished - started
    // Inline, the whole analysis would be one block of `elapsed` ms.
    assert.ok(elapsed > 200, `analysis took ${elapsed.toFixed(0)} ms, too short to show anything`)
    assert.ok(longest < elapsed / 2, `longest block ${longest.toFixed(0)} ms of ${elapsed.toFixed(0)} ms`)
  } finally {
    runner.dispose()
  }
})
