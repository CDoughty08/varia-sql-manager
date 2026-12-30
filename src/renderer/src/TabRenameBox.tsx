import { useEffect, useRef, type KeyboardEvent } from 'react'
import { tabNameChars } from '../../shared/files/session'
import { focusWindowOf, returnFocusTo } from './core/focus'
import type { TabRenameService } from './services/tab-rename'

/**
 * The text box Rename Tab puts in a tab's place in the strip, holding its name selected. Enter keeps the name and Escape
 * the old one, both returning focus to where it was before the rename (the editor when started from the palette, or the
 * tab when started from F2 or a double-click); focus leaving the box keeps it too. An empty name takes the rename away.
 */
export default function TabRenameBox({ tabId, name, service }: { readonly tabId: string; readonly name: string; readonly service: TabRenameService }) {
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { focusWindowOf(input.current); input.current?.focus(); input.current?.select() }, [])
  // Return focus to what held it before the rename (or the tab itself when started from F2, double-click, or with no prior target).
  const refocus = (source: HTMLInputElement, returnTo: HTMLElement | null | undefined) => {
    const owner = source.ownerDocument
    const view = owner.defaultView?.requestAnimationFrame ? owner.defaultView : window
    view.requestAnimationFrame(() => {
      const tab = owner.querySelector<HTMLElement>(`.dv-tab[data-tab-panel-id="${CSS.escape(tabId)}"]`), active = owner.activeElement
      // The inline box unmounts onto body. A tab, menu or another rename focused meanwhile owns the keyboard now.
      if (active !== source && active !== owner.body && active !== tab) return
      if (returnTo && returnTo !== returnTo.ownerDocument.body && returnTo.isConnected && !returnTo.ownerDocument.defaultView?.closed) {
        returnFocusTo(returnTo)
        const landed = returnTo.ownerDocument.activeElement
        if (landed && landed !== returnTo.ownerDocument.body && landed !== source) return
      }
      tab?.focus()
    })
  }
  function key(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault()
      const returnTo = service.getSnapshot().returnTo
      service.commit(tabId, event.currentTarget.value)
      refocus(event.currentTarget, returnTo)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      const returnTo = service.getSnapshot().returnTo
      service.cancel()
      refocus(event.currentTarget, returnTo)
    }
  }
  return <input ref={input} className="tab-rename" type="text" aria-label="Tab Name" defaultValue={name} maxLength={tabNameChars} spellCheck={false} data-document-tab
    onKeyDown={key} onBlur={event => service.commit(tabId, event.currentTarget.value)} onMouseDown={event => event.stopPropagation()} onDragStart={event => { event.preventDefault(); event.stopPropagation() }} />
}
