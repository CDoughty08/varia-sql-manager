import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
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
  const loading = initialMode === 'load'
  const [name, setName] = useState('')
  const [selected, setSelected] = useState(() => saved[0]?.id ?? '')
  const [busy, setBusy] = useState(false)
  const [dialogError, setDialogError] = useState('')
  const [notice, setNotice] = useState('')
  const dialog = useRef<HTMLElement | null>(null)
  const held = useRef<Element | null>(null)

  useEffect(() => {
    if (selected && !saved.some(item => item.id === selected)) setSelected('')
  }, [saved, selected])

  // The controls are disabled while an action runs, which drops the focus of the one that started it.
  useLayoutEffect(() => {
    const page = dialog.current?.ownerDocument, before = held.current
    if (busy || !before || !page) return
    held.current = null
    const now = page.activeElement
    if (now && now !== page.body && now !== dialog.current) return
    const target = before.isConnected && !before.matches(':disabled') ? before as HTMLElement : dialog.current
    target?.focus()
  }, [busy])

  async function runAction(work: () => Promise<void>) {
    if (busy) return
    held.current = dialog.current?.ownerDocument.activeElement ?? null
    setBusy(true); setDialogError(''); setNotice('')
    try { await work() } catch (error) { setDialogError(errorMessage(error)) } finally { setBusy(false) }
  }

  const submit = (work: () => Promise<void>) => (event: FormEvent) => { event.preventDefault(); void runAction(work) }
  const save = async () => {
    const id = await onSave(name.trim())
    setSelected(id)
    setNotice('Layout saved.')
  }
  const load = async () => { if (await onLoad(selected)) setNotice('Layout loaded.') }
  const replaces = saved.some(item => item.name.toLowerCase() === name.trim().toLowerCase())
  const primary = { className: 'ui-button primary' }, secondary = { className: 'ui-button', 'data-control-variant': 'secondary' }

  return createPortal(<div className="modal-backdrop">
    <section ref={dialog} className="connection-modal layout-dialog" role="dialog" aria-modal="true" aria-labelledby="layout-title" tabIndex={-1} onKeyDown={event => {
      trapFocus(event)
      if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); onClose() }
    }}>
      <DialogHeading id="layout-title" title={title} closeLabel="Close layout manager" disabled={busy} onClose={onClose} />
      <div className="connection-scroll">
        <p className="field-note">Use a panel’s … menu to dock it, or turn on Window › Panel Tabs to drag it. Drag the edges between panels to resize them. {readOnly ? 'Workspace layouts cannot be saved this session. Restart Varia to retry.' : 'Your current layout is remembered automatically.'}</p>
        <label htmlFor="layout-name">Layout name</label>
        <form className="layout-row" onSubmit={submit(save)}>
          <input className="ui-field" id="layout-name" autoFocus={!loading} maxLength={64} value={name} placeholder={placeholder} disabled={busy} aria-describedby="layout-replaces" onChange={event => setName(event.target.value)} />
          <button type="submit" {...loading ? secondary : primary} disabled={busy || readOnly || !name.trim()}>Save layout</button>
        </form>
        <p className="field-note layout-line" id="layout-replaces">{replaces && 'Saving replaces the layout with this name.'}</p>
        <label htmlFor="saved-layout">Saved layouts</label>
        <form className="layout-row" onSubmit={submit(load)}>
          <select className="ui-field" id="saved-layout" autoFocus={loading} value={selected} disabled={busy || !saved.length} onKeyDown={event => {
            // Enter in a list would open it, not submit its form.
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); if (selected) event.currentTarget.form?.requestSubmit() }
          }} onChange={event => {
            setSelected(event.target.value)
            if (!loading) setName(saved.find(item => item.id === event.target.value)?.name ?? '')
          }}>
            <option value="">Choose a layout</option>
            {saved.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <button type="submit" {...loading ? primary : secondary} disabled={busy || !selected}>Load layout</button>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy || readOnly || !selected} onClick={() => void runAction(async () => {
            await onDelete(selected)
            setSelected('')
            setNotice('Saved layout deleted.')
          })}>Delete</button>
        </form>
        <div className="layout-file-actions">
          <button className="ui-button" data-control-variant="secondary" autoFocus={loading && !saved.length} disabled={busy} onClick={() => void runAction(async () => {
            if (await onImport()) setNotice('Layout imported. Give it a name to keep a saved copy.')
          })}>Import layout…</button>
          <button className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => void runAction(async () => {
            if (await onExport()) setNotice('Current layout exported.')
          })}>Export current layout…</button>
          <button className="ui-button" data-control-variant="secondary" disabled={busy} onClick={() => void runAction(async () => {
            if (await onReset()) setNotice('Default layout restored.')
          })}>Reset default layout</button>
        </div>
      </div>
      <DialogFooter status={<span className="layout-outcome">
        {dialogError && <span className="layout-error" role="alert">{dialogError}</span>}
        {notice && <span className="layout-notice" role="status">{notice}</span>}
      </span>} trailing={<button className="ui-button" data-control-variant="secondary" disabled={busy} onClick={onClose}>Done</button>} />
    </section>
  </div>, document.body)
}
