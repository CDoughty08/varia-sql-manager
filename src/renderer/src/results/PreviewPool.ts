import { limits as wire } from '../../../shared/ipc/wire/protocol'
import { Emitter } from '../core/events'
import { gridLimits as g } from '../grid/constants'
import type { PrettyCache } from './CellPreviews'
import type { CellValue } from './ResultClient'

interface Read {
  readonly slot: PreviewSlot
  run(): Promise<void>
}

interface LoadedCell {
  readonly raw: CellValue
  readonly pretty?: PrettyCache
  readonly error?: string
}

/** One pool for all drawers, including popouts. Pin snapshots have their own longer-lived allowance. */
export class PreviewPool {
  private readonly waiting = new Set<Read>()
  private readonly charges = new Map<PreviewSlot, number>()
  private running = 0

  // Even a maximum binary cell fits alone. Hex adds a 0x prefix to both the raw text and model.
  constructor(private readonly limit: number = Math.max(g.uiCacheUnits, 2 * (2 + 2 * wire.cell.maxBinary))) {}

  enqueue(read: Read): () => void {
    this.waiting.add(read)
    this.pump()
    return () => { this.waiting.delete(read) }
  }

  private pump(): void {
    while (this.running < 2 && this.waiting.size) {
      const queue = [...this.waiting]
      const next = queue.find(read => read.slot.explicit) ?? queue.find(read => read.slot.focused()) ?? queue[0]
      this.waiting.delete(next)
      this.running++
      // Count outstanding getCell promises. ResultClient rejects on abort even if the worker is still formatting.
      void next.run().finally(() => {
        this.running--
        this.pump()
      })
    }
  }

  release(slot: PreviewSlot): void { this.charges.delete(slot) }

  retain(slot: PreviewSlot, cell: LoadedCell): 'ok' | 'paused' | 'oversize' {
    const raw = cell.raw.text.length, pretty = cell.pretty?.text.length ?? 0
    // Reserve the larger model before Monaco starts a chunked fill. Switching modes needs no further space.
    const charge = raw + pretty + Math.max(raw, pretty)
    if (charge > this.limit) return 'oversize'
    let need = charge - this.limit
    for (const [other, units] of this.charges) if (other !== slot) need += units
    if (need > 0) {
      if (!slot.explicit && !slot.focused()) return 'paused'
      // Evict in admission order, protecting the focused query unless the user explicitly chose Load.
      const victims = [...this.charges].filter(([other, units]) => other !== slot && units && (!other.focused() || slot.explicit))
        .sort(([a], [b]) => Number(a.focused()) - Number(b.focused()))
      let count = 0
      while (need > 0 && count < victims.length) need -= victims[count++][1]
      if (need > 0) return 'paused'
      for (const [other] of victims.slice(0, count)) other.pause()
    }
    this.charges.set(slot, charge)
    return 'ok'
  }
}

/** One visible target. A displaced drawer stays paused until Load or a different selection. */
export class PreviewSlot {
  private readonly changed = new Emitter<void>()
  private value: LoadedCell | 'paused' | undefined
  private cancel?: () => void
  explicit = false

  constructor(private readonly pool: PreviewPool, readonly focused: () => boolean) {}

  subscribe = (listener: () => void) => this.changed.subscribe(listener).dispose
  getSnapshot = () => this.value
  isPaused = () => this.value === 'paused'
  finishLoad(): void { this.explicit = false }

  load = (): void => {
    if (this.value !== 'paused') return
    this.explicit = true
    this.value = undefined
    this.changed.emit()
  }

  pause(): void {
    this.clear()
    this.value = 'paused'
    this.changed.emit()
  }

  clear(): void {
    this.cancel?.()
    this.pool.release(this)
    this.value = undefined
    this.explicit = false
  }

  accept(cell: LoadedCell): void {
    if (this.value === 'paused') return
    const result = this.pool.retain(this, cell)
    if (result === 'paused') return this.pause()
    if (result === 'oversize') {
      this.clear()
      this.value = { raw: { text: '', isNull: false, truncated: false, error: true, formatted: false },
        error: 'This value is too large for Cell Preview.' }
    } else this.value = cell
    this.changed.emit()
  }

  read(get: (signal: AbortSignal) => Promise<CellValue>, hold: () => (() => void) | undefined, format?: PrettyCache['lang']): () => void {
    if (this.value === 'paused') return () => {}
    const abort = new AbortController()
    let release: (() => void) | undefined
    const finish = () => {
      release?.()
      release = undefined
    }
    const dequeue = this.pool.enqueue({
      slot: this,
      run: async () => {
        let result: CellValue
        let error: string | undefined
        try {
          release = hold()
          result = await get(abort.signal)
        } catch (reason) {
          error = reason instanceof Error ? reason.message : String(reason)
          result = { text: '', isNull: false, truncated: false, error: true, formatted: false }
        } finally {
          finish()
        }
        if (abort.signal.aborted) return
        if (!format) this.accept({ raw: result, error })
        else if (this.value && this.value !== 'paused') this.accept({ ...this.value,
          pretty: { lang: format, text: result.formatted ? result.text : '', formatted: result.formatted, refused: result.refused, ...result.error ? { failed: true } : {} } })
      }
    })
    const cancel = () => {
      dequeue()
      abort.abort()
      finish()
      if (this.cancel === cancel) this.cancel = undefined
    }
    this.cancel = cancel
    return cancel
  }
}
