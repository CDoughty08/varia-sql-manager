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
  readonly onDelete: (id: string) => Promise<GenericSavedLayout<TLayout> | undefined | void>
  /** Puts a deleted layout back at the place it had in `saved`. */
  readonly onRestore?: (entry: GenericSavedLayout<TLayout>, index: number) => Promise<void>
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
  onRestore,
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
  const [deleted, setDeleted] = useState<{ readonly entry: GenericSavedLayout<TLayout>; readonly index: number } | null>(null)
  const dialog = useRef<HTMLElement | null>(null)
  const focusSaved = useRef(false)

  useEffect(() => {
    if (selected && !saved.some(item => item.id === selected)) setSelected('')
  }, [saved, selected])

  // Deleting a layout leaves nothing chosen, which disables the button that has the focus, and the list too once it is empty.
  useLayoutEffect(() => {
    if (focusSaved.current && selected) {
      focusSaved.current = false
      dialog.current?.querySelector<HTMLElement>('#saved-layout')?.focus()
      return
    }
    if (!dialog.current?.ownerDocument.activeElement?.matches('.layout-dialog :disabled')) return
    dialog.current.querySelector<HTMLElement>(saved.length ? '#saved-layout' : '#layout-name')?.focus()
  }, [selected, saved.length])

  // The buttons are aria-disabled, not disabled, while an action runs: the one that started it keeps the focus.
  async function runAction(work: () => Promise<void>, { keepDeleted = false } = {}) {
    if (busy) return
    setBusy(true); setDialogError(''); setNotice('')
    if (!keepDeleted) setDeleted(null)
    try { await work() } catch (error) { setDialogError(errorMessage(error)) } finally { setBusy(false) }
  }

  const submit = (work: () => Promise<void>) => (event: FormEvent) => { event.preventDefault(); void runAction(work) }
  const save = async () => {
    const id = await onSave(name.trim())
    setSelected(id)
    setNotice('Layout saved.')
  }
  const load = async () => { if (await onLoad(selected)) setNotice('Layout loaded.') }
  const undoDelete = () => {
    if (!deleted || !onRestore) return
    const { entry, index } = deleted
    void runAction(async () => {
      await onRestore(entry, index)
      const active = dialog.current?.ownerDocument.activeElement
      if (active?.classList.contains('layout-undo')) focusSaved.current = true
      setDeleted(null)
      setSelected(entry.id)
      setNotice('Saved layout restored.')
    }, { keepDeleted: true })
  }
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
          <input className="ui-field" id="layout-name" autoFocus={!loading} maxLength={64} value={name} placeholder={placeholder} readOnly={busy} aria-describedby="layout-replaces" onChange={event => setName(event.target.value)} />
          <button type="submit" {...loading ? secondary : primary} aria-disabled={busy || undefined} disabled={readOnly || !name.trim()}>Save layout</button>
        </form>
        <p className="field-note layout-line" id="layout-replaces">{replaces && 'Saving replaces the layout with this name.'}</p>
        <label htmlFor="saved-layout">Saved layouts</label>
        <form className="layout-row" onSubmit={submit(load)}>
          <select className="ui-field" id="saved-layout" autoFocus={loading} value={selected} disabled={!saved.length} onKeyDown={event => {
            // Enter in a list would open it, not submit its form.
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); if (selected) event.currentTarget.form?.requestSubmit() }
          }} onChange={event => {
            setSelected(event.target.value)
            if (!loading) setName(saved.find(item => item.id === event.target.value)?.name ?? '')
          }}>
            <option value="">Choose a layout</option>
            {saved.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <button type="submit" {...loading ? primary : secondary} aria-disabled={busy || undefined} disabled={!selected}>Load layout</button>
          <button type="button" className="ui-button" data-control-variant="secondary" aria-disabled={busy || undefined} disabled={readOnly || !selected} onClick={() => void runAction(async () => {
            const index = saved.findIndex(item => item.id === selected), removed = await onDelete(selected)
            setSelected('')
            setDeleted(removed ? { entry: removed, index } : null)
            setNotice('Saved layout deleted.')
          })}>Delete</button>
        </form>
        <div className="layout-file-actions">
          <button className="ui-button" data-control-variant="secondary" autoFocus={loading && !saved.length} aria-disabled={busy || undefined} onClick={() => void runAction(async () => {
            if (await onImport()) setNotice('Layout imported. Give it a name to keep a saved copy.')
          })}>Import layout…</button>
          <button className="ui-button" data-control-variant="secondary" aria-disabled={busy || undefined} onClick={() => void runAction(async () => {
            if (await onExport()) setNotice('Current layout exported.')
          })}>Export current layout…</button>
          <button className="ui-button" data-control-variant="secondary" aria-disabled={busy || undefined} onClick={() => void runAction(async () => {
            if (await onReset()) setNotice('Default layout restored.')
          })}>Reset default layout</button>
        </div>
      </div>
      <DialogFooter status={<span className="layout-outcome">
        {dialogError && <span className="layout-error" role="alert">{dialogError}</span>}
        {notice && <span className="layout-notice" role="status">{notice}</span>}
        {deleted && onRestore && <button type="button" className="ui-button layout-undo" data-control-variant="secondary" data-control-size="dense" aria-disabled={busy || undefined} disabled={readOnly} onClick={undoDelete}>Undo</button>}
      </span>} trailing={<button className="ui-button" data-control-variant="secondary" aria-disabled={busy || undefined} onClick={() => { if (!busy) onClose() }}>Done</button>} />
    </section>
  </div>, document.body)
}
