/**
 * Linear-space Myers (divide-and-conquer middle-snake, O(N + M) memory) line diff
 * and standard unified-diff generator for Object Diff (QOL-14).
 * Pure, dependency-free TypeScript so both the renderer and vitest exercise it directly.
 */

export interface UnifiedDiffOptions {
  readonly leftLabel: string
  readonly rightLabel: string
  readonly ignoreWhitespace?: boolean
  readonly contextLines?: number
}

export interface DiffResult {
  readonly unified: string
  readonly added: number
  readonly removed: number
  readonly identical: boolean
}

type EditOp =
  | { readonly kind: 'equal'; readonly leftIndex: number; readonly rightIndex: number }
  | { readonly kind: 'delete'; readonly leftIndex: number }
  | { readonly kind: 'insert'; readonly rightIndex: number }

/** Maximum combined span / edit depth for exact Myers divide-and-conquer before falling back to a single replace hunk. */
const maxMyersD = 1024
const maxExactSpan = 20_000

function splitLines(text: string): readonly string[] {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function linesEqual(left: string, right: string, ignoreWhitespace: boolean): boolean {
  return ignoreWhitespace ? left.trim() === right.trim() : left === right
}

interface Snake {
  readonly x: number
  readonly y: number
  readonly u: number
  readonly v: number
}

/**
 * Finds the middle snake of an optimal edit script between `left[a0..a1)` and `right[b0..b1)`
 * using Myers' bidirectional O(ND) search in O(D) linear space (`vf` and `vb` reused by caller).
 * Returns `undefined` when edit distance exceeds `maxMyersD` so the caller can fall back safely.
 */
function findMiddleSnake(
  left: readonly string[],
  a0: number,
  a1: number,
  right: readonly string[],
  b0: number,
  b1: number,
  ignoreWhitespace: boolean,
  vf: Int32Array,
  vb: Int32Array,
  offset: number
): Snake | undefined {
  const n = a1 - a0
  const m = b1 - b0
  const delta = n - m
  const odd = (delta & 1) !== 0
  const maxD = Math.min(Math.ceil((n + m) / 2), maxMyersD)

  vf[offset + 1] = 0
  vb[offset + 1] = 0

  for (let d = 0; d <= maxD; d++) {
    // Forward pass: k in [-d, d] step 2
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && vf[offset + k - 1]! < vf[offset + k + 1]!)) {
        x = vf[offset + k + 1]!
      } else {
        x = vf[offset + k - 1]! + 1
      }
      let y = x - k
      const startX = x
      const startY = y
      while (x < n && y < m && linesEqual(left[a0 + x]!, right[b0 + y]!, ignoreWhitespace)) {
        x++
        y++
      }
      vf[offset + k] = x
      if (odd && k >= delta - (d - 1) && k <= delta + (d - 1) && startX >= 0 && startY >= 0 && x <= n && y <= m) {
        const revK = delta - k
        if (x + vb[offset + revK]! >= n) {
          return { x: a0 + startX, y: b0 + startY, u: a0 + x, v: b0 + y }
        }
      }
    }

    // Backward pass: k in [-d, d] step 2 (measuring distance from (n, m) backwards)
    for (let k = -d; k <= d; k += 2) {
      let bx: number
      if (k === -d || (k !== d && vb[offset + k - 1]! < vb[offset + k + 1]!)) {
        bx = vb[offset + k + 1]!
      } else {
        bx = vb[offset + k - 1]! + 1
      }
      let by = bx - k
      const startBx = bx
      const startBy = by
      while (bx < n && by < m && linesEqual(left[a1 - 1 - bx]!, right[b1 - 1 - by]!, ignoreWhitespace)) {
        bx++
        by++
      }
      vb[offset + k] = bx
      if (!odd && k >= delta - d && k <= delta + d && startBx >= 0 && startBy >= 0 && bx <= n && by <= m) {
        const fwdK = delta - k
        if (vf[offset + fwdK]! + bx >= n) {
          return { x: a1 - bx, y: b1 - by, u: a1 - startBx, v: b1 - startBy }
        }
      }
    }
  }
  return undefined
}

/**
 * Recursively computes edit ops for `left[a0..a1)` vs `right[b0..b1)` in O(N + M) space.
 * Falls back to a clean delete+insert block if the span or edit distance exceeds bounds.
 */
