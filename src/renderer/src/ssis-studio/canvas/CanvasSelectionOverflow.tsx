import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { IconId } from '../../../../shared/icons'
import { isNode, ssisDocumentOf } from '../../core/focus'
import { observeResize, watchCovered } from '../../core/windows'
import { useOptionalWorkbench } from '../../core/WorkbenchContext'
import Icon from '../../Icon'

export interface SelectionOverflowItem {
  readonly id: string
  readonly label: string
  /** Omitted, the item keeps an empty icon slot so its label lines up with the others. */
  readonly icon?: IconId
  readonly disabled?: boolean
  readonly title?: string
  /** Set for a toggle: the item shows as a checkable menu item in this state. */
  readonly checked?: boolean
  readonly onSelect: () => void
}

export interface CanvasSelectionOverflowProps {
  readonly selectionKey: string
  readonly items: readonly SelectionOverflowItem[]
}

export interface SingleExecOverflowOptions {
  readonly isContainer: boolean
  readonly isControlFlow: boolean
  readonly projectTrusted: boolean
  readonly studioBusy: boolean
  readonly winFormsSupported: boolean
  readonly winFormsSessionActive: boolean
  readonly winFormsDisabledReason?: string
  readonly onEditExtensionProperties: () => void
  readonly onOpenWinForms: () => void
  readonly onSaveAsBlueprint: () => void
  readonly onDelete: () => void
}

/** Builds Control Flow / Event Handler single-executable overflow menu items with exact container & sub-tab gating. */
export function buildSingleExecOverflowItems(opts: SingleExecOverflowOptions): readonly SelectionOverflowItem[] {
  return [
    ...(!opts.isContainer ? [
      {
        id: 'extension-props',
        label: 'Edit Extension Properties…',
        icon: 'code' as const,
        disabled: !opts.projectTrusted || opts.studioBusy,
        title: opts.projectTrusted
          ? 'Inspect and edit custom extension properties with Monaco (Tier 1 headless reflection)'
          : 'Trust this workspace folder before inspecting extensions',
        onSelect: opts.onEditExtensionProperties
      },
      {
        id: 'winforms',
        label: 'Open Native SSIS Editor (WinForms)…',
        icon: 'ssis-host' as const,
        disabled: !opts.winFormsSupported || !opts.projectTrusted || opts.winFormsSessionActive,
        title: opts.winFormsDisabledReason ?? 'Open the native Windows SSIS WinForms editor (IDtsTaskUI) in Varia.SsisHost',
        onSelect: opts.onOpenWinForms
      }
    ] : []),
    ...(opts.isControlFlow ? [{
      id: 'save-blueprint',
      label: 'Save as Blueprint…',
      icon: 'layers' as const,
      onSelect: opts.onSaveAsBlueprint
    }] : []),
    {
      id: 'delete',
      label: 'Delete',
      icon: 'trash' as const,
      onSelect: opts.onDelete
    }
  ]
}

