import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { parse } from './engine.js'
import { listIndentEdits, type ContinuationEdit } from './format.js'
import { listContent } from './list-move-content.js'
import { listIndentAnswers } from './list-indent-group.js'
import { LspStdioClient } from './lsp-stdio-client.js'

function apply(source: string, edits: ContinuationEdit[]): string {
  const lines = source.split('\n')
  const ordered = [...edits].sort((a, b) => b.range.start.line - a.range.start.line || b.range.start.character - a.range.start.character)
  for (const { range, newText } of ordered) {
    const text = lines[range.start.line]!
    lines[range.start.line] = text.slice(0, range.start.character) + newText + text.slice(range.end.character)
  }
  return lines.join('\n')
}

/** How many list items enclose the item opening `line`, read straight off the engine. */
function depth(source: string, line: number): number | undefined {
  let found: number | undefined
  const visit = (value: unknown, items: number): void => {
    if (found !== undefined) return
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, items)
      return
    }
    if (value === null || typeof value !== 'object') return
    const node = value as { type?: unknown; pos?: { startLine?: number } }
    if (node.type === 'list_item' && node.pos?.startLine === line + 1) {
      found = items
      return
    }
    for (const [key, child] of Object.entries(node)) if (key !== 'pos') visit(child, items + (node.type === 'list_item' ? 1 : 0))
  }
  visit(parse(source, { positions: true }), 0)
  return found
}

