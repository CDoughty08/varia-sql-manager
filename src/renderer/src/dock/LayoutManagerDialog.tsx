import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GenericSavedLayout } from '../../../shared/dock-layout-schema'
import DialogFooter from '../kit/DialogFooter'
import { DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface LayoutManagerDialogProps<TLayout> {
  readonly readOnly?: boolean
  readonly title: string
  readonly placeholder: string
  readonly saved: readonly GenericSavedLayout<TLayout>[]
  readonly initialMode: 'save' | 'load'
  readonly onSave: (name: string) => Promise<string>
  readonly onLoad: (id: string) => Promise<boolean>
  readonly onDelete: (id: string) => Promise<void>
  readonly onImport: () => Promise<boolean>
  readonly onExport: () => Promise<boolean>
  readonly onReset: () => Promise<boolean>
  readonly onClose: () => void
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'The layout operation failed.'

/**
 * Parameterized saved layout manager modal shared by SQL Workbench and SSIS Studio.
 * All persistence and file import/export callbacks are injected by the owning `DockShell`.
 */
export default function LayoutManagerDialog<TLayout>({
  readOnly,
  title,
  placeholder,
  saved,
  initialMode,
  onSave,
  onLoad,
  onDelete,
  onImport,
  onExport,
  onReset,
  onClose
}: LayoutManagerDialogProps<TLayout>) {
  const [name, setName] = useState(() => initialMode === 'save' ? '' : saved[0]?.name ?? '')
  const [selected, setSelected] = useState(() => saved[0]?.id ?? '')
  const [busy, setBusy] = useState(false)
  const [dialogError, setDialogError] = useState('')
  const [notice, setNotice] = useState('')
  const dialog = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (selected && !saved.some(item => item.id === selected)) setSelected('')
  }, [saved, selected])

  async function runAction(work: () => Promise<void>) {
    if (busy) return
    setBusy(true); setDialogError(''); setNotice('')
    try { await work() } catch (error) { setDialogError(errorMessage(error)) } finally { setBusy(false) }
  }

  return createPortal(<div className="modal-backdrop">
    <section ref={dialog} className="connection-modal layout-dialog" role="dialog" aria-modal="true" aria-labelledby="layout-title" tabIndex={-1} onKeyDown={event => {
      trapFocus(event)
      if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); onClose() }
    }}>
      <DialogHeading id="layout-title" title={title} closeLabel="Close layout manager" disabled={busy} onClose={onClose} />
      <div className="connection-scroll">
        <p className="field-note">Drag panel headers to dock or tab them together. Splitters resize by dragging their edges. {readOnly ? 'Workspace layouts cannot be saved this session. Restart Varia to retry.' : 'Your current layout is remembered automatically.'}</p>
        <label htmlFor="layout-name">Layout name</label>
        <div className="layout-row">
          <input className="ui-field" id="layout-name" autoFocus maxLength={64} value={name} placeholder={placeholder} disabled={busy} onChange={event => setName(event.target.value)} />
          <button className="ui-button primary" disabled={busy || readOnly || !name.trim()} onClick={() => void runAction(async () => {
            const id = await onSave(name.trim())
            setSelected(id)
            setNotice('Layout saved.')
          })}>Save layout</button>
        </div>
        {saved.some(item => item.name.toLowerCase() === name.trim().toLowerCase()) && <p className="field-note">Saving replaces the layout with this name.</p>}
        <label htmlFor="saved-layout">Saved layouts</label>
        <div className="layout-row">
          <select className="ui-field" id="saved-layout" value={selected} disabled={busy || !saved.length} onChange={event => {
            setSelected(event.target.value)
            setName(saved.find(item => item.id === event.target.value)?.name ?? '')
          }}>
            <option value="">Choose a layout</option>
            {saved.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <button className="ui-button" data-control-variant="secondary" disabled={busy || !selected} onClick={() => void runAction(async () => {
            if (await onLoad(selected)) setNotice('Layout loaded.')
          })}>Load layout</button>
          <button className="ui-button" data-control-variant="secondary" disabled={busy || readOnly || !selected} onClick={() => void runAction(async () => {
            await onDelete(selected)
            setSelected('')
            setNotice('Saved layout deleted.')
          })}>Delete</button>
        </div>
        <div className="layout-file-actions">
          <button className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => void runAction(async () => {
            if (await onImport()) setNotice('Layout imported. Give it a name to keep a saved copy.')
          })}>Import layout…</button>
          <button className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => void runAction(async () => {
            if (await onExport()) setNotice('Current layout exported.')
          })}>Export current layout…</button>
          <button className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => void runAction(async () => {
            if (await onReset()) setNotice('Default layout restored.')
          })}>Reset default layout</button>
        </div>
        {dialogError && <p className="connect-error" role="alert">{dialogError}</p>}
        {notice && <p className="layout-notice" role="status">{notice}</p>}
      </div>
      <DialogFooter trailing={<button className="ui-button" data-control-variant="secondary" disabled={busy} onClick={onClose}>Done</button>} />
    </section>
  </div>, document.body)
}
