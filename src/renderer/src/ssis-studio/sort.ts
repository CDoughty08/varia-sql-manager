/** Natural, case-insensitive lexicographical comparator for SSIS Studio explorer items (SSDT-aligned). */
export function compareSsisNames(a: string, b: string): number {
  const primary = a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  if (primary !== 0) return primary
  return a.localeCompare(b, undefined, { numeric: true })
}

/** Returns a new array sorted by `name` (natural case-insensitive) with optional `relativePath` / `sourcePath` tie-break. */
export function sortSsisByName<T extends { readonly name: string; readonly relativePath?: string; readonly sourcePath?: string }>(
  items: readonly T[]
): T[] {
  return [...items].sort((a, b) => {
    const byNameBase = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
    if (byNameBase !== 0) return byNameBase
    const pathA = a.relativePath ?? a.sourcePath
    const pathB = b.relativePath ?? b.sourcePath
    if (pathA !== undefined && pathB !== undefined) {
      const byPath = compareSsisNames(pathA, pathB)
      if (byPath !== 0) return byPath
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true })
  })
}