// Each row: source, line, direction, expected source, expected depth of the item afterwards.
const rows: Array<[string, number, 'indent' | 'outdent', string, number]> = [
  ['- a\n- b', 1, 'indent', '- a\n  - b', 1],
  ['* a\n* b', 1, 'indent', '* a\n  * b', 1],
  ['- [ ] a\n- [ ] b', 1, 'indent', '- [ ] a\n  - [ ] b', 1],
  // The child column is the parent's content column, not a fixed width.
  ['1. a\n2. b', 1, 'indent', '1. a\n   1. b', 1],
  ['10. a\n11. b', 1, 'indent', '10. a\n    1. b', 1],
  ['1.  a\n2.  b', 1, 'indent', '1.  a\n    1.  b', 1],
  ['a.  a\nb.  b', 1, 'indent', 'a.  a\n    a.  b', 1],
  ['i.  a\nii.  b', 1, 'indent', 'i.  a\n    i.  b', 1],
  // Joining a child list takes its next ordinal.
  ['1. a\n   1. x\n2. b', 2, 'indent', '1. a\n   1. x\n   2. b', 1],
  // The item's own lines and children move with it.
  ['- a\n- b\n  more\n  - c', 1, 'indent', '- a\n  - b\n    more\n    - c', 1],
  ['- a\n- b\n\n  para\n- c', 1, 'indent', '- a\n  - b\n\n    para\n- c', 1],
  ['9. a\n10. b\n    more', 1, 'indent', '9. a\n   1. b\n      more', 1],
  // A bare marker right after Enter.
  ['- a\n- ', 1, 'indent', '- a\n  - ', 1],
  ['1. a\n2. ', 1, 'indent', '1. a\n   1. ', 1],
  // Containers.
  ['> - a\n> - b', 1, 'indent', '> - a\n>   - b', 1],
  ['> - a\n> - b\n>   more', 1, 'indent', '> - a\n>   - b\n>     more', 1],
  ['> > - a\n> > - ', 1, 'indent', '> > - a\n> >   - ', 1],
  // 0.2 U-006: a quote directly under item text is text, so a blank line opens it.
  ['- item\n\n  > - a\n  > - b', 3, 'indent', '- item\n\n  > - a\n  >   - b', 2],
  ['[^a]: - a\n  - b\n\nx[^a]', 1, 'indent', '[^a]: - a\n        - b\n\nx[^a]', 1],
  [':: t\n: - a\n  - b', 2, 'indent', ':: t\n: - a\n    - b', 1],
  ['::: note\n- a\n- b\n:::', 2, 'indent', '::: note\n- a\n  - b\n:::', 1],
  // Outdent.
  ['- a\n  - b', 1, 'outdent', '- a\n- b', 0],
  ['- a\n\t- b', 1, 'outdent', '- a\n- b', 0],
  ['- a\n  - ', 1, 'outdent', '- a\n- ', 0],
  ['- a\n  - b\n  - c', 1, 'outdent', '- a\n- b\n  - c', 0],
  ['- a\n  - b\n    - c', 1, 'outdent', '- a\n- b\n  - c', 0],
  ['1. a\n   1. b', 1, 'outdent', '1. a\n2. b', 0],
  ['1. a\n   1. b\n      - c', 1, 'outdent', '1. a\n2. b\n   - c', 0],
  ['1. a\n   - b', 1, 'outdent', '1. a\n- b', 0],
  // The siblings below become children: at the new content column, counted from the start.
  ['1. a\n   1. b\n   2. c\n   3. d\n2. e', 1, 'outdent', '1. a\n2. b\n   1. c\n   2. d\n2. e', 0],
  ['1. a\n   1. b\n   1. c', 1, 'outdent', '1. a\n2. b\n   1. c', 0],
  ['9. a\n   1. b\n   2. c\n      more', 1, 'outdent', '9. a\n10. b\n    1. c\n       more', 0],
  ['1. a\n   - b\n     - x\n   - c', 1, 'outdent', '1. a\n- b\n  - x\n  - c', 0],
  ['1. a\n   1. b\n      1. x\n   2. c', 1, 'outdent', '1. a\n2. b\n   1. x\n   2. c', 0],
  ['1. a\n   - b\n2. c\n3. d', 1, 'outdent', '1. a\n- b\n2. c\n3. d', 0],
  ['. a\n  . b\n    . x\n  . c', 1, 'outdent', '. a\n. b\n  . x\n  . c', 0],
  ['1. a\n   1. b\n      1. x\n\n      more\n\n   2. c', 1, 'outdent', '1. a\n2. b\n   1. x\n\n   more\n\n   1. c', 0],
  ['1. a\n   1. b\n   2. c\n   . d\n   4. e', 1, 'outdent', '1. a\n2. b\n   1. c\n   . d\n   3. e', 0],
  ['- a\n  - \tb\n  - c', 1, 'outdent', '- a\n- \tb\n    - c', 0],
  ['1. a\n   1. b\n   2. c\n\t\t- d', 1, 'outdent', '1. a\n2. b\n   1. c\n\t\t- d', 0],
  ['1. a\n   1. b\n   2. \tc\n\t  - d', 1, 'outdent', '1. a\n2. b\n   1. \tc\n\t  - d', 0],
  // Tabs stay where they reach the content column; spaces behind them make up what is missing.
  ['1. a\n\t1. b\n\t2. c\n\t\tmore\n\t3. d', 1, 'outdent', '1. a\n2. b\n\t1. c\n\t\tmore\n\t2. d', 0],
  ['99. a\n\t1. b\n\t2. c\n\t\t- d', 1, 'outdent', '99. a\n100. b\n\t 1. c\n\t\t - d', 0],
  ['9. a\n   1. b\n   2. c\n\t  more', 1, 'outdent', '9. a\n10. b\n    1. c\n\t   more', 0],
  ['> 1. a\n> \t1. b\n> \t2. c', 1, 'outdent', '> 1. a\n> 2. b\n> \t 1. c', 0],
  [' > 1. a\n >    1. b\n>    2. c', 1, 'outdent', ' > 1. a\n > 2. b\n>    1. c', 0],
  ['> 1. a\n>    1.   \tb\n>    2. c', 1, 'outdent', '> 1. a\n> 2.   \tb\n>       1. c', 0],
  ['> 1. a\n>    a. b\n>    b. c', 1, 'outdent', '> 1. a\n> 2. b\n>    a. c', 0],
  ['> - a\n>   - b', 1, 'outdent', '> - a\n> - b', 0],
  ['[^a]: - a\n        - b\n\nx[^a]', 1, 'outdent', '[^a]: - a\n      - b\n\nx[^a]', 0],
]

