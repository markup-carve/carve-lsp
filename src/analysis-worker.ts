// Worker entry: runs analyses off the server's event loop, one at a time, in
// the order the AnalysisRunner posts them.
import { parentPort } from 'node:worker_threads'
import { newAnalysisCaches, runAnalysisJob, type AnalysisJob } from './analysis-job.js'
import { diffAnalysis } from './analysis-delta.js'
import { expandAnalysisJob } from './analysis-transport.js'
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
    let job: AnalysisJob | undefined
    if (message.delta) {
      if (old === undefined || old.version !== message.job.edit.fromVersion) {
        parentPort!.postMessage({ id: message.id, retry: true } satisfies WorkerResponse)
        return
      }
      job = expandAnalysisJob(message.job, old.source)
    } else job = message.job
    if (job === undefined) {
      parentPort!.postMessage({ id: message.id, retry: true } satisfies WorkerResponse)
      return
    }
    const analysis = runAnalysisJob(job, caches)
    if (job.version !== undefined) {
      previous.delete(job.uri)
      previous.set(job.uri, { source: job.source, version: job.version, analysis })
      if (previous.size > 64) {
        const oldest = previous.keys().next().value
        if (oldest !== undefined) previous.delete(oldest)
      }
    }
    const delta = message.delta && old !== undefined ? diffAnalysis(old.analysis, analysis) : undefined
    response = delta === undefined || old === undefined ? { id: message.id, analysis }
      : { id: message.id, delta, baseVersion: old.version }
  } catch (error) {
    response = { id: message.id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) }
  }
  parentPort!.postMessage(response)
})
