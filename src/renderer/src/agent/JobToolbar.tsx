import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { agentBulkCommands } from '../../../shared/agent/jobs'
import { commandDescriptor } from '../../../shared/commands/catalog'
import type { IconId } from '../../../shared/icons'
import { observeResize, watchCovered } from '../core/windows'
import Icon from '../Icon'

declare const CloseWatcher: (new () => EventTarget & { destroy(): void }) | undefined

/**
 * How many steps a job toolbar has folded: one for each of `widths` (widest first) it is narrower than. What folds depends
 * on the toolbar's width alone, never on the selection or a chip, so no button moves while jobs are being picked.
 */
export const toolbarFold = (width: number, widths: readonly number[]): number => width > 0 ? widths.filter(limit => width < limit).length : 0
export function useToolbarFold(widths: readonly number[]): { readonly ref: (node: HTMLDivElement | null) => void; readonly fold: number } {
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const [fold, setFold] = useState(0)
  useLayoutEffect(() => {
    if (!toolbar) return
    const measure = () => setFold(toolbarFold(toolbar.clientWidth, widths))
    measure()
    const observer = observeResize(toolbar, measure)
    return () => observer.dispose()
  }, [toolbar, widths])
  return { ref: setToolbar, fold }
}

/** A bulk verb's icon is its command's, so the toolbar, More actions and the context menus draw the same one. */
export const bulkIcon = (verb: keyof typeof agentBulkCommands | 'suspendJobs'): IconId | undefined => commandDescriptor(verb === 'suspendJobs' ? 'agent.suspendJobs' : agentBulkCommands[verb]).icon

export interface JobToolbarVerb extends JobMenuItem {
  /** The fold at which the button moves into More actions; absent for one that always shows. */
  readonly folds?: number
}
/** The verbs that show as buttons at this fold. */
export function JobToolbarVerbs({ verbs, fold }: { readonly verbs: readonly JobToolbarVerb[]; readonly fold: number }) {
  return <>{verbs.filter(verb => verb.folds === undefined || fold < verb.folds).map(verb => <button key={verb.id} type="button" className="activity-tool" disabled={verb.disabled} title={verb.title}
    onClick={verb.onSelect}>{verb.icon && <Icon name={verb.icon} />}{verb.label}</button>)}</>
}
/** The verbs More actions holds at this fold. */
export const foldedVerbs = (verbs: readonly JobToolbarVerb[], fold: number): readonly JobToolbarVerb[] => verbs.filter(verb => verb.folds !== undefined && fold >= verb.folds)

/** The toolbar's right end, a place of its own width: what is selected (cut to the room left), then the chips and toggles. */
export function JobToolbarEnd({ selection, children }: { readonly selection: string; readonly children?: ReactNode }) {
  return <div className="agent-jobs-toolbar-end">
    <span className="agent-bulk-count" title={selection}>{selection}</span>
    {children}
  </div>
}

export interface JobMenuItem {
  readonly id: string
  readonly label: string
  readonly icon?: IconId
  readonly disabled?: boolean
  readonly title?: string
  readonly separatorBefore?: boolean
  readonly onSelect: () => void
}

