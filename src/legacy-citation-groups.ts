/** One bracketed `[...@...]` group: where its `[` sits on the line and the text between the brackets. */
export interface LegacyCitationGroup {
  index: number
  body: string
}

/**
 * The bracketed groups that `/\[([^[\]]*@[^^[\]]+)\]/g` matches, found in one forward pass.
 * The regex backtracks over every `@` of an unclosed group (#794). Its body holds no bracket, so a
 * group from a `[` can only close at the next `]` before any `[`, and it matches when the body has an
 * `@` with at least one character and no `^` after it.
 */
export function* legacyCitationGroups(line: string): Generator<LegacyCitationGroup> {
  let open = line.indexOf('[')
  while (open !== -1) {
    // The first `@` after the body's last `^`: if it is not the body's last character, it qualifies.
    let at = -1
    let stop = open + 1
    for (; stop < line.length; stop += 1) {
      const char = line[stop]
      if (char === '[' || char === ']') break
      if (char === '^') at = -1
      else if (char === '@' && at === -1) at = stop
    }
    if (stop === line.length) return
    if (line[stop] === '[') {
      open = stop
      continue
    }
    if (at !== -1 && at < stop - 1) yield { index: open, body: line.slice(open + 1, stop) }
    open = line.indexOf('[', stop + 1)
  }
}
