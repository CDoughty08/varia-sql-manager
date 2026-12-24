// Edit › Advanced's text commands as pure functions over a minimal model, so they are tested without Monaco. Each
// returns Monaco-shaped edits and the selections to show afterwards; `applyTextOp` applies them as one undo step.
import { diffLines } from '../../../shared/formatting/line-diff'

export interface TextRange { readonly startLineNumber: number; readonly startColumn: number; readonly endLineNumber: number; readonly endColumn: number }
/** Monaco's ISelection: the anchor (`selectionStart…`) and the caret (`position…`). */
export interface TextSelection { readonly selectionStartLineNumber: number; readonly selectionStartColumn: number; readonly positionLineNumber: number; readonly positionColumn: number }
export interface TextEdit { readonly range: TextRange; readonly text: string }
/** What text operations read from a model. */
export interface TextModelLike {
  getLineCount(): number
  getLineContent(lineNumber: number): string
  getValueInRange(range: TextRange): string
  getValueLengthInRange(range: TextRange): number
}
export interface TextOp {
  readonly edits: readonly TextEdit[]
  /**
   * The selections afterwards, worked out from the edits themselves: Monaco's inverse edits are not in `edits` order
   * when ranges touch, and 1,000 or more edits merge into one.
   */
  readonly selections: readonly TextSelection[]
}
export interface IndentOptions { readonly indentSize: number; readonly insertSpaces: boolean }

export const textOpLimits = { characters: 1_000_000, lines: 100_000 } as const
export const tooLargeMessage = 'The selection is too large to change (more than 1,000,000 characters).'

const rangeOf = (selection: TextSelection): TextRange => {
  const forward = selection.selectionStartLineNumber < selection.positionLineNumber
    || (selection.selectionStartLineNumber === selection.positionLineNumber && selection.selectionStartColumn <= selection.positionColumn)
  return forward
    ? { startLineNumber: selection.selectionStartLineNumber, startColumn: selection.selectionStartColumn, endLineNumber: selection.positionLineNumber, endColumn: selection.positionColumn }
    : { startLineNumber: selection.positionLineNumber, startColumn: selection.positionColumn, endLineNumber: selection.selectionStartLineNumber, endColumn: selection.selectionStartColumn }
}
const isEmpty = (range: TextRange) => range.startLineNumber === range.endLineNumber && range.startColumn === range.endColumn
const reversed = (selection: TextSelection) => rangeOf(selection).startLineNumber !== selection.selectionStartLineNumber || rangeOf(selection).startColumn !== selection.selectionStartColumn
const select = (range: TextRange, backwards: boolean): TextSelection => backwards
  ? { selectionStartLineNumber: range.endLineNumber, selectionStartColumn: range.endColumn, positionLineNumber: range.startLineNumber, positionColumn: range.startColumn }
  : { selectionStartLineNumber: range.startLineNumber, selectionStartColumn: range.startColumn, positionLineNumber: range.endLineNumber, positionColumn: range.endColumn }
const caret = (lineNumber: number, column: number): TextSelection => ({ selectionStartLineNumber: lineNumber, selectionStartColumn: column, positionLineNumber: lineNumber, positionColumn: column })

/** Throws the size error when the selections hold more than the limits; checked before any text is read. */
export function checkSelectionSize(model: Pick<TextModelLike, 'getValueLengthInRange'>, selections: readonly TextSelection[]): void {
  let characters = 0, lines = 0
  for (const selection of selections) {
    const range = rangeOf(selection)
    lines += range.endLineNumber - range.startLineNumber + 1
    characters += model.getValueLengthInRange(range)
    if (characters > textOpLimits.characters || lines > textOpLimits.lines) throw new Error(tooLargeMessage)
  }
}

/**
 * Make Uppercase and Make Lowercase, as Visual Studio's Edit.MakeUppercase: each non-empty selection changes and stays
 * selected over the new text (which can be longer: 'ß' becomes 'SS'); an empty one changes the character after the caret
 * and moves past it. `toUpperCase` with no locale argument behaves the same in every locale except for its default, so
 * the result does not depend on the user's.
 */
