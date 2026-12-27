import {
  CodeAction,
  CodeActionKind,
  Range,
  TextEdit,
  type Diagnostic,
} from 'vscode-languageserver-types'
import { fix, fixableRules, fixEdits, lint, type LintOptions } from './engine.js'
import { astOffsetToIndex } from './position.js'

export interface MigrationFix {
  rule: string
  /** What the fix replaces: its one edit, or the finding widened to every edit. */
  range: Range
  /** The text that replaces `range`. */
  suggestion: string
}

interface LocatedFix extends MigrationFix {
  /** Where the finding itself starts, which is what its diagnostic reports. */
  at: Range['start']
}

// Engine offsets count UTF-8 bytes of the line-ending-normalized source, so
// positions are computed against the same normalization.
function normalize(source: string): string {
  return source.replace(/\r\n?/g, '\n')
}

const FIXABLE_ON = Object.fromEntries(fixableRules.map((id) => [id, 'on'])) as LintOptions['rules']

/** `wanted` skips a finding before its fix is computed, which verifies the whole source each time. */
function locatedFixes(source: string, wanted?: (rule: string, at: Range['start']) => boolean): LocatedFix[] {
  const norm = normalize(source)
  const position = positions(norm)
  const at = (byte: number) => position(astOffsetToIndex(norm, byte))
  const bytes = new TextEncoder().encode(norm)
  const decoder = new TextDecoder()
  const fixes: LocatedFix[] = []
  for (const finding of lint(norm, { rules: FIXABLE_ON })) {
    if (finding.channel !== 'lint' || finding.file !== undefined || finding.range === undefined) continue
    if (wanted && !wanted(finding.code, at(finding.range.startOffset))) continue
    const edits = fixEdits(norm, finding)
    if (edits === null || edits.length === 0) continue
    const range = finding.range
    const [only] = edits
    if (edits.length === 1 && only) {
      fixes.push({ rule: finding.code, range: Range.create(at(only.startOffset), at(only.endOffset)), suggestion: only.replacement, at: at(range.startOffset) })
      continue
    }
    const start = Math.min(range.startOffset, ...edits.map((edit) => edit.startOffset))
    const end = Math.max(range.endOffset, ...edits.map((edit) => edit.endOffset))
    let suggestion = ''
    let cursor = start
    for (const edit of [...edits].sort((a, b) => a.startOffset - b.startOffset)) {
      suggestion += decoder.decode(bytes.subarray(cursor, edit.startOffset)) + edit.replacement
      cursor = edit.endOffset
    }
    suggestion += decoder.decode(bytes.subarray(cursor, end))
    fixes.push({ rule: finding.code, range: Range.create(at(start), at(end)), suggestion, at: at(range.startOffset) })
  }
  return fixes
}

/** The fix of each finding of a fixable lint rule, every such rule on (as `carve lint --fix` runs them). */
export function migrationFixes(source: string): MigrationFix[] {
  return locatedFixes(source).map(({ rule, range, suggestion }) => ({ rule, range, suggestion }))
}

export function migrationCodeActions(
  uri: string,
  source: string,
  diagnostics: Diagnostic[],
  options?: Omit<LintOptions, 'includes'>,
  only?: string[],
): CodeAction[] {
  const asked = (kind: string) => !only || only.some((entry) => entry === '' || kind === entry || kind.startsWith(`${entry}.`))
  const key = (rule: unknown, at: Range['start']) => `${at.line}:${at.character}:${rule}`
  const reported = new Set(diagnostics.map((diagnostic) => key(diagnostic.code, diagnostic.range.start)))
  const fixes = asked(CodeActionKind.QuickFix) && diagnostics.some(({ code }) => typeof code === 'string' && Object.hasOwn(FIXABLE_ON!, code))
    ? locatedFixes(source, (rule, at) => reported.has(key(rule, at)))
    : []
  const actions: CodeAction[] = []

  for (const diagnostic of diagnostics) {
    if (typeof diagnostic.code !== 'string') continue
    const fix = fixes.find(
      (candidate) =>
        candidate.rule === diagnostic.code &&
        candidate.at.line === diagnostic.range.start.line &&
        candidate.at.character === diagnostic.range.start.character,
    )
    if (!fix) continue

    actions.push({
      title: `Convert to Carve syntax: ${fix.suggestion}`,
      kind: CodeActionKind.QuickFix,
      diagnostics: [diagnostic],
      edit: {
        changes: {
          [uri]: [TextEdit.replace(fix.range, fix.suggestion)],
        },
      },
      isPreferred: true,
    })
  }

  const fixAll = asked(CodeActionKind.SourceFixAll) ? migrationFixAllAction(uri, source, options) : null
  if (fixAll) actions.push(fixAll)

  return actions
}

/**
 * A single source action that rewrites every auto-fixable finding in the
 * document, as `carve lint --fix` does. Offered only when something would
 * change. Ambiguous findings are left in place; they keep their per-diagnostic
 * warning for manual review. `options` are the lint settings, so a rule the
 * settings keep off is not rewritten.
 */
export function migrationFixAllAction(
  uri: string,
  source: string,
  options?: Omit<LintOptions, 'includes'>,
): CodeAction | null {
  const { output, applied } = fix(normalize(source), options)
  if (Object.keys(applied).length === 0) return null

  // The whole-document range. Computed on the normalized text, whose
  // per-line character offsets match the live document (line endings differ
  // only at line breaks, which the positions never index into).
  const norm = normalize(source)
  const fullRange = Range.create({ line: 0, character: 0 }, positions(norm)(norm.length))
  const n = Object.values(applied).reduce((sum, count) => sum + count, 0)
  return {
    title: `Fix all Carve migration collisions (${n})`,
    kind: CodeActionKind.SourceFixAll,
    edit: {
      changes: {
        [uri]: [TextEdit.replace(fullRange, output)],
      },
    },
  }
}

/** Maps offsets of one text to positions, over line starts read once. */
function positions(source: string): (offset: number) => Range['start'] {
  const starts = [0]
  for (let at = source.indexOf('\n'); at >= 0; at = source.indexOf('\n', at + 1)) starts.push(at + 1)
  return (offset) => {
    let low = 0
    let high = starts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (starts[middle]! <= offset) low = middle
      else high = middle - 1
    }
    return { line: low, character: offset - starts[low]! }
  }
}