function diffRange(
  left: readonly string[],
  a0: number,
  a1: number,
  right: readonly string[],
  b0: number,
  b1: number,
  ignoreWhitespace: boolean,
  vf: Int32Array,
  vb: Int32Array,
  offset: number,
  out: EditOp[]
): void {
  // Trim common prefix and suffix before recursing.
  let prefix = 0
  while (a0 + prefix < a1 && b0 + prefix < b1 && linesEqual(left[a0 + prefix]!, right[b0 + prefix]!, ignoreWhitespace)) {
    out.push({ kind: 'equal', leftIndex: a0 + prefix, rightIndex: b0 + prefix })
    prefix++
  }
  a0 += prefix
  b0 += prefix

  let suffix = 0
  while (
    a1 - 1 - suffix >= a0
    && b1 - 1 - suffix >= b0
    && linesEqual(left[a1 - 1 - suffix]!, right[b1 - 1 - suffix]!, ignoreWhitespace)
  ) {
    suffix++
  }
  const midA1 = a1 - suffix
  const midB1 = b1 - suffix

  const n = midA1 - a0
  const m = midB1 - b0
  if (n === 0) {
    for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
  } else if (m === 0) {
    for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
  } else if (n + m > maxExactSpan) {
    for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
    for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
  } else {
    const snake = findMiddleSnake(left, a0, midA1, right, b0, midB1, ignoreWhitespace, vf, vb, offset)
    const inBounds = !!snake
      && snake.x >= a0 && snake.y >= b0 && snake.u <= midA1 && snake.v <= midB1
      && snake.x <= snake.u && snake.y <= snake.v
    const madeProgress = inBounds
      && (snake.x - a0) + (snake.y - b0) < n + m
      && (midA1 - snake.u) + (midB1 - snake.v) < n + m
    if (!snake || !madeProgress) {
      for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
      for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
    } else {
      diffRange(left, a0, snake.x, right, b0, snake.y, ignoreWhitespace, vf, vb, offset, out)
      for (let k = 0; k < snake.u - snake.x; k++) {
        out.push({ kind: 'equal', leftIndex: snake.x + k, rightIndex: snake.y + k })
      }
      diffRange(left, snake.u, midA1, right, snake.v, midB1, ignoreWhitespace, vf, vb, offset, out)
    }
  }

  for (let s = 0; s < suffix; s++) {
    out.push({ kind: 'equal', leftIndex: midA1 + s, rightIndex: midB1 + s })
  }
}

function computeEdits(left: readonly string[], right: readonly string[], ignoreWhitespace: boolean): EditOp[] {
  const offset = maxMyersD + 1
  const bufSize = 2 * offset + 1
  const vf = new Int32Array(bufSize)
  const vb = new Int32Array(bufSize)
  const ops: EditOp[] = []
  diffRange(left, 0, left.length, right, 0, right.length, ignoreWhitespace, vf, vb, offset, ops)
  return ops
}

/** Builds a standard unified diff with 3 lines of context and returns summary counts. */
export function buildUnifiedDiff(leftText: string, rightText: string, options: UnifiedDiffOptions): DiffResult {
  const ignoreWhitespace = !!options.ignoreWhitespace
  const context = Math.max(0, options.contextLines ?? 3)
  const left = splitLines(leftText)
  const right = splitLines(rightText)
  const ops = computeEdits(left, right, ignoreWhitespace)

  let added = 0
  let removed = 0
  const changeIndices: number[] = []
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    if (op.kind === 'insert') { added++; changeIndices.push(i) }
    else if (op.kind === 'delete') { removed++; changeIndices.push(i) }
  }

  if (changeIndices.length === 0) {
    return { unified: '', added: 0, removed: 0, identical: true }
  }

  const hunks: Array<{ start: number; end: number }> = []
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - context)
    const end = Math.min(ops.length, idx + context + 1)
    const prev = hunks[hunks.length - 1]
    if (prev && start <= prev.end) prev.end = Math.max(prev.end, end)
    else hunks.push({ start, end })
  }

  const out: string[] = [`--- ${options.leftLabel}`, `+++ ${options.rightLabel}`]

  for (const hunk of hunks) {
    let leftStart = 1
    let rightStart = 1
    let leftCount = 0
    let rightCount = 0
    let sawLeft = false
    let sawRight = false
    const lines: string[] = []

    for (let i = hunk.start; i < hunk.end; i++) {
      const op = ops[i]!
      if (op.kind === 'equal') {
        if (!sawLeft) { leftStart = op.leftIndex + 1; sawLeft = true }
        if (!sawRight) { rightStart = op.rightIndex + 1; sawRight = true }
        leftCount++
        rightCount++
        lines.push(` ${left[op.leftIndex]!}`)
      } else if (op.kind === 'delete') {
        if (!sawLeft) { leftStart = op.leftIndex + 1; sawLeft = true }
        leftCount++
        lines.push(`-${left[op.leftIndex]!}`)
      } else {
        if (!sawRight) { rightStart = op.rightIndex + 1; sawRight = true }
        rightCount++
        lines.push(`+${right[op.rightIndex]!}`)
      }
    }

    if (!sawLeft) {
      let prevLeft = 0
      for (let i = hunk.start - 1; i >= 0; i--) {
        const op = ops[i]!
        if (op.kind === 'equal' || op.kind === 'delete') { prevLeft = op.leftIndex + 1; break }
      }
      leftStart = prevLeft
    }
    if (!sawRight) {
      let prevRight = 0
      for (let i = hunk.start - 1; i >= 0; i--) {
        const op = ops[i]!
        if (op.kind === 'equal' || op.kind === 'insert') { prevRight = op.rightIndex + 1; break }
      }
      rightStart = prevRight
    }

    const leftHeader = leftCount === 1 ? `${leftStart}` : `${leftStart},${leftCount}`
    const rightHeader = rightCount === 1 ? `${rightStart}` : `${rightStart},${rightCount}`
    out.push(`@@ -${leftHeader} +${rightHeader} @@`)
    out.push(...lines)
  }

  return { unified: out.join('\n') + '\n', added, removed, identical: false }
}