/** A toolbar or document header (`verb`) button that opens a menu of verbs, placed in the window it is in. */
export function JobToolbarMenu({ label, icon, verb, disabled, title, items }: {
  readonly label: string
  readonly icon?: IconId
  /** Drawn as a document header's verb, whose words a narrow document hides. */
  readonly verb?: boolean
  readonly disabled?: boolean
  readonly title?: string
  readonly items: readonly JobMenuItem[]
}) {
  const menuId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<{ readonly top: number; readonly left: number }>()
  const openedByKeyboard = useRef(false)
  const focusTarget = useRef<'first' | 'last'>(undefined)

  const placed = !!coords
  const focusMenuItem = (target: 'first' | 'last') => {
    const popover = menu.current
    if (!popover) return
    const choices = [...popover.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    const chosen = target === 'last' ? choices.at(-1) : choices[0]
    chosen?.focus({ preventScroll: true })
  }

  const close = (returnFocus: boolean) => {
    setOpen(false)
    setCoords(undefined)
    if (returnFocus) trigger.current?.focus({ preventScroll: true })
    openedByKeyboard.current = false
  }
  const openMenu = (keyboard: 'first' | 'last' | false) => {
    if (disabled) return
    openedByKeyboard.current = keyboard !== false
    if (open && placed && keyboard && menu.current) {
      focusTarget.current = undefined
      focusMenuItem(keyboard)
      return
    }
    focusTarget.current = keyboard || undefined
    setOpen(true)
  }

  useEffect(() => {
    if (disabled && open) { setOpen(false); setCoords(undefined) }
  }, [disabled, open])

  useLayoutEffect(() => {
    if (!open || !placed) return
    const target = focusTarget.current
    if (!target || !menu.current) return
    focusTarget.current = undefined
    focusMenuItem(target)
  }, [open, placed])

  useLayoutEffect(() => {
    if (!open) return
    const button = trigger.current, popover = menu.current
    if (!button || !popover) return
    const place = () => {
      const own = button.ownerDocument, view = own.defaultView ?? window, box = button.getBoundingClientRect()
      const inset = 8, gap = 4
      const width = popover.offsetWidth || 200, height = popover.offsetHeight || 120
      const left = Math.max(inset, Math.min(box.left, view.innerWidth - width - inset))
      const below = view.innerHeight - box.bottom - gap - inset, above = box.top - gap - inset
      const up = height > below && above > below
      const top = up ? Math.max(inset, box.top - gap - height) : box.bottom + gap
      setCoords(current => current && current.top === top && current.left === left ? current : { top, left })
    }
    place()
    const own = button.ownerDocument, view = own.defaultView ?? window
    const onOutside = (event: globalThis.PointerEvent) => {
      const path = event.composedPath()
      if (!path.includes(button) && !path.includes(popover)) close(false)
    }
    const onCloseRequest = () => close(openedByKeyboard.current || popover.contains(own.activeElement))
    const onBlur = () => close(false)
    own.addEventListener('pointerdown', onOutside, true)
    const watcher = typeof CloseWatcher === 'function' ? new CloseWatcher() : undefined
    watcher?.addEventListener('close', onCloseRequest)
    view.addEventListener('resize', place)
    own.addEventListener('scroll', place, true)
    view.addEventListener('blur', onBlur)
    const covered = watchCovered(button, () => close(false))
    return () => {
      own.removeEventListener('pointerdown', onOutside, true)
      watcher?.destroy()
      view.removeEventListener('resize', place)
      own.removeEventListener('scroll', place, true)
      view.removeEventListener('blur', onBlur)
      covered.dispose()
    }
  }, [open])

  const triggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'ArrowDown') { event.preventDefault(); openMenu('first') }
    else if (event.key === 'ArrowUp') { event.preventDefault(); openMenu('last') }
    else if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close(true) }
  }

  const menuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return }
    if (event.key === 'Tab') { event.stopPropagation(); close(true); return }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const choices = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    if (!choices.length) return
    const at = choices.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
      : event.key === 'ArrowDown' ? (at + 1) % choices.length : (at <= 0 ? choices.length - 1 : at - 1)
    event.preventDefault()
    event.stopPropagation()
    choices[next]?.focus({ preventScroll: true })
  }

  const host = open ? trigger.current?.ownerDocument.body : undefined
  return <>
    <button ref={trigger} type="button" className={verb ? 'document-verb document-verb-menu' : 'activity-tool'} aria-label={label} aria-haspopup="menu" aria-expanded={open}
      aria-controls={open ? menuId : undefined} disabled={disabled} title={title} onKeyDown={triggerKeyDown}
      onClick={event => {
        if (open) close(event.detail === 0)
        else openMenu(event.detail === 0 ? 'first' : false)
      }}>
      {icon && <Icon name={icon} />}{verb ? <span className="document-verb-label">{label}</span> : label}<Icon name="chevron-down" />
    </button>
    {open && host && createPortal(
      <div ref={menu} id={menuId} className="agent-jobs-menu" role="menu" aria-label={label}
        style={coords ? { top: `${coords.top}px`, left: `${coords.left}px` } : { visibility: 'hidden' }}
        onKeyDown={menuKeyDown}>
        {items.map(item => <div key={item.id}>
          {item.separatorBefore && <div className="agent-jobs-menu-sep" role="separator" />}
          <button type="button" role="menuitem" className="agent-jobs-menu-item" disabled={item.disabled} title={item.title}
            onClick={() => { close(true); item.onSelect() }}>
            {item.icon && <Icon name={item.icon} />}<span>{item.label}</span>
          </button>
        </div>)}
      </div>,
      host
    )}
  </>
}
