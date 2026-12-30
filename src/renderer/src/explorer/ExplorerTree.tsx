import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import { explorerLimits } from '../../../shared/explorer/catalog.ts'
import { ssisDefaultVerb, ssisVerbSpecs } from '../../../shared/ssis/catalog.ts'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { onUnexpectedError } from '../core/errors'
import { isNode } from '../core/focus'
import { observeResize, requestFrame } from '../core/windows'
import { useMenuTarget } from '../menus/useMenuTarget'
import { explorerDragType, explorerFolderDragType, explorerPinDragType, explorerServerDragType, folderDragOf, maxDropText, pinDragOf, serverDragOf } from './drop'
import { explorerTargetDragType } from '../editor-groups/server-drop'
import { connectionDropSlot, type DropEdge } from '../../../shared/connection-folders.ts'
import type { Announcement } from './ExplorerService'
import { focusLost } from './ExplorerErrorBoundary'
import ExplorerPinnedBand from './ExplorerPinnedBand'
import ExplorerRow, { PinnedServerRow, recoveryLabel, type RowActions, type RowMouseEvent } from './ExplorerRow'
import { rowStatus } from './ExplorerStatusService'
import { childrenShown, connectionFolderEndingAt, lastConnectionFolderRow, lastDescendant, layoutWindow, pinnedServerBands, renderedIndices, revealChildrenScroll, revealPinnedScroll, rowIndex, RowKind, rowLayout, rowOwner, serverLines, swallowedKey, treeKey, treeKeyOf, TypeAheadBuffer, typeAhead, type TreeAction, type TreeNode, type VisibleRows } from './tree-model'

const { rowHeight } = explorerLimits
/** The live region speaks the latest announcement once things settle, as a screen reader cannot keep up with every page. */
const announceDelayMs = 500
/**
 * Where a dragged server drops: above or below a server row, or `into` a Connection Folder's header (last in it); `end` (the
 * background) draws the line below the tree's last row. `folder` is a Connection Folder row whose last shown row is `rowId`:
 * below it a server goes last in that folder, a folder after it. `depth` is the tree level the server lands at, where its line
 * starts, so a place in a folder and one among the ungrouped servers below the same row draw different lines.
 */
interface DropMark { readonly rowId: number; readonly edge: DropEdge | 'into'; readonly end?: true; readonly folder?: number; readonly depth?: number }
/** The line below Connection Folder row `folderRow`'s last shown row, unless the dragged folder (`from`) is that folder. */
function afterFolderMark(rows: VisibleRows, folderRow: number, from?: number): DropMark | undefined {
  if (folderRow < 0 || rows.ids[folderRow] === from) return undefined
  return { rowId: rows.ids[lastDescendant(rows, folderRow)], edge: 'after', folder: rows.ids[folderRow] }
}
const sameMark = (left: DropMark | undefined, right: DropMark): boolean => !!left && left.rowId === right.rowId && left.edge === right.edge && left.end === right.end && left.folder === right.folder && left.depth === right.depth
/** Where a mark's line starts: the indent of the level the dragged row lands at (full width at the roots). */
const dropIndentOf = (mark: DropMark): number | undefined => mark.depth && mark.depth > 1 ? (mark.depth - 1) * explorerLimits.indent : undefined
interface FollowedQuery {
  readonly query: string
  readonly connection: string
  anchor?: { readonly rowTop: number; readonly top: number; readonly height: number }
}

/**
 * Object Explorer's tree: one focusable element with `aria-activedescendant` over windowed rows (the selected row is
 * always rendered), so a folder of 100,000 items renders about 60 rows. Its keys follow the Windows tree SSMS uses:
 * arrows, Home and End, Page Up and Down, Enter, `*`, Numpad plus and minus, and type-ahead.
 */
