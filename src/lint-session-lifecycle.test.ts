import assert from 'node:assert/strict'
import test from 'node:test'
import { analyzeCarve } from './analyze.js'
import { newAnalysisCaches, runAnalysisJob, type AnalysisJob } from './analysis-job.js'
import { DEFAULT_INCLUDE_SETTINGS } from './include-settings.js'

function job(uri: string): AnalysisJob {
  return { uri, source: '= Title\n\nA <span> tag.\n', lint: {},
    includeGate: { settings: DEFAULT_INCLUDE_SETTINGS, workspaceTrusted: false, workspaceRoots: [], openDocuments: [] } }
}

test('lint sessions for untitled documents stay bounded and recently used sessions survive', () => {
  const caches = newAnalysisCaches()
  for (let index = 0; index < 64; index++) runAnalysisJob(job(`untitled:doc-${index}`), caches)
  const first = caches.lint.get('untitled:doc-0')?.session
  assert.ok(first)
  assert.deepEqual(runAnalysisJob(job('untitled:doc-0'), caches),
    analyzeCarve(job('untitled:doc-0').source, { uri: 'untitled:doc-0' }))
  assert.equal(caches.lint.get('untitled:doc-0')?.session, first)
  runAnalysisJob(job('untitled:doc-64'), caches)
  assert.equal(caches.lint.size, 64)
  assert.equal(caches.lint.has('untitled:doc-1'), false)
  assert.equal(caches.lint.get('untitled:doc-0')?.session, first)
})
