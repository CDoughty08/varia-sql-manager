import type { DockviewGroupPanel, Position } from 'dockview-react'
import type { WorkspaceId } from '../../../shared/workspace'
import { focusNowhere, isElement } from '../core/focus'
import type { Disposable } from '../core/types'
import { windowOf } from '../core/windows'
import type { DockingGuides } from '../docking-guides'
import { documentDrag } from '../popouts/drag'

export const paneKey = (windowId: string | undefined): string => windowId || 'main'
export const panelOptions = (id: string, title: string) => ({ id, contentComponent: 'document', tabComponent: 'document', title, renderer: 'onlyWhenVisible' as const })
export const addOptions = (id: string, title: string) => ({ id, component: 'document', tabComponent: 'document', title, renderer: 'onlyWhenVisible' as const })

/** Dockview names each group's region after its shown panel; an editor group showing a custom document would then be a
 * second region named as that document's own frame, so editor groups are named "Editor group: …". */
const groupPrefix = 'Editor group: '
export function nameGroupRegions(root: HTMLElement): { refresh(): void; dispose(): void } {
  const name = (element: Element) => {
    const label = element.getAttribute('aria-label')
    if (element.classList.contains('dv-groupview') && element.getAttribute('role') === 'region' && label && !label.startsWith(groupPrefix)) {
      element.setAttribute('aria-label', groupPrefix + label)
    }
  }
  const refresh = () => root.querySelectorAll('.dv-groupview[role="region"]').forEach(name)
  refresh()
  const Observer = windowOf(root).MutationObserver ?? MutationObserver
  const observer = new Observer(records => { for (const record of records) if (isElement(record.target)) name(record.target) })
  observer.observe(root, { subtree: true, attributes: true, attributeFilter: ['aria-label', 'role'] })
  return { refresh, dispose: () => observer.disconnect() }
}

/** Runs `change`, which takes tabs out of `root`. When that closes a split, Dockview can move the group that stays in the page, which
 *  takes the keyboard from what has it there: that gets it back. */
export function keepFocus(root: HTMLElement, change: () => void): void {
  const page = root.ownerDocument, held = page.activeElement
  change()
  if (isElement(held) && held !== page.activeElement && root.contains(held) && focusNowhere(page.activeElement, root)) held.focus({ preventScroll: true })
}

/** Menus, the palette and dialogs come and go over the editor area: focus there says nothing about where the user is. */
const transientFocus = '.menu-layer, [role="dialog"], [role="alertdialog"]'
export function followFocus(root: HTMLElement, report: (inside: boolean) => void): { dispose(): void } {
  const doc = root.ownerDocument
  const focused = (event: FocusEvent) => {
    const target = event.target
    if (isElement(target) && !target.closest(transientFocus)) {
      report(root.contains(target) || !!target.closest('.editor-overflow-widgets'))
    }
  }
  doc.addEventListener('focusin', focused, true)
  return { dispose: () => doc.removeEventListener('focusin', focused, true) }
}

/**
 * A tab that focus reaches from another tab of its strip shows its document: Dockview's roving focus (arrows, Home, End)
 * chooses tabs, and Close, Rename and Delete act on the focused tab. Focus from elsewhere (a closing menu restoring it)
 * chooses nothing, and a pointer press chooses a tab only when Dockview says (the primary button).
 */
export function chooseFocusedTabs(root: HTMLElement, choose: (id: string) => void): { dispose(): void } {
  let pressed = false
  const press = () => { pressed = true }
  const release = () => { pressed = false }
  const focused = (event: FocusEvent) => {
    const target = event.target
    const from = isElement(event.relatedTarget) ? event.relatedTarget.closest('.dv-tab') : null
    const roving = !pressed && isElement(target) && target.classList.contains('dv-tab') && !!from && from !== target && from.parentElement === target.parentElement
    const id = roving ? target.querySelector('[data-tab-id]')?.getAttribute('data-tab-id') : undefined
    if (id) choose(id)
  }
  root.addEventListener('pointerdown', press, true)
  root.ownerDocument.addEventListener('pointerup', release, true)
  root.ownerDocument.addEventListener('pointercancel', release, true)
  root.ownerDocument.defaultView?.addEventListener('blur', release)
  root.addEventListener('focusin', focused)
  return { dispose: () => {
    root.removeEventListener('pointerdown', press, true)
    root.ownerDocument.removeEventListener('pointerup', release, true)
    root.ownerDocument.removeEventListener('pointercancel', release, true)
    root.ownerDocument.defaultView?.removeEventListener('blur', release)
    root.removeEventListener('focusin', focused)
  } }
}

/** Binds workspace-scoped HTML5 drag-and-drop listeners on a pane root for an editor window dragged by its Move window back button (Wayland-safe). */
export function bindPopoutWindowDrag(options: {
  readonly root: HTMLElement
  readonly windowId: string | undefined
  readonly workspace: WorkspaceId
  readonly guides: DockingGuides
  readonly isMainWorkspaceActive: () => boolean
  readonly hasPopout: (id: string) => boolean
  readonly ownedIdsOf: (id: string) => readonly string[]
  readonly clearOtherGuides: () => void
  readonly clearAllGuides: () => void
  readonly onDrop: (draggedWinId: string, drop: { readonly group?: DockviewGroupPanel; readonly position: Position; readonly edge: boolean }) => void
  readonly hasGroups: () => boolean
  readonly activeGroup: () => DockviewGroupPanel | undefined
}): Disposable {
  const { root, windowId, workspace, guides } = options
  const carriedWindow = (event: DragEvent) => {
    if (!windowId && !options.isMainWorkspaceActive()) return undefined
    const draggedWinId = documentDrag.carried(event.dataTransfer, workspace)
    return draggedWinId && draggedWinId !== windowId && options.hasPopout(draggedWinId) ? draggedWinId : undefined
  }
  const onDragOver = (event: DragEvent) => {
    const draggedWinId = carriedWindow(event)
    if (!draggedWinId) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    options.clearOtherGuides()
    guides.dragOver(options.ownedIdsOf(draggedWinId), event.clientX, event.clientY)
  }
  const onDragLeave = (event: DragEvent) => {
    if (!carriedWindow(event)) return
    const box = root.getBoundingClientRect()
    if (event.clientX <= box.left || event.clientY <= box.top || event.clientX >= box.right || event.clientY >= box.bottom) guides.dragLeave()
  }
  const onDrop = (event: DragEvent) => {
    const draggedWinId = carriedWindow(event)
    if (!draggedWinId) return
    event.preventDefault()
    event.stopPropagation()
    documentDrag.end()
    const result = guides.externalDrop(options.ownedIdsOf(draggedWinId), event.clientX, event.clientY)
    options.clearAllGuides()
    if (!result.inRoot) return
    const drop = result.hit
      ? { group: result.hit.group, position: result.hit.position, edge: !result.hit.group && options.hasGroups() }
      : { group: result.hoveredGroup ?? options.activeGroup(), position: 'center' as const, edge: false }
    options.onDrop(draggedWinId, drop)
  }
  root.addEventListener('dragover', onDragOver, true)
  root.addEventListener('dragleave', onDragLeave, true)
  root.addEventListener('drop', onDrop, true)
  return {
    dispose: () => {
      root.removeEventListener('dragover', onDragOver, true)
      root.removeEventListener('dragleave', onDragLeave, true)
      root.removeEventListener('drop', onDrop, true)
    }
  }
}
