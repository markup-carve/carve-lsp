/** What a list move must not change: every item with its own content, and the level of items that do not move. */
import { listTree, type TreeItem } from './list-items.js'
import { resolvedDocument } from './parse-cache.js'

type Tree = Map<number, TreeItem>
type Fields = Record<string, unknown>

const NO_LINES: ReadonlySet<number> = new Set()

/**
 * The blocks and text of a document with the line of the item that holds them, or null when it does not parse.
 * Lists count only by their attributes, since a move splits and joins them. `bare` names lines with a
 * marker that has no content yet; their text is the marker, so it is left out.
 */
export function listContent(source: string, bare: ReadonlySet<number> = NO_LINES): string | null {
  const content: unknown[] = []
  const visitFields = (fields: Fields, owner: string, depth: number): void => {
    for (const [name, value] of Object.entries(fields)) if (name !== 'pos' && typeof value === 'object') visit(value, owner, depth)
  }
  const visit = (value: unknown, owner: string, depth: number): void => {
    if (Array.isArray(value)) { for (const entry of value) visit(entry, owner, depth); return }
    if (!value || typeof value !== 'object') return
    const node = value as Fields & { pos?: { startLine?: number } }
    const line = (node.pos?.startLine ?? 0) - 1
    if (node['type'] === 'list') {
      const first = (node['children'] as Array<typeof node>)[0]
      if (node['attrs']) content.push(['list', first?.pos?.startLine, node['attrs']])
      visit(node['children'], owner, depth)
    } else if (node['type'] === 'list_item') {
      const inner = owner.startsWith(`${line}:`) ? `${owner}:` : `${line}:`
      content.push(['item', inner, node['task'], node['attrs']])
      visit(node['children'], inner, 0)
    } else {
      const marker = bare.has(line) && (node['type'] === 'text' || node['type'] === 'paragraph')
      // The lines of the texts say where the breaks are.
      if (node['type'] !== 'document' && node['type'] !== 'soft_break' && !marker) {
        const own = Object.entries(node).filter(([name, field]) => name === 'attrs' || typeof field !== 'object')
        content.push([line, owner, depth, own])
      }
      visitFields(node, owner, depth + 1)
    }
  }
  try {
    visit(resolvedDocument(source), '', 0)
  } catch {
    return null
  }
  return JSON.stringify(content)
}

/** The items on the lines `moved` and those in them change their level by `step`; all others keep theirs. */
export function keepsLevels(before: Tree, after: Tree, moved: ReadonlySet<number>, step: number): boolean {
  return [...moved].every((line) => before.has(line)) && before.size === after.size && [...before].every(([line, item]) => {
    const now = after.get(line)
    const chain = chainOf(item)
    return now !== undefined && chainOf(now).length === chain.length + (chain.some((entry) => moved.has(entry)) ? step : 0)
  })
}

/** Items that neither move nor lie in one that does keep their level, and stay items. */
export function keepsOtherLevels(before: string, after: string, moved: ReadonlySet<number>): boolean {
  const now = listTree(after)
  return [...listTree(before) ?? []].every(([line, item]) =>
    chainOf(item).some((entry) => moved.has(entry)) || (now?.has(line) === true && chainOf(now.get(line)!).length === chainOf(item).length))
}

function chainOf(item: TreeItem): number[] {
  const chain: number[] = []
  for (let entry: TreeItem | undefined = item; entry; entry = entry.parent) chain.push(entry.line)
  return chain
}