export function caseEdits(model: TextModelLike, selections: readonly TextSelection[], mode: 'upper' | 'lower'): TextOp {
  checkSelectionSize(model, selections)
  const convert = (text: string) => mode === 'upper' ? text.toUpperCase() : text.toLowerCase()
  const edits: TextEdit[] = []
  // Each selection's result, in the coordinates from before the edits.
  const plan: ({ range: TextRange; backwards: boolean } | { caret: TextSelection })[] = []
  // Case mapping never adds or removes a line break, so each changed line only shifts the columns after a changed
  // segment, by the segment's change in length.
  const shifts = new Map<number, { column: number; delta: number }[]>()
  for (const selection of selections) {
    let range = rangeOf(selection), wasCaret = false
    if (isEmpty(range)) {
      const line = model.getLineContent(range.startLineNumber), offset = range.startColumn - 1
      if (offset >= line.length) { plan.push({ caret: selection }); continue }
      // A whole code point, so a surrogate pair is never split.
      const length = String.fromCodePoint(line.codePointAt(offset)!).length
      range = { ...range, endColumn: range.startColumn + length }
      wasCaret = true
    }
    const text = model.getValueInRange(range), next = convert(text)
    plan.push(wasCaret ? { caret: caret(range.endLineNumber, range.endColumn) } : { range, backwards: reversed(selection) })
    if (next === text) continue
    edits.push({ range, text: next })
    const before = text.split(/\r\n|\r|\n/), after = next.split(/\r\n|\r|\n/)
    before.forEach((segment, index) => {
      const delta = after[index].length - segment.length
      if (!delta) return
      const lineNumber = range.startLineNumber + index, column = (index ? 1 : range.startColumn) + segment.length
      const line = shifts.get(lineNumber) ?? []
      line.push({ column, delta })
      shifts.set(lineNumber, line)
    })
  }
  // Prefix sums per line, so up to Monaco's 10,000 cursors on one line each move in O(log n).
  const sums = new Map([...shifts].map(([lineNumber, line]) => {
    line.sort((a, b) => a.column - b.column)
    let total = 0
    return [lineNumber, { columns: line.map(shift => shift.column), totals: line.map(shift => (total += shift.delta)) }]
  }))
  const move = (lineNumber: number, column: number) => {
    const line = sums.get(lineNumber)
    if (!line) return column
    let low = 0, high = line.columns.length
    while (low < high) { const middle = (low + high) >> 1; if (line.columns[middle] <= column) low = middle + 1; else high = middle }
    return low ? column + line.totals[low - 1] : column
  }
  return {
    edits,
    selections: plan.map(item => {
      if ('caret' in item) return caret(item.caret.positionLineNumber, move(item.caret.positionLineNumber, item.caret.positionColumn))
      const { range } = item
      return select({ startLineNumber: range.startLineNumber, startColumn: move(range.startLineNumber, range.startColumn), endLineNumber: range.endLineNumber, endColumn: move(range.endLineNumber, range.endColumn) }, item.backwards)
    })
  }
}

/** The lines a selection's line commands act on: a multi-line selection that ends at column 1 leaves out its last line. */
function selectedLines(selection: TextSelection): number[] {
  const range = rangeOf(selection)
  const last = range.endLineNumber > range.startLineNumber && range.endColumn === 1 ? range.endLineNumber - 1 : range.endLineNumber
  return Array.from({ length: last - range.startLineNumber + 1 }, (_, index) => range.startLineNumber + index)
}

/**
 * SSMS's Increase and Decrease Line Indent: every line a selection touches, a caret's included, gains one indent unit at
 * column 1 (a tab, or `indentSize` spaces) or loses one (a leading tab, or up to `indentSize` leading spaces). Empty
 * lines are skipped when more than one line is affected. Selections move with their text.
 */
