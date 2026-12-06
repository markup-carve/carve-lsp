import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_INCLUDE_SETTINGS } from './include-settings.js'
import { compactAnalysisJob, expandAnalysisJob } from './analysis-transport.js'
import type { AnalysisJob } from './analysis-job.js'

test('delta jobs verify the exact source and reuse matching open-buffer content', () => {
  const before = '# Old\n'
  const source = '# New\n'
  const job: AnalysisJob = {
    uri: 'file:///doc.crv', source, version: 2,
    edit: { fromVersion: 1, toVersion: 2, start: 2, end: 5, text: 'New',
      startPosition: { line: 0, character: 2 }, endPosition: { line: 0, character: 5 } },
    lint: {},
    includeGate: { settings: DEFAULT_INCLUDE_SETTINGS, workspaceTrusted: true, workspaceRoots: ['/'],
      openDocuments: [{ path: '/doc.crv', version: 2, source }, { path: '/other.crv', version: 4, source: '# Other\n' }] },
  }
  const compact = compactAnalysisJob(job, before)
  assert.ok(compact)
  const first = compact.includeGate.openDocuments[0]
  assert.ok(first)
  assert.equal('source' in first, false)
  assert.deepEqual(expandAnalysisJob(compact, before), job)
  assert.equal(compactAnalysisJob(job, 'X Old\n'), undefined)
})
