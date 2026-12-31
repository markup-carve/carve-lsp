import type { IncludeOptions } from './includes.js'
import type { IncludeContext, IncludeResolved, IncludeResolver } from './include-path.js'

type Recorded = { kind: 'answer', answer: IncludeResolved } | { kind: 'thrown', error: unknown }

/** Include options with another resolver: every declared option read once from `options`, so getters see their own object. */
export function withResolver(options: IncludeOptions, resolver: IncludeResolver): IncludeOptions {
  const { paths, sourcePath, includeRoot, maxDepth, maxBytes, maxResolverCalls, maxWarnings } = options
  return { paths, resolver, sourcePath, includeRoot, maxDepth, maxBytes, maxResolverCalls, maxWarnings }
}

// The declared fields, read once: a resolver may reuse its result object or serve a field from a getter.
function snapshot(answer: IncludeResolved): IncludeResolved {
  const optional = {
    ...(answer.watch === undefined ? {} : { watch: answer.watch }),
  }
  if (!answer.ok) return { ok: false, id: answer.id, denial: answer.denial, ...optional }
  return {
    ok: true, id: answer.id, source: answer.source, bytes: answer.bytes, ...optional,
    ...(answer.version === undefined ? {} : { version: answer.version }),
  }
}

/** Records what a resolver answered, so a second engine call sees exactly the reads the first one made. */
export class ResolverRecord {
  private readonly answers = new Map<string, Recorded[]>()
  // One copy per distinct text: a resolver may hand back a fresh string for every read of the same file.
  private readonly texts = new Map<string, string>()
  private readonly replayed = new Map<string, number>()

  constructor(private readonly resolver: IncludeResolver) {}

  readonly recording: IncludeResolver = (path, context) => {
    const key = replayKey(path, context)
    const list = this.answers.get(key) ?? []
    this.answers.set(key, list)
    try {
      const answer = snapshot(this.resolver(path, context))
      list.push({ kind: 'answer', answer: answer.ok ? { ...answer, source: this.shared(answer.id, answer.source) } : answer })
      return answer
    } catch (error) {
      list.push({ kind: 'thrown', error })
      throw error
    }
  }

  /** Lookup without advancing the replay. */
  occurrence(path: string, from: string, ordinal: number): Recorded | undefined {
    return this.answers.get(`${from}\u0000${path}`)?.[ordinal]
  }

  // Answers replay per occurrence, in call order; one the first call never made (a spent budget, a call limit)
  // stays unread.
  readonly replay: IncludeResolver = (path, context) => {
    const key = replayKey(path, context)
    const at = this.replayed.get(key) ?? 0
    this.replayed.set(key, at + 1)
    const recorded = this.answers.get(key)?.[at]
    if (recorded === undefined) return { ok: false, id: path, denial: 'not-found' }
    if (recorded.kind === 'thrown') throw recorded.error
    return recorded.answer
  }

  private shared(id: string, text: string): string {
    const known = this.texts.get(id)
    if (known === text) return known
    this.texts.set(id, text)
    return text
  }

  /** Starts the replay over, for one more engine call. */
  rewind(): void {
    this.replayed.clear()
  }
}

function replayKey(path: string, context: IncludeContext): string {
  return `${context.stack?.at(-1) ?? ''}\u0000${path}`
}