test('Tab and Shift+Tab move a list item to the intended depth', () => {
  for (const [source, line, direction, expected, level] of rows) {
    const edits = listIndentEdits(source, line, direction)
    assert.ok(edits, `${direction} ${JSON.stringify(source)}`)
    const result = apply(source, edits)
    assert.equal(result, expected, `${direction} ${JSON.stringify(source)}`)
    // A bare marker is paragraph text, so check the depth it takes once content lands.
    const completed = result.split('\n').map((text, index) => (index === line && /[ \t]$/.test(text) ? `${text}x` : text)).join('\n')
    assert.equal(depth(completed, line), level, `${direction} ${JSON.stringify(source)}`)
  }
})

test('a move that would detach an attached block or attach other text is declined (C2-B-240)', () => {
  for (const [source, line, direction] of [
    ['- a\n  - x\n  - b\n+\nP\n    - +\n| one |\n', 2, 'indent'],
    ['- a\n- b\n\n  - +\n| one |\n', 1, 'indent'],
    ['- a\n- +\n| one |\n', 1, 'indent'],
    ['- a\n- [ ] +\n| one |\n', 1, 'indent'],
    ['- a\n-{.c} +\n| one |\n', 1, 'indent'],
    ['- a\n  - b\n+\n| t |\n    more\n  +\n%%%\nsecret\n%%%\n', 1, 'outdent'],
  ] as const) assert.equal(listIndentEdits(source, line, direction), null, JSON.stringify(source))
  const fence = '- a\n- b\n+\n```\n- +\nx\n```\n'
  assert.equal(apply(fence, listIndentEdits(fence, 1, 'indent')!), '- a\n  - b\n+\n```\n- +\nx\n```\n')
  assert.equal(listIndentEdits('- a\n- +\n- c\n', 1, 'indent'), null)
  assert.equal(apply('- a\n- +\n', listIndentEdits('- a\n- +\n', 1, 'indent')!), '- a\n  - +\n')
  const block = '- a\n- b\n+\n%%%\nc\n%%%\n'
  assert.equal(apply(block, listIndentEdits(block, 1, 'indent')!), '- a\n  - b\n+\n%%%\nc\n%%%\n')
})

test('Tab leaves a standalone plus and the block it attaches at column zero (C2-B-240)', () => {
  for (const [source, line, expected] of [
    ['- a\n- b\n+\n| one | < |\n', 1, '- a\n  - b\n+\n| one | < |\n'],
    ['- a\n- b\n+\n```\n    x\n+\n```\n', 1, '- a\n  - b\n+\n```\n    x\n+\n```\n'],
    ['- a\n- b\n+\n{.c}\n%% note\n| x |\n+\nP2\n\n  after\n', 1, '- a\n  - b\n+\n{.c}\n%% note\n| x |\n+\nP2\n\n    after\n'],
    ['- a\n- b\n  - c\n+\nP1\n- d\n', 1, '- a\n  - b\n    - c\n+\nP1\n- d\n'],
    ['> - a\n> - b\n+\n> q\n', 1, '> - a\n>   - b\n+\n> q\n'],
  ] as const) {
    const edits = listIndentEdits(source, line, 'indent')
    assert.ok(edits, JSON.stringify(source))
    assert.equal(apply(source, edits), expected)
    const back = listIndentEdits(expected, line, 'outdent')
    assert.ok(back, JSON.stringify(expected))
    assert.equal(apply(expected, back), source)
  }
})

test('nothing to nest under or out of leaves Tab to the host', () => {
  for (const [source, line, direction] of [
    ['- a', 0, 'indent'],
    ['- a\n\n- b', 0, 'indent'],
    ['> - a', 0, 'indent'],
    ['[^a]: - a\n\nx[^a]', 0, 'indent'],
    ['- a', 0, 'outdent'],
    ['- a\n- b', 1, 'outdent'],
    ['> - a\n> - b', 1, 'outdent'],
    ['+ a', 0, 'indent'],
    ['- a\n(1) b', 1, 'indent'],
    ['para\n\n- ', 2, 'indent'],
    ['plain', 0, 'indent'],
    ['```\n- a\n- b\n```', 2, 'indent'],
    ['%%%\n- a\n- b\n%%%', 2, 'indent'],
    ['> %%%\n> - a\n> - b\n> %%%', 2, 'indent'],
    ['- a', 5, 'indent'],
    // Tabs under a space-indented item: no width keeps the child nested, so leave it alone.
    ['- a\n  - b\n\t\t- c', 1, 'outdent'],
  ] as const) assert.equal(listIndentEdits(source, line, direction), null, `${direction} ${JSON.stringify(source)}`)
})

