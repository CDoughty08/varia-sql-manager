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

/**
 * Maximum bidirectional half-steps per side for exact Myers middle-snake search (effective edit distance D <= 2 * maxMyersHalfSteps = 8,192).
 * A shared cumulative diagonal step budget (`maxCumulativeMyersSteps`) bounds total work across all recursive gaps so
 * adversarial multi-gap inputs cannot multiply Myers cost. Above these bounds, `diffRange` uses O((N + M) log K)
 * Patience unique-line anchors, then a bounded furthest-reaching diagonal split, and finally a direct delete+insert block.
 */
const maxMyersHalfSteps = 4096
const probeMyersHalfSteps = 64
const maxCumulativeMyersSteps = 20_000_000
const maxFallbackDepth = 8
const noNewlineMarker = '\\ No newline at end of file'

interface MyersBudget {
  remainingSteps: number
}

interface SplitLines {
  readonly lines: readonly string[]
  readonly trailingNewline: boolean
}

function splitLines(text: string): SplitLines {
  if (!text) return { lines: [], trailingNewline: false }
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const trailingNewline = normalized.endsWith('\n')
  const lines = normalized.split('\n')
  if (trailingNewline) lines.pop()
  return { lines, trailingNewline }
}

interface Snake {
  readonly x: number
  readonly y: number
  readonly u: number
  readonly v: number
}

interface SplitPoint {
  readonly x: number
  readonly y: number
}

type MiddleSnakeResult =
  | { readonly kind: 'snake'; readonly snake: Snake }
  | { readonly kind: 'split'; readonly split: SplitPoint }
  | undefined

/**
 * Finds the middle snake of an optimal edit script between `left[a0..a1)` and `right[b0..b1)`
 * using Myers' bidirectional O(ND) search in O(D) linear space (`vf` and `vb` reused by caller).
 * When edit distance exceeds `2 * maxMyersHalfSteps`, returns the furthest-reaching diagonal split
 * (if any matching lines were reached) so the caller can fall back without collapsing the whole range.
 */
