import assert from 'node:assert/strict'
import test from 'node:test'
import { legacyCitationGroups } from './legacy-citation-groups.js'
import { referenceModel } from './reference-sites.js'
import { citationTokens } from './workspace-index.js'

const OLD_GROUP = /\[([^[\]]*@[^^[\]]+)\]/g

function bestOf(rounds: number, run: () => void): number {
  let best = Infinity
  for (let round = 0; round < rounds; round += 1) {
    const started = performance.now()
    run()
    best = Math.min(best, performance.now() - started)
  }
  return best
}

// #794: the bracketed citation scan backtracked over every `@` of an unclosed group.
test('the document citation scan on an unclosed bracket full of @ grows linearly', () => {
  const model = (n: number) => referenceModel(`# x\n\nSee </#x> [${'@'.repeat(n)}\n`)
  const small = model(5000)
  const large = model(40000)
  citationTokens('', small)
  const smallMs = bestOf(3, () => citationTokens('', small))
  const largeMs = bestOf(3, () => citationTokens('', large))
  // Linear is 8x, quadratic 64x; allow for timer noise on the small run.
  assert.ok(largeMs < 200, `${Math.round(largeMs)} ms at 40,000`)
  assert.ok(largeMs < Math.max(smallMs, 1) * 24, `${smallMs.toFixed(2)} ms -> ${largeMs.toFixed(2)} ms`)
})

test('the linear group scan keeps a ^ between two @ as the regex did', () => {
  assert.deepEqual([...legacyCitationGroups('[a@b^c@d]')], [{ index: 0, body: 'a@b^c@d' }])
  assert.deepEqual([...legacyCitationGroups('[a@b^c] [@] [x@y]')], [{ index: 12, body: 'x@y' }])
})

test('the linear group scan yields exactly what the regex matched', () => {
  // A fixed seed: the same lines on every run.
  let seed = 794
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  const alphabet = ['[', ']', '@', '@', '^', 'a', '\\', ' ']
  for (let round = 0; round < 5000; round += 1) {
    let line = ''
    const length = Math.floor(random() * 24)
    for (let at = 0; at < length; at += 1) line += alphabet[Math.floor(random() * alphabet.length)]
    const expected = [...line.matchAll(OLD_GROUP)].map((group) => ({ index: group.index, body: group[1]! }))
    assert.deepEqual([...legacyCitationGroups(line)], expected, JSON.stringify(line))
  }
})