test('carve.listIndent returns the edits, or null for the host Tab', async (context) => {
  const client = LspStdioClient.spawnServer(fileURLToPath(new URL('./server.js', import.meta.url)))
  context.after(() => client.stop())
  const uri = 'untitled:indent.crv'
  const initialized = await client.request('initialize', { processId: null, capabilities: {}, workspaceFolders: [], initializationOptions: {} }) as { capabilities: { executeCommandProvider: { commands: string[] } } }
  assert.ok(initialized.capabilities.executeCommandProvider.commands.includes('carve.listIndent'))
  client.notify('initialized', {})
  client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'carve', version: 1, text: '- a\n- b\n  more\n' } })
  const run = (line: number, direction: string, target = uri) =>
    client.request('workspace/executeCommand', { command: 'carve.listIndent', arguments: [{ uri: target, line, direction }] })
  assert.deepEqual(await run(1, 'indent'), [
    { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } }, newText: '  - ' },
    { range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } }, newText: '  ' },
  ])
  assert.equal(await run(0, 'indent'), null)
  assert.equal(await run(1, 'outdent'), null)
  assert.equal(await run(1, 'sideways'), null)
  assert.equal(await run(1, 'indent', 'untitled:missing.crv'), null)
  const select = (lines: unknown) =>
    client.request('workspace/executeCommand', { command: 'carve.listIndent', arguments: [{ uri, lines, direction: 'indent' }] })
  assert.deepEqual(await select([0, 1]), [null, await run(1, 'indent')])
  assert.deepEqual(await select([]), [])
  assert.equal(await select([1, 'x']), null)
  assert.equal(client.notifications.some((item) => item.method === 'workspace/applyEdit'), false)
})

test('Tab and Shift+Tab move an item whose marker carries attributes', () => {
  assert.equal(apply('- a\n-{.c} b\n', listIndentEdits('- a\n-{.c} b\n', 1, 'indent')!), '- a\n  -{.c} b\n')
  assert.equal(apply('- a\n  -{.c} b\n', listIndentEdits('- a\n  -{.c} b\n', 1, 'outdent')!), '- a\n-{.c} b\n')
  assert.equal(depth(apply('- a\n-{.c} b\n', listIndentEdits('- a\n-{.c} b\n', 1, 'indent')!), 1), 1)
})

test('siblings indented with tabs become items below an un-nested item', () => {
  const source = '1. a\n\t1. b\n\t2. c\n\t\tmore\n\t3. d\n'
  const result = apply(source, listIndentEdits(source, 1, 'outdent')!)
  assert.deepEqual([2, 4].map((line) => depth(result, line)), [1, 1])
})

test('siblings with a tab in code or behind the marker stay items', () => {
  const code = '9. a\n   1. b\n   2. c\n\n      ```\n      \tcode\n      ```\n'
  const result = apply(code, listIndentEdits(code, 1, 'outdent')!)
  assert.equal(result, '9. a\n10. b\n    1. c\n\n       ```\n       \tcode\n       ```\n')
  assert.equal(listContent(result), listContent(code))
  const marker = '99. a\n\t1. b\n\t2. \tc\n\t\t- child\n'
  const moved = apply(marker, listIndentEdits(marker, 1, 'outdent')!)
  assert.equal(moved, '99. a\n100. b\n\t 1. \tc\n \t\t- child\n')
  assert.deepEqual([2, 3].map((line) => depth(moved, line)), [1, 2])
})

