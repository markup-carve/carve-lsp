import { createHash } from 'node:crypto'
import type { AnalysisJob, IncludeGate, OpenDocument } from './analysis-job.js'
import type { AnalysisTextEdit } from './position.js'

interface ReusedOpenDocument {
  path: string
  version: number
  fromRoot: true
}

export interface DeltaAnalysisJob extends Omit<AnalysisJob, 'source' | 'version' | 'edit' | 'includeGate'> {
  version: number
  edit: AnalysisTextEdit
  sourceHash: string
  includeGate: Omit<IncludeGate, 'openDocuments'> & { openDocuments: (OpenDocument | ReusedOpenDocument)[] }
}

/** Hash UTF-16 code units, including lone surrogates, so equality means the requested JavaScript string is exact. */
function sourceHash(source: string): string {
  return createHash('sha256').update(source, 'utf16le').digest('hex')
}

export function compactAnalysisJob(job: AnalysisJob): DeltaAnalysisJob | undefined {
  if (job.version === undefined || job.edit === undefined) return undefined
  const openDocuments = job.includeGate.openDocuments.map((open): OpenDocument | ReusedOpenDocument =>
    open.source === job.source ? { path: open.path, version: open.version, fromRoot: true } : open)
  return { uri: job.uri, version: job.version, edit: job.edit, lint: job.lint, sourceHash: sourceHash(job.source),
    includeGate: { ...job.includeGate, openDocuments } }
}

/** A bad or stale edit asks the runner to retry with the full source. */
export function expandAnalysisJob(delta: DeltaAnalysisJob, previous: string): AnalysisJob | undefined {
  const edit = delta.edit
  if (edit.start < 0 || edit.start > edit.end || edit.end > previous.length || delta.version !== edit.toVersion) return undefined
  const source = `${previous.slice(0, edit.start)}${edit.text}${previous.slice(edit.end)}`
  if (sourceHash(source) !== delta.sourceHash) return undefined
  const openDocuments = delta.includeGate.openDocuments.map((open): OpenDocument =>
    'fromRoot' in open ? { path: open.path, version: open.version, source } : open)
  return { uri: delta.uri, source, version: delta.version, edit, lint: delta.lint,
    includeGate: { ...delta.includeGate, openDocuments } }
}
