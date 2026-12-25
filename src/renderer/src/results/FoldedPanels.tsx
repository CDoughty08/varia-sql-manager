import { useId, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { transientSurfaces } from '../core/modal'
import { windows } from '../core/windows'
import Icon from '../Icon'
import type { PanelRequest } from './ResultsService'
import { cellPreviewRequests } from './cell-preview'

const panels = [
  { id: 'profile', name: 'Column Profile', icon: 'graph' },
  { id: 'preview', name: 'Cell Preview', icon: 'eye' },
  { id: 'pivot', name: 'Pivot', icon: 'pivot' }
] as const
type Panel = typeof panels[number]['id']

// Close can remove both the dialog and its trigger. Wait for the commit and leave any focus chosen by another control
// alone. When the whole rail goes, OutputPane's usePanelFocus takes the focus to the grid.
function restorePanelFocus(node: HTMLElement | null) {
  if (!node) return
  return () => {
    const doc = node.ownerDocument, host = node.closest('[data-output-panel]')
    if (!host || !node.contains(doc.activeElement)) return
    queueMicrotask(() => {
      if (!host.isConnected || doc.activeElement !== doc.body || host.getAttribute('data-output-panel') !== 'results') return
      host.querySelector<HTMLElement>('.results-panel-buttons > button')?.focus()
    })
  }
}

/** One local overlay per narrow Results view. Folding unmounts the panel, releasing its reads
 * and editor. Preferences, the Pivot draft and any pinned cell belong to longer-lived services. */
export default function FoldedPanels({ tabId, request, onFold, ...content }: { tabId: string; request?: PanelRequest; onFold?(open: Panel | undefined): () => void } & Record<Panel, ReactElement | null>) {
  const [selected, select] = useState<Panel>()
  const rail = useRef<HTMLDivElement>(null)
  const id = useId()
  const current = panels.find(panel => panel.id === selected && content[panel.id])
  const preview = !!content.preview

  const open = current?.id
  useLayoutEffect(() => {
    if (request) select(request.panel)
  }, [request])
  useLayoutEffect(() => onFold?.(open), [onFold, open])

  // Observe without consuming. The preview itself takes the buffered target when it mounts.
  useLayoutEffect(() => {
    if (!preview) return
    if (cellPreviewRequests.pending(tabId)) select('preview')
    return cellPreviewRequests.subscribe(request => { if (request.tabId === tabId) select('preview') })
  }, [preview, tabId])
  useLayoutEffect(() => {
    if (!current) {
      if (selected) select(undefined)
      return
    }
    const box = rail.current?.querySelector<HTMLElement>('[role="dialog"]')
    if (!box) return
    const doc = box.ownerDocument
    const close = () => select(undefined)
    const outside = (event: Event) => {
      const owner = rail.current
      if (!owner || event.composedPath().includes(owner)) return
      // The toolbar's own button for this panel closes it with its click: closed at the press, the click would open it again.
      const at = event.target as Element | null
      const toggle = at?.closest?.('[data-panel-toggle]')
      if (toggle && host?.contains(toggle) && toggle.getAttribute('data-panel-toggle') === current.id) return
      // So does its item in a menu or the palette, which has to find the panel as it was. It also stays for the panel's own
      // menu, whose target must outlive it, and for the toolbar's menu button, which gets the focus back.
      const tools = at?.closest?.('[data-panel-tools]')
      if (at?.closest?.(transientSurfaces) || tools && host?.contains(tools)) return
      // Grid interaction chooses the column being profiled. Keep the dialog up for both pointer and focus.
      if (current.id === 'profile' && host?.contains(at?.closest?.('[data-result-grid]') ?? null)) return
      // The popover of a chip in the panel is portaled to the document.
      const popover = at?.closest?.('.state-chip-popover')
      if (popover?.id && [...owner.querySelectorAll('[aria-controls]')].some(control => control.getAttribute('aria-controls') === popover.id)) return
      close()
    }
    const host = box.closest('[data-output-panel]')
    host?.addEventListener('varia-dismiss-output', close)
    doc.addEventListener('pointerdown', outside, true)
    doc.addEventListener('focusin', outside, true)
    const adoption = windows.onDidAdopt(() => { if (box.ownerDocument !== doc) close() })
    box.focus({ preventScroll: true })
    return () => {
      adoption.dispose()
      host?.removeEventListener('varia-dismiss-output', close)
      doc.removeEventListener('pointerdown', outside, true)
      doc.removeEventListener('focusin', outside, true)
    }
  }, [current, selected])

  return <div className="results-folded" ref={rail} onKeyDown={event => {
    if (event.key !== 'Escape' || event.defaultPrevented || !current) return
    event.preventDefault()
    event.stopPropagation()
    rail.current?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')?.focus()
    select(undefined)
  }}>
    <div className="results-panel-buttons" role="group" aria-label="Result panels">
      {panels.map(panel => content[panel.id] && <button type="button" className="icon-button" key={panel.id} ref={restorePanelFocus}
        title={panel.name} aria-label={'Show ' + panel.name} aria-expanded={panel === current}
        aria-controls={panel === current ? id : undefined} onClick={() => select(panel === current ? undefined : panel.id)}>
        <Icon name={panel.icon} />
      </button>)}
    </div>
    {current && <div className="results-panel-overlay" role="dialog" aria-label={current.name} tabIndex={-1} id={id} ref={restorePanelFocus}>
      {content[current.id]}
    </div>}
  </div>
}
