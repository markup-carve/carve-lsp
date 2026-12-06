import { isDeepStrictEqual } from 'node:util'
import type { Analysis } from './analyze.js'

interface ArrayPatch<T> {
  prefix: number
  removed: number
  inserted: T[]
}

export interface AnalysisDelta {
  diagnostics: ArrayPatch<Analysis['diagnostics'][number]>
  symbols: ArrayPatch<Analysis['symbols'][number]>
  dependencies: ArrayPatch<Analysis['dependencies'][number]>
  includedSymbols: ArrayPatch<Analysis['includedSymbols'][number]>
}

/** An unchanged analysis needs only four array lengths on the wire. */
export function identicalAnalysisDelta(analysis: Analysis): AnalysisDelta {
  return {
    diagnostics: { prefix: analysis.diagnostics.length, removed: 0, inserted: [] },
    symbols: { prefix: analysis.symbols.length, removed: 0, inserted: [] },
    dependencies: { prefix: analysis.dependencies.length, removed: 0, inserted: [] },
    includedSymbols: { prefix: analysis.includedSymbols.length, removed: 0, inserted: [] },
  }
}

function patchArray<T>(before: readonly T[], after: readonly T[]): ArrayPatch<T> {
  let prefix = 0
  while (prefix < before.length && prefix < after.length && isDeepStrictEqual(before[prefix], after[prefix])) prefix++
  let oldEnd = before.length
  let newEnd = after.length
  while (oldEnd > prefix && newEnd > prefix && isDeepStrictEqual(before[oldEnd - 1], after[newEnd - 1])) {
    oldEnd--
    newEnd--
  }
  return { prefix, removed: oldEnd - prefix, inserted: after.slice(prefix, newEnd) }
}

function applyArray<T>(before: readonly T[], patch: ArrayPatch<T>): T[] {
  return [...before.slice(0, patch.prefix), ...patch.inserted, ...before.slice(patch.prefix + patch.removed)]
}

/** Use a delta only when most result entries stay identical. */
export function diffAnalysis(before: Analysis, after: Analysis): AnalysisDelta | undefined {
  const delta: AnalysisDelta = {
    diagnostics: patchArray(before.diagnostics, after.diagnostics),
    symbols: patchArray(before.symbols, after.symbols),
    dependencies: patchArray(before.dependencies, after.dependencies),
    includedSymbols: patchArray(before.includedSymbols, after.includedSymbols),
  }
  const total = after.diagnostics.length + after.symbols.length + after.dependencies.length + after.includedSymbols.length
  const sent = delta.diagnostics.inserted.length + delta.symbols.inserted.length +
    delta.dependencies.inserted.length + delta.includedSymbols.inserted.length
  return total > 0 && sent * 4 < total * 3 ? delta : undefined
}

export function applyAnalysisDelta(before: Analysis, delta: AnalysisDelta): Analysis {
  return {
    diagnostics: applyArray(before.diagnostics, delta.diagnostics),
    symbols: applyArray(before.symbols, delta.symbols),
    dependencies: applyArray(before.dependencies, delta.dependencies),
    includedSymbols: applyArray(before.includedSymbols, delta.includedSymbols),
  }
}
