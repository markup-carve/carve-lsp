/**
 * `carve.listIndent` for a selection. The answers are applied together, so they are computed as one
 * move of the selected items, and no two answers touch the same line.
 */
import {
  BARE_MARKER, increment, indentedOrdinal, ITEM_MARKER, joinsFullList, listIndentEdits, markersOffColumn, ordinalAt, ordinalIn, outdentedMarker,
  plusHoldsItem, repeatedNumber, sameAttachments, shapeOf, shiftLines, shiftSiblings, spacedCodeLines, withOrdinal, type ContinuationEdit, type ListIndentDirection, type Shape,
} from './format.js'
import { keepsLevels, keepsOtherLevels, listContent } from './list-move-content.js'
import { attachedBlocks, listTree, markerAttachments, type TreeItem } from './list-items.js'
import { sourceLines } from './position.js'

type Tree = Map<number, TreeItem>

/** A text on the way to the result. Lines never shift, so a line number names the same item throughout. */
interface State { lines: string[]; text: string; tree: Tree }

/** One selected item, with its number in the result when it is known not to be the one it gets by itself. */
interface Move { line: number; ordinal?: string }

/**
 * One answer per line, in the order asked for: null where nothing moves, where the item moves with
 * its selected parent, and for a repeated line.
 */
export function listIndentAnswers(source: string, lines: readonly number[], direction: ListIndentDirection): Array<ContinuationEdit[] | null> {
  if (lines.length === 1) return [listIndentEdits(source, lines[0]!, direction)]
  const answers = groupAnswers(source, lines, direction)
  return lines.map((line, index) => (lines.indexOf(line) === index ? answers.get(line) ?? null : null))
}

// Bounds the time for a selection with many failing markers; those not tried by then stay text.
const MOST_TRIES = 32

/**
 * A marker without content counts as an item only if the result reads right without the content, too.
 * Where it does not, the markers are halved until only those that fail are left out.
 */
function groupAnswers(source: string, lines: readonly number[], direction: ListIndentDirection): Map<number, ContinuationEdit[]> {
  let tries = 0
  const move = (bare: readonly number[]) => {
    const group = new GroupMove(source, lines, direction, bare)
    const result = group.answers()
    // Items that move one by one cost about a tenth of a try each.
    tries += 1 + (group.ranOut ? (result?.size ?? lines.length) / 10 : 0)
    return result
  }
  const text = sourceLines(source)
  const markers = [...new Set(lines)].filter((line) => /(?:[-*.)]|\[ \])[ \t]+$/.test(text[line] ?? '')).sort((a, b) => a - b)
  let kept: number[] = []
  let answers: Map<number, ContinuationEdit[]> | null = null
  const add = (more: number[]): void => {
    if (tries >= MOST_TRIES) return
    const result = move([...kept, ...more])
    if (result) {
      kept = [...kept, ...more]
      answers = result
    } else if (more.length > 1) {
      const half = more.length >> 1
      add(more.slice(0, half))
      add(more.slice(half))
    }
  }
  add(markers)
  return answers ?? move([])!
}

class GroupMove {
  readonly #source: string[]
  /** Selected content-less markers, which count as the items they become. */
  #completed: ReadonlySet<number> = new Set()
  readonly #start: State | null
  readonly #selected: number[]
  #edits = new Map<number, ContinuationEdit[]>()
  #moved = new Set<number>()
  #refused = new Set<number>()
  /** A list ran out of numbers, as behind `z.`: no count holds, so the items move one by one. */
  ranOut = false

  constructor(source: string, lines: readonly number[], readonly direction: ListIndentDirection, bare: readonly number[]) {
    this.#source = sourceLines(source)
    this.#selected = [...new Set(lines)].sort((a, b) => a - b)
    this.#start = this.#complete(bare)
  }

