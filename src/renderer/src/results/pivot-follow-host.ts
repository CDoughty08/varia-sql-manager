import { Emitter } from '../core/events'
import type { Disposable, ExternalStore } from '../core/types'
import type { PageVisibility } from '../live/LiveService'
import type { PaneService } from '../services/panes'
import type { PivotFollowHost, ResultsLayout } from './PivotService'

interface Host {
  readonly documents: ExternalStore<{ readonly activeId: string }>
  readonly panes: Pick<PaneService, 'onScreen' | 'subscribe'>
  readonly settings: { get(key: 'queryResults.grid.layout'): ResultsLayout; subscribe(listener: () => void): () => void }
  readonly page: Pick<PageVisibility, 'subscribe'>
}

/** The dock hosts the active query's Results. Its owner may still be visible in a popout when main is hidden. */
export function pivotFollowHost({ settings, panes, documents, page }: Host): PivotFollowHost & { watchPanel(target: Window): Disposable } {
  const popouts = new Emitter<void>()
  const active = () => documents.getSnapshot().activeId
  const layout = () => settings.get('queryResults.grid.layout')
  return {
    layout,
    // A stacked viewport can contain only collapsed captions. Keep watching the panel while it has no grids.
    // DockPopoutManager disposes the binding and publishes the new panel location on pagehide.
    watchPanel: target => {
      const doc = target.document
      const changed = () => popouts.emit()
      doc.addEventListener('visibilitychange', changed)
      return { dispose: () => doc.removeEventListener('visibilitychange', changed) }
    },
    resultsShowing: tabId => active() === tabId && panes.onScreen('results'),
    onLayout: listener => {
      let current = active(), mode = layout()
      // Typing also publishes document snapshots. Only a change of owner can hide or reveal a Pivot.
      const stopDocuments = documents.subscribe(() => {
        const next = active()
        if (next !== current) { current = next; listener() }
      })
      const stopSettings = settings.subscribe(() => {
        const next = layout()
        if (next !== mode) { mode = next; listener() }
      })
      const stopPanel = panes.subscribe(listener), stopPage = page.subscribe(listener)
      const windows = popouts.subscribe(listener)
      return () => { stopDocuments(); stopSettings(); stopPanel(); stopPage(); windows.dispose() }
    }
  }
}
