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

const titled = (label: string, note: string | undefined) => note ? `${label}: ${note}` : label

const ZoomButton = memo(function ZoomButton({
  store,
  disabled,
  note,
  onReset
}: {
  readonly store: ZoomStore
  readonly disabled: boolean
  readonly note?: string
  readonly onReset: () => void
}) {
  const scale = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  return <button type="button" className="graph-zoom" aria-label="Reset Zoom to 100%" aria-description={note} title={titled('Reset Zoom to 100%', note)} disabled={disabled} onClick={onReset}>
    {formatZoom(scale)}
  </button>
})

/** The zoom buttons of every diagram, in one order: out, the zoom itself (which resets it), in and fit. */
export const ZoomControls = memo(function ZoomControls({ store, disabled, note, fitLabel = 'Fit to View', onZoom, onReset, onFit }: {
  readonly store: ZoomStore
  readonly disabled: boolean
  /** Why the buttons are disabled, when their place does not say it. */
  readonly note?: string
  /** What fitting shows, where a diagram has more than one thing to fit. */
  readonly fitLabel?: string
  readonly onZoom: (factor: number) => void
  readonly onReset: () => void
  readonly onFit: () => void
}) {
  return <div className="zoom-controls" role="group" aria-label="Zoom">
    <button type="button" className="icon-button" aria-label="Zoom Out" aria-description={note} title={titled('Zoom Out', note)} disabled={disabled} onClick={() => onZoom(1 / 1.2)}><Icon name="zoom-out" /></button>
    <ZoomButton store={store} disabled={disabled} note={note} onReset={onReset} />
    <button type="button" className="icon-button" aria-label="Zoom In" aria-description={note} title={titled('Zoom In', note)} disabled={disabled} onClick={() => onZoom(1.2)}><Icon name="zoom-in" /></button>
    <button type="button" className="icon-button" aria-label={fitLabel} aria-description={note} title={titled(fitLabel, note)} disabled={disabled} onClick={onFit}><Icon name="screen-full" /></button>
  </div>
})
