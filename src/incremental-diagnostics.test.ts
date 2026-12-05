import assert from 'node:assert/strict'
import test from 'node:test'
import { analyzeCarve } from './analyze.js'
import { newAnalysisCaches, runAnalysisJob, type AnalysisJob } from './analysis-job.js'
import { DEFAULT_INCLUDE_SETTINGS } from './include-settings.js'

const uri = 'file:///incremental.crv'
const gate = { settings: DEFAULT_INCLUDE_SETTINGS, workspaceTrusted: false, workspaceRoots: [], openDocuments: [] }

function job(source: string, upgrade = false): AnalysisJob {
  return { uri, source, lint: upgrade ? { upgrade: true } : {}, includeGate: gate }
}

test('diagnostics and structure match fresh analysis across edits and setting changes', () => {
  const caches = newAnalysisCaches()
  const sources = [
    '= One\n\nA <span> tag.\n\n```js\nx\n  ```\n',
    '= One\n\n🙂 Added.\n\nA <span> tag.\n\n```js\nx\n  ```\n',
    '= One\n\n🙂 Added.\n\nA <span> tag.\n\n```js\ny\n  ```\n',
    '= One\n\nA <span> tag.\n\n```js\ny\n  ```\n',
  ]
  for (const source of sources) {
    assert.deepEqual(runAnalysisJob(job(source), caches), analyzeCarve(source, { uri }))
    assert.equal(caches.lint.size, 1)
  }
  const earlier = caches.lint.get(uri)?.session
  assert.deepEqual(runAnalysisJob(job(sources.at(-1)!, true), caches),
    analyzeCarve(sources.at(-1)!, { uri, lint: { upgrade: true } }))
  assert.notEqual(caches.lint.get(uri)?.session, earlier)
})