export default function ExplorerTree({ activeConnectionId, activeQueryId }: { readonly activeConnectionId?: string; readonly activeQueryId?: string }) {
  const { explorer, explorerPins, connectionFolders, commands, connections, documents, actions: objectActions, explorerStatus, agentTree, ssisExplorer, settings, menuTargets, peek, gestures, serverDrop, notifications } = useWorkbench()
  const snapshot = useServiceSnapshot(explorer)
  const { servers: statuses } = useServiceSnapshot(explorerStatus)
  // Job rows' and SSIS rows' chips: subscribing renders the rows again when they change; rowStatus reads them from the services.
  useServiceSnapshot(agentTree)
  useServiceSnapshot(ssisExplorer)
  const { explorerLoading } = useServiceSnapshot(explorer.context)
  const servers = useServiceSnapshot(connections)
  const { 'objectExplorer.pinnedServerHeadersTop': topLimit, 'objectExplorer.pinnedServerHeadersBottom': bottomLimit,
    'objectExplorer.followActiveQuery': follow, 'objectExplorer.autoExpandSingleChild': autoExpand } = useServiceSnapshot(settings).values
  const renaming = useServiceSnapshot(explorer.renaming)
  const element = useRef<HTMLDivElement | null>(null)
  const frame = useRef<HTMLDivElement | null>(null)
  const focusedPin = useRef<Element | undefined>(undefined)
  const followed = useRef<FollowedQuery | undefined>(undefined)
  const releaseFollow = useCallback(() => { if (followed.current) followed.current.anchor = undefined }, [])
  const [view, setView] = useState({ top: 0, height: 0, width: 0, scrollbar: 0 })
  const [announcement, setAnnouncement] = useState<Announcement | undefined>(undefined)
  // A sentence from before this tree mounted (a server since removed, or before a Reload) is not news.
  const heard = useRef(snapshot.announcement?.id)
  /** A row a key selected, scrolled into view once the rows it is among have rendered. */
  const reveal = useRef<number | undefined>(undefined)
  const typing = useMemo(() => new TypeAheadBuffer(), [])
  /** The server, pin, or Connection Folder row being dragged, and where it would drop. */
  const dragging = useRef<number | undefined>(undefined)
  const draggingPin = useRef<number | undefined>(undefined)
  const draggingFolder = useRef<number | undefined>(undefined)
  const [dropAt, setDropAt] = useState<DropMark | undefined>(undefined)
  const dropMark = useRef<DropMark | undefined>(undefined)
  const setDropMark = useCallback((next: DropMark | undefined | ((mark: DropMark | undefined) => DropMark | undefined)) => {
    const value = typeof next === 'function' ? next(dropMark.current) : next
    if (value === dropMark.current) return
    dropMark.current = value
    setDropAt(value)
  }, [])
  // Peek on Hover's modifier held: the peek cursor over rows Peek describes. An attribute, so a press re-renders nothing.
  useEffect(() => {
    const apply = () => element.current?.toggleAttribute('data-peek-armed', peek.armed.getSnapshot())
    apply()
    const unsubscribe = peek.armed.subscribe(apply)
    // A row that unmounts gets no mouseleave: a pointer resting on the tree as it goes would stay Peek's pointer row.
    return () => { unsubscribe(); peek.pointer(undefined) }
  }, [peek])
  // While type-ahead collects a name the tree carries data-type-ahead (explorerTypeAhead), so Space types a space rather
  // than running Peek's catalogue key, until the buffer would start over.
  const typeAheadTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const markTypeAhead = useCallback(() => {
    const tree = element.current
    clearTimeout(typeAheadTimer.current)
    if (!tree) return
    if (!typing.value) { tree.removeAttribute('data-type-ahead'); return }
    tree.setAttribute('data-type-ahead', '')
    typeAheadTimer.current = setTimeout(() => {
      typing.clear()
      tree.removeAttribute('data-type-ahead')
    }, explorerLimits.typeAheadMs)
  }, [typing])
  useEffect(() => () => clearTimeout(typeAheadTimer.current), [])
  const { rows, selected, multiSelected, multiSelectProvider, canMultiSelect } = snapshot
  const selectedIndex = rowIndex(rows, selected)
  const focusedNode = selectedIndex >= 0 ? rows.nodes[selectedIndex] : undefined
  const serverFocused = !!focusedNode && focusedNode.kind === 'server' && !focusedNode.lost
  const multiSelectedSet = useMemo(() => new Set(multiSelected), [multiSelected])
  const inMultiSelect = multiSelected.length > 0
  const lockedProvider = inMultiSelect ? multiSelectProvider : undefined
  const serverPointer = useRef<{ readonly kind: 'modClick' | 'suppress'; readonly rowId?: number; readonly cleanup: () => void } | undefined>(undefined)
  const clearServerPointer = useCallback(() => {
    serverPointer.current?.cleanup()
    serverPointer.current = undefined
  }, [])
  const armServerPointer = useCallback((kind: 'modClick' | 'suppress', rowId?: number) => {
    clearServerPointer()
    const win = element.current?.ownerDocument.defaultView
    let timer: ReturnType<typeof setTimeout> | undefined
    const onMouseUp = () => {
      timer = setTimeout(() => {
        timer = undefined
        clearServerPointer()
      }, 0)
    }
    win?.addEventListener('mouseup', onMouseUp, { once: true })
    win?.addEventListener('blur', clearServerPointer, { once: true })
    serverPointer.current = {
      kind,
      rowId,
      cleanup: () => {
        win?.removeEventListener('mouseup', onMouseUp)
        win?.removeEventListener('blur', clearServerPointer)
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
      }
    }
  }, [clearServerPointer])
  useEffect(() => clearServerPointer, [clearServerPointer])
  const layout = useMemo(() => rowLayout(rows), [rows])
  const folderEndsTree = connectionFolderEndingAt(rows, rows.count - 1) >= 0
  const latest = useRef({ rows, layout })
  latest.current = { rows, layout }
  const bands = pinnedServerBands(layout, view.top, view.height, topLimit, bottomLimit)

  const measure = useCallback(() => {
    const tree = element.current
    if (!tree) return
    const top = tree.scrollTop, height = tree.clientHeight, width = tree.clientWidth, scrollbar = tree.offsetHeight - height
    setView(current => current.top === top && current.height === height && current.width === width && current.scrollbar === scrollbar ? current : { top, height, width, scrollbar })
  }, [])
  const scrollPinnedBand = useCallback((event: WheelEvent) => {
    const tree = element.current
    if (!tree || (event.target as Element).closest?.('.explorer-pin-menu') || gestures.matches('global.wheelZoom', event) || !event.deltaY) return
    event.preventDefault()
    const unit = event.deltaMode === 1 ? rowHeight : event.deltaMode === 2 ? pinnedServerBands(latest.current.layout, tree.scrollTop, tree.clientHeight, topLimit, bottomLimit).height : 1
    tree.scrollTop += event.deltaY * unit
  }, [gestures, topLimit, bottomLimit])

  // Coalesce scroll and resize measurements into one animation frame so rapid wheel/drag bursts never trigger
  // synchronous flushSync re-renders on every scroll event, while always committing the final scroll offset.
  useLayoutEffect(() => {
    const tree = element.current
    if (!tree) return
    let pending = false
    let cancelFrame: (() => void) | undefined
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined
    const cancelPending = () => {
      pending = false
      cancelFrame?.()
      cancelFrame = undefined
      if (fallbackTimer !== undefined) { clearTimeout(fallbackTimer); fallbackTimer = undefined }
    }
    const schedule = () => {
      if (pending) return
      pending = true
      const flush = () => {
        if (!pending) return
        cancelPending()
        measure()
      }
      cancelFrame = requestFrame(flush)
      if (pending) fallbackTimer = setTimeout(flush, 50)
    }
    measure()
    tree.addEventListener('scroll', schedule, { passive: true })
    const observer = observeResize(tree, schedule)
    return () => { cancelPending(); tree.removeEventListener('scroll', schedule); observer.dispose() }
  }, [measure])
  useLayoutEffect(() => {
    const tree = element.current
    if (!tree) return
    // A collapse or resize can clamp the native offset or change which scrollbars are present.
    measure()
  }, [layout.total, measure, view])
  useLayoutEffect(() => {
    if (!focusedPin.current || focusedPin.current.isConnected) return
    focusedPin.current = undefined
    const tree = element.current
    if (!tree || !focusLost(tree.ownerDocument)) return
    // Scrolling can remove a focused shortcut or overflow item. Keep focus in the explorer.
    frame.current?.querySelector<HTMLElement>('.explorer-pin-menu:popover-open')?.hidePopover()
    if (focusLost(tree.ownerDocument)) tree.focus({ preventScroll: true })
  })
  useEffect(() => {
    const next = snapshot.announcement
    if (!next || next.id === heard.current) return
    if (next.immediate) {
      heard.current = next.id
      setAnnouncement(next)
      return
    }
    const timer = setTimeout(() => { heard.current = next.id; setAnnouncement(next) }, announceDelayMs)
    return () => clearTimeout(timer)
  }, [snapshot.announcement])

  /** Scrolls row `index` of `rows` into view; rows published since the last render are laid out on the spot. */
  const ensureVisible = useCallback((rows: VisibleRows, index: number, alignTop = false) => {
    const tree = element.current, height = tree?.clientHeight ?? 0
    if (!tree || !height || index < 0) return
    const at = latest.current.rows === rows ? latest.current.layout : rowLayout(rows)
    const destination = revealPinnedScroll(at, index, tree.scrollTop, height, topLimit, bottomLimit, alignTop)
    if (destination === undefined) return
    tree.scrollTop = destination
    measure()
  }, [bottomLimit, topLimit, measure])

  useLayoutEffect(() => {
    const tree = element.current
    if (!tree) return
    return menuTargets.registerReveal(tree, item => {
      releaseFollow()
      const { rows } = latest.current
      // Commit the destination's overlay before MenuService reads the row's screen rectangle.
      flushSync(() => {
        measure()
        ensureVisible(rows, rowIndex(rows, Number(item.getAttribute('data-row-id'))))
      })
    })
  }, [ensureVisible, measure, menuTargets, releaseFollow])

  // Another query tab is where the user went: an expand still loading neither scrolls the tree back nor reveals its end.
  // Only a switch counts, not the tab's connection dropping or coming back, nor the tree mounting.
  const heldForQuery = useRef(activeQueryId)
  useLayoutEffect(() => {
    if (heldForQuery.current === activeQueryId) return
    heldForQuery.current = activeQueryId
    const currentId = activeQueryId ?? documents.getSnapshot().activeId
    if (!currentId || !documents.isPassiveActivation(currentId)) explorer.holdOpening()
  }, [explorer, documents, activeQueryId])
  useLayoutEffect(() => {
    if (!activeQueryId || !activeConnectionId) { followed.current = undefined; return }
    if (!follow || documents.isPassiveActivation(activeQueryId, activeConnectionId)) {
      followed.current = { query: activeQueryId, connection: activeConnectionId }
      return
    }
    const previous = followed.current
    const same = previous?.query === activeQueryId && previous.connection === activeConnectionId
    const anchor = same ? previous.anchor : undefined
    if (same && !anchor) return
    const tree = element.current
    if (!tree || !tree.clientHeight) return
    const index = layout.serverIndices.find(index => rows.nodes[index]?.connectionId === activeConnectionId)
    if (index === undefined) return
    const next = { rowTop: layout.top(index), top: tree.scrollTop, height: tree.clientHeight }
    // Pages streaming in above the server move its offset. Follow it only while its old header was in view and the user has stayed there.
    if (anchor && anchor.rowTop !== next.rowTop) {
      const wasVisible = anchor.rowTop >= anchor.top && anchor.rowTop + layout.height(index) <= anchor.top + anchor.height
      if (!wasVisible || anchor.top !== next.top) { previous!.anchor = undefined; return }
      ensureVisible(rows, index, true)
    } else if (!same) ensureVisible(rows, index, true)
    followed.current = { query: activeQueryId, connection: activeConnectionId, anchor: next }
  }, [activeQueryId, activeConnectionId, follow, documents, layout, rows, ensureVisible, view, bands.height])
  // Selecting can publish rows that arrived since the last render, which moves the row: its index is read from them. A
  // selection made outside the tree (Filter Settings closing) asks for the same through the snapshot's `reveal`.
  const revealed = useRef(snapshot.reveal)
  useLayoutEffect(() => {
    const requested = snapshot.reveal !== revealed.current
    revealed.current = snapshot.reveal
    const id = reveal.current ?? (requested ? selected : undefined)
    reveal.current = undefined
    if (id !== undefined) { releaseFollow(); ensureVisible(rows, rowIndex(rows, id)) }
  })
  // After the user's expand, the children come into view as they arrive, as far as they fit below the expanded row (the
  // node an auto-expand reached). Scrolling or clicking elsewhere stops it; so does selecting another row (the service).
  useLayoutEffect(() => {
    const opening = explorer.opening
    if (!opening) return
    const tree = element.current, index = rowIndex(rows, opening.id)
    if (!tree || index < 0) return
    const last = lastDescendant(rows, index)
    const destination = revealChildrenScroll(layout, index, last, tree.scrollTop, tree.clientHeight, topLimit, bottomLimit)
    if (destination !== undefined) { releaseFollow(); tree.scrollTop = destination; measure() }
    // The service is ahead of the rows rendered: its page may be in while the rows still show the loading row. An error
    // row is what the expand shows, and ends it too.
    if (opening.settled && childrenShown(rows, index)) explorer.endOpening()
  })
  const holdOpening = useCallback(() => explorer.holdOpening(), [explorer])
  // A layout effect: the walk stops as the change commits, before a page that arrives after it can walk on.
  useLayoutEffect(() => { if (!autoExpand) explorer.stopChain() }, [explorer, autoExpand])
  const run = useCallback((id: Parameters<typeof commands.execute>[0], rowId: number) => {
    const node = explorer.menuNode(rowId)
    if (node) void commands.execute(id, { target: { kind: 'explorer', node } }, 'toolbar')
  }, [commands, explorer])
  // Enter or a double-click on a node that does not expand runs its kind's default action, as SSMS opens a package's Properties.
  const activate = useCallback((rowId: number) => {
    const node = explorer.menuNode(rowId)
    if (node?.lost && node.kind === 'server') { run('connection.reconnect', rowId); return }
    // Job Activity Monitor's node opens its document (KindSpec.opens).
    if (node?.kind === 'agentJobActivity') { run('agent.jobActivity', rowId); return }
    // A job opens its document (AG-6a), as SSMS opens Job Properties.
    // So do alerts and operators (AG-7).
    if (node?.kind === 'agentJob' || node?.kind === 'agentAlert' || node?.kind === 'agentOperator') { run('explorer.properties', rowId); return }
    // A proxy and a credential open their documents (AG-8b).
    if (node?.kind === 'agentProxy' || node?.kind === 'credential') { run('explorer.properties', rowId); return }
    // Error log archive nodes open the unified Log File Viewer on that archive (AG-5b, QOL-15).
    if (node?.kind === 'agentErrorLog') { run('agent.viewAgentLog', rowId); return }
    if (node?.kind === 'serverErrorLog') { run('server.viewErrorLog', rowId); return }
    if (node?.kind === 'queryStoreView') { run('queryStore.open', rowId); return }
    const verb = ssisDefaultVerb(node?.kind)
    if (verb) run(ssisVerbSpecs[verb].command, rowId)
  }, [explorer, run])
  const handleServerMouseDown = useCallback((rowId: number, event: RowMouseEvent, focusTreeEl = true, selectOnPrimaryDown = true) => {
    typing.clear(); markTypeAhead()
    clearServerPointer()
    if (event.button === 2 || (event.button === 0 && gestures.matches('grid.secondaryClick', event))) {
      if (selectOnPrimaryDown) armServerPointer('suppress')
      const current = explorer.settle().multiSelected
      if (current.length >= 2 && current.includes(rowId)) {
        if (focusTreeEl) element.current?.focus({ preventScroll: true })
        return
      }
      explorer.endOpen()
      explorer.select(rowId)
      if (focusTreeEl) element.current?.focus({ preventScroll: true })
      return
    }
    const onCheck = !!(event.target as Element | null)?.closest?.('.oe-server-check')
    if (event.button === 0 && (onCheck || gestures.matches('explorer.addToSelection', event))) {
      if (selectOnPrimaryDown && !onCheck) {
        // Defer draggable ServerTreeRow mod+click to onClick so Ctrl+Drag (explorer.dropServerName) never mutates selection,
        // scrolls, jumps layout, or emits toasts/announcements.
        armServerPointer('modClick', rowId)
        return
      }
      if (selectOnPrimaryDown) armServerPointer('suppress')
      event.preventDefault?.()
      explorer.endOpen()
      const result = explorer.toggleMultiSelect(rowId, { silentNotice: !!notifications })
      if (result.notice) notifications?.notify({ severity: 'info', key: 'explorer.multiSelect.engineLock', message: result.notice })
      if (focusTreeEl) element.current?.focus({ preventScroll: true })
      return
    }
    if (event.button === 0 && selectOnPrimaryDown) {
      armServerPointer('suppress')
      explorer.endOpen()
      explorer.select(rowId)
      if (focusTreeEl) element.current?.focus({ preventScroll: true })
    }
  }, [explorer, gestures, notifications, typing, markTypeAhead, clearServerPointer, armServerPointer])
  const handleServerClick = useCallback((rowId: number, event: RowMouseEvent): boolean => {
    const pending = serverPointer.current
    clearServerPointer()
    if (pending?.kind !== 'modClick' || pending.rowId !== rowId) return false
    if (gestures.matches('grid.secondaryClick', event)) return false
    typing.clear(); markTypeAhead()
    explorer.endOpen()
    const result = explorer.toggleMultiSelect(rowId, { silentNotice: !!notifications })
    if (result.notice) notifications?.notify({ severity: 'info', key: 'explorer.multiSelect.engineLock', message: result.notice })
    element.current?.focus({ preventScroll: true })
    return true
  }, [explorer, gestures, notifications, typing, markTypeAhead, clearServerPointer])
  const actions = useMemo<RowActions>(() => ({
    select: rowId => { typing.clear(); markTypeAhead(); explorer.endOpen(); explorer.select(rowId); element.current?.focus({ preventScroll: true }) },
    serverMouseDown: (rowId, event) => handleServerMouseDown(rowId, event, true, true),
    serverClick: handleServerClick,
    toggle: rowId => explorer.toggleOpen(rowId, autoExpand),
    activate,
    reconnect: rowId => run('connection.reconnect', rowId),
    remove: rowId => run('connection.removeFromExplorer', rowId),
    toggleProjectStar: rowId => run(explorer.node(rowId)?.bigQueryProjectRole === 'starred' ? 'bigquery.unstarProject' : 'bigquery.starProject', rowId),
    unpin: rowId => run('explorer.unpinObject', rowId),
    // The text goes as plain text too, so other apps take it; the query editor accepts only the Varia type. A server row
    // also carries its own type when there are servers to reorder among (or move between folders), a pinned item carries
    // `explorerPinDragType` to reorder inside Pinned, a Connection Folder header carries `explorerFolderDragType`
    // to reorder folders, and a connected server or database row carries the retarget type (ServerDropService).
    dragStart: (rowId, transfer) => {
      // Cancel any pending mod+click so Ctrl+Drag (explorer.dropServerName) leaves selection, scroll, and toasts untouched.
      clearServerPointer()
      // A drag whose dragend never arrived (its row unmounted mid-drag) must not carry over into this one.
      dragging.current = undefined
      draggingPin.current = undefined
      draggingFolder.current = undefined
      serverDrop.end()
      const treeNode = explorer.node(rowId)
      if (treeNode?.syntheticKind === 'connectionFolder' && treeNode.connectionFolderId) {
        if ((connectionFolders?.getSnapshot().folders.length ?? 0) <= 1) return false
        draggingFolder.current = rowId
        transfer.setData(explorerFolderDragType, treeNode.connectionFolderId)
        transfer.effectAllowed = 'move'
        peek.cancelHover()
        return true
      }
      const node = explorer.menuNode(rowId), target = node && (node.kind === 'server' || node.kind === 'database') ? explorer.queryTarget(rowId) : undefined
      const connection = target && connections.get(target.connectionId)
      const folderGroupingActive = explorer.groupConnectionsByFolder && (connectionFolders?.getSnapshot().folders.length ?? 0) > 0
      const reorder = treeNode?.kind === 'server' && ((explorer.serverPlace(rowId)?.count ?? 0) > 1 || folderGroupingActive)
      const reorderPin = !!treeNode?.pinnedItem && !!treeNode.pinKey
      // A server inserts its name (Ctrl over a query's editor), as its databases insert theirs.
      const text = explorer.insertText(rowId) ?? (node?.kind === 'server' ? connection?.server : undefined), insertable = text !== undefined && text.length <= maxDropText
      if (!reorder && !reorderPin && !connection && !insertable) return false
      if (reorder) { dragging.current = rowId; transfer.setData(explorerServerDragType, '') }
      if (reorderPin) { draggingPin.current = rowId; transfer.setData(explorerPinDragType, '') }
      if (connection && target) {
        transfer.setData(explorerTargetDragType, '')
        const server = connection.displayName ?? connection.server
        // A selected server carries the whole selection (the dragged one first): a multi-server drop.
        const selection = node?.kind === 'server' ? explorer.multiSelectedTargets() : []
        const members = selection.length > 1 && selection.some(item => item.rowId === rowId)
          ? [{ connectionId: connection.id, server }, ...selection.filter(item => item.rowId !== rowId).map(item => ({ connectionId: item.connectionId, server: item.label }))]
          : undefined
        const label = members ? `${members.length} ${selection[0]!.provider === 'bigquery' ? 'BigQuery projects' : 'SQL Servers'}` : target.database ?? server
        serverDrop.start({ connectionId: connection.id, ...target.database ? { database: target.database } : {}, label, server, ...members ? { members } : {} })
      }
      if (reorder || reorderPin || connection) peek.cancelHover()
      if (insertable) { transfer.setData('text/plain', text); transfer.setData(explorerDragType, JSON.stringify({ v: 1, text })) }
      transfer.effectAllowed = reorder || reorderPin || connection ? insertable ? 'copyMove' : 'move' : 'copy'
      return true
    },
    // Enter and Escape return focus to the tree; leaving the box for elsewhere does not take it back.
    commitRename: async (rowId, text, refocus) => {
      const node = explorer.menuNode(rowId)
      if (!node) { objectActions.cancelRename(); return true }
      if (refocus) element.current?.focus({ preventScroll: true })
      return objectActions.commitRename(node, text)
    },
    cancelRename: refocus => {
      objectActions.cancelRename()
      if (refocus) element.current?.focus({ preventScroll: true })
    },
    // Drag-over handling for server reorder/folder assignment, pinned item reorder, and Connection Folder reorder.
    dragOver: (rowId, edge, event) => {
      const fromPin = pinDragOf(event, draggingPin.current)
      if (fromPin !== undefined) {
        const source = explorer.node(fromPin), target = explorer.node(rowId)
        if (!source?.pinnedItem || !target?.pinnedItem || source.parent !== target.parent || fromPin === rowId) { setDropMark(undefined); return }
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        setDropMark(mark => sameMark(mark, { rowId, edge }) ? mark : { rowId, edge })
        return
      }
      const fromFolder = folderDragOf(event, draggingFolder.current)
      if (fromFolder !== undefined) {
        const target = explorer.node(rowId)
        let next: DropMark | undefined
        if (target?.syntheticKind === 'connectionFolder') next = fromFolder === rowId ? undefined : { rowId, edge }
        else {
          // An open folder's header drops only above it: below its last row, or among the ungrouped servers after the
          // last folder, a folder goes after that folder.
          const rows = explorer.getSnapshot().rows, index = rowIndex(rows, rowId), lastFolder = lastConnectionFolderRow(rows)
          const ending = edge === 'after' ? connectionFolderEndingAt(rows, index) : -1
          next = afterFolderMark(rows, ending >= 0 ? ending : lastFolder >= 0 && index > lastDescendant(rows, lastFolder) ? lastFolder : -1, fromFolder)
        }
        if (!next) { setDropMark(undefined); return }
        const mark = next
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        setDropMark(current => sameMark(current, mark) ? current : mark)
        return
      }
      const from = serverDragOf(event, dragging.current), rows = explorer.getSnapshot().rows, last = explorer.displayRootIds.at(-1)
      if (from !== undefined && explorer.groupConnectionsByFolder && edge === 'after') {
        // Below a folder's last row (its last server, or that server's last open row) a server goes last in the folder,
        // even when that row is the tree's last: only the background below it drops a server last among the ungrouped.
        const folderRow = connectionFolderEndingAt(rows, rowIndex(rows, rowId))
        if (folderRow >= 0 && rows.ids[folderRow] !== rowId) {
          const mark: DropMark = { rowId, edge, folder: rows.ids[folderRow], depth: rows.levels[folderRow] + 1 }
          event.preventDefault()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
          setDropMark(current => sameMark(current, mark) ? current : mark)
          return
        }
      }
      const targetNode = explorer.node(rowId)
      const folderTarget = explorer.groupConnectionsByFolder && targetNode?.syntheticKind === 'connectionFolder'
      const end = edge === 'after' && last !== undefined && rows.count > 0 && rows.ids[rows.count - 1] === rowId
      if (from === undefined || (!end && !folderTarget && !explorer.serverPlace(rowId))) { setDropMark(undefined); return }
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      // A server over a folder's header goes last in the folder, however far below the header that is: the header is outlined.
      const mark: DropMark = folderTarget ? { rowId, edge: 'into' }
        : end ? { rowId: last, edge: 'after', end: true }
        : { rowId, edge, depth: rows.levels[rowIndex(rows, rowId)] }
      setDropMark(current => sameMark(current, mark) ? current : mark)
    },
    dragEnd: () => { dragging.current = undefined; draggingPin.current = undefined; draggingFolder.current = undefined; setDropMark(undefined); serverDrop.end() },
    // The pointer's row stays known while it rests, so pressing Peek on Hover's modifier peeks it without a move.
    peekHover: (rowId, held) => {
      if (held) peek.pointer(() => explorer.menuNode(rowId), gestures.matches('explorer.peekHover', held))
      else peek.pointer(undefined)
    },
    click: (rowId, event) => {
      const node = explorer.node(rowId)
      // Server rows use mod+click for multi-server selection; synthetic folders never open Peek tabs.
      if (node && (node.kind === 'server' || node.syntheticKind !== undefined)) return
      if (!gestures.matches('explorer.openPeekTab', event)) return
      explorer.clearMultiSelect()
      // Ctrl resting on the row may have opened the card already: the tab takes its place.
      peek.cancelHover()
      if (peek.getSnapshot().open?.source === 'hover') peek.close()
      run('explorer.openPeekTab', rowId)
    }
  }), [explorer, connectionFolders, run, activate, objectActions, peek, gestures, setDropMark, autoExpand, serverDrop, connections, handleServerMouseDown, handleServerClick, clearServerPointer, typing, markTypeAhead])
  // The background below the last row drops a server last, and its line shows that: below the tree's last row, which is
  // the last server's last child when it is expanded. Rows mark themselves (actions.dragOver);
  // an outer drop target (the dock panel) may have called preventDefault already, so a row is told apart by the target.
  // Beside the rows, the tree itself is under the pointer only on its scrollbar, where no line would show: no drop there.
  const dragOverTree = (event: DragEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest?.('[role="treeitem"]')) return
    const from = serverDragOf(event, dragging.current), last = explorer.displayRootIds.at(-1)
    const rowsEnd = event.currentTarget.firstElementChild?.getBoundingClientRect().bottom ?? -Infinity
    const fromFolder = folderDragOf(event, draggingFolder.current)
    if (fromFolder !== undefined) {
      // Below everything a folder goes last among the folders, which come before the ungrouped servers.
      const rows = explorer.getSnapshot().rows
      const mark = event.clientY < rowsEnd ? undefined : afterFolderMark(rows, lastConnectionFolderRow(rows), fromFolder)
      if (!mark) { setDropMark(undefined); return }
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
      setDropMark(current => sameMark(current, mark) ? current : mark)
      return
    }
    if (from === undefined || last === undefined || event.clientY < rowsEnd) { setDropMark(undefined); return }
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    setDropMark(mark => mark?.end && mark.rowId === last ? mark : { rowId: last, edge: 'after', end: true })
  }
  // Releasing drops where the line is, whichever element is under the pointer: a row, its edge or the background.
  const dropOnTree = (event: DragEvent<HTMLDivElement>) => {
    const fromPin = pinDragOf(event, draggingPin.current)
    const fromFolder = folderDragOf(event, draggingFolder.current)
    const from = serverDragOf(event, dragging.current), mark = dropMark.current
    dragging.current = undefined
    draggingPin.current = undefined
    draggingFolder.current = undefined
    setDropMark(undefined)
    if (!mark) return
    if (fromPin !== undefined) {
      event.preventDefault()
      const source = explorer.node(fromPin), target = explorer.node(mark.rowId), parent = source ? explorer.node(source.parent) : undefined
      const serverKey = explorer.serverKeyOf(fromPin)
      if (!source?.pinKey || !target?.pinKey || !parent?.children || !serverKey || !explorerPins) return
      const others = parent.children.filter(child => child.id !== fromPin)
      const at = others.findIndex(child => child.id === mark.rowId)
      if (at >= 0) explorerPins.reorder(serverKey, source.pinKey, at + (mark.edge === 'after' ? 1 : 0))
      return
    }
    if (fromFolder !== undefined) {
      event.preventDefault()
      const source = explorer.node(fromFolder), target = explorer.node(mark.folder ?? mark.rowId)
      if (!source?.connectionFolderId || !target?.connectionFolderId || !connectionFolders) return
      const ids = connectionFolders.getSnapshot().folders.map(folder => folder.id)
      if (!ids.includes(target.connectionFolderId)) return
      const at = connectionDropSlot(ids, source.connectionFolderId, { key: target.connectionFolderId, edge: mark.folder === undefined && mark.edge === 'before' ? 'before' : 'after' })
      if (at !== undefined) connectionFolders.reorderFolder(source.connectionFolderId, at)
      return
    }
    if (from === undefined) return
    event.preventDefault()
    if (explorer.groupConnectionsByFolder && connectionFolders && connectionFolders.getSnapshot().folders.length > 0) {
      const targetNode = explorer.node(mark.rowId)
      const memberKey = explorer.folderMemberKeyOf(from)
      if (memberKey) {
        // Into a folder: last when dropped on its header or below its last row, else before or after a server in it.
        const dropInFolder = (folder: TreeNode, target?: { readonly key: string; readonly edge: DropEdge }) => {
          const folderId = folder.connectionFolderId
          if (!folderId) return
          const siblings = (folder.children ?? []).map(child => explorer.folderMemberKeyOf(child.id)).filter((key): key is string => !!key)
          const slot = connectionDropSlot(siblings, memberKey, target)
          if (slot === undefined) return
          // Both pass the shown keys, so members the saved order has not recorded yet keep their place around the drop.
          if (connectionFolders.folderIdOf(memberKey) === folderId) connectionFolders.reorderConnection(folderId, memberKey, slot, siblings)
          else if (!connectionFolders.assignConnection(memberKey, folderId, slot, siblings.filter(key => key !== memberKey))) return
          // The server shows where it went, in a folder that was collapsed too.
          explorer.select(from, { reveal: true, preserveMultiSelect: true })
        }
        const endOfFolder = mark.folder !== undefined ? explorer.node(mark.folder) : !mark.end && targetNode?.syntheticKind === 'connectionFolder' ? targetNode : undefined
        if (endOfFolder) {
          dropInFolder(endOfFolder)
          return
        }
        if (mark.end) {
          connectionFolders.assignConnection(memberKey, undefined)
          const ungrouped = explorer.displayRootIds.filter(id => id !== from && explorer.node(id)?.kind === 'server')
          explorer.moveServer(from, ungrouped.length)
          return
        }
        if (targetNode?.kind === 'server') {
          const parentFolder = targetNode.parent ? explorer.node(targetNode.parent) : undefined
          if (parentFolder?.syntheticKind === 'connectionFolder' && parentFolder.connectionFolderId) {
            const targetKey = explorer.folderMemberKeyOf(targetNode.id)
            dropInFolder(parentFolder, targetKey && mark.edge !== 'into' ? { key: targetKey, edge: mark.edge } : undefined)
            return
          }
          connectionFolders.assignConnection(memberKey, undefined)
          const ungroupedOthers = explorer.displayRootIds.filter(id => id !== from && explorer.node(id)?.kind === 'server')
          const at = ungroupedOthers.indexOf(mark.rowId)
          if (at >= 0) explorer.moveServer(from, at + (mark.edge === 'after' ? 1 : 0))
          return
        }
      }
    }
    const others = explorer.rootIds.filter(id => id !== from), at = others.indexOf(mark.rowId)
    if (at >= 0) explorer.moveServer(from, at + (mark.edge === 'after' ? 1 : 0))
  }
  // Rows are menu targets: right-click has selected the row, wherever on it; its menu returns focus to the tree, including from inner actions.
  const rowTarget = useMenuTarget<HTMLDivElement>(row => {
    const node = explorer.menuNode(Number(row.getAttribute('data-row-id')))
    if (!node) return null
    if (node.kind === 'ssisPackage' && node.ref.type === 'object' && node.ref.object.ssisFolder && node.ref.object.ssisProject && node.ref.object.name) {
      const packageRunning = ssisExplorer.runningExecutionId(node.connectionId, node.ref.object.ssisFolder, node.ref.object.ssisProject, node.ref.object.name) !== undefined
      return { kind: 'explorer', node: packageRunning ? { ...node, packageRunning } : node }
    }
    return { kind: 'explorer', node }
  }, () => element.current ?? undefined)

  /** Acts on `current`, the rows the action was worked out from. */
  const act = (action: TreeAction, current: VisibleRows) => {
    switch (action.type) {
      case 'select': {
        const id = current.ids[action.index]
        if (explorer.getSnapshot().selected === id) { const now = explorer.getSnapshot().rows; ensureVisible(now, rowIndex(now, id)) }
        else { reveal.current = id; explorer.select(id, { preserveMultiSelect: true }) }
        return
      }
      case 'expand': explorer.open(action.id, autoExpand); return
      case 'collapse': explorer.close(action.id); return
      case 'toggle': explorer.toggleOpen(action.id, autoExpand); return
      case 'expandSiblings': explorer.expandSiblings(action.id); return
      case 'retry': explorer.retry(action.id); return
      case 'continue': explorer.continueLoading(action.id); return
      case 'filter': run('explorer.filter', action.id); return
      case 'activate': activate(action.id); return
      default: return
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    try {
      // Rows the previous key changed may not have rendered yet: the service publishes them now, so Right, Right expands
      // a folder and then enters it rather than asking to expand it twice.
      const now = explorer.settle(), current = now.rows, index = rowIndex(current, now.selected)
      const key = treeKeyOf(event.nativeEvent)
      if (key) {
        event.preventDefault()
        typing.clear(); markTypeAhead()
        const node = index >= 0 ? current.nodes[index] : undefined
        // Enter on a lost server reconnects it, as its button does.
        if (key === 'enter' && node?.lost) { run('connection.reconnect', node.id); return }
        act(treeKey(current, index, key, Math.max(1, Math.floor(bands.height / rowHeight))), current)
        return
      }
      const plainEscape = event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      if (plainEscape && typing.value) { typing.clear(); markTypeAhead(); event.preventDefault(); return }
      if (plainEscape && peek.getSnapshot().open) { peek.close(); event.preventDefault(); return }
      if (plainEscape && now.multiSelected.length > 0) { explorer.clearMultiSelect(); event.preventDefault(); return }
      const text = typing.accept(event.nativeEvent)
      if (text === undefined) {
        // Space is Peek's catalogue key (explorer.peek); the tree swallows the Space it leaves, Shift+Space included.
        if (swallowedKey(event.nativeEvent)) event.preventDefault()
        return
      }
      markTypeAhead()
      event.preventDefault()
      const found = typeAhead(current, index, text)
      if (found >= 0) act({ type: 'select', index: found }, current)
    } catch (error) { onUnexpectedError(error) }
  }

  // Ctrl+C, ⌘C and Edit › Copy reach the focused tree as a copy event: the selected node's name, as Copy Name copies it.
  const onCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    try {
      const { selected: id } = explorer.getSnapshot()
      const text = id === undefined ? undefined : explorer.copyText(id)
      if (text === undefined) return
      event.preventDefault()
      event.clipboardData.setData('text/plain', text)
    } catch (error) { onUnexpectedError(error) }
  }

  const accents = useMemo(() => new Map(servers.map(server => [server.id, server.color])), [servers])
  const environments = useMemo(() => new Map(servers.map(server => [server.id, server.options.environment])), [servers])
  const indices = renderedIndices(layoutWindow(view.top, view.height, layout), selectedIndex)
  const active = selected !== undefined && selectedIndex >= 0 ? `oe-${selected}` : undefined
  const pinned = (edge: 'top' | 'bottom') => {
    const { height } = bands[edge]
    if (!height) return null
    return <ExplorerPinnedBand edge={edge} band={bands[edge]} onWheel={scrollPinnedBand} renderServer={(index, menu, lines, top) => {
      const node = rows.nodes[index]!
      const provider = explorer.serverProvider(node.id)
      const incompatible = inMultiSelect && !!lockedProvider && !!provider && !node.lost && provider !== lockedProvider
      return <PinnedServerRow key={node.id} node={node} edge={edge} current={edge === 'top' && bands.current === index} menu={menu} lines={lines} top={top}
        active={node.connectionId === activeConnectionId} color={accents.get(node.connectionId)} environment={environments.get(node.connectionId)}
        status={rowStatus(statuses.get(node.connectionId), node, undefined, ssisExplorer)}
        selected={multiSelected.length > 0 ? !node.lost && multiSelectedSet.has(node.id) : node.id === selected}
        multiSelected={!node.lost && multiSelectedSet.has(node.id)} inMultiSelect={inMultiSelect} incompatible={incompatible} lockedProvider={lockedProvider}
        onServerMouseDown={event => handleServerMouseDown(node.id, event, !menu, false)}
        jump={() => {
          actions.select(node.id)
          const now = explorer.getSnapshot().rows
          ensureVisible(now, rowIndex(now, node.id), true)
        }} />
    }} />
  }
  return <div ref={frame} className="explorer-tree-frame" style={{ '--explorer-tree-height': `${bands.height}px`, '--explorer-tree-width': `${view.width}px`, '--explorer-scrollbar-height': `${view.scrollbar}px` } as CSSProperties}
    onPointerDownCapture={() => { releaseFollow(); holdOpening() }} onWheelCapture={() => { releaseFollow(); holdOpening() }} onKeyDownCapture={releaseFollow}
    onFocusCapture={event => { focusedPin.current = event.target.closest('.explorer-pin-band') ? event.target : undefined }}
    onBlurCapture={event => {
      if (event.relatedTarget && event.relatedTarget !== event.currentTarget.ownerDocument.body) focusedPin.current = undefined
    }}>
    {pinned('top')}
    <div ref={element} className="explorer-tree" style={{ scrollPaddingTop: bands.top.height, scrollPaddingBottom: bands.bottom.height }} role="tree" aria-label="Object Explorer" tabIndex={0} data-explorer-tree data-server-focused={serverFocused ? '' : undefined} data-pane-focus aria-activedescendant={active}
      aria-multiselectable={canMultiSelect ? 'true' : undefined}
      aria-busy={explorerLoading} onKeyDown={onKeyDown} onCopy={onCopy}
      onDragOver={dragOverTree} onDrop={dropOnTree}
      // A server drag out of the tree leaves no drop line behind.
      onDragLeave={(event: DragEvent) => { if (dropMark.current && !(isNode(event.relatedTarget) && event.currentTarget.contains(event.relatedTarget))) setDropMark(undefined) }}>
      <div className="explorer-spacer" style={{ height: layout.total }}>
        {indices.map(index => {
          const rowId = rows.ids[index], kind = rows.kinds[index] as RowKind, node = rows.nodes[index]
          const recovery = kind === RowKind.Node ? undefined : treeKey(rows, index, 'enter', 1)
          const errorOwner = kind === RowKind.Error ? explorer.node(rowOwner(rowId)) : undefined
          const label = recovery
            ? (kind === RowKind.Error && errorOwner?.error?.action === 'removePin' ? 'Remove missing pin' : recoveryLabel(recovery))
            : undefined
          const rowMultiSelected = !node?.lost && multiSelectedSet.has(rowId)
          const rowSelected = multiSelected.length > 0 ? rowMultiSelected : rowId === selected
          const provider = node && node.kind === 'server' && !node.lost ? explorer.serverProvider(node.id) : undefined
          const incompatible = inMultiSelect && !!lockedProvider && !!provider && provider !== lockedProvider
          const folderCount = connectionFolders?.getSnapshot().folders.length ?? 0
          const draggable = kind === RowKind.Node && (
            explorer.canInsert(rowId)
            || (node?.kind === 'server' && ((explorer.serverPlace(rowId)?.count ?? 0) > 1 || (explorer.groupConnectionsByFolder && folderCount > 0) || explorer.queryTarget(rowId) !== undefined))
            || !!node?.pinnedItem
            || (node?.syntheticKind === 'connectionFolder' && folderCount > 1)
          )
          return <ExplorerRow key={rowId} rowId={rowId} kind={kind} top={layout.top(index)} level={rows.levels[index]} posinset={rows.posinset[index]} setsize={rows.setsize[index]} lines={node?.kind === 'server' ? serverLines(rows, index) : undefined}
            node={node} rev={node?.rev ?? 0} text={kind === RowKind.Node ? '' : explorer.rowText(rowId)} selected={rowSelected} focused={rowId === selected}
            multiSelected={rowMultiSelected} inMultiSelect={inMultiSelect} incompatible={incompatible} lockedProvider={lockedProvider}
            draggable={draggable}
            active={!!node && node.kind === 'server' && node.connectionId === activeConnectionId} color={node?.kind === 'server' ? accents.get(node.connectionId) : undefined} environment={node?.kind === 'server' ? environments.get(node.connectionId) : undefined}
            actions={actions} menuTarget={rowTarget} renaming={renaming !== undefined && rowId === renaming}
            status={kind === RowKind.Node && node ? rowStatus(statuses.get(node.connectionId), node, agentTree, ssisExplorer) : undefined}
            recovery={label && recovery ? { label, run: () => act(recovery, rows) } : undefined} drop={dropAt?.end ? (index === rows.count - 1 ? 'after' : undefined) : dropAt?.rowId === rowId ? dropAt.edge : undefined}
            dropIndent={!dropAt?.end && dropAt?.rowId === rowId ? dropIndentOf(dropAt) : undefined} />
        })}
      </div>
      {/* When a Connection Folder ends the tree, below its last row a server goes last in it: this row of background below
          everything stays, even in a tree that fills its pane, for the drop that takes a server out of its folder. */}
      {folderEndsTree && <div className="explorer-drop-gutter" aria-hidden="true" style={{ height: rowHeight }} />}
    </div>
    {/* Keyed by the announcement, so the same sentence again is a new node, which screen readers speak again. */}
    <div className="visually-hidden" role="status">{announcement && <span key={announcement.id}>{announcement.text}</span>}</div>
    {pinned('bottom')}
  </div>
}
