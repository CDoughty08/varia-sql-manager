import { useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react'
import { NoticeChip } from '../agent/DocumentState'
import { nextFrame } from '../core/frame'
import type { CommandArgs } from '../core/types'
import { useCommandEnabled } from '../core/useCommand'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'

/** Whether a document's server is gone, by its service's own check, kept current as the server goes, comes back or is replaced. */
export function useDisconnected(documentId: string, service: { isConnected(id: string): boolean }): boolean {
  const { documents, connections } = useWorkbench()
  useServiceSelector(documents, snapshot => snapshot.documents.find(document => document.id === documentId)?.connectionId)
  useServiceSnapshot(connections)
  return !service.isConnected(documentId)
}

interface ChipProps {
  readonly documentId: string
  readonly server: string
  /** The service's sentence: the server is gone, and the ways on. */
  readonly text: string
}
interface Props extends ChipProps {
  readonly disconnected: boolean
  /** The document's own state, which nobody knows any more once the server is gone. */
  readonly children?: ReactNode
}

/**
 * The header's state for a document on a server: the document's own, or while the server is gone a Disconnected chip in its place, whose popover
 * says the way on and offers Reconnect. The page itself stays as it is, with its changes.
 */
export default function ServerState({ disconnected, children, ...chip }: Props) {
  const status = useRef<HTMLSpanElement>(null)
  return <>
    {disconnected ? <DisconnectedChip {...chip} status={status} /> : children}
    <span ref={status} className="visually-hidden" role="status">{disconnected ? chip.text : ''}</span>
  </>
}

function DisconnectedChip({ documentId, server, text, status }: ChipProps & { readonly status: RefObject<HTMLSpanElement | null> }) {
  const { commands, connections, documents } = useWorkbench()
  // A server the user disconnected is listed under its target: the connection the document had is over.
  const association = useServiceSelector(documents, snapshot => { const document = snapshot.documents.find(item => item.id === documentId); return document?.targetId ?? document?.connectionId })
  const connection = useServiceSelector(connections, list => association === undefined ? undefined : list.find(item => item.targetId === association || item.id === association))
  const connectionId = connection?.id
  const args = useMemo((): CommandArgs => ({
    keepFocus: true,
    target: { kind: 'explorer', node: { id: 0, kind: 'server', connectionId: connectionId ?? '', ref: { type: 'object', object: { kind: 'server' } }, label: server, lost: true } }
  }), [connectionId, server])
  const canReconnect = useCommandEnabled('connection.reconnect', args)
  // The chip goes once the server is back. The focus its popover gave back to it goes on to a button beside it, not to the page.
  useLayoutEffect(() => () => {
    // Read only now: on a page opened while disconnected, the line after the chip is not there yet when the chip is.
    const header = status.current?.closest<HTMLElement>('.document-header')
    const active = header?.ownerDocument.activeElement
    if (!header || !active || !(header.contains(active) ? active.closest('.document-kept-chip') : active.closest('.state-chip-popover'))) return
    nextFrame(() => {
      const now = header.ownerDocument.activeElement
      if (!header.isConnected || now && now !== header.ownerDocument.body) return
      const next = header.querySelector<HTMLElement>('.document-verb[data-command]:not(:disabled)') ?? header.parentElement?.querySelector<HTMLElement>('.document-content[tabindex], [role="tab"][aria-selected="true"]')
      next?.focus({ preventScroll: true })
    })
  }, [status])
  // A server no longer in Object Explorer has nothing to reconnect: the text names the other way.
  return <NoticeChip label="Disconnected" about="Server disconnected" text={text} action={connection && connection.inExplorer !== false ? {
    label: 'Reconnect', icon: 'plug', disabled: !canReconnect, title: canReconnect ? `Reconnect to ${server}` : 'Wait until the server can be reconnected.',
    run: () => void commands.execute('connection.reconnect', args, 'toolbar')
  } : undefined} />
}
