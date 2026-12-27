import type { IndexedKind } from './workspace-index.js'

/** A container prefix as a continuation line spells it: quote markers kept, list and footnote markers blanked. */
export function continuation(prefix: string): string {
  return prefix.replace(/[^>\s]/g, ' ')
}

/** A trailing backslash that no other escapes takes the bracket which closes the label (C2-I-076). */
export function escapesClose(label: string): boolean {
  return /\\*$/.exec(label)![0].length % 2 === 1
}

export function isValidName(kind: IndexedKind, value: string, legacyCitation = false): boolean {
  if (value.length === 0 || /[\[\]\r\n]/.test(value) || escapesClose(value)) return false
  // An id is written as `{#id}`, which admits only the lexical explicit_identifier.
  if (kind === 'heading' || kind === 'caption') return /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(value)
  // A snippet name is ASCII only (C2-B-236).
  if (kind === 'snippet') return /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(value)
  if (kind === 'citation') return value === value.trim() && !value.includes(';') && (!legacyCitation || !/\s/.test(value))
  if (kind === 'linkref') return !/^[@^]/.test(value)
  return true
}
