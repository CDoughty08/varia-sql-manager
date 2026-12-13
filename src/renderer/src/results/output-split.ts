export type OutputPosition = 'below' | 'right'
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>
type Field = OutputPosition | 'position'
const key = (field: Field) => 'varia.split.queryOutput.' + field
const initial = { below: 0.34, right: 0.5 }
const validFraction = (value: unknown): value is number => typeof value === 'number' && value > 0 && value < 1

function fraction(raw: string | null): number | undefined {
  if (!raw || raw.length > 32) return
  try {
    const value: unknown = JSON.parse(raw)
    if (validFraction(value)) return value
  } catch { /* A corrupt field does not invalidate the other two preferences. */ }
}

/** One instance for all query windows. No document identifiers or calculated pixel sizes reach storage. */
export class OutputSplitDefaults {
  private position: OutputPosition = 'below'
  private readonly sizes = { ...initial }
  private resizedBelow = false

  constructor(private readonly storage: () => StorageAccess = () => globalThis.localStorage) {
    const read = (field: Field) => {
      try { return storage().getItem(key(field)) } catch { return null }
    }
    if (read('position') === 'right') this.position = 'right'
    this.sizes.below = fraction(read('below')) ?? initial.below
    this.sizes.right = fraction(read('right')) ?? initial.right
  }

  /** Apply before the first split is shown. Only a durable preference permits acknowledging the seed. */
  seedBelow(seed: number): boolean {
    if (!validFraction(seed)) return false
    try {
      const storage = this.storage()
      // Re-read on every attempt. A failed read cannot tell us that a stored split is missing.
      const saved = fraction(storage.getItem(key('below')))
      if (!this.resizedBelow) this.sizes.below = saved ?? seed
      if (saved !== undefined) return true
      storage.setItem(key('below'), String(this.sizes.below))
      return fraction(storage.getItem(key('below'))) === this.sizes.below
    } catch { return false }
  }

  private save(field: Field, value: OutputPosition | number): void {
    try { this.storage().setItem(key(field), String(value)) } catch { /* Keep this session's choices. */ }
  }

  /** Keep this with the query through remounts. Opening a document alone initializes neither axis. */
  forQuery(crossEngine = false) {
    let preferred: OutputPosition | undefined = crossEngine ? 'below' : undefined
    const sizes: Partial<Record<OutputPosition, number>> = {}
    // Only completed user resizes call this. In a narrow Right layout the displayed axis is Below.
    const commit = (axis: OutputPosition, value: number) => {
      if (!validFraction(value) || crossEngine && axis !== 'below') return
      sizes[axis] = this.sizes[axis] = value
      if (axis === 'below') this.resizedBelow = true
      this.save(axis, value)
    }
    return {
      show: () => preferred ??= this.position,
      choose: (position: OutputPosition) => {
        if (crossEngine) return
        preferred = this.position = position
        this.save('position', position)
      },
      current: (axis: OutputPosition) => sizes[axis] ?? this.sizes[axis],
      fraction: (axis: OutputPosition) => sizes[axis] ??= this.sizes[axis],
      commit,
      reset: (axis: OutputPosition) => commit(axis, initial[axis])
    }
  }
}
