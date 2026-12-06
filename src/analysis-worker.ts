// Worker entry: runs analyses off the server's event loop, one at a time, in
// the order the AnalysisRunner posts them.
import { parentPort } from 'node:worker_threads'
import { newAnalysisCaches, runAnalysisJob } from './analysis-job.js'
import { diffAnalysis } from './analysis-delta.js'
import type { Analysis } from './analyze.js'
import type { WorkerRequest, WorkerResponse } from './analysis-runner.js'

const caches = newAnalysisCaches()
const previous = new Map<string, { source: string; version: number; analysis: Analysis }>()

parentPort?.on('message', (message: WorkerRequest) => {
  if (message.type === 'invalidate') {
    caches.sources.invalidate(message.path)
    caches.parses.invalidate(message.path)
    caches.lint.clear()
    caches.ranges.clear()
    caches.bytes.clear()
    caches.versions.clear()
    previous.clear()
    return
  }
  let response: WorkerResponse
  try {
    const old = previous.get(message.job.uri)
    if (message.delta && (old === undefined || message.job.edit === undefined ||
      old.version !== message.job.edit.fromVersion || message.job.version !== message.job.edit.toVersion ||
      message.job.edit.start < 0 || message.job.edit.start > message.job.edit.end ||
      message.job.edit.end > old.source.length)) {
      parentPort!.postMessage({ id: message.id, retry: true } satisfies WorkerResponse)
      return
    }
    const source = message.delta ? old!.source.slice(0, message.job.edit!.start) + message.job.edit!.text +
      old!.source.slice(message.job.edit!.end) : message.job.source
    const analysis = runAnalysisJob({ ...message.job, source }, caches)
    if (message.job.version !== undefined) {
      previous.delete(message.job.uri)
      previous.set(message.job.uri, { source, version: message.job.version, analysis })
      if (previous.size > 64) previous.delete(previous.keys().next().value!)
    }
    const delta = message.delta && old !== undefined ? diffAnalysis(old.analysis, analysis) : undefined
    response = delta === undefined ? { id: message.id, analysis } : { id: message.id, delta, baseVersion: old!.version }
  } catch (error) {
    response = { id: message.id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) }
  }
  parentPort!.postMessage(response)
})
