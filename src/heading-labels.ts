import type { ReferenceModel } from './reference-sites.js'
import type { IndexedToken } from './workspace-index.js'

/** Only the heading label's own brackets suppress a legacy citation. Nested brackets remain independent. */
export function headingLabels(model: ReferenceModel): (token: IndexedToken) => boolean {
  const starts = new Set(model.sites.flatMap(site => site.implicit && site.key && site.labelStart
    ? [model.offsetAt(site.labelStart)] : []))
  return token => token.kind === 'citation' && !token.declaration && token.citeStart === undefined &&
    starts.has(model.text.lastIndexOf('[', model.offsetAt(token.range.start)) + 1)
}
