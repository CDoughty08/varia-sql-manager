/**
 * Runs `work` across `items` with at most `concurrency` promises in flight, preserving input index order.
 * When `cancelled` returns true, workers stop claiming new indices; unclaimed slots remain `undefined`.
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  work: (item: T, index: number) => Promise<R>,
  cancelled?: () => boolean
): Promise<(R | undefined)[]> {
  const results = new Array<R | undefined>(items.length)
  if (!items.length) return results
  const limit = Math.max(1, Math.min(concurrency, items.length))
  let cursor = 0
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      if (cancelled?.()) return
      const index = cursor++
      if (index >= items.length) return
      results[index] = await work(items[index]!, index)
    }
  })
  await Promise.all(workers)
  return results
}
