import type { PopoutPaneId } from '../../../shared/layouts'

/**
 * A popout tab dragged back to the main window. The drag is the browser's own (HTML drag and drop works across the OS
 * windows of one page), so the main window gets `dragover` and `drop` at its own coordinates; which panel it carries is
 * kept here, since every window runs this page's code, and the data type marks the drag as Varia's.
 */
export const paneDragType = 'application/x-varia-pane'
let dragging: PopoutPaneId | undefined
export const paneDrag = {
  start(id: PopoutPaneId, transfer: DataTransfer | null): void {
    dragging = id
    transfer?.setData(paneDragType, id)
    if (transfer) transfer.effectAllowed = 'move'
  },
  end(): void { dragging = undefined },
  /** The panel a drag over a window carries, if it is a popout tab's. */
  carried(transfer: DataTransfer | null): PopoutPaneId | undefined { return dragging && transfer?.types.includes(paneDragType) ? dragging : undefined }
}

/**
 * A query popout window dragged via its header handle onto another Varia window (HTML5 DnD works across OS windows
 * even on Linux Wayland where global window coordinates are hidden).
 */
export const documentDragType = 'application/x-varia-document'
let draggingDocumentWindow: string | undefined
export const documentDrag = {
  start(windowId: string, transfer: DataTransfer | null): void {
    draggingDocumentWindow = windowId
    transfer?.setData(documentDragType, windowId)
    if (transfer) transfer.effectAllowed = 'move'
  },
  end(): void { draggingDocumentWindow = undefined },
  /** Ends the active header drag if it belongs to `windowId`, returning whether one was ended. */
  endIf(windowId: string): boolean {
    if (draggingDocumentWindow !== windowId) return false
    draggingDocumentWindow = undefined
    return true
  },
  /** The query popout window id a drag over another window carries, if it is a query popout header drag. */
  carried(transfer: DataTransfer | null): string | undefined {
    return draggingDocumentWindow && transfer?.types.includes(documentDragType) ? draggingDocumentWindow : undefined
  }
}