export function indentEdits(model: TextModelLike, selections: readonly TextSelection[], options: IndentOptions, mode: 'increase' | 'decrease'): TextOp {
  checkSelectionSize(model, selections)
  const lines = [...new Set(selections.flatMap(selectedLines))].sort((a, b) => a - b)
  const unit = options.insertSpaces ? ' '.repeat(options.indentSize) : '\t'
  const delta = new Map<number, number>(), edits: TextEdit[] = []
  for (const lineNumber of lines) {
    const content = model.getLineContent(lineNumber)
    if (lines.length > 1 && !content.length) continue
    if (mode === 'increase') {
      edits.push({ range: { startLineNumber: lineNumber, startColumn: 1, endLineNumber: lineNumber, endColumn: 1 }, text: unit })
      delta.set(lineNumber, unit.length)
      continue
    }
    let remove = 0
    if (content.startsWith('\t')) remove = 1
    else while (remove < options.indentSize && content[remove] === ' ') remove++
    if (!remove) continue
    edits.push({ range: { startLineNumber: lineNumber, startColumn: 1, endLineNumber: lineNumber, endColumn: 1 + remove }, text: '' })
    delta.set(lineNumber, -remove)
  }
  const move = (lineNumber: number, column: number, anchorOfLines: boolean) => {
    const change = delta.get(lineNumber)
    if (!change) return column
    // A selection of whole lines keeps starting at column 1, so it still covers the indent it gained.
    if (change > 0) return anchorOfLines && column === 1 ? 1 : column + change
    return Math.max(1, column + change)
  }
  return {
    edits,
    selections: selections.map(selection => {
      const range = rangeOf(selection), whole = !isEmpty(range)
      const start = { lineNumber: range.startLineNumber, column: move(range.startLineNumber, range.startColumn, whole) }
      const end = { lineNumber: range.endLineNumber, column: move(range.endLineNumber, range.endColumn, false) }
      return select({ startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column }, reversed(selection))
    })
  }
}

export interface MinimalTextChange {
  readonly startOffset: number
  readonly endOffset: number
  readonly text: string
}

/**
 * Computes the minimal single-span replacement from `current` to `next` by trimming common prefix and suffix,
 * backing out of `\r\n` line-break boundaries and UTF-16 surrogate pairs so Monaco never splits them.
 * Returns `null` when `current === next`.
 */
export function computeMinimalTextEdit(current: string, next: string): MinimalTextChange | null {
  if (current === next) return null
  let start = 0
  let end = 0
  while (start < current.length && start < next.length && current[start] === next[start]) start++
  while (end < current.length - start && end < next.length - start && current[current.length - 1 - end] === next[next.length - 1 - end]) end++
  // Never inside a line break or a surrogate pair, which the model would split.
  while (start > 0 && (current[start - 1] === '\r' || (current.charCodeAt(start - 1) & 0xfc00) === 0xd800)) start--
  while (end > 0 && (
    current[current.length - end - 1] === '\r'
    || next[next.length - end - 1] === '\r'
    || (current.charCodeAt(current.length - end) & 0xfc00) === 0xdc00
    || (next.charCodeAt(next.length - end) & 0xfc00) === 0xdc00
  )) end--
  return {
    startOffset: start,
    endOffset: current.length - end,
    text: next.slice(start, next.length - end)
  }
}

/** Converts a 1-based `(lineNumber, column)` into a UTF-16 offset in `text`. */
export function positionToOffsetInText(text: string, lineNumber: number, column: number): number {
  const targetLine = Math.max(1, Math.trunc(lineNumber))
  const targetCol = Math.max(1, Math.trunc(column))
  let line = 1
  let lineStart = 0
  let i = 0
  while (i < text.length && line < targetLine) {
    const ch = text.charCodeAt(i)
    if (ch === 13 /* \r */) {
      i += text.charCodeAt(i + 1) === 10 ? 2 : 1
      line++
      lineStart = i
    } else if (ch === 10 /* \n */) {
      i++
      line++
      lineStart = i
    } else {
      i++
    }
  }
  let lineEnd = lineStart
  while (lineEnd < text.length) {
    const ch = text.charCodeAt(lineEnd)
    if (ch === 13 || ch === 10) break
    lineEnd++
  }
  return Math.min(lineEnd, lineStart + targetCol - 1)
}