function findMiddleSnake(
  left: readonly string[],
  a0: number,
  a1: number,
  right: readonly string[],
  b0: number,
  b1: number,
  vf: Int32Array,
  vb: Int32Array,
  offset: number,
  maxSteps: number,
  budget: MyersBudget
): MiddleSnakeResult {
  if (budget.remainingSteps <= 0) return undefined
  const n = a1 - a0
  const m = b1 - b0
  const delta = n - m
  const odd = (delta & 1) !== 0
  const maxD = Math.min(Math.ceil((n + m) / 2), maxSteps)

  vf[offset + 1] = 0
  vb[offset + 1] = 0

  for (let d = 0; d <= maxD; d++) {
    budget.remainingSteps -= 2 * d + 2
    if (budget.remainingSteps < 0) return undefined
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
      while (x < n && y < m && left[a0 + x] === right[b0 + y]) {
        x++
        y++
      }
      vf[offset + k] = x
      if (odd && k >= delta - (d - 1) && k <= delta + (d - 1) && startX >= 0 && startY >= 0 && x <= n && y <= m) {
        const revK = delta - k
        if (x + vb[offset + revK]! >= n) {
          return { kind: 'snake', snake: { x: a0 + startX, y: b0 + startY, u: a0 + x, v: b0 + y } }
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
      while (bx < n && by < m && left[a1 - 1 - bx] === right[b1 - 1 - by]) {
        bx++
        by++
      }
      vb[offset + k] = bx
      if (!odd && k >= delta - d && k <= delta + d && startBx >= 0 && startBy >= 0 && bx <= n && by <= m) {
        const fwdK = delta - k
        if (vf[offset + fwdK]! + bx >= n) {
          return { kind: 'snake', snake: { x: a1 - bx, y: b1 - by, u: a1 - startBx, v: b1 - startBy } }
        }
      }
    }
  }

  // Exceeded half-step cap: find the furthest-reaching interior diagonal that matched at least one equal line (`x + y > maxD`).
  let bestScore = 0
  let bestSplit: SplitPoint | undefined
  for (let k = -maxD; k <= maxD; k += 2) {
    const x = vf[offset + k]!
    const y = x - k
    const fwdScore = x + y - maxD
    if (fwdScore > bestScore && x >= 0 && x <= n && y >= 0 && y <= m && (x > 0 || y > 0) && (x < n || y < m)) {
      bestScore = fwdScore
      bestSplit = { x: a0 + x, y: b0 + y }
    }
    const bx = vb[offset + k]!
    const by = bx - k
    const bwdScore = bx + by - maxD
    if (bwdScore > bestScore && bx >= 0 && bx <= n && by >= 0 && by <= m && (bx > 0 || by > 0) && (bx < n || by < m)) {
      bestScore = bwdScore
      bestSplit = { x: a1 - bx, y: b1 - by }
    }
  }
  return bestSplit ? { kind: 'split', split: bestSplit } : undefined
}

interface Anchor {
  readonly leftIndex: number
  readonly rightIndex: number
}

/**
 * Patience unique-line Longest Increasing Subsequence (O((N + M) log K)):
 * finds exact matching anchor lines unique in both slices to split large high-churn ranges cleanly.
 */
function findUniqueAnchors(
  left: readonly string[],
  a0: number,
  a1: number,
  right: readonly string[],
  b0: number,
  b1: number
): readonly Anchor[] {
  const leftPos = new Map<string, number>()
  for (let i = a0; i < a1; i++) {
    const line = left[i]!
    leftPos.set(line, leftPos.has(line) ? -1 : i)
  }
  const rightPos = new Map<string, number>()
  for (let j = b0; j < b1; j++) {
    const line = right[j]!
    const lp = leftPos.get(line)
    if (lp === undefined || lp < 0) continue
    rightPos.set(line, rightPos.has(line) ? -1 : j)
  }

  const pairs: Anchor[] = []
  for (let i = a0; i < a1; i++) {
    const line = left[i]!
    if (leftPos.get(line) !== i) continue
    const rj = rightPos.get(line)
    if (rj !== undefined && rj >= 0) pairs.push({ leftIndex: i, rightIndex: rj })
  }
  if (pairs.length === 0) return []

  const tailIdx: number[] = []
  const prev = new Int32Array(pairs.length).fill(-1)
  for (let i = 0; i < pairs.length; i++) {
    const rj = pairs[i]!.rightIndex
    let lo = 0
    let hi = tailIdx.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (pairs[tailIdx[mid]!]!.rightIndex < rj) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tailIdx[lo - 1]!
    tailIdx[lo] = i
  }

  const anchors: Anchor[] = []
  for (let cur = tailIdx[tailIdx.length - 1]!; cur !== -1; cur = prev[cur]!) {
    anchors.push(pairs[cur]!)
  }
  anchors.reverse()
  return anchors
}

/**
 * Recursively computes edit ops for `left[a0..a1)` vs `right[b0..b1)` in O(N + M) space.
 * Uses exact Myers up to `2 * maxMyersHalfSteps` edits, then Patience unique-line anchors / bounded diagonal split.
 */
function diffRange(
  left: readonly string[],
  a0: number,
  a1: number,
  right: readonly string[],
  b0: number,
  b1: number,
  vf: Int32Array,
  vb: Int32Array,
  offset: number,
  out: EditOp[],
  fallbackDepth: number,
  budget: MyersBudget
): void {
  // Trim common prefix and suffix before recursing.
  let prefix = 0
  while (a0 + prefix < a1 && b0 + prefix < b1 && left[a0 + prefix] === right[b0 + prefix]) {
    out.push({ kind: 'equal', leftIndex: a0 + prefix, rightIndex: b0 + prefix })
    prefix++
  }
  a0 += prefix
  b0 += prefix

  let suffix = 0
  while (
    a1 - 1 - suffix >= a0
    && b1 - 1 - suffix >= b0
    && left[a1 - 1 - suffix] === right[b1 - 1 - suffix]
  ) {
    suffix++
  }
  const midA1 = a1 - suffix
  const midB1 = b1 - suffix

  const n = midA1 - a0
  const m = midB1 - b0
  const emitSnakeOrReplace = (snake: Snake): void => {
    const inBounds = snake.x >= a0 && snake.y >= b0 && snake.u <= midA1 && snake.v <= midB1
      && snake.x <= snake.u && snake.y <= snake.v
    const madeProgress = inBounds
      && (snake.x - a0) + (snake.y - b0) < n + m
      && (midA1 - snake.u) + (midB1 - snake.v) < n + m
    if (madeProgress) {
      diffRange(left, a0, snake.x, right, b0, snake.y, vf, vb, offset, out, fallbackDepth, budget)
      for (let k = 0; k < snake.u - snake.x; k++) {
        out.push({ kind: 'equal', leftIndex: snake.x + k, rightIndex: snake.y + k })
      }
      diffRange(left, snake.u, midA1, right, snake.v, midB1, vf, vb, offset, out, fallbackDepth, budget)
    } else {
      for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
      for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
    }
  }

  const splitOnAnchors = (anchors: readonly Anchor[]): void => {
    let curA = a0
    let curB = b0
    for (const anchor of anchors) {
      diffRange(left, curA, anchor.leftIndex, right, curB, anchor.rightIndex, vf, vb, offset, out, fallbackDepth + 1, budget)
      out.push({ kind: 'equal', leftIndex: anchor.leftIndex, rightIndex: anchor.rightIndex })
      curA = anchor.leftIndex + 1
      curB = anchor.rightIndex + 1
    }
    diffRange(left, curA, midA1, right, curB, midB1, vf, vb, offset, out, fallbackDepth + 1, budget)
  }

  if (n === 0) {
    for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
  } else if (m === 0) {
    for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
  } else if (budget.remainingSteps <= 0) {
    for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
    for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
  } else {
    // For very large spans, run a tiny O(64^2) Myers probe first to preserve exact minimality on sparse edits,
    // then prefer O((N + M) log K) unique-line Patience anchors before spending the full Myers budget.
    if (n + m > 2 * maxMyersHalfSteps && fallbackDepth < maxFallbackDepth) {
      const probe = findMiddleSnake(left, a0, midA1, right, b0, midB1, vf, vb, offset, probeMyersHalfSteps, budget)
      if (probe?.kind === 'snake') {
        emitSnakeOrReplace(probe.snake)
      } else {
        const anchors = findUniqueAnchors(left, a0, midA1, right, b0, midB1)
        if (anchors.length > 0) {
          splitOnAnchors(anchors)
        } else {
          const found = findMiddleSnake(left, a0, midA1, right, b0, midB1, vf, vb, offset, maxMyersHalfSteps, budget)
          if (found?.kind === 'snake') {
            emitSnakeOrReplace(found.snake)
          } else if (found?.kind === 'split' && budget.remainingSteps > 0) {
            const { split } = found
            diffRange(left, a0, split.x, right, b0, split.y, vf, vb, offset, out, fallbackDepth + 1, budget)
            diffRange(left, split.x, midA1, right, split.y, midB1, vf, vb, offset, out, fallbackDepth + 1, budget)
          } else {
            for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
            for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
          }
        }
      }
    } else {
      const found = findMiddleSnake(left, a0, midA1, right, b0, midB1, vf, vb, offset, maxMyersHalfSteps, budget)
      if (found?.kind === 'snake') {
        emitSnakeOrReplace(found.snake)
      } else {
        const anchors = fallbackDepth < maxFallbackDepth && budget.remainingSteps > 0
          ? findUniqueAnchors(left, a0, midA1, right, b0, midB1)
          : []
        if (anchors.length > 0) {
          splitOnAnchors(anchors)
        } else if (found?.kind === 'split' && fallbackDepth < maxFallbackDepth && budget.remainingSteps > 0) {
          const { split } = found
          diffRange(left, a0, split.x, right, b0, split.y, vf, vb, offset, out, fallbackDepth + 1, budget)
          diffRange(left, split.x, midA1, right, split.y, midB1, vf, vb, offset, out, fallbackDepth + 1, budget)
        } else {
          for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
          for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
        }
      }
    }
  }

  for (let s = 0; s < suffix; s++) {
    out.push({ kind: 'equal', leftIndex: midA1 + s, rightIndex: midB1 + s })
  }
}

function computeEdits(left: readonly string[], right: readonly string[]): EditOp[] {
  const offset = maxMyersHalfSteps + 1
  const bufSize = 2 * offset + 1
  const vf = new Int32Array(bufSize)
  const vb = new Int32Array(bufSize)
  const ops: EditOp[] = []
  const budget: MyersBudget = { remainingSteps: maxCumulativeMyersSteps }
  diffRange(left, 0, left.length, right, 0, right.length, vf, vb, offset, ops, 0, budget)
  return ops
}

/** Rewrites any trailing equal line whose newline termination differs between left and right so unified diff and Monaco agree. */
function normalizeTrailingNewlineOps(
  ops: EditOp[],
  leftLen: number,
  leftTrailingNewline: boolean,
  rightLen: number,
  rightTrailingNewline: boolean
): EditOp[] {
  if (leftTrailingNewline && rightTrailingNewline) return ops
  if (leftLen === 0 || rightLen === 0) return ops
  let needsRewrite = false
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i]!
    if (op.kind !== 'equal') continue
    const leftHasNl = op.leftIndex < leftLen - 1 || leftTrailingNewline
    const rightHasNl = op.rightIndex < rightLen - 1 || rightTrailingNewline
    if (leftHasNl !== rightHasNl) { needsRewrite = true; break }
    if (op.leftIndex < leftLen - 1 && op.rightIndex < rightLen - 1) break
  }
  if (!needsRewrite) return ops

  const rewritten: EditOp[] = []
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    if (op.kind === 'equal') {
      const leftHasNl = op.leftIndex < leftLen - 1 || leftTrailingNewline
      const rightHasNl = op.rightIndex < rightLen - 1 || rightTrailingNewline
      if (leftHasNl !== rightHasNl) {
        rewritten.push({ kind: 'delete', leftIndex: op.leftIndex })
        rewritten.push({ kind: 'insert', rightIndex: op.rightIndex })
        continue
      }
    }
    rewritten.push(op)
  }
  return rewritten
}

