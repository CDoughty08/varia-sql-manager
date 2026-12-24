import { memo, useSyncExternalStore } from 'react'
import Icon from '../Icon'

const formatZoom = (scale: number) => `${(scale * 100).toLocaleString(undefined, { maximumFractionDigits: scale < 0.01 ? 3 : 0 })}%`

export class ZoomStore {
  private readonly listeners = new Set<() => void>()
  constructor(private scale = 1) {}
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

const ZoomButton = memo(function ZoomButton({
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

/** The zoom buttons of every diagram, in one order: out, the zoom itself (which resets it), in and fit. */
export const ZoomControls = memo(function ZoomControls({ store, disabled, fitLabel = 'Fit to view', onZoom, onReset, onFit }: {
  readonly store: ZoomStore
  readonly disabled: boolean
  /** What fitting shows, where a diagram has more than one thing to fit. */
  readonly fitLabel?: string
  readonly onZoom: (factor: number) => void
  readonly onReset: () => void
  readonly onFit: () => void
}) {
  return <div className="zoom-controls" role="group" aria-label="Zoom">
    <button type="button" className="icon-button" aria-label="Zoom out" title="Zoom out" disabled={disabled} onClick={() => onZoom(1 / 1.2)}><Icon name="zoom-out" /></button>
    <ZoomButton store={store} disabled={disabled} onReset={onReset} />
    <button type="button" className="icon-button" aria-label="Zoom in" title="Zoom in" disabled={disabled} onClick={() => onZoom(1.2)}><Icon name="zoom-in" /></button>
    <button type="button" className="icon-button" aria-label={fitLabel} title={fitLabel} disabled={disabled} onClick={onFit}><Icon name="screen-full" /></button>
  </div>
})
