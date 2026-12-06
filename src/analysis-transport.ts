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
  includeGate: Omit<IncludeGate, 'openDocuments'> & { openDocuments: (OpenDocument | ReusedOpenDocument)[] }
}

function editedSource(previous: string, edit: AnalysisTextEdit): string | undefined {
  if (edit.start < 0 || edit.start > edit.end || edit.end > previous.length) return undefined
  return `${previous.slice(0, edit.start)}${edit.text}${previous.slice(edit.end)}`
}

/** Only send an edit if it reconstructs the exact source already held by the runner. */
export function compactAnalysisJob(job: AnalysisJob, previous: string): DeltaAnalysisJob | undefined {
  if (job.version === undefined || job.edit === undefined || job.version !== job.edit.toVersion ||
    editedSource(previous, job.edit) !== job.source) return undefined
  const openDocuments = job.includeGate.openDocuments.map((open): OpenDocument | ReusedOpenDocument =>
    open.source === job.source ? { path: open.path, version: open.version, fromRoot: true } : open)
  return { uri: job.uri, version: job.version, edit: job.edit, lint: job.lint,
    includeGate: { ...job.includeGate, openDocuments } }
}

/** A bad or stale edit asks the runner to retry with the full source. */
export function expandAnalysisJob(delta: DeltaAnalysisJob, previous: string): AnalysisJob | undefined {
  if (delta.version !== delta.edit.toVersion) return undefined
  const source = editedSource(previous, delta.edit)
  if (source === undefined) return undefined
  const openDocuments = delta.includeGate.openDocuments.map((open): OpenDocument =>
    'fromRoot' in open ? { path: open.path, version: open.version, source } : open)
  return { uri: delta.uri, source, version: delta.version, edit: delta.edit, lint: delta.lint,
    includeGate: { ...delta.includeGate, openDocuments } }
}