/** Canonicalizes every contiguous non-equal run so all deletes precede all inserts (standard `diff -u` / `git diff` order). */
function canonicalizeChangeRuns(ops: EditOp[]): EditOp[] {
  const canonical: EditOp[] = []
  let i = 0
  while (i < ops.length) {
    if (ops[i]!.kind === 'equal') {
      canonical.push(ops[i++]!)
      continue
    }
    const deletes: EditOp[] = []
    const inserts: EditOp[] = []
    while (i < ops.length && ops[i]!.kind !== 'equal') {
      const op = ops[i++]!
      if (op.kind === 'delete') deletes.push(op)
      else inserts.push(op)
    }
    for (let d = 0; d < deletes.length; d++) canonical.push(deletes[d]!)
    for (let k = 0; k < inserts.length; k++) canonical.push(inserts[k]!)
  }
  return canonical
}

/** Builds a standard unified diff with 3 lines of context and returns summary counts. */
export function buildUnifiedDiff(leftText: string, rightText: string, options: UnifiedDiffOptions): DiffResult {
  const ignoreWhitespace = !!options.ignoreWhitespace
  const context = Math.max(0, options.contextLines ?? 3)
  const leftSplit = splitLines(leftText)
  const rightSplit = splitLines(rightText)
  const left = leftSplit.lines
  const right = rightSplit.lines
  const leftCompare = ignoreWhitespace ? left.map(line => line.trim()) : left
  const rightCompare = ignoreWhitespace ? right.map(line => line.trim()) : right
  const ops = canonicalizeChangeRuns(
    normalizeTrailingNewlineOps(
      computeEdits(leftCompare, rightCompare),
      left.length,
      leftSplit.trailingNewline,
      right.length,
      rightSplit.trailingNewline
    )
  )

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
        if (op.leftIndex === left.length - 1 && !leftSplit.trailingNewline) {
          lines.push(noNewlineMarker)
        }
      } else if (op.kind === 'delete') {
        if (!sawLeft) { leftStart = op.leftIndex + 1; sawLeft = true }
        leftCount++
        lines.push(`-${left[op.leftIndex]!}`)
        if (op.leftIndex === left.length - 1 && !leftSplit.trailingNewline) {
          lines.push(noNewlineMarker)
        }
      } else {
        if (!sawRight) { rightStart = op.rightIndex + 1; sawRight = true }
        rightCount++
        lines.push(`+${right[op.rightIndex]!}`)
        if (op.rightIndex === right.length - 1 && !rightSplit.trailingNewline) {
          lines.push(noNewlineMarker)
        }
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
    for (let i = 0; i < lines.length; i++) out.push(lines[i]!)
  }

  return { unified: out.join('\n') + '\n', added, removed, identical: false }
}