/** Converts a UTF-16 offset in `text` into a 1-based `{ lineNumber, column }`. */
export function offsetToPositionInText(text: string, rawOffset: number): { readonly lineNumber: number; readonly column: number } {
  const offset = Math.max(0, Math.min(text.length, Math.trunc(rawOffset)))
  let line = 1
  let lineStart = 0
  let i = 0
  while (i < offset) {
    const ch = text.charCodeAt(i)
    if (ch === 13 /* \r */) {
      i += text.charCodeAt(i + 1) === 10 ? 2 : 1
      line++
      lineStart = i
    } else if (ch === 10 /* \n */) {
      i++
      line++
      lineStart = i
    } else {
      i++
    }
  }
  return { lineNumber: line, column: Math.max(1, offset - lineStart + 1) }
}

interface RawLineSlice {
  readonly raw: string
  readonly startOffset: number
  readonly endOffset: number
}

function splitRawLinesWithOffsets(text: string): RawLineSlice[] {
  const slices: RawLineSlice[] = []
  let start = 0
  let i = 0
  while (i < text.length) {
    const ch = text.charCodeAt(i)
    if (ch === 13 /* \r */) {
      const end = text.charCodeAt(i + 1) === 10 ? i + 2 : i + 1
      slices.push({ raw: text.slice(start, end), startOffset: start, endOffset: end })
      start = end
      i = end
    } else if (ch === 10 /* \n */) {
      const end = i + 1
      slices.push({ raw: text.slice(start, end), startOffset: start, endOffset: end })
      start = end
      i = end
    } else {
      i++
    }
  }
  if (start < text.length || slices.length === 0) {
    slices.push({ raw: text.slice(start), startOffset: start, endOffset: text.length })
  }
  return slices
}

/**
 * Computes one minimal UTF-16 replacement per changed hunk using Myers + Patience line diffing,
 * preserving untouched lines (and their Monaco bookmarks/decorations) even when both line 1 and
 * the final newline change. Returns strictly ascending, non-overlapping edits (empty when identical).
 */
export function computeMinimalTextEdits(current: string, next: string): MinimalTextChange[] {
  if (current === next) return []
  const leftSlices = splitRawLinesWithOffsets(current)
  const rightSlices = splitRawLinesWithOffsets(next)
  if (leftSlices.length <= 1 && rightSlices.length <= 1) {
    const single = computeMinimalTextEdit(current, next)
    return single ? [single] : []
  }

  const leftRaw = leftSlices.map(s => s.raw)
  const rightRaw = rightSlices.map(s => s.raw)
  const ops = diffLines(leftRaw, rightRaw)

  interface HunkSpan {
    startOffset: number
    endOffset: number
    newStartOffset: number
    newEndOffset: number
    text: string
  }

  const rawEdits: HunkSpan[] = []
  let idx = 0
  let leftCursor = 0
  let rightCursor = 0

  while (idx < ops.length) {
    const op = ops[idx]!
    if (op.kind === 'equal') {
      leftCursor = op.leftIndex + 1
      rightCursor = op.rightIndex + 1
      idx++
      continue
    }
    let delStart = -1
    let delEnd = -1
    let insStart = -1
    let insEnd = -1
    while (idx < ops.length && ops[idx]!.kind !== 'equal') {
      const cur = ops[idx++]!
      if (cur.kind === 'delete') {
        if (delStart < 0) delStart = cur.leftIndex
        delEnd = cur.leftIndex + 1
        leftCursor = cur.leftIndex + 1
      } else {
        if (insStart < 0) insStart = cur.rightIndex
        insEnd = cur.rightIndex + 1
        rightCursor = cur.rightIndex + 1
      }
    }

    const oldStart = delStart >= 0
      ? leftSlices[delStart]!.startOffset
      : (leftCursor < leftSlices.length ? leftSlices[leftCursor]!.startOffset : current.length)
    const oldEnd = delEnd > delStart
      ? leftSlices[delEnd - 1]!.endOffset
      : oldStart
    const newStart = insStart >= 0
      ? rightSlices[insStart]!.startOffset
      : (rightCursor < rightSlices.length ? rightSlices[rightCursor]!.startOffset : next.length)
    const newEnd = insEnd > insStart
      ? rightSlices[insEnd - 1]!.endOffset
      : newStart

    const oldChunk = current.slice(oldStart, oldEnd)
    const newChunk = next.slice(newStart, newEnd)
    const inner = computeMinimalTextEdit(oldChunk, newChunk)
    if (!inner) continue

    const editStart = oldStart + inner.startOffset
    const editEnd = oldStart + inner.endOffset
    const editNewStart = newStart + inner.startOffset
    const editNewEnd = editNewStart + inner.text.length

    const prev = rawEdits[rawEdits.length - 1]
    if (prev && editStart <= prev.endOffset) {
      // Merge touching/overlapping hunks cleanly so Monaco always receives disjoint edits.
      prev.endOffset = Math.max(prev.endOffset, editEnd)
      prev.newEndOffset = Math.max(prev.newEndOffset, editNewEnd)
      prev.text = next.slice(prev.newStartOffset, prev.newEndOffset)
    } else {
      rawEdits.push({
        startOffset: editStart,
        endOffset: editEnd,
        newStartOffset: editNewStart,
        newEndOffset: editNewEnd,
        text: inner.text
      })
    }
  }

  return rawEdits.map(e => ({ startOffset: e.startOffset, endOffset: e.endOffset, text: e.text }))
}

