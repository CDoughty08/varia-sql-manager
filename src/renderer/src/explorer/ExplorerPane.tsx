import { useCallback, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref, type RefObject } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import { nameEnds } from '../../../shared/server-name.ts'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { observeResize } from '../core/windows'
import { useCommandEnabled, useCommandsEnabled, useKeybindingLabel } from '../core/useCommand'
import type { CommandArgs, CommandId } from '../core/types'
import type { IconId } from '../../../shared/icons'
import { useMenuTarget } from '../menus/useMenuTarget'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import MiddleEllipsis from '../kit/MiddleEllipsis'
import { StaleBadge } from '../kit/LivePill'
import { explorerLiveWords, useExplorerLiveHealth } from './explorer-live'
import { rowOwner } from './tree-model'
import SearchPanel from '../search/SearchPanel'
import { explorerSearchId } from '../search/ObjectSearchService'
import ExplorerErrorBoundary, { FaultProbe, focusLost } from './ExplorerErrorBoundary'
import ExplorerTree from './ExplorerTree'
import PeekCard from './PeekCard'
import { isLiveConnection } from '../services/connection-availability'

/** `pressed`: a toggle button's state (aria-pressed). */
export interface Tool { readonly id: CommandId; readonly icon: IconId; readonly label: string; readonly hint?: string; readonly args?: CommandArgs; readonly pressed?: boolean }

function ToolbarButton({ tool, enabled, tabbable, buttonRef, onFocus, onBlur }: {
  tool: Tool; enabled: boolean; tabbable: boolean; buttonRef: Ref<HTMLButtonElement>; onFocus: () => void; onBlur: (event: FocusEvent<HTMLButtonElement>) => void
}) {
  const { commands } = useWorkbench()
  const key = useKeybindingLabel(tool.id)
  const state = tool.pressed === undefined ? '' : `: ${tool.pressed ? 'On' : 'Off'}`
  const title = `${tool.label}${state}${key ? ` (${key.text})` : ''}${tool.hint ? `. ${tool.hint}` : ''}`
  return <button ref={buttonRef} className="icon-button" aria-label={tool.label} title={title} disabled={!enabled} tabIndex={tabbable ? 0 : -1} onFocus={onFocus} onBlur={onBlur}
    {...(tool.pressed !== undefined ? { 'aria-pressed': tool.pressed } : {})}
    onClick={() => void commands.execute(tool.id, tool.args, 'toolbar')}>
    <Icon name={tool.icon} />
  </button>
}

/** Focuses the tree in the window `near` is in: Object Explorer may be in a popout window (docs/popout-windows.md). */
const focusTree = (near: Element | null | undefined) => (near?.ownerDocument ?? document).querySelector<HTMLElement>('[data-explorer-tree]')?.focus()

/** Keeps keyboard focus on the tree when a primary click lands on non-interactive pane chrome (header, search row or footer). */
const keepTreeFocus = (event: MouseEvent<HTMLDivElement>) => {
  // The search box takes a press on its own edges, and a popover opened from the chrome is not part of it.
  if (event.button !== 0 || (event.target as Element | null)?.closest('button, input, select, textarea, a, label, .search-field, [popover], [contenteditable="true"]')) return
  event.preventDefault()
  focusTree(event.currentTarget)
}

/**
 * SSMS's toolbar as an ARIA toolbar: one tab stop (the button used last, or the first enabled one), and the arrow keys,
 * Home and End move between the enabled buttons. A focused button that turns disabled (Stop once loading ends,
 * Disconnect while it runs) would drop focus to the page, so focus moves on to the next enabled button, or the tree.
 * The bar is right-aligned, so buttons are known by their slot from its end: one that comes or goes at the start (Reconnect
 * All) neither moves the others nor takes their focus.
 */
