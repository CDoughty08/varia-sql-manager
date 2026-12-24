import type { WorkspaceId } from '../../../shared/workspace'

/**
 * A popout tab dragged back to the main window. The drag is the browser's own (HTML drag and drop works across the OS
 * windows of one page), so the main window gets `dragover` and `drop` at its own coordinates; which panel and workspace
 * it carries is kept here, since every window runs this page's code, and the data type marks the drag as Varia's.
 */
export const paneDragType = 'application/x-varia-pane'
let dragging: { readonly id: string; readonly workspace: WorkspaceId } | undefined
export const paneDrag = {
  start(id: string, transfer: DataTransfer | null, workspace: WorkspaceId = 'sql'): void {
    dragging = { id, workspace }
    transfer?.setData(paneDragType, id)
    if (transfer) transfer.effectAllowed = 'move'
  },
  end(): void { dragging = undefined },
  /** The panel a drag over a window carries for `workspace`, if it is a popout tab's. */
  carried(transfer: DataTransfer | null, workspace: WorkspaceId = 'sql'): string | undefined {
    return dragging && dragging.workspace === workspace && transfer?.types.includes(paneDragType) ? dragging.id : undefined
  }
}

/**
 * A query/document popout window dragged by its Move window back button onto another Varia window (HTML5 DnD works across OS
 * windows even on Linux Wayland where global window coordinates are hidden).
 */
export const documentDragType = 'application/x-varia-document'
let draggingDocumentWindow: { readonly windowId: string; readonly workspace: WorkspaceId } | undefined
export const documentDrag = {
  start(windowId: string, transfer: DataTransfer | null, workspace: WorkspaceId = 'sql'): void {
    draggingDocumentWindow = { windowId, workspace }
    transfer?.setData(documentDragType, windowId)
    if (transfer) transfer.effectAllowed = 'move'
  },
  end(): void { draggingDocumentWindow = undefined },
  /** Ends the active window drag if it belongs to `windowId`, returning whether one was ended. */
  endIf(windowId: string): boolean {
    if (draggingDocumentWindow?.windowId !== windowId) return false
    draggingDocumentWindow = undefined
    return true
  },
  /** The popout window id a drag over another window carries for `workspace`, if it is a popout window drag. */
  carried(transfer: DataTransfer | null, workspace: WorkspaceId = 'sql'): string | undefined {
    return draggingDocumentWindow && draggingDocumentWindow.workspace === workspace && transfer?.types.includes(documentDragType)
      ? draggingDocumentWindow.windowId
      : undefined
  }
}
