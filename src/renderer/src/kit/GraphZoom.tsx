import { memo, useSyncExternalStore } from 'react'

function formatZoom(scale: number): string {
  const pct = scale * 100
  return pct > 0 && pct < 1 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`
}

export class ZoomStore {
  private scale = 1
  private readonly listeners = new Set<() => void>()
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  readonly getSnapshot = () => this.scale
  set(scale: number): void {
    if (this.scale === scale) return
    this.scale = scale
    for (const listener of this.listeners) listener()
  }
}

export const ZoomButton = memo(function ZoomButton({
  store,
  disabled,
  onReset
}: {
  readonly store: ZoomStore
  readonly disabled: boolean
  readonly onReset: () => void
}) {
  const scale = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return <button type="button" className="graph-zoom" aria-label="Reset zoom to 100%" title="Reset zoom to 100%" disabled={disabled} onClick={onReset}>
    {formatZoom(scale)}
  </button>
})