export function ExplorerToolbar({ tools, ariaLabel = 'Object Explorer toolbar', className = 'explorer-toolbar' }: {
  tools: readonly Tool[]; ariaLabel?: string; className?: string
}) {
  const enabled = useCommandsEnabled(tools)
  const last = tools.length - 1
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const [current, setCurrent] = useState(last)
  const stop = enabled[last - current] ? current : last - enabled.indexOf(true)
  const focused = useRef(-1)
  const rescue = () => {
    const slot = focused.current, button = buttons.current[slot]
    // A button that went (Reconnect All, once it has run) hands its focus on too.
    const near = button ?? buttons.current.find(other => !!other)
    if (slot < 0 || !near || (near.ownerDocument.activeElement !== button && !focusLost(near.ownerDocument))) return
    // Reconnect and Disconnect share a toolbar slot. Replacing its command also replaces the focused DOM button.
    if (button && !button.disabled) { if (button.ownerDocument.activeElement !== button) button.focus(); return }
    focused.current = -1
    const count = tools.length
    const next = Array.from({ length: count - 1 }, (_, step) => buttons.current[(slot - 1 - step + count) % count]).find(candidate => candidate && !candidate.disabled)
    if (next) next.focus()
    else focusTree(near)
  }
  useLayoutEffect(rescue)
  // Chromium can also blur the button after this render; that blur has no related target.
  const blurred = (slot: number, event: FocusEvent<HTMLButtonElement>) => {
    if (event.currentTarget.disabled && !event.relatedTarget) queueMicrotask(rescue)
    else if (focused.current === slot) focused.current = -1
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const order = tools.map((_, index) => last - index).filter(slot => enabled[last - slot])
    const at = order.indexOf(buttons.current.findIndex(button => !!button && button === button.ownerDocument.activeElement))
    if (at < 0 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const next = event.key === 'ArrowRight' ? order[(at + 1) % order.length] : event.key === 'ArrowLeft' ? order[(at - 1 + order.length) % order.length]
      : event.key === 'Home' ? order[0] : event.key === 'End' ? order[order.length - 1] : undefined
    if (next === undefined) return
    event.preventDefault()
    setCurrent(next)
    buttons.current[next]?.focus()
  }
  return <div className={className} role="toolbar" aria-label={ariaLabel} onKeyDown={onKeyDown}>
    {tools.map((tool, index) => {
      const slot = last - index
      return <ToolbarButton key={slot} tool={tool} enabled={enabled[index]} tabbable={slot === stop}
        buttonRef={button => { buttons.current[slot] = button }} onFocus={() => { focused.current = slot; setCurrent(slot) }} onBlur={event => blurred(slot, event)} />
    })}
  </div>
}

/**
 * Object Explorer's ⋯ button: keeps the header on one row while retaining Disconnect, Remove, Stop, Filter, Group by
 * Schema, Refresh, Collapse All, and the panel docking menu (Dock Left…, Move into New Window, Close).
 */
function ExplorerMenuButton() {
  const { explorer, menus, panes } = useWorkbench()
  const button = useRef<HTMLButtonElement | null>(null)
  const register = useMenuTarget<HTMLButtonElement>(() => {
    const selected = explorer.getSnapshot().selected
    const selectedServer = explorer.menuNode(selected)?.connectionId
    const node = selectedServer === undefined ? undefined : explorer.menuNode(explorer.rootIds.find(id => explorer.node(id)?.connectionId === selectedServer))
    return { kind: 'explorerTools', pane: 'explorer', popout: panes.location('explorer') === 'window', ...(node ? { node } : {}) }
  })
  const ref = useCallback((element: HTMLButtonElement | null) => { button.current = element; register(element) }, [register])
  const menuFor = useServiceSnapshot(menus.menuFor)
  return <button type="button" ref={ref} className="icon-button pane-menu" data-pane-workspace="sql" aria-label="Object Explorer Panel Menu"
    aria-haspopup="menu" aria-expanded={!!menuFor && menuFor === button.current} title="More Object Explorer actions and panel menu"
    onClick={event => { menus.openForElement(event.currentTarget, { keyboard: event.detail === 0 }) }}><Icon name="ellipsis" /></button>
}

/**
 * Object Explorer's search box: the object index search the Search Objects tab runs (Match Case, Whole Word, Regex, names
 * and definitions), on the server of the tree's selection, or the first connected one. Its hits show in a band above the
 * tree while there is text, and reveal their object in it. Escape clears the text, or, when there is none, returns to the
 * tree; so does ↓ or Enter in an empty box.
 */
function ExplorerSearch({ connectionId, inlineTools, tookFocus }: { readonly connectionId: string | undefined; readonly inlineTools: ReactNode; readonly tookFocus: RefObject<boolean> }) {
  const { objectSearch } = useWorkbench()
  const paneFocus = useServiceSelector(objectSearch, snapshot => snapshot.paneFocus)
  const input = useRef<HTMLInputElement>(null)
  // The box goes with the last connected server: read as it goes, while its elements are still there.
  useLayoutEffect(() => () => {
    if (input.current?.closest('.object-search')?.contains(input.current.ownerDocument.activeElement)) tookFocus.current = true
  }, [tookFocus])
  useLayoutEffect(() => objectSearch.followExplorer(connectionId), [objectSearch, connectionId])
  // Search in Object Explorer asks for focus, perhaps before this pane was shown.
  useLayoutEffect(() => { if (objectSearch.takePaneFocus()) { input.current?.focus(); input.current?.select() } }, [objectSearch, paneFocus])
  return <SearchPanel searchId={explorerSearchId} layout="pane" inputRef={input} onLeave={() => focusTree(input.current)} onChromeMouseDown={keepTreeFocus} inlineTools={inlineTools} />
}

/**
 * The footer: how fresh the listing that shows the selected row is ("Tables · Updated 4 s ago", or "Stale since …" after
 * a refresh failed and kept the old rows), and how many servers are connected. `children` lies over it: the selection bar.
 */
function ExplorerFooter({ servers, live, children }: { readonly servers: number; readonly live: number; readonly children?: ReactNode }) {
  const { explorer, live: liveData } = useWorkbench()
  const selected = useServiceSelector(explorer, snapshot => snapshot.selected)
  useServiceSelector(explorer, snapshot => {
    const fresh = explorer.listingFreshness(snapshot.selected)
    let root = snapshot.selected === undefined ? undefined : explorer.node(rowOwner(snapshot.selected))
    while (root && root.kind !== 'server' && root.parent !== 0) root = explorer.node(root.parent)
    if (root && root.kind !== 'server') root = undefined
    root ??= explorer.rootIds.length ? explorer.node(explorer.rootIds[0]) : undefined
    return `${fresh?.label ?? ''}|${fresh?.serverName?.name ?? ''}|${fresh?.serverName?.domain ?? ''}|${fresh?.updatedAt ?? ''}|${fresh?.staleSince ?? ''}|${root?.connectionId ?? ''}|${root?.label ?? ''}`
  })
  const fresh = explorer.listingFreshness(selected)
  const own = fresh?.serverName && displayText(fresh.serverName.name)
  const scope = !fresh ? undefined
    : own !== undefined && (fresh.serverName?.domain || nameEnds(own).end)
      ? <MiddleEllipsis {...nameEnds(own)} spoken />
      : displayText(fresh.label)
  // The selected row's server, else the first: Object Explorer's live views there are slowed or waiting (docs/object-explorer.md).
  let root = selected === undefined ? undefined : explorer.node(rowOwner(selected))
  while (root && root.kind !== 'server' && root.parent !== 0) root = explorer.node(root.parent)
  if (root && root.kind !== 'server') root = undefined
  root ??= explorer.rootIds.length ? explorer.node(explorer.rootIds[0]) : undefined
  const health = useExplorerLiveHealth(liveData, root?.connectionId)
  const footer = useRef<HTMLDivElement>(null)
  const [footerWidth, setFooterWidth] = useState(400)
  useLayoutEffect(() => {
    const element = footer.current
    if (!element) return
    const measure = () => {
      const width = element.clientWidth
      if (width > 0) setFooterWidth(prev => prev === width ? prev : width)
    }
    measure()
    const watch = observeResize(element, measure)
    return () => watch.dispose()
  }, [])
  const words = health ? explorerLiveWords(health, root?.label, footerWidth < 300) : undefined
  return <div className="explorer-footer" ref={footer} onMouseDown={keepTreeFocus}>
    {fresh && <span className="explorer-freshness" title={displayText(fresh.label)}>
      <bdi className="explorer-freshness-scope">{scope}</bdi>
      <span className="explorer-freshness-separator" aria-hidden="true">·</span>
      <StaleBadge updatedAt={fresh.updatedAt} {...(fresh.staleSince !== undefined ? { stale: { since: fresh.staleSince } } : {})} />
    </span>}
    {words
      ? <span className="explorer-live live-pill" data-state={health?.state === 'waiting' ? 'waiting' : 'slowed'} title={words.title} role="status">
        {health?.state === 'waiting' ? <span className="stale-badge" data-stale=""><Icon name="warning" /><span>{words.label}</span></span> : <><span className="live-dot" aria-hidden="true" /><span>{words.label}</span></>}
      </span>
      : <span className="explorer-servers" title={live ? `${live} connected ${live === 1 ? 'server' : 'servers'}` : undefined}>{live ? <><span className="oe-dot" data-state="online" aria-hidden="true" />{live}<span className="explorer-servers-state"> connected<span className="explorer-servers-noun"> {live === 1 ? 'server' : 'servers'}</span></span></> : servers ? 'No connected servers' : 'No connections'}</span>}
    {children}
  </div>
}

/**
 * Object Explorer: 1-row header (Connect, Refresh, Collapse All, and ⋯ for Disconnect, Remove, Stop and panel actions),
 * inline search row with Filter Settings and Group by Schema (falling back cleanly when disconnected/empty), over the
 * tree of connected servers or a prompt to connect. Filter shows a filled funnel while the selected folder has a filter.
 */
export default function ExplorerPane({ error, activeConnectionId, activeQueryId, onNewMultiServerQuery }: {
  readonly error?: string; readonly activeConnectionId?: string; readonly activeQueryId?: string; readonly onNewMultiServerQuery?: () => void
}) {
  const { explorer, connections, commands } = useWorkbench()
  const selectedServer = useServiceSelector(explorer, snapshot => explorer.menuNode(snapshot.selected)?.connectionId)
  const multiCount = useServiceSelector(explorer, snapshot => snapshot.multiSelected.length)
  const multiProvider = useServiceSelector(explorer, snapshot => snapshot.multiSelectProvider)
  const filtered = useServiceSelector(explorer.context, snapshot => snapshot.explorerSelectionFiltered)
  const grouped = useServiceSelector(explorer.context, snapshot => snapshot.explorerGroupBySchema)
  const serverCounts = useServiceSelector(connections, list => {
    let total = 0, liveCount = 0
    for (const connection of list) {
      if (connection.inExplorer === false) continue
      total++
      if (isLiveConnection(connection)) liveCount++
    }
    return `${total}:${liveCount}`
  })
  const [serverCount, live] = serverCounts.split(':').map(Number)
  const connect = useCommandEnabled('connection.connect')
  const canReconnectAll = useCommandEnabled('connection.reconnectAll')
  const canNewMultiQuery = useCommandEnabled('explorer.newMultiServerQuery')
  const inMultiBar = multiCount >= 2
  const multiSelectionLabel = multiProvider === 'bigquery'
    ? `${multiCount} BigQuery Projects selected`
    : `${multiCount} SQL Servers selected`
  // The empty area below the servers: Connect… and Refresh. Rows register their own menus.
  const background = useMenuTarget<HTMLDivElement>(() => ({ kind: 'explorer' }))
  const headerTools = useMemo<Tool[]>(() => [
    // First: the buttons sit at the header's right end, so the others stay where they are when it comes and goes.
    ...canReconnectAll ? [{ id: 'connection.reconnectAll' as const, icon: 'debug-restart' as const, label: 'Reconnect All', hint: 'Reconnect the servers whose connection was lost. Servers you disconnected yourself stay disconnected.' }] : [],
    { id: 'connection.connect', icon: 'plug', label: 'Connect Object Explorer' },
    { id: 'explorer.refresh', icon: 'refresh', label: 'Refresh' },
    { id: 'explorer.collapseAll', icon: 'collapse-all', label: 'Collapse All' }
  ], [canReconnectAll])
  const inlineToolbar = useMemo(() => {
    const filterTools: Tool[] = [
      { id: 'explorer.filter', icon: filtered ? 'filter-filled' : 'filter', label: 'Filter Settings', hint: 'Filter the selected folder\'s contents. Select a folder such as Tables, Views, Databases, or Logins.' },
      { id: 'explorer.groupBySchema', icon: 'symbol-namespace', label: 'Group by Schema', pressed: grouped }
    ]
    return <ExplorerToolbar tools={filterTools} ariaLabel="Object Explorer filter and view toolbar" className="explorer-toolbar explorer-inline-toolbar" />
  }, [filtered, grouped])
  // When the last server goes, focus the tree held moves to the empty state's Connect button rather than the page; when
  // the first one comes, focus the Connect button or its dialog held moves to the tree, as SSMS focuses Object Explorer.
  const empty = !serverCount, connectButton = useRef<HTMLButtonElement>(null), wasEmpty = useRef(empty)
  const header = useRef<HTMLDivElement>(null)
  const paneDocument = () => header.current?.ownerDocument ?? document
  useLayoutEffect(() => {
    if (empty !== wasEmpty.current && focusLost(paneDocument())) {
      if (empty) connectButton.current?.focus()
      else focusTree(header.current)
    }
    wasEmpty.current = empty
  }, [empty])
  // The box shows while Search in Object Explorer can run (`hasConnection`): a lost server cannot be searched. Focus it, or
  // the multi-server bar, held when it went moves to the tree. Focus lost elsewhere is not the pane's to take: the server that
  // goes can end a run in a document too, whose Stop had it.
  const searchable = live > 0, tookFocus = useRef(false)
  const multiBar = useCallback((bar: HTMLDivElement) => () => { if (bar.contains(bar.ownerDocument.activeElement)) tookFocus.current = true }, [])
  useLayoutEffect(() => {
    const took = tookFocus.current
    tookFocus.current = false
    if (took && !empty && focusLost(paneDocument())) focusTree(header.current)
  }, [searchable, inMultiBar, empty])
  return <>
    <div className="explorer-header pane-header" ref={header} onMouseDown={keepTreeFocus}><span className="pane-title">Object Explorer</span><ExplorerToolbar tools={headerTools} /><ExplorerMenuButton /></div>
    {searchable ? <ExplorerSearch connectionId={selectedServer} inlineTools={inlineToolbar} tookFocus={tookFocus} /> : <div className="explorer-tools-bar" onMouseDown={keepTreeFocus}>{inlineToolbar}</div>}
    <div className="explorer-body" ref={background}>
      {serverCount ? <ExplorerErrorBoundary onReload={() => explorer.reset()} onReloaded={() => focusTree(header.current)}>
        <FaultProbe /><ExplorerTree activeConnectionId={activeConnectionId} activeQueryId={activeQueryId} /><PeekCard /></ExplorerErrorBoundary>
        : <EmptyState className="explorer-empty" icon="server" detail="Connect to SQL Server or BigQuery to browse databases and objects." actions={[{ label: 'Connect to server', run: () => void commands.execute('connection.connect', undefined, 'toolbar'), disabled: !connect, buttonRef: connectButton, primary: true }]} />}
      {error && <p className="explorer-error" role="alert">{error}</p>}
    </div>
    <ExplorerFooter servers={serverCount} live={live}>
      {inMultiBar && <div ref={multiBar} className="oe-multi-bar" role="region" aria-label="Multi-server selection"
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
            event.preventDefault()
            explorer.clearMultiSelect()
            focusTree(header.current)
          }
        }}>
        <span className="oe-multi-bar-label" title={multiSelectionLabel}>{multiSelectionLabel}</span>
        <button type="button" className="primary oe-multi-bar-action"
          disabled={!onNewMultiServerQuery && !canNewMultiQuery}
          onClick={() => { if (onNewMultiServerQuery) onNewMultiServerQuery(); else void commands.execute('explorer.newMultiServerQuery', undefined, 'toolbar') }}>
          New Query
        </button>
        <button type="button" className="icon-button oe-multi-bar-clear" aria-label="Clear Selection" title="Clear Selection (Escape)"
          onClick={() => { explorer.clearMultiSelect(); focusTree(header.current) }}>
          <Icon name="close" />
        </button>
      </div>}
    </ExplorerFooter>
  </>
}