  /** The answers by line, or null when the result changes what the document holds. */
  answers(): Map<number, ContinuationEdit[]> | null {
    const answers = new Map<number, ContinuationEdit[]>()
    if (!this.#start) return answers
    const refused = new Set<number>()
    let ordinals = new Map<number, string>()
    let state: State
    for (let counted = false; ; ) {
      this.#edits = new Map()
      this.#moved = new Set()
      this.#refused = new Set()
      const moves = this.#moves(this.#start, refused, ordinals)
      const alone = this.ranOut
      state = alone ? this.#oneByOne(this.#start, moves) : this.#apply(this.#start, moves)
      // Each item took its number as if it moved alone; where they land tells how they count on.
      const next = alone || counted || this.#refused.size > 0 ? null : this.#count(state)
      if (this.ranOut && !alone) {
        // What the group refused may still move by itself.
        refused.clear()
        ordinals = new Map()
        continue
      }
      if (this.#refused.size === 0) {
        if (!next) break
        counted = true
        ordinals = next
        continue
      }
      // The items in a refused one, and the numbers of those behind it, were settled as if it moved.
      for (const line of this.#refused) refused.add(line)
      ordinals = new Map()
      counted = false
    }
    if (this.#completed.size > 0 && !this.#holds(state.lines)) return null
    const owners = [...this.#moved].sort((a, b) => a - b)
    for (const line of owners) answers.set(line, [])
    let owner = -1
    for (const line of [...this.#edits.keys()].sort((a, b) => a - b)) {
      while (owner + 1 < owners.length && owners[owner + 1]! <= line) owner++
      answers.get(owners[owner]!)!.push(...this.#edit(line, state.lines[line]!))
    }
    return answers
  }

  /** The result reads right as written, where a marker without content counts as an item only if it moved. */
  #holds(result: string[]): boolean {
    const bare = new Set([...this.#completed].filter((line) => this.#moved.has(line)))
    const written = result.map((text, line) => this.#written(text, line))
    const counted = (lines: string[]): Tree => listTree(lines.map((text, line) => (bare.has(line) ? `${text}x` : text)).join('\n')) ?? new Map()
    const [source, after] = [this.#source.join('\n'), written.join('\n')]
    return keepsLevels(counted(this.#source), counted(written), this.#moved, this.direction === 'indent' ? 1 : -1) &&
      listContent(source, bare) === listContent(after, bare) && keepsOtherLevels(source, after, this.#moved)
  }

  #written(text: string, line: number): string {
    return this.#completed.has(line) ? text.slice(0, -1) : text
  }

  /** The start text with an `x` behind each marker in `bare`. */
  #complete(bare: readonly number[]): State | null {
    const complete = (lines: readonly number[]): State | null => {
      this.#completed = new Set(lines)
      return stateOf(this.#source.map((text, line) => (this.#completed.has(line) ? `${text}x` : text)))
    }
    const state = complete(bare)
    const markers = bare.filter((line) => {
      const item = state?.tree.get(line)
      return item && BARE_MARKER.test(this.#source[line]!.slice(item.character))
    })
    return markers.length === bare.length ? state : complete(markers)
  }

  /** The selected items that can move by themselves. The first of a list has nothing to nest under, a top-level one no parent to leave. */
  #moves({ tree }: State, refused: ReadonlySet<number>, ordinals: ReadonlyMap<number, string>): Move[] {
    const moving = new Set<TreeItem>()
    const moves: Move[] = []
    for (const line of this.#selected) {
      const item = tree.get(line)
      if (!item || refused.has(line) || ancestors(item).some((entry) => moving.has(entry))) continue
      if (this.direction === 'indent' ? item.list.items[0] === item : !item.parent) continue
      moving.add(item)
      moves.push({ line, ordinal: ordinals.get(line) })
    }
    return moves
  }

  /** The numbers that let all moved items count on from the one above them, or null when they do already. */
  #count({ lines, tree }: State): Map<number, string> | null {
    let differs = false
    const ordinals = new Map<number, string>()
    for (const list of new Set([...this.#moved].map((line) => tree.get(line)!.list))) {
      // The list they join tells whether its numbers repeat; items in a list of their own do as before.
      const joined = list.items.filter((item) => !this.#moved.has(item.line))
      const before = this.#start!.tree.get(list.items[0]!.line)!.list.items
      const repeated = joined.length > 0 ? repeatedNumber(lines, joined)
        : repeatedNumber(this.#start!.lines, before) && list.items.map((item) => ordinalAt(lines, item)).find(Boolean)
      let last: string | null = null
      for (const item of list.ordered ? list.items : []) {
        const written = ordinalAt(lines, item)
        const next: string | null = last === null ? null : increment(last, list.olType)
        const counts = written === undefined || (this.#moved.has(item.line) && repeated === undefined)
        if (counts && last !== null && next === null) {
          this.ranOut = true
          return null
        }
        if (written === undefined) last = next ?? ordinalIn(lines, item) ?? null
        else last = (this.#moved.has(item.line) ? repeated ?? next : null) ?? written
        if (!this.#moved.has(item.line) || written === undefined || last === null) continue
        ordinals.set(item.line, last)
        differs ||= last !== written
      }
    }
    return differs ? ordinals : null
  }

  /**
   * Makes the moves as if one by one: indents from the top, so that an item finds the one above it
   * already nested; outdents from the bottom, so that an item no longer takes the ones below along.
   */
  #apply(state: State, moves: Move[]): State {
    if (moves.length === 0) return state
    const inner = innerMoves(state.tree, moves, this.direction)
    if (inner.size > 0) {
      const settled = this.#apply(state, moves.filter((move) => inner.has(move)))
      return this.#apply(settled, moves.filter((move) => !inner.has(move)))
    }
    // Lists of another kind below an outdented item stay at their column, unless that changes the tree.
    const ways: Array<[number, boolean]> = this.direction === 'indent' ? [[-1, false]] : [[-1, false], [Infinity, false], [-1, true]]
    for (const [through, front] of ways) {
      const together = this.#together(state, moves, through, front)
      if (together) return together
    }
    if (moves.length === 1) return this.#single(state, moves[0]!)
    const half = moves.length >> 1
    const parts = [moves.slice(0, half), moves.slice(half)]
    if (this.direction === 'outdent') parts.reverse()
    return parts.reduce((current, part) => this.#apply(current, part), state)
  }

  /** Each move as `listIndentEdits` answers it, in the order `#apply` stands for. */
  #oneByOne(start: State, moves: Move[]): State {
    const ordered = this.direction === 'indent' ? moves : [...moves].reverse()
    return ordered.reduce((state, move) => this.#single(state, move), start)
  }

  #single(state: State, { line, ordinal }: Move): State {
    const item = state.tree.get(line)!
    const { items } = item.list
    if (joinsFullList(state.lines, item, this.direction === 'indent' ? items[items.indexOf(item) - 1] : undefined)) this.ranOut = true
    const edits = listIndentEdits(state.text, line, this.direction, ordinal)
    const lines = [...state.lines]
    for (const { range, newText } of edits ?? []) {
      const text = lines[range.start.line]!
      lines[range.start.line] = text.slice(0, range.start.character) + newText + text.slice(range.end.character)
    }
    const after = edits && stateOf(lines)
    if (!after || !this.#keepsOthers(state.tree, after.tree, line)) {
      this.#refused.add(line)
      return state
    }
    this.#record([line], edits)
    return after
  }

  /** No item is lost or gained, and those outside the one that moved, and outside the parent it left, stay where they are. */
  #keepsOthers(before: Tree, after: Tree, line: number): boolean {
    const item = before.get(line)!
    const end = (this.direction === 'outdent' ? item.parent! : item).endLine
    return before.size === after.size && [...before].every(([at, entry]) =>
      (at >= line && at <= end ? after.has(at) : place(after.get(at)) === place(entry)))
  }

  /** All moves in one step, or null when the parser does not read the result as exactly these moves. */
  #together(state: State, moves: Move[], through: number, front: boolean): State | null {
    const { lines, tree } = state
    const attached = attachedBlocks(state.text)
    const markerAttached = markerAttachments(state.text)
    const code = spacedCodeLines(lines, 0, lines.length - 1)
    const plan = { next: [...lines], edits: [] as ContinuationEdit[], parents: new Map<TreeItem, TreeItem | undefined>() }
    const roots = new Set(moves.map(({ line }) => tree.get(line)!))
    for (const { line, ordinal } of moves) {
      const item = tree.get(line)!
      const shape = shapeOf(lines, item, code)
      if (!shape || plusHoldsItem(lines, item, shape, attached, markerAttached)) return null
      if (joinsFullList(lines, item, this.direction === 'indent' ? hostOf(item, roots) : undefined)) this.ranOut = true
      const planned = this.direction === 'indent'
        ? planIndent(lines, item, shape, roots, ordinal, attached, plan)
        : planOutdent(lines, item, shape, roots, ordinal, attached, plan, through, front)
      if (!planned) return null
    }
    const after = stateOf(plan.next)
    if (!after || !sameTree(tree, after.tree, plan.parents) || !sameAttachments(after.text, attached, markerAttached)) return null
    if (listContent(after.text) !== listContent(state.text)) return null
    if (moves.some(({ line }) => after.tree.get(line)!.container !== (tree.get(line)!.parent ?? tree.get(line)!).container)) return null
    if (this.direction === 'outdent') {
      const off = markersOffColumn(after.text)
      if (moves.some(({ line }) => off.has(line))) return null
    }
    this.#record(moves.map(({ line }) => line), plan.edits)
    return after
  }

  #record(lines: number[], edits: ContinuationEdit[]): void {
    for (const line of lines) this.#moved.add(line)
    for (const edit of edits) {
      const { line } = edit.range.start
      this.#edits.set(line, [...this.#edits.get(line) ?? [], edit])
    }
  }

  /** The one edit for a line: as it was made, or the difference when several moves changed the line. */
  #edit(line: number, result: string): ContinuationEdit[] {
    const edits = this.#edits.get(line)!
    if (edits.length === 1) return edits
    const old = this.#source[line]!
    const text = this.#written(result, line)
    if (old === text) return []
    let start = 0
    while (start < old.length && start < text.length && old[start] === text[start]) start++
    let tail = 0
    while (tail < Math.min(old.length, text.length) - start && old.at(-1 - tail) === text.at(-1 - tail)) tail++
    return [{ range: { start: { line, character: start }, end: { line, character: old.length - tail } }, newText: text.slice(start, text.length - tail) }]
  }
}

interface Plan { next: string[]; edits: ContinuationEdit[]; parents: Map<TreeItem, TreeItem | undefined> }
type Attached = ReturnType<typeof attachedBlocks>

/** Nests `item` under the nearest sibling above that stays, behind the items of this group already there. */
function planIndent(
  lines: string[], item: TreeItem, shape: Shape, roots: ReadonlySet<TreeItem>, ordinal: string | undefined,
  attached: Attached, plan: Plan,
): boolean {
  const host = hostOf(item, roots)
  if (!host) return false
  const width = ITEM_MARKER.exec(lines[host.line]!.slice(host.character))?.[0].length
  if (!width) return false
  shiftLines(plan.next, plan.edits, item, shape, width, withOrdinal(shape.marker, ordinal ?? indentedOrdinal(lines, item, host)), attached)
  plan.parents.set(item, host)
  return true
}

/** Moves `item` to its parent's column, with the siblings below it up to the next one in `roots` as its children. */
function planOutdent(
  lines: string[], item: TreeItem, shape: Shape, roots: ReadonlySet<TreeItem>, ordinal: string | undefined, attached: Attached, plan: Plan, through: number, front: boolean,
): boolean {
  const parent = item.parent!
  const removed = item.character - parent.character
  if (removed <= 0 || removed > shape.indent.length) return false
  const end = endOfTaken(item, roots)
  const marker = ordinal === undefined ? outdentedMarker(lines, item, shape.marker) : withOrdinal(shape.marker, ordinal)
  shiftLines(plan.next, plan.edits, item, shape, -removed, marker, attached)
  plan.parents.set(item, parent.parent)
  const siblings = shiftSiblings(lines, plan.next, plan.edits, item, shape, parent.character, attached, end, through, front)
  for (const sibling of siblings ?? []) plan.parents.set(sibling, item)
  return siblings !== null
}

/** The nearest sibling above an indented item that stays. */
function hostOf(item: TreeItem, roots: ReadonlySet<TreeItem>): TreeItem | undefined {
  const { items } = item.list
  let index = items.indexOf(item) - 1
  while (index >= 0 && roots.has(items[index]!)) index--
  return items[index]
}

/** The line that ends what an outdented item takes along: the next of `roots` in its parent, or the parent's end. */
function endOfTaken(item: TreeItem, roots: ReadonlySet<TreeItem>): number {
  const parent = item.parent!
  return parent.lists.slice(parent.lists.indexOf(item.list)).flatMap((list) => list.items)
    .find((entry) => entry.line > item.line && roots.has(entry))?.line ?? parent.endLine + 1
}

/**
 * The moves of items inside a sibling that another move nests under or takes along. They come first:
 * such an item can land in the very list the other one joins or takes along.
 */
function innerMoves(tree: Tree, moves: Move[], direction: ListIndentDirection): Set<Move> {
  const roots = new Set(moves.map(({ line }) => tree.get(line)!))
  const inner = new Set<Move>()
  for (const root of roots) {
    const host = direction === 'indent' ? hostOf(root, roots) : undefined
    const [from, end] = host ? [host.line, host.endLine + 1] : direction === 'indent' ? [0, 0] : [root.endLine, endOfTaken(root, roots)]
    for (const move of moves) if (move.line > from && move.line < end) inner.add(move)
  }
  return inner
}

function stateOf(lines: string[]): State | null {
  const text = lines.join('\n')
  const tree = listTree(text)
  return tree && { lines, text, tree }
}

function ancestors(item: TreeItem): TreeItem[] {
  const found: TreeItem[] = []
  for (let entry = item.parent; entry; entry = entry.parent) found.push(entry)
  return found
}

/** Names an item by its line, and by its depth among the items opening on that line. */
function nameOf(item: TreeItem | undefined): string {
  return item ? `${item.line}:${ancestors(item).filter((entry) => entry.line === item.line).length}` : ''
}

function place(item: TreeItem | undefined): string | undefined {
  return item && `${item.line}<${nameOf(item.parent)}`
}

/** Every item is still one, under the parent in `moved` or else under the one it had. */
function sameTree(before: Tree, after: Tree, moved: Map<TreeItem, TreeItem | undefined>): boolean {
  return before.size === after.size && [...before].every(([line, item]) => {
    const now = after.get(line)
    return now !== undefined && nameOf(now.parent) === nameOf(moved.has(item) ? moved.get(item) : item.parent)
  })
}
