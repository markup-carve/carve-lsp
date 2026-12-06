// Worker entry: runs analyses off the server's event loop, one at a time, in
// the order the AnalysisRunner posts them.
import { parentPort } from 'node:worker_threads'
import { newAnalysisCaches, runAnalysisJob, type AnalysisJob } from './analysis-job.js'
import { diffAnalysis, identicalAnalysisDelta, type AnalysisDelta } from './analysis-delta.js'
import { expandAnalysisJob } from './analysis-transport.js'
import type { Analysis } from './analyze.js'
import type { WorkerRequest, WorkerResponse } from './analysis-runner.js'

const caches = newAnalysisCaches()
const previous = new Map<string, { source: string; version: number; analysis: Analysis; signature?: string }>()
const port = parentPort
if (port === null) throw new Error('analysis worker requires a parent port')

port.on('message', (message: WorkerRequest) => {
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
  if (!message.delta && message.job.source.length < 64 * 1024) {
    try {
      port.postMessage({ id: message.id, analysis: runAnalysisJob(message.job, caches) } satisfies WorkerResponse)
    } catch (error) {
      const response: WorkerResponse = {
        id: message.id, error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      }
      port.postMessage(response)
    }
    return
  }
  let response: WorkerResponse
  try {
    const old = previous.get(message.job.uri)
    let job: AnalysisJob | undefined
    if (message.delta) {
      if (old === undefined || old.version !== message.job.edit.fromVersion) {
        port.postMessage({ id: message.id, retry: true } satisfies WorkerResponse)
        return
      }
      job = expandAnalysisJob(message.job, old.source)
    } else job = message.job
    if (job === undefined) {
      port.postMessage({ id: message.id, retry: true } satisfies WorkerResponse)
      return
    }
    const analysis = runAnalysisJob(job, caches)
    const signature = message.delta ? JSON.stringify(analysis) : undefined
    if (job.version !== undefined && job.source.length >= 64 * 1024) {
      previous.delete(job.uri)
      previous.set(job.uri, { source: job.source, version: job.version, analysis, signature })
      if (previous.size > 64) {
        const oldest = previous.keys().next().value
        if (oldest !== undefined) previous.delete(oldest)
      }
    }
    let delta: AnalysisDelta | undefined
    if (message.delta && old !== undefined) {
      const oldSignature = old.signature ?? JSON.stringify(old.analysis)
      delta = signature !== undefined && oldSignature === signature
        ? identicalAnalysisDelta(analysis) : diffAnalysis(old.analysis, analysis)
    }
    response = delta === undefined || old === undefined ? { id: message.id, analysis }
      : { id: message.id, delta, baseVersion: old.version }
  } catch (error) {
    response = { id: message.id, error: error instanceof Error ? (error.stack ?? error.message) : String(error) }
  }
  port.postMessage(response)
})
