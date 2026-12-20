import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IncludeOptions } from './includes.js'

// A disk snapshot resolves relative includes from its real path, whichever alias the index read first (#778), inside
// the real path's own root. Only a real path no workspace root holds takes the widest root an alias gets that holds
// it: a workspace opened through a symlink takes its root from the link. A real path outside every declared root
// merges as an indexed alias with a declared root does, the way its open buffer would, and reports under it: each
// such alias in uri order until one merge reaches the target.
export function diskIncludes(file: string, indexed: Set<string>, includesFor: (uri: string) => IncludeOptions | undefined):
  Array<{ uri: string, includes: IncludeOptions | undefined }> {
  const named = indexed.has(file) ? file : [...indexed].sort()[0]!
  const real = file.startsWith('file:') ? fileURLToPath(file) : undefined
  if (real === undefined) return [{ uri: named, includes: includesFor(named) }]
  const own = includesFor(file)
  const covers = (options: IncludeOptions): boolean => options.includeRoot === undefined || holds(options.includeRoot, real)
  // Resolved from the real path, so reported under it.
  if (own && !own.rootFromDirectory && covers(own)) return [{ uri: file, includes: own }]
  // Every root holding the real path is one of its ancestors, so the shortest is the widest.
  const span = (options: IncludeOptions): number => options.includeRoot?.length ?? Infinity
  const declared = [...indexed].sort().map((uri) => ({ uri, options: includesFor(uri) }))
    .filter((alias): alias is { uri: string, options: IncludeOptions } => alias.options !== undefined && !alias.options.rootFromDirectory)
  let widest: { uri: string, options: IncludeOptions } | undefined
  for (const alias of declared) {
    if (covers(alias.options) && (!widest || span(alias.options) < span(widest.options))) widest = alias
  }
  // Reported under the alias whose root the merge used, not one sorted before it.
  if (widest) return [{ uri: widest.uri, includes: { ...widest.options, sourcePath: real } }]
  if (declared.length > 0) return declared.map(({ uri, options }) => ({ uri, includes: options }))
  // A directory root resolves from the real path, so reported under it.
  return own ? [{ uri: file, includes: { ...own, sourcePath: real } }] : [{ uri: named, includes: undefined }]
}

function holds(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative)
}
