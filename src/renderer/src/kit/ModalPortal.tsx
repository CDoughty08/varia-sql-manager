import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/**
 * Shows an in-page modal over the whole window its opener is in. A dock pane is a containing block for `position: fixed`, so a
 * backdrop rendered inside one dims and centres on that pane alone.
 */
export default function ModalPortal({ onOpen, children }: {
  /** Runs when the children are in the document, for an owner that focuses its dialog itself. */
  readonly onOpen?: () => void
  readonly children: ReactNode
}) {
  const marker = useRef<HTMLSpanElement>(null)
  // The children mount once the host is known, so their own focus-on-mount effects run in place.
  const [host, setHost] = useState<HTMLElement | null>(null)

  useLayoutEffect(() => {
    const doc = marker.current?.ownerDocument ?? document
    const element = doc.createElement('div')
    element.className = 'modal-portal'
    doc.body.append(element)
    setHost(element)
    // A closing popout hands its tabs back to the main window: the open dialog goes with them, keeping what was typed.
    const view = doc === document ? null : doc.defaultView
    const moveToMain = () => { document.body.append(element) }
    view?.addEventListener('pagehide', moveToMain)
    return () => {
      view?.removeEventListener('pagehide', moveToMain)
      element.remove()
      setHost(null)
    }
  }, [])

  const openRef = useRef(onOpen)
  openRef.current = onOpen
  useLayoutEffect(() => { if (host) openRef.current?.() }, [host])

  return <>
    <span ref={marker} hidden />
    {host && createPortal(children, host)}
  </>
}
