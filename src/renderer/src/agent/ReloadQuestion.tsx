import { useEffect, useId, useRef } from 'react'
import SubDialog from '../dialogs/SubDialog'

/** An Agent document whose Reload would drop unsaved changes, and what answers its question. */
interface Props {
  readonly state: { readonly id: string; readonly reloadAsked?: true }
  readonly service: { canReload(id: string): boolean; confirmReload(id: string): void; cancelReload(id: string): void }
  /** What is read again: "job", "notifications". */
  readonly noun: string
}

/** Reload with unsaved changes asks first, as closing the tab does. Keep Editing has the focus, so a stray Enter drops nothing. */
export default function ReloadQuestion({ state, service, noun }: Props) {
  const textId = useId(), confirmed = useRef(false)
  const { id, reloadAsked } = state
  // The read starts once the closing question has given the focus back: Reload, turned off by then, could not take it.
  useEffect(() => {
    if (reloadAsked || !confirmed.current) return
    confirmed.current = false
    service.confirmReload(id)
  }, [reloadAsked, service, id])
  if (!reloadAsked) return null
  return <SubDialog title="Unsaved Changes" className="agent-confirm" destructive alert describedBy={textId} okLabel="Discard and Reload" cancelLabel="Keep Editing"
    okDisabled={!service.canReload(id)} onOk={() => { confirmed.current = true; service.cancelReload(id) }} onCancel={() => service.cancelReload(id)}>
    <p id={textId}>{`Discard your changes and read the ${noun} again?`}</p>
  </SubDialog>
}
