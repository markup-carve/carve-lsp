import assert from 'node:assert/strict'
import test from 'node:test'
import { foldingRanges, headingSections, lexicalFolds } from './folding.js'
import { parse } from './engine.js'

const src = '# A\n\ntext\n\n## B\n\nmore\n\n```js\none\ntwo\n```\n'

test('folds the section under a top-level heading', () => {
  const ranges = foldingRanges(src)
  assert.ok(ranges.some((r) => r.startLine === 0 && r.endLine >= 11), 'H1 section fold')
})

test('folds a nested subsection', () => {
  const ranges = foldingRanges(src)
  assert.ok(ranges.some((r) => r.startLine === 4), 'H2 section fold')
})

test('folds a multi-line fenced code block', () => {
  const ranges = foldingRanges(src)
  assert.ok(ranges.some((r) => r.startLine === 8 && r.endLine === 11), 'code block fold')
})

test('returns nothing for an empty document', () => {
  assert.deepEqual(foldingRanges(''), [])
})

test('lexical fallback preserves section and fence folds after analysis failure', () => {
  const ranges = lexicalFolds('# One\n\n::: note\nbody\n:::\n\n## Two\ntext\n')
  assert.ok(ranges.some((range) => range.startLine === 0 && range.endLine >= 7))
  assert.ok(ranges.some((range) => range.startLine === 2 && range.endLine === 4))
})

test('a list inside a footnote folds once, and a heading there has one section', () => {
  const ranges = foldingRanges('= Routes\n\nSee [^a].\n\n[^a]: Local\n\n  - East\n  - West\n')
    .map(({ startLine, endLine, kind }) => [startLine, endLine, kind])
  assert.deepEqual(ranges, [[4, 7, undefined], [6, 7, undefined], [0, 8, 'region']])
  const source = '= Routes\n\n[^a]: Local\n\n  == East\n\n  Text\n\nAfter\n'
  assert.deepEqual(headingSections(parse(source), source.split('\n')).map(({ startLine, endLine }) => [startLine, endLine]), [[0, 9], [4, 6]])
})

test('heading sections read each footnote a fixed number of times', () => {
  const reads = (notes: number): number => {
    const source = Array.from({ length: notes }, (_, at) => `Station[^${at}].\n\n[^${at}]: See map.\n\n`).join('')
    const doc = parse(source)
    let count = 0
    const children = new Proxy(doc.children, { get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) count += 1
      return Reflect.get(target, key, receiver) as unknown
    } })
    headingSections({ ...doc, children }, source.split('\n'))
    headingSections({ ...doc, children }, source.split('\n'), [])
    return count
  }
  assert.ok(reads(400) <= reads(100) * 4)
})