interface LineIndex {
  readonly starts: readonly number[]
  readonly contentEnds: readonly number[]
  readonly length: number
}

function buildLineIndex(text: string): LineIndex {
  const starts: number[] = [0]
  const contentEnds: number[] = []
  let i = 0
  while (i < text.length) {
    const ch = text.charCodeAt(i)
    if (ch === 13 /* \r */) {
      contentEnds.push(i)
      i += text.charCodeAt(i + 1) === 10 ? 2 : 1
      starts.push(i)
    } else if (ch === 10 /* \n */) {
      contentEnds.push(i)
      i++
      starts.push(i)
    } else {
      i++
    }
  }
  contentEnds.push(text.length)
  return { starts, contentEnds, length: text.length }
}

function positionToOffsetIndexed(index: LineIndex, lineNumber: number, column: number): number {
  const lineIdx = Math.max(0, Math.min(index.starts.length - 1, Math.trunc(lineNumber) - 1))
  const targetCol = Math.max(1, Math.trunc(column))
  return Math.min(index.contentEnds[lineIdx]!, index.starts[lineIdx]! + targetCol - 1)
}

function offsetToPositionIndexed(index: LineIndex, rawOffset: number): { readonly lineNumber: number; readonly column: number } {
  const offset = Math.max(0, Math.min(index.length, Math.trunc(rawOffset)))
  let lo = 0
  let hi = index.starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (index.starts[mid]! <= offset) lo = mid
    else hi = mid - 1
  }
  return { lineNumber: lo + 1, column: Math.max(1, offset - index.starts[lo]! + 1) }
}

/** Converts sorted UTF-16 `MinimalTextChange` spans into Monaco `TextEdit` operations in O(N + H log L). */
export function minimalEditsToTextEdits(current: string, changes: readonly MinimalTextChange[]): TextEdit[] {
  if (changes.length === 0) return []
  const index = buildLineIndex(current)
  return changes.map(change => {
    const from = offsetToPositionIndexed(index, change.startOffset)
    const to = offsetToPositionIndexed(index, change.endOffset)
    return {
      range: {
        startLineNumber: from.lineNumber,
        startColumn: from.column,
        endLineNumber: to.lineNumber,
        endColumn: to.column
      },
      text: change.text
    }
  })
}

/**
 * Maps editor selections cleanly through one or more sorted non-overlapping minimal edits in O(N + C log(L + H)).
 */