test('outdenting one item keeps every item that was not selected an item', () => {
  for (const [source, line, expected] of [
    // Another list kind below the item: its `2.` would be text below the item's text.
    ['1. a\n    - x\n   2. y', 1, '1. a\n- x\n  1. y'],
    ['1. a\n      - x\n   2. y\n   3. z', 1, '1. a\n- x\n  1. y\n  2. z'],
    ['1. a\n     - x\n   2. y\n      more\n4. b', 1, '1. a\n- x\n  1. y\n     more\n4. b'],
    ['> 1. a\n>     - x\n>    2. y', 1, '> 1. a\n> - x\n>   1. y'],
    // A list that repeats a number other than one.
    ['1. a\n\n        2. x\n    2. y', 2, '1. a\n\n2. x\n   1. y'],
    // Siblings at different columns.
    ['- a\n    - b\n  - c\n   - d', 1, '- a\n- b\n  - c\n   - d'],
  ] as const) {
    const result = apply(source, listIndentEdits(source, line, 'outdent')!)
    assert.equal(result, expected)
    const items = (text: string) => text.split('\n').map((_, index) => depth(text, index) !== undefined)
    assert.deepEqual(items(result), items(source))
  }
  // No single shift keeps all three items here, so the key stays with the host.
  assert.equal(listIndentEdits('- a\n\n     1. x\n      . y\n     2) z', 2, 'outdent'), null)
})

test('a line of only spaces in a code block moves with its item', () => {
  const code = (source: string): string => JSON.stringify(parse(source), (key, value: unknown) => (key === 'pos' ? undefined : value)).match(/"type":"(?:code|raw)_block".*?"value":"(?:[^"\\]|\\.)*"/g)!.join()
  for (const [source, line, direction, expected] of [
    ['- a\n- b\n  ```\n  x\n      \n  y\n  ```', 1, 'indent', '- a\n  - b\n    ```\n    x\n        \n    y\n    ```'],
    ['- a\n  - b\n    ```\n    x\n    \n      \n    y\n    ```', 1, 'outdent', '- a\n- b\n  ```\n  x\n  \n    \n  y\n  ```'],
    ['> - a\n> - b\n>   ```\n>   x\n>      \n>   ```', 1, 'indent', '> - a\n>   - b\n>     ```\n>     x\n>        \n>     ```'],
    // Siblings that the outdented item takes along.
    ['1. p\n   - a\n   - b\n     ```\n     x\n     \n       \n     y\n     ```\n', 1, 'outdent', '1. p\n- a\n  - b\n    ```\n    x\n    \n      \n    y\n    ```\n'],
    ['- p\n  1. a\n  2. b\n     ```\n     x\n       \n     y\n     ```\n', 1, 'outdent', '- p\n1. a\n   1. b\n      ```\n      x\n        \n      y\n      ```\n'],
    ['- a\n- b\n  ```\n  x\n  \n  ```', 1, 'indent', '- a\n  - b\n    ```\n    x\n    \n    ```'],
    // Fewer spaces than the content column are no code, before or after.
    ['- a\n  - b\n    ```\n    x\n   \n    y\n    ```', 1, 'outdent', '- a\n- b\n  ```\n  x\n  \n  y\n  ```'],
    ['- a\n- b\n  ```\n  x\n \n  y\n  ```', 1, 'indent', '- a\n  - b\n    ```\n    x\n \n    y\n    ```'],
    // Outside a code block such a line is no content.
    ['- a\n- b\n      \n  more', 1, 'indent', '- a\n  - b\n      \n    more'],
  ] as const) {
    const result = apply(source, listIndentEdits(source, line, direction)!)
    assert.equal(result, expected, JSON.stringify(source))
    if (source.includes('```')) assert.equal(code(result), code(source))
  }
})

