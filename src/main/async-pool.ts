/**
 * Runs `work` across `items` with at most `concurrency` promises in flight, preserving input index order.
 * When `cancelled` returns true or any worker throws, workers stop claiming new indices and all in-flight
 * work settles before `mapBounded` resolves or rethrows the first error.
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
  let failed = false
  let firstError: unknown
  const workers = Array.from({ length: limit }, async () => {
    while (true) {
      if (failed || cancelled?.()) return
      const index = cursor++
      if (index >= items.length) return
      try {
        results[index] = await work(items[index]!, index)
      } catch (error) {
        if (!failed) { failed = true; firstError = error }
        return
      }
    }
  })
  await Promise.all(workers)
  if (failed) throw firstError
  return results
}