export function mapSelectionsThroughTextEdits(
  current: string,
  next: string,
  changes: readonly MinimalTextChange[],
  selections: readonly TextSelection[] | null | undefined,
  placeInsideTargetOffset?: number | boolean
): TextSelection[] {
  if (!selections || selections.length === 0) {
    return [{ selectionStartLineNumber: 1, selectionStartColumn: 1, positionLineNumber: 1, positionColumn: 1 }]
  }
  if (changes.length === 0) {
    return selections.map(sel => ({ ...sel }))
  }
  const curIndex = buildLineIndex(current)
  const nextIndex = buildLineIndex(next)

  // Prefix cumulative deltas for O(log H) offset mapping across multiple hunks.
  const cumDelta = new Int32Array(changes.length + 1)
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i]!
    cumDelta[i + 1] = cumDelta[i]! + (c.text.length - (c.endOffset - c.startOffset))
  }
  const lastChange = changes[changes.length - 1]!
  const lastNewEnd = lastChange.startOffset + cumDelta[changes.length - 1]! + lastChange.text.length

  const mapOffset = (oldOffset: number): number => {
    // Binary search for first edit whose endOffset > oldOffset.
    let lo = 0
    let hi = changes.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (changes[mid]!.endOffset <= oldOffset) lo = mid + 1
      else hi = mid
    }
    let mapped: number
    if (lo === changes.length || oldOffset <= changes[lo]!.startOffset) {
      mapped = oldOffset + cumDelta[lo]!
    } else {
      const c = changes[lo]!
      const newStart = c.startOffset + cumDelta[lo]!
      const newEnd = newStart + c.text.length
      const insideTarget = typeof placeInsideTargetOffset === 'number'
        ? placeInsideTargetOffset
        : placeInsideTargetOffset === true
          ? (changes.length === 1 ? newEnd : lastNewEnd)
          : undefined
      mapped = insideTarget !== undefined ? insideTarget : Math.min(newEnd, oldOffset + cumDelta[lo]!)
    }
    mapped = Math.max(0, Math.min(next.length, mapped))
    // Avoid splitting `\r\n` or UTF-16 surrogate pairs.
    if (mapped > 0 && mapped < next.length && next.charCodeAt(mapped - 1) === 13 && next.charCodeAt(mapped) === 10) mapped--
    if (mapped > 0 && mapped < next.length && (next.charCodeAt(mapped - 1) & 0xfc00) === 0xd800 && (next.charCodeAt(mapped) & 0xfc00) === 0xdc00) mapped--
    return mapped
  }

  return selections.map(sel => {
    const startOff = positionToOffsetIndexed(curIndex, sel.selectionStartLineNumber, sel.selectionStartColumn)
    const endOff = positionToOffsetIndexed(curIndex, sel.positionLineNumber, sel.positionColumn)
    const mappedStart = offsetToPositionIndexed(nextIndex, mapOffset(startOff))
    const mappedEnd = offsetToPositionIndexed(nextIndex, mapOffset(endOff))
    return {
      selectionStartLineNumber: mappedStart.lineNumber,
      selectionStartColumn: mappedStart.column,
      positionLineNumber: mappedEnd.lineNumber,
      positionColumn: mappedEnd.column
    }
  })
}

/** The editor calls `applyTextOp` makes. */
export interface TextOpEditor {
  pushUndoStop(): boolean
  executeEdits(source: string, edits: { range: TextRange; text: string }[], endCursorState: () => null): boolean
  setSelections(selections: readonly TextSelection[]): void
}
/** Applies `op` as one undo step, then selects what it says; with no edits, only the selections change. */
export function applyTextOp(editor: TextOpEditor, source: string, op: TextOp): void {
  if (op.edits.length) {
    editor.pushUndoStop()
    editor.executeEdits(source, op.edits.map(edit => ({ range: edit.range, text: edit.text })), () => null)
    editor.pushUndoStop()
  }
  if (op.selections.length) editor.setSelections(op.selections)
}

/**
 * The `lineNumbersMinChars` that fits every line number of `text`, at least `least`. An editor filled a chunk a frame is
 * given it at the start: a line number column that grows by a digit during the fill moves the text and, with word wrap on,
 * makes Monaco wrap every line again in one task.
 */
export function lineNumberChars(text: string, least: number): number {
  const count = (part: string) => {
    let found = 0
    for (let index = text.indexOf(part); index >= 0; index = text.indexOf(part, index + part.length)) found++
    return found
  }
  // Monaco ends a line at LF, CRLF and a lone CR.
  return Math.max(least, String(1 + count('\n') + count('\r') - count('\r\n')).length)
}
