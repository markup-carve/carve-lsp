import type { TextEdit } from 'vscode-languageserver-types'
import { AnchorIdentity } from './anchor-identity.js'
import { edited } from './anchor-replay.js'
import type { MergedAnchors } from './merged-anchors.js'
import { scanDocument, type IndexedToken, type WorkspaceIndex } from './workspace-index.js'

function anchor(token: IndexedToken): boolean {
  return token.kind === 'heading' || token.kind === 'caption'
}

/** Pair each declaration with its reparsed counterpart, preserving the workspace's fallback order. */
export class AnchorEdits {
  readonly #after = new Map<IndexedToken, IndexedToken>()

  constructor(private readonly index: WorkspaceIndex, private readonly merged: MergedAnchors) {}

  preserves(edits: Map<string, TextEdit[]>, matches: IndexedToken[], newName: string): boolean {
    const declaration = matches.find(token => token.declaration)
    const tokens = this.index.tokens().filter(token => anchor(token) && this.merged.active(token))
    for (const [file, changes] of edits) {
      if (!this.pair(file, changes, declaration, newName)) return false
    }
    const next = new AnchorIdentity(tokens.map(token => this.#after.get(token) ?? token), newName)
    const old = new AnchorIdentity(tokens, newName)
    const renamed = new Set(matches)
    for (const usage of tokens) {
      if (usage.declaration || usage.locallyHidden) continue
      const changed = renamed.has(usage)
      if (!changed && !old.related(usage)) continue
      const before = changed ? declaration : old.resolve(usage)
      const after = next.resolve(changed ? { ...usage, key: newName } : usage)
      if (changed && this.merged.target(usage) !== undefined) {
        // An include may omit the child's local declaration. Never introduce a conflicting local winner.
        if (typeof after !== 'string' && after.uri === usage.uri &&
          (!declaration || after !== this.#after.get(declaration))) return false
        continue
      }
      if (before && typeof before !== 'string' && (this.#after.get(before) ?? before) !== after) return false
    }
    return true
  }

  private pair(uri: string, changes: TextEdit[], declaration: IndexedToken | undefined, newName: string): boolean {
    const source = this.index.source(uri)
    if (source === undefined) return false
    const before = this.index.tokens(uri).filter(token => anchor(token) && token.declaration)
    const after = scanDocument(uri, edited(source, changes)).filter(token => anchor(token) && token.declaration)
    if (before.length !== after.length) return false
    return before.every((host, i) => {
      const updated = after[i]!
      this.#after.set(host, updated)
      return host.kind === updated.kind && (host === declaration ? newName : host.key) === updated.key
    })
  }
}
