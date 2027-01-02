import type { TextEdit } from 'vscode-languageserver-types'
import { AnchorIdentity } from './anchor-identity.js'
import { crossrefScopeNodes } from './crossref-scope.js'
import { plainModel, referenceModel } from './reference-sites.js'
import { edited, introducesDuplicate } from './anchor-replay.js'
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
    if (declaration && (declaration.generated || declaration.key !== newName) && tokens.some(token =>
      token !== declaration && token.declaration && (!token.generated || token.uri === declaration.uri) && token.key === newName)) return false
    const renamed = new Set(matches)
    for (const [file, changes] of edits) {
      if (!this.pair(file, changes, renamed, newName)) return false
    }
    const updated = tokens.map(token => this.#after.get(token) ?? token)
    const forms = new Set([newName.normalize(), ...matches.map(token => token.key.normalize())])
    const groups = new Map([...forms].map(key => [key, {
      before: new AnchorIdentity(tokens, key), after: new AnchorIdentity(updated, key),
    }]))
    const next = groups.get(newName.normalize())!.after
    for (const usage of tokens) {
      if (usage.declaration || usage.locallyHidden) continue
      const changed = renamed.has(usage)
      const group = groups.get(usage.key.normalize())
      if (!group) continue
      const before = changed ? declaration : group.before.resolve(usage)
      const after = changed ? next.resolve(this.#after.get(usage)!) : group.after.resolve(this.#after.get(usage) ?? usage)
      const merged = this.merged.target(usage)
      if (merged !== undefined) {
        if (this.merged.own(usage)) continue
        if (!changed) {
          if (typeof after !== 'string' && after.uri === usage.uri && (!merged || after !== (this.#after.get(merged) ?? merged)) &&
            (!before || typeof before === 'string' || (this.#after.get(before) ?? before) !== after)) return false
          if (before && typeof before !== 'string' && before.uri === usage.uri && (this.#after.get(before) ?? before) !== after) return false
          continue
        }
        // An include may omit the child's local declaration. Never introduce a conflicting local winner.
        if (typeof after !== 'string' && after.uri === usage.uri &&
          (!declaration || after !== this.#after.get(declaration))) return false
        continue
      }
      if (before && typeof before !== 'string' && (this.#after.get(before) ?? before) !== after) return false
    }
    return true
  }

  private pair(uri: string, changes: TextEdit[], renamed: Set<IndexedToken>, newName: string): boolean {
    const source = this.index.source(uri)
    if (source === undefined) return false
    const before = this.index.tokens(uri).filter(anchor)
    const text = edited(source, changes)
    const original = plainModel(source)
    const updatedModel = referenceModel(text)
    if (original.crossref && updatedModel.crossref && introducesDuplicate(original.crossref, updatedModel.crossref)) return false
    if (source.includes('[') && labelBindings(original) !== labelBindings(updatedModel)) return false
    const after = scanDocument(uri, text, false, updatedModel).filter(anchor)
    if (before.length !== after.length) return false
    return before.every((host, i) => {
      const updated = after[i]!
      if (host.kind !== updated.kind || host.declaration !== updated.declaration || host.crossref !== updated.crossref) return false
      this.#after.set(host, updated)
      if (renamed.has(host)) return updated.crossref ? updated.key.normalize() === newName.normalize() : updated.key === newName
      return !host.declaration || host.key === updated.key
    })
  }
}

function labelBindings(model: ReturnType<typeof referenceModel>): string {
  const tree = model.crossref
  if (!tree) return ''
  const order = new Map<object, number>()
  crossrefScopeNodes(tree.targets).forEach((node, at) => { if (node.pos) order.set(node.pos, at) })
  return JSON.stringify(model.sites.filter(site => !site.declaration && (site.kind === 'linkref' || site.implicit))
    .map(site => {
      const href = site.node && tree.resolvedTarget(site.node).href
      if (typeof href !== 'string' || !href.startsWith('#')) return href
      const host = tree.target(tree.hrefId(site.node!, href), false, site.implicit)
      return host ? order.get(host.pos) : href
    }))
}
