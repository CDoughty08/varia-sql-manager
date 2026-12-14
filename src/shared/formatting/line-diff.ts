export type LineEditOp =
  | { readonly kind: 'equal'; readonly leftIndex: number; readonly rightIndex: number }
  | { readonly kind: 'delete'; readonly leftIndex: number }
  | { readonly kind: 'insert'; readonly rightIndex: number }

const MAX_DIFF_MYERS_HALF_STEPS = 2048
const MAX_DIFF_MYERS_BUDGET = 10_000_000
const MAX_DIFF_FALLBACK_DEPTH = 8

function findMiddleSnakeLines(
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
  budget: { remaining: number }
): { readonly x: number; readonly y: number; readonly u: number; readonly v: number } | undefined {
  if (budget.remaining <= 0) return undefined
  const n = a1 - a0
  const m = b1 - b0
  const delta = n - m
  const odd = (delta & 1) !== 0
  const maxD = Math.min(Math.ceil((n + m) / 2), maxSteps)

  vf[offset + 1] = 0
  vb[offset + 1] = 0

  for (let d = 0; d <= maxD; d++) {
    budget.remaining -= 2 * d + 2
    if (budget.remaining < 0) return undefined
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && vf[offset + k - 1]! < vf[offset + k + 1]!)
        ? vf[offset + k + 1]!
        : vf[offset + k - 1]! + 1
      let y = x - k
      const sx = x
      const sy = y
      while (x < n && y < m && left[a0 + x] === right[b0 + y]) { x++; y++ }
      vf[offset + k] = x
      if (odd && k >= delta - (d - 1) && k <= delta + (d - 1) && sx >= 0 && sy >= 0 && x <= n && y <= m) {
        if (x + vb[offset + (delta - k)]! >= n) {
          return { x: a0 + sx, y: b0 + sy, u: a0 + x, v: b0 + y }
        }
      }
    }
    for (let k = -d; k <= d; k += 2) {
      let bx = k === -d || (k !== d && vb[offset + k - 1]! < vb[offset + k + 1]!)
        ? vb[offset + k + 1]!
        : vb[offset + k - 1]! + 1
      let by = bx - k
      const sbx = bx
      const sby = by
      while (bx < n && by < m && left[a1 - 1 - bx] === right[b1 - 1 - by]) { bx++; by++ }
      vb[offset + k] = bx
      if (!odd && k >= delta - d && k <= delta + d && sbx >= 0 && sby >= 0 && bx <= n && by <= m) {
        if (vf[offset + (delta - k)]! + bx >= n) {
          return { x: a1 - bx, y: b1 - by, u: a1 - sbx, v: b1 - sby }
        }
      }
    }
  }
  return undefined
}

function findPatienceAnchors(
  left: readonly string[],
  a0: number,
  a1: number,
  right: readonly string[],
  b0: number,
  b1: number
): readonly { readonly leftIndex: number; readonly rightIndex: number }[] {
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
  const pairs: Array<{ leftIndex: number; rightIndex: number }> = []
  for (let i = a0; i < a1; i++) {
    const line = left[i]!
    if (leftPos.get(line) !== i) continue
    const rj = rightPos.get(line)
    if (rj !== undefined && rj >= 0) pairs.push({ leftIndex: i, rightIndex: rj })
  }
  if (pairs.length === 0) return []
  const tails: number[] = []
  const prev = new Int32Array(pairs.length).fill(-1)
  for (let i = 0; i < pairs.length; i++) {
    const rj = pairs[i]!.rightIndex
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (pairs[tails[mid]!]!.rightIndex < rj) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1]!
    tails[lo] = i
  }
  const anchors: Array<{ leftIndex: number; rightIndex: number }> = []
  for (let cur = tails[tails.length - 1]!; cur !== -1; cur = prev[cur]!) {
    anchors.push(pairs[cur]!)
  }
  anchors.reverse()
  return anchors
}

/**
 * Histogram-style lowest-occurrence anchor pass: when Myers hits its step limit and Patience finds no
 * unique lines (`count === 1`), selects the shared line with the lowest total frequency across both sides
 * (breaking ties in favour of non-blank lines such as `GO`/`BEGIN`/`END`) and pairs its occurrences
 * monotonically so repeated-separator scripts split into small per-hunk regions instead of 1 full replace.
 */