export default function CanvasSelectionOverflow({ selectionKey, items }: CanvasSelectionOverflowProps) {
  const workbench = useOptionalWorkbench()
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ readonly left: number; readonly top: number }>({ left: 8, top: 44 })

  // Close whenever selection changes so stale actions never linger across nodes.
  useEffect(() => {
    setOpen(false)
  }, [selectionKey])

  const reposition = useCallback(() => {
    const trigger = triggerRef.current
    const menu = menuRef.current
    if (!trigger) return
    const win = trigger.ownerDocument.defaultView
    const vw = win?.innerWidth ?? 1024
    const vh = win?.innerHeight ?? 768
    const tRect = trigger.getBoundingClientRect()
    const mRect = menu?.getBoundingClientRect()
    const menuW = mRect && mRect.width > 0 ? mRect.width : 240
    const menuH = mRect && mRect.height > 0 ? mRect.height : Math.max(40, items.length * 30 + 12)

    let left = tRect.right - menuW
    left = Math.min(Math.max(8, left), Math.max(8, vw - menuW - 8))

    let top = tRect.bottom + 6
    if (top + menuH > vh - 8 && tRect.top - menuH - 6 >= 8) {
      top = tRect.top - menuH - 6
    } else {
      top = Math.min(Math.max(8, top), Math.max(8, vh - menuH - 8))
    }
    setPos({ left: Math.round(left), top: Math.round(top) })
  }, [items.length])

  useLayoutEffect(() => {
    if (!open) return
    reposition()
    const win = triggerRef.current?.ownerDocument.defaultView
    if (!win) return
    win.addEventListener('resize', reposition)
    return () => { win.removeEventListener('resize', reposition) }
  }, [open, reposition])

  useEffect(() => {
    if (!open) return
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button:is([role="menuitem"], [role="menuitemcheckbox"]):not(:disabled)')
    ;(first ?? menuRef.current)?.focus({ preventScroll: true })
  }, [open])

  useEffect(() => {
    if (!open) return
    const doc = triggerRef.current?.ownerDocument ?? document
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!isNode(target)) return
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!isNode(target)) return
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('focusin', onFocusIn, true)
    const covered = watchCovered(triggerRef.current, () => setOpen(false))
    // Another document in front takes the trigger off the page, and the menu would stay over it.
    const trigger = triggerRef.current
    const sized = trigger ? observeResize(trigger, () => { if (trigger.getClientRects().length === 0) setOpen(false) }) : undefined
    const menuController = workbench?.menus?.controller
    const unsubMenus = menuController?.subscribe(() => {
      const view = menuController.view
      if (view.levels.length > 0 || view.menubar.open !== null) setOpen(false)
    })
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('focusin', onFocusIn, true)
      covered.dispose()
      sized?.dispose()
      unsubMenus?.()
    }
  }, [open, workbench])

  if (items.length === 0) return null

  const portalHost = triggerRef.current?.ownerDocument.body ?? (typeof document !== 'undefined' ? document.body : null)
  const followerMenu = Boolean(triggerRef.current?.closest('.ssis-variables-dock, .ssis-properties-pane, .ssis-column-lineage-pane, [data-pane-workspace="ssis"][data-pane="variables"], [data-pane-workspace="ssis"][data-pane="properties"], [data-pane-workspace="ssis"][data-pane="columnLineage"]'))

  return <>
    <button
      ref={triggerRef}
      type="button"
      className="ui-button icon-button"
      data-control-variant="secondary"
      aria-label="More actions"
      aria-haspopup="menu"
      aria-expanded={open}
      title="More actions"
      onClick={() => setOpen(prev => !prev)}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' && !open) {
          event.preventDefault()
          setOpen(true)
        } else if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          setOpen(false)
        }
      }}
    >
      <Icon name="ellipsis" />
    </button>
    {open && portalHost && createPortal(
      <div
        ref={menuRef}
        className="ssis-selection-overflow"
        role="menu"
        tabIndex={-1}
        aria-label="More actions"
        data-ssis-doc-owner={ssisDocumentOf(triggerRef.current)}
        data-ssis-follower-menu={followerMenu ? '' : undefined}
        style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
        onPointerDown={event => { event.stopPropagation() }}
        onKeyDown={event => {
          if (event.key === 'Tab') {
            setOpen(false)
            return
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setOpen(false)
            triggerRef.current?.focus({ preventScroll: true })
            return
          }
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
          const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:is([role="menuitem"], [role="menuitemcheckbox"]):not(:disabled)') ?? [])]
          if (buttons.length === 0) return
          event.preventDefault()
          event.stopPropagation()
          const active = menuRef.current?.ownerDocument.activeElement
          const currentIndex = buttons.findIndex(btn => btn === active)
          let nextIndex = 0
          if (event.key === 'Home') nextIndex = 0
          else if (event.key === 'End') nextIndex = buttons.length - 1
          else if (event.key === 'ArrowDown') nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % buttons.length
          else nextIndex = currentIndex <= 0 ? buttons.length - 1 : currentIndex - 1
          buttons[nextIndex]?.focus({ preventScroll: true })
        }}
      >
        {items.map(item => <button
          key={item.id}
          type="button"
          role={item.checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
          aria-checked={item.checked}
          className="ssis-selection-overflow-item"
          disabled={item.disabled}
          title={item.title}
          onClick={() => {
            // Focus returns to the trigger before the menu unmounts, so the keyboard keeps its place; an action that
            // opens something moves focus on from there.
            triggerRef.current?.focus({ preventScroll: true })
            setOpen(false)
            item.onSelect()
          }}
        >
          {item.icon ? <Icon name={item.icon} /> : <span className="ssis-selection-overflow-icon-slot" aria-hidden="true" />}
          <span>{item.label}</span>
          {item.checked && <Icon name="check" className="ssis-selection-overflow-check" />}
        </button>)}
      </div>,
      portalHost
    )}
  </>
}
