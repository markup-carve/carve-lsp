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

test('one thousand generated edit sequences match fresh full analysis byte for byte', () => {
  const caches = newAnalysisCaches()
  const bases = [
    '# A {#a}\n\nText 😀 and </#missing>.\n\n|= Name |= Qty |\n| a | 1 |\n',
    '::: note\n## Nested\n- first\n- second\n:::\n\n[^n]: Note.\n',
    '```js\nconst x = 1\n```\n\n{aligns="left,right,center"}\n| a | b |\n',
    '> Quote\n> ::: warning\n> body\n> :::\n\nA[^n].\n',
  ]
  const inserts = ['x', '😀', '\n', '| c |', ':::', '{#id}', '- item\n', '']
  let seed = 0x670
  const random = (limit: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % limit
  }
  const position = (source: string, index: number) => {
    const before = source.slice(0, index)
    return { line: before.split('\n').length - 1, character: index - before.lastIndexOf('\n') - 1 }
  }
  for (let sequence = 0; sequence < 1000; sequence++) {
    const documentUri = `file:///incremental-${sequence}.crv`
    let source = bases[random(bases.length)]!
    const run = (version: number, edit?: AnalysisJob['edit']) =>
      runAnalysisJob({ uri: documentUri, source, version, edit, lint: {}, includeGate: gate }, caches)
    run(1)
    for (let edit = 0; edit < 3; edit++) {
      const start = random(source.length + 1)
      const end = start + random(Math.min(3, source.length - start) + 1)
      const text = inserts[random(inserts.length)]!
      const change = { fromVersion: edit + 1, toVersion: edit + 2, start, end, text,
        startPosition: position(source, start), endPosition: position(source, end) }
      source = source.slice(0, start) + text + source.slice(end)
      assert.equal(JSON.stringify(run(edit + 2, change)), JSON.stringify(analyzeCarve(source, { uri: documentUri })),
        `sequence ${sequence}, edit ${edit}`)
    }
  }
})