function findHistogramAnchors(
  left: readonly string[],
  a0: number,
  a1: number,
  right: readonly string[],
  b0: number,
  b1: number
): readonly { readonly leftIndex: number; readonly rightIndex: number }[] {
  const leftCounts = new Map<string, number>()
  for (let i = a0; i < a1; i++) {
    const line = left[i]!
    leftCounts.set(line, (leftCounts.get(line) ?? 0) + 1)
  }
  const rightCounts = new Map<string, number>()
  for (let j = b0; j < b1; j++) {
    const line = right[j]!
    if (!leftCounts.has(line)) continue
    rightCounts.set(line, (rightCounts.get(line) ?? 0) + 1)
  }
  let bestLine: string | undefined
  let bestScore = Number.POSITIVE_INFINITY
  let bestNonBlank = false
  for (const [line, rc] of rightCounts) {
    const score = leftCounts.get(line)! + rc
    const nonBlank = line.trim().length > 0
    if (score < bestScore || (score === bestScore && nonBlank && !bestNonBlank)) {
      bestLine = line
      bestScore = score
      bestNonBlank = nonBlank
    }
  }
  if (bestLine === undefined) return []

  const leftIdx: number[] = []
  for (let i = a0; i < a1; i++) {
    if (left[i] === bestLine) leftIdx.push(i)
  }
  const rightIdx: number[] = []
  for (let j = b0; j < b1; j++) {
    if (right[j] === bestLine) rightIdx.push(j)
  }
  const p = leftIdx.length
  const q = rightIdx.length
  if (p === 0 || q === 0) return []
  if (p === q) {
    const anchors = new Array<{ leftIndex: number; rightIndex: number }>(p)
    for (let t = 0; t < p; t++) {
      anchors[t] = { leftIndex: leftIdx[t]!, rightIndex: rightIdx[t]! }
    }
    return anchors
  }
  const k = Math.min(p, q, 64)
  const anchors = new Array<{ leftIndex: number; rightIndex: number }>(k)
  for (let t = 0; t < k; t++) {
    anchors[t] = {
      leftIndex: leftIdx[Math.floor(((t + 0.5) * p) / k)]!,
      rightIndex: rightIdx[Math.floor(((t + 0.5) * q) / k)]!
    }
  }
  return anchors
}

function diffLinesRange(
  left: readonly string[],
  a0: number,
  a1: number,
  right: readonly string[],
  b0: number,
  b1: number,
  vf: Int32Array,
  vb: Int32Array,
  offset: number,
  out: LineEditOp[],
  depth: number,
  budget: { remaining: number }
): void {
  while (a0 < a1 && b0 < b1 && left[a0] === right[b0]) {
    out.push({ kind: 'equal', leftIndex: a0, rightIndex: b0 })
    a0++
    b0++
  }
  let suffix = 0
  while (a1 - 1 - suffix >= a0 && b1 - 1 - suffix >= b0 && left[a1 - 1 - suffix] === right[b1 - 1 - suffix]) {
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
  } else if (budget.remaining <= 0) {
    for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
    for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
  } else {
    const snake = findMiddleSnakeLines(left, a0, midA1, right, b0, midB1, vf, vb, offset, MAX_DIFF_MYERS_HALF_STEPS, budget)
    if (snake
      && snake.x >= a0 && snake.y >= b0 && snake.u <= midA1 && snake.v <= midB1
      && (snake.x - a0) + (snake.y - b0) < n + m
      && (midA1 - snake.u) + (midB1 - snake.v) < n + m) {
      diffLinesRange(left, a0, snake.x, right, b0, snake.y, vf, vb, offset, out, depth, budget)
      for (let k = 0; k < snake.u - snake.x; k++) {
        out.push({ kind: 'equal', leftIndex: snake.x + k, rightIndex: snake.y + k })
      }
      diffLinesRange(left, snake.u, midA1, right, snake.v, midB1, vf, vb, offset, out, depth, budget)
    } else if (depth < MAX_DIFF_FALLBACK_DEPTH) {
      const patienceAnchors = findPatienceAnchors(left, a0, midA1, right, b0, midB1)
      const anchors = patienceAnchors.length > 0
        ? patienceAnchors
        : findHistogramAnchors(left, a0, midA1, right, b0, midB1)
      if (anchors.length > 0) {
        let curA = a0
        let curB = b0
        for (const anchor of anchors) {
          diffLinesRange(left, curA, anchor.leftIndex, right, curB, anchor.rightIndex, vf, vb, offset, out, depth + 1, budget)
          out.push({ kind: 'equal', leftIndex: anchor.leftIndex, rightIndex: anchor.rightIndex })
          curA = anchor.leftIndex + 1
          curB = anchor.rightIndex + 1
        }
        diffLinesRange(left, curA, midA1, right, curB, midB1, vf, vb, offset, out, depth + 1, budget)
      } else {
        for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
        for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
      }
    } else {
      for (let i = a0; i < midA1; i++) out.push({ kind: 'delete', leftIndex: i })
      for (let j = b0; j < midB1; j++) out.push({ kind: 'insert', rightIndex: j })
    }
  }

  for (let s = 0; s < suffix; s++) {
    out.push({ kind: 'equal', leftIndex: midA1 + s, rightIndex: midB1 + s })
  }
}

/** Linear-space Myers + Patience line diff with bounded work budget. */
export function diffLines(left: readonly string[], right: readonly string[]): LineEditOp[] {
  const offset = MAX_DIFF_MYERS_HALF_STEPS + 1
  const bufSize = 2 * offset + 1
  const vf = new Int32Array(bufSize)
  const vb = new Int32Array(bufSize)
  const ops: LineEditOp[] = []
  diffLinesRange(left, 0, left.length, right, 0, right.length, vf, vb, offset, ops, 0, { remaining: MAX_DIFF_MYERS_BUDGET })
  return ops
}
