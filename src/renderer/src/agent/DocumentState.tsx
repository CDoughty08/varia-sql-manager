import type { ReactNode } from 'react'
import StatusPill from '../kit/StatusPill'

/**
 * An Agent document's one state in its header: what it is doing while it works, that it waits for a Reload, else the
 * object's own state. The header keeps its height, so a read or a save moves nothing below it.
 */
export default function DocumentState({ progress, unread, children }: { readonly progress?: string; readonly unread?: boolean; readonly children?: ReactNode }) {
  return <>
    {progress ? <StatusPill tone="running" label={progress} />
      : unread ? <StatusPill tone="warning" label="Reload to edit" title="The last save went through, but the document could not be read again since." />
      : children}
    <span className="visually-hidden" role="status">{progress ?? ''}</span>
  </>
}