test('code lines go as far as their fence when a tab takes up the shift', () => {
  for (const [source, line, direction, expected] of [
    ['- a\n- b\n\tFFF\n\thi\n      \n\tFFF', 1, 'indent', '- a\n  - b\n  \tFFF\n  \thi\n      \n  \tFFF'],
    ['- a\n- b\n\tFFF\n      hi\n\tFFF', 1, 'indent', '- a\n  - b\n  \tFFF\n      hi\n  \tFFF'],
    // Code left of the fence still has to stay in the item.
    ['- a\n- b\n\tFFF\n  hi\n\tFFF', 1, 'indent', '- a\n  - b\n  \tFFF\n    hi\n  \tFFF'],
    ['- a\n- b\n  FFF\n      \n  FFF\n\tmore', 1, 'indent', '- a\n  - b\n    FFF\n        \n    FFF\n  \tmore'],
  ] as const) {
    const fenced = source.replaceAll('FFF', '`'.repeat(3))
    const result = apply(fenced, listIndentEdits(fenced, line, direction)!)
    assert.equal(result, expected.replaceAll('FFF', '`'.repeat(3)))
    assert.equal(listContent(result), listContent(fenced))
  }
})

test('a blank code line shorter than the removed indent keeps the edit in the line', () => {
  const fence = '`'.repeat(3)
  const source = `- a\n  - b\n\t  ${fence}\n    \n\t  ${fence}`
  const edits = listIndentEdits(source, 1, 'outdent')!
  for (const { range } of edits) assert.ok(range.end.character <= source.split('\n')[range.end.line]!.length)
  assert.equal(listContent(apply(source, edits)), listContent(source))
})

test('a move that would change code is refused', () => {
  const fence = '`'.repeat(3)
  // The tab takes up the shift, so the code would lose it.
  assert.equal(listIndentEdits(`- a\n- b\n  ${fence}\n\thi\n  ${fence}`, 1, 'indent'), null)
  const source = `- a\n- b\n  ${fence}\n  \thi\n  \t\n  ${fence}`
  assert.equal(apply(source, listIndentEdits(source, 1, 'indent')!), `- a\n  - b\n    ${fence}\n    \thi\n    \t\n    ${fence}`)
})

test('an item below a bare dot counts on', () => {
  for (const [source, line, direction, expected] of [
    ['1. a\n. p\n  1. x', 2, 'outdent', '1. a\n. p\n3. x'],
    ['1. a\n   1. x\n   . y\n2. b', 3, 'indent', '1. a\n   1. x\n   . y\n   3. b'],
    ['- p\n  1. a\n  . b\n  3. c', 1, 'outdent', '- p\n1. a\n   . b\n   2. c'],
  ] as const) assert.equal(apply(source, listIndentEdits(source, line, direction)!), expected)
})

test('a selection gets one answer per line, each up to the next selected sibling that moves', () => {
  const many = '- parent\n' + Array.from({ length: 180 }, (_, index) => `  ${index + 1}. item\n`).join('')
  const answers = listIndentAnswers(many, Array.from({ length: 180 }, (_, index) => index + 1), 'outdent')
  assert.deepEqual(answers.map((answer) => answer?.length), Array.from({ length: 180 }, () => 1))

  const merged = (source: string, lines: number[]) => apply(source, listIndentAnswers(source, lines, 'outdent').flatMap((answer) => answer ?? []))
  assert.equal(merged('- p\n  - a\n  - b\n  - c\n  - d\n', [1, 3]), '- p\n- a\n  - b\n- c\n  - d\n')
  // A space before the quote marker puts the second item's marker further right; it is a sibling all the same.
  assert.equal(merged('> - p\n>   1. a\n >   2. b\n>   3. c\n', [1, 2]), '> - p\n> 1. a\n > 2. b\n>    1. c\n')
  // A selected sibling of another list kind moves on its own too.
  assert.equal(merged('- p\n    - a\n  2. b\n  3. c\n', [1, 2]), '- p\n- a\n2. b\n   1. c\n')

  // A selected sibling that cannot move goes along with the item above.
  const held = '- p\n  1. a\n  2. b\n  +\n  para\n'
  const [first, second] = listIndentAnswers(held, [1, 2], 'outdent')
  assert.equal(second, null)
  assert.deepEqual(first, listIndentEdits(held, 1, 'outdent'))
  // The answers keep the order of the lines asked for.
  const source = '- p\n  - a\n  - b\n'
  assert.deepEqual(listIndentAnswers(source, [2, 1], 'outdent'), listIndentAnswers(source, [1, 2], 'outdent').reverse())
})
