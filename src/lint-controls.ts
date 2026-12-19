import { walkNodes } from './ast-walk.js'
import { astColumnToCharacter } from './position.js'

/**
 * Lint control comments (C2-B-215, C2-B-216) for findings the server reports
 * itself. Controls are read from the AST's line comments, so text of the same
 * shape in code, raw content or a comment block controls nothing.
 */
interface Control {
  keyword: 'carve-lint-disable-line' | 'carve-lint-disable-next-line' | 'carve-lint-disable' | 'carve-lint-enable'
  /** 0-based line of the comment. */
  line: number
  column: number
  /** Named rules; empty names every rule. */
  rules: string[]
}

const CONTROL = /^(carve-lint-disable-line|carve-lint-disable-next-line|carve-lint-disable|carve-lint-enable)(?:[ ,]+(.*))?$/

export class LintControls {
  private readonly controls: Control[] = []

  constructor(document: unknown, lines: readonly string[]) {
    walkNodes(document, (node) => {
      if (node.type !== 'comment' || node.form !== 'line' || typeof node.value !== 'string' || !node.pos?.startLine) return
      const line = node.pos.startLine - 1
      // Exactly one space after `%%`: the parser's value drops it, so the source at the comment decides.
      const text = lines[line] ?? ''
      // Behind content the comment starts at the space before `%%`.
      const marker = text.indexOf('%%', astColumnToCharacter(text, node.pos.startColumn ?? 1))
      if (marker === -1 || !/^%% [^ ]/.test(text.slice(marker))) return
      const match = CONTROL.exec(node.value)
      if (!match) return
      const rules = (match[2] ?? '').split(/[ ,]+/).filter(Boolean)
      this.controls.push({ keyword: match[1] as Control['keyword'], line, column: node.pos.startColumn ?? 1, rules })
    })
    this.controls.sort((a, b) => a.line - b.line || a.column - b.column)
  }

  /** Whether `rule` is suppressed for a finding reported on the 0-based `line`. */
  suppressed(rule: string, line: number): boolean {
    let documentScope = false
    for (const control of this.controls) {
      if (control.line > line) break
      if (control.rules.length > 0 && !control.rules.includes(rule)) continue
      if (control.keyword === 'carve-lint-disable-line' && control.line === line) return true
      if (control.keyword === 'carve-lint-disable-next-line' && control.line === line - 1) return true
      if (control.keyword === 'carve-lint-disable') documentScope = true
      if (control.keyword === 'carve-lint-enable') documentScope = false
    }
    return documentScope
  }
}
