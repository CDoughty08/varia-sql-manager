import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type FocusEvent, type KeyboardEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { OutputIndicator } from './results/QuerySplit'
import { documentKind, documentProvider, type QueryTab } from './documents'
import { useBackendStatus, useConnectionAccent, useServiceSelector, useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import type { CommandArgs, CommandId } from './core/types'
import { useCommandEnabled, useCommandsToggled, useKeybindingLabel } from './core/useCommand'
import { browserTimers } from './core/timers'
import { modalOpen } from './core/modal'
import { isElement } from './core/focus'
import { pressesBlank } from './core/keep-focus'
import { watchCovered, watchModals, windows } from './core/windows'
import { environmentPreset, environmentTag } from '../../shared/environments'
import { connectionPresets } from '../../shared/theme/connection-colors'
import EnvironmentTag from './EnvironmentTag'
import Icon from './Icon'
import MultiTargetPopover, { multiTargetTriggerSummary, resolveMultiTargets } from './MultiTargetPopover'
import ClientStatisticsToggle from './statistics/ClientStatisticsToggle'
import BigQueryCostChip from './BigQueryCostChip'
import BigQuerySessionChip, { DatasetOverridePill, useDatasetOverride } from './BigQuerySessionChip'
import ParameterPopover from './bigquery/ParameterPopover'
import ConnectedOpenTransactionChip from './OpenTransactionPopover'
import StateChipPopover from './kit/StateChipPopover'
import type { ReadOnlyBlockedState } from './services/queries'
import { useUnsentRunWaiting } from './query-prompts'
import { cancelingLabel, cancelingTitle } from './results/status'
import { useCanceling } from './results/use-canceling'
import { useRunLook } from './results/use-running-look'
import { formatElapsed, lostHint, planButtonState, queryContextModel, toolbarMove, toolbarReturn, toolbarStop, withKey, type QueryContextModel } from './query-context'
import { documentUri } from './services/documents'
import { findDisconnectedEnabledTargets, formatDisconnectedTargetWarning } from './services/multi-execute'

const redPresetColor = connectionPresets.find(preset => preset.name === 'red')!.stored
const purplePresetColor = connectionPresets.find(preset => preset.name === 'purple')!.stored

const emptyPreviewSnapshot = new Map<string, never>()
const noopSubscribe = () => () => {}

/** Selection & statement-at-caret preview metadata: the execution service remains the source of the SQL that actually runs. */
export function useExecutionScope(tabId?: string): { readonly selected: boolean; readonly statementPreview: boolean; readonly title: string; readonly label: string; readonly detail: string; readonly pill: string; readonly tooltip?: string } {
  const { documents, editorSelections, statementPreview } = useWorkbench()
  const targetId = useServiceSelector(documents, snapshot => tabId ?? snapshot.activeId)
  const isCross = useServiceSelector(documents, snapshot => snapshot.documents.find(value => value.id === targetId)?.multiMode === 'cross')
  const uri = targetId ? documentUri(targetId) : ''
  const rangeKey = useServiceSelector(editorSelections, selections => {
    const lines = isCross ? undefined : selections.get(uri)
    return lines ? `${lines.startLine}:${lines.endLine}` : ''
  })
  const preview = useSyncExternalStore(
    statementPreview ? statementPreview.subscribe : noopSubscribe,
    () => (statementPreview ? statementPreview.getSnapshot() : emptyPreviewSnapshot).get(targetId ?? '')
  )
  if (isCross) {
    return {
      selected: false,
      statementPreview: false,
      title: 'Execute',
      label: 'Execute',
      detail: 'Both dialects',
      pill: 'Both dialects',
      tooltip: 'Cross-Engine always executes both full Transact-SQL and GoogleSQL panes.'
    }
  }
  if (preview) {
    return {
      selected: false,
      statementPreview: true,
      title: 'Execute Current Statement',
      label: 'Execute',
      detail: preview.summary,
      pill: preview.pill,
      tooltip: preview.tooltip
    }
  }
  if (!rangeKey) return { selected: false, statementPreview: false, title: 'Execute', label: 'Execute', detail: 'Entire query', pill: 'All' }
  const sep = rangeKey.indexOf(':')
  const startLine = Number(rangeKey.slice(0, sep)), endLine = Number(rangeKey.slice(sep + 1))
  const range = startLine === endLine ? `Line ${startLine}` : `Lines ${startLine}–${endLine}`
  return { selected: true, statementPreview: false, title: 'Execute Selection', label: 'Run Selection', detail: range, pill: range }
}

/** A previewed statement's label: its lines, and around them the words a short room leaves out. */
function StatementScope({ pill, lines }: { readonly pill: string; readonly lines: string }) {
  const setup = lines.indexOf(' ('), end = setup < 0 ? lines.length : setup
  return <><span className="query-scope-more">{pill.slice(0, pill.length - lines.length)}</span>{lines.slice(0, end)}{setup >= 0 && <span className="query-scope-more">{lines.slice(end)}</span>}</>
}

/** A query document's server and database lists, scoped to `tabId` (or the active document when omitted). */
export function useQueryContext(tabId?: string): { readonly tab: QueryTab | undefined; readonly model: QueryContextModel; readonly running: boolean; readonly startedAt: number | undefined; readonly busy: boolean } {
  const workbench = useWorkbench()
  const tab = useServiceSelector(workbench.documents, snapshot => snapshot.documents.find(value => value.id === (tabId ?? snapshot.activeId)))
  const busy = useServiceSelector(workbench.documents, snapshot => snapshot.busy)
  const startedAt = useServiceSelector(workbench.queries, snapshot => tab ? snapshot[tab.id]?.running?.startedAt : undefined)
  const connections = useServiceSnapshot(workbench.connections)
  const rememberedTargets = useServiceSnapshot(workbench.targets)
  const databases = useServiceSelector(workbench.databaseList, snapshot => tab?.connectionId ? snapshot.get(tab.connectionId) : undefined)
  const running = startedAt !== undefined
  const baseModel = queryContextModel({
    connectionId: tab?.connectionId, targetId: tab?.targetId, target: rememberedTargets.find(target => target.id === tab?.targetId), lastServer: tab?.lastServer,
    database: tab?.database ?? 'master', connections, databases: databases ?? [],
    query: !!tab && documentKind(tab) === 'sql', running, busy
  })
  if (!tab?.multiMode) return { tab, model: baseModel, running, startedAt, busy }
  const summary = multiTargetTriggerSummary(tab, connections, rememberedTargets)
  const resolved = resolveMultiTargets(tab, connections, rememberedTargets).filter(item => item.target.enabled)
  const prod = resolved.find(item => environmentPreset(item.environment) === 'Production')
  const color = prod ? (prod.color ?? redPresetColor) : tab.multiMode === 'cross' ? purplePresetColor : resolved.find(item => item.color)?.color
  const environment = summary.prodCount > 0 ? 'Production' : undefined
  const model: QueryContextModel = {
    ...baseModel,
    live: summary.ready,
    color,
    environment,
    serverName: summary.label
  }
  return { tab, model, running, startedAt, busy }
}

/** A button in a split group can run before focus activates that group. Keep even a closed target explicit. */
export function useQueryCommands(tabId?: string) {
  const context = useQueryContext(tabId)
  const { tab, model, running } = context
  const isMulti = !!tab?.multiMode
  const commandArgs: CommandArgs | undefined = tabId === undefined ? undefined : tab ? {
    tabId,
    state: {
      activeDocumentIsQuery: documentKind(tab) === 'sql',
      activeDocumentProvider: documentProvider(tab),
      activeDocumentConnected: model.live,
      activeDocumentIsMultiServer: isMulti,
      activeDocumentCrossFile: tab.multiMode === 'cross' && tab.crossView === 'file',
      queryRunning: running,
      includeActualPlan: documentKind(tab) === 'sql' && !isMulti && !!tab.includeActualPlan,
      includeLivePlan: documentKind(tab) === 'sql' && !isMulti && !!tab.includeLivePlan,
      includeClientStatistics: documentKind(tab) === 'sql' && !isMulti && !!tab.includeClientStatistics
    }
  } : { tabId, state: { activeDocumentIsQuery: false, queryRunning: false } }
  const canExecute = useCommandEnabled('query.execute', commandArgs) && (!isMulti || model.live)
  return { ...context, commandArgs, canExecute }
}

/**
 * The server and database lists inside the query bar's connection pill. A choice goes through the document's targets,
 * which end its session first. The server list describes the server's environment ("Production environment"), which the
 * bar's tag shows but no control names. Each database is its option's value: an option without one takes its text with
 * spaces collapsed, another database's name.
 */
export function QueryPickers({ tabId, onActivate }: { tabId?: string; onActivate?: () => void }) {
  const { targets } = useWorkbench()
  const { tab, model } = useQueryContext(tabId)
  const environment = environmentTag(model.environment)
  const serverId = !tabId ? 'query-server' : `query-server-${tabId}`
  const databaseId = !tabId ? 'query-database' : `query-database-${tabId}`
  // While the tab's BigQuery session sets its own default project or dataset, the box shows that instead (docs/bigquery.md,
  // Session defaults): choosing a dataset would not apply until Reset.
  const override = useDatasetOverride(tab?.id)
  return <>
    <select id={serverId} className="ui-field" aria-label="Query Server" aria-description={environment?.description} title={model.serverName ? `Server: ${model.serverName}` : 'This query is not connected'} disabled={!tab || model.serverDisabled}
      value={model.serverValue} onChange={event => { if (tab) { onActivate?.(); void targets.changeConnection(tab.id, event.target.value || undefined, true) } }}>
      {model.servers.map(server => {
        const text = server.id === model.serverValue ? server.shortLabel : server.label
        return <option key={server.id} value={server.id} disabled={server.disabled} title={server.title ?? (text !== server.label ? server.label : undefined)}>{text}</option>
      })}
    </select>
    <span className="query-connection-divider" aria-hidden="true" /><Icon name="database" className="query-connection-icon" />
    {/* A BigQuery query's box lists the project's datasets (its default dataset), with none as a choice. */}
    {override ? <DatasetOverridePill tabId={tab?.id} /> : <select id={databaseId} data-query-dataset={model.datasets || undefined} className="ui-field" aria-label={model.datasets ? 'Query Dataset' : 'Query Database'} title={model.datasets ? `Default dataset: ${model.database || 'none'}` : `Database: ${model.database}`} disabled={model.databaseDisabled} value={model.database}
      onChange={event => { if (tab) { onActivate?.(); targets.changeDatabase(tab.id, event.target.value) } }}>
      {model.databases.map(name => <option key={name} value={name}>{name || (model.datasets ? '<no default dataset>' : name)}</option>)}
    </select>}
  </>
}

// Chromium handles Escape through close requests, independently of the menu's visual layer.
declare const CloseWatcher: (new () => EventTarget & { destroy(): void }) | undefined

// A press on a button keeps focus where it was (the query, usually), as SSMS's toolbars do: F5 and typing carry on, and
// no focus is lost when Execute turns disabled under the pointer.
const keepFocus = (event: PointerEvent<HTMLButtonElement>) => { if (event.button === 0) event.preventDefault() }
type Control = HTMLButtonElement | HTMLSelectElement
const isControl = (target: EventTarget | null): target is Control => isElement(target) && (target.tagName === 'BUTTON' || target.tagName === 'SELECT')

export function ParseButton({ args, onBeforeExecute }: { args?: CommandArgs; onBeforeExecute?: () => void }) {
  const { commands } = useWorkbench()
  const id = 'query.parse', enabled = useCommandEnabled(id, args), key = useKeybindingLabel(id)
  return <button type="button" className="ui-button query-bar-action parse-button" aria-label="Parse"
    aria-keyshortcuts={key?.aria} disabled={!enabled} title={withKey('Parse T-SQL syntax without executing', key)}
    onPointerDown={keepFocus} onClick={() => { onBeforeExecute?.(); void commands.execute(id, args, 'toolbar') }}>
    <Icon name="parse" /><span className="query-bar-label">Parse</span>
  </button>
}

/**
 * Unified `Plan ▾` menu trigger for the modern per-tab QueryBar: consolidates Actual Plan, Live Plan and Estimated Plan
 * behind one calm popover while executing the exact catalog commands so shortcuts, the Query menu and the palette stay
 * synced. Portaled to the document body so `.query-bar`'s overflow clipping never truncates it.
 */
function PlanMenuButton({ args, onBeforeExecute }: { args?: CommandArgs; onBeforeExecute?: () => void }) {
  const { commands, menus } = useWorkbench()
  const canActual = useCommandEnabled('query.includeActualPlan', args)
  const canLive = useCommandEnabled('query.includeLivePlan', args)
  const canEstimate = useCommandEnabled('query.estimatePlan', args)
  const [actual, live] = useCommandsToggled([{ id: 'query.includeActualPlan', args }, { id: 'query.includeLivePlan', args }])
  const keys = {
    actual: useKeybindingLabel('query.includeActualPlan'),
    estimate: useKeybindingLabel('query.estimatePlan')
  }
  const disabled = !canActual && !canLive && !canEstimate
  const state = planButtonState(actual, live)
  const menuId = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const focusTarget = useRef<'first' | 'last' | undefined>(undefined)
  const openedByKeyboard = useRef(false)
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<{ top: number; left: number } | undefined>()

  const close = (returnFocus = false) => {
    setOpen(false)
    setCoords(undefined)
    focusTarget.current = undefined
    if (returnFocus) trigger.current?.focus({ preventScroll: true })
    openedByKeyboard.current = false
  }
  const openMenu = (keyboard: 'first' | 'last' | false) => {
    if (disabled || modalOpen() || menus?.ownsKeyboard?.()) return
    openedByKeyboard.current = keyboard !== false
    focusTarget.current = keyboard || undefined
    setOpen(true)
  }

  useEffect(() => {
    if (disabled && open) { setOpen(false); setCoords(undefined) }
  }, [disabled, open])

  const placed = !!coords
  useLayoutEffect(() => {
    if (!open || !placed) return
    const target = focusTarget.current, popover = menu.current
    if (!target || !popover) return
    focusTarget.current = undefined
    const items = [...popover.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    const chosen = target === 'last' ? items.at(-1) : items[0]
    chosen?.focus({ preventScroll: true })
  }, [open, placed])

  useLayoutEffect(() => {
    if (!open) return
    const button = trigger.current, popover = menu.current
    if (!button || !popover) return
    const place = () => {
      const own = button.ownerDocument, view = own.defaultView ?? window, box = button.getBoundingClientRect()
      const inset = 8, gap = 4
      const width = popover.offsetWidth || 244, height = popover.offsetHeight || 168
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
    const ViewCloseWatcher = (view as unknown as { CloseWatcher?: typeof CloseWatcher }).CloseWatcher
    const watcher = typeof ViewCloseWatcher === 'function' ? new ViewCloseWatcher() : undefined
    watcher?.addEventListener('close', onCloseRequest)
    view.addEventListener('resize', place)
    own.addEventListener('scroll', place, true)
    view.addEventListener('blur', onBlur)
    const modals = watchModals(own, () => close(false))
    const mainModals = own !== document ? watchModals(document, () => close(false)) : undefined
    const adoption = windows.onDidAdopt(() => close(false))
    const covered = watchCovered(button, () => close(false))
    const stopMenus = menus?.controller?.subscribe?.(() => { if (menus.ownsKeyboard()) close(false) })
    return () => {
      own.removeEventListener('pointerdown', onOutside, true)
      watcher?.destroy()
      view.removeEventListener('resize', place)
      own.removeEventListener('scroll', place, true)
      view.removeEventListener('blur', onBlur)
      modals.dispose()
      mainModals?.dispose()
      adoption.dispose()
      covered.dispose()
      stopMenus?.()
    }
  }, [menus, open])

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
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    if (!items.length) return
    const at = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (at + 1) % items.length : (at <= 0 ? items.length - 1 : at - 1)
    event.preventDefault()
    event.stopPropagation()
    items[next]?.focus({ preventScroll: true })
  }

  const runItem = (id: CommandId) => {
    close()
    onBeforeExecute?.()
    void commands.execute(id, args, 'toolbar')
  }

  const host = open ? trigger.current?.ownerDocument.body : undefined
  return <>
    <button ref={trigger} type="button" className="ui-button query-bar-action plan-menu-trigger"
      aria-label={state.label} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      data-active={state.active ? '' : undefined} disabled={disabled}
      title={state.active ? `Execution plan options (${state.label})` : 'Execution Plan Options'}
      onPointerDown={keepFocus}
      onKeyDown={triggerKeyDown}
      onClick={event => {
        if (open) close(event.detail === 0)
        else openMenu(event.detail === 0 ? 'first' : false)
      }}>
      <Icon name={state.icon} /><span className="query-bar-label plan-menu-label" data-off={planButtonState(false, false).label} data-actual={planButtonState(true, false).label} data-both={planButtonState(true, true).label}><span>{state.label}</span></span><Icon name="chevron-down" className="plan-menu-chevron" />
    </button>
    {open && host && createPortal(
      <div ref={menu} id={menuId} className="plan-menu-popover" role="menu" aria-label="Execution Plan Options"
        style={coords ? { top: `${coords.top}px`, left: `${coords.left}px` } : { visibility: 'hidden' }}
        onKeyDown={menuKeyDown}>
        <div className="plan-menu-header" aria-hidden="true">Execution Plan Options</div>
        <button type="button" role="menuitemcheckbox" className="plan-menu-item"
          aria-label="Include Actual Plan" aria-checked={actual} aria-keyshortcuts={keys.actual?.aria} disabled={!canActual}
          title={withKey('Include Actual Execution Plan', keys.actual)}
          onPointerDown={keepFocus} onClick={() => runItem('query.includeActualPlan')}>
          <Icon name="execution-plan-actual" />
          <span className="plan-menu-body">
            <span className="plan-menu-title">Include Actual Plan</span>
            <span className="plan-menu-sub">{keys.actual ? `${keys.actual.text} · ` : ''}Captures runtime stats</span>
          </span>
          {actual && <Icon name="check" className="plan-menu-check" />}
        </button>
        <button type="button" role="menuitemcheckbox" className="plan-menu-item"
          aria-label="Include Live Plan" aria-checked={live} disabled={!canLive}
          title="Include Live Execution Plan"
          onPointerDown={keepFocus} onClick={() => runItem('query.includeLivePlan')}>
          <Icon name="execution-plan-live" />
          <span className="plan-menu-body">
            <span className="plan-menu-title">Include Live Plan</span>
            <span className="plan-menu-sub">Streams operator progress live</span>
          </span>
          {live && <Icon name="check" className="plan-menu-check" />}
        </button>
        <div className="plan-menu-sep" role="separator" />
        <button type="button" role="menuitem" className="plan-menu-item"
          aria-label="Display Estimated Plan" aria-keyshortcuts={keys.estimate?.aria} disabled={!canEstimate}
          title={withKey('Display Estimated Execution Plan', keys.estimate)}
          onPointerDown={keepFocus} onClick={() => runItem('query.estimatePlan')}>
          <Icon name="execution-plan-estimated" />
          <span className="plan-menu-body">
            <span className="plan-menu-title">Display Estimated Plan</span>
            <span className="plan-menu-sub">{keys.estimate ? `${keys.estimate.text} · ` : ''}Compile without executing</span>
          </span>
        </button>
      </div>,
      host
    )}
  </>
}

/** Live elapsed duration for the morphing Cancel button: ticks at 100 ms under 60 s (tenths) and 1 s thereafter. */
export function QueryElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let handle: unknown
    const schedule = (current: number) => {
      const elapsed = current - startedAt
      const delay = elapsed < 60_000 ? Math.max(1, Math.min(100, 60_000 - Math.max(0, elapsed))) : 1000
      handle = browserTimers.setTimeout(() => {
        const next = Date.now()
        setNow(next)
        schedule(next)
      }, delay)
    }
    const current = Date.now()
    setNow(current)
    schedule(current)
    return () => browserTimers.clearTimeout(handle)
  }, [startedAt])
  return <span className="query-elapsed" aria-hidden="true">{formatElapsed(now - startedAt)}</span>
}

/**
 * The widest faces of Execute and Cancel, drawn unseen behind the shown one, so that selecting text, running and the
 * growing time never move the rest of the bar. The bar's width rules apply to these copies too, whatever the key, font or
 * density: a narrow bar drops the long words (`data-long`) first, and the short ones fit the room of the time. Their text is CSS content (`data-text`), so the button's own text stays what it shows.
 */
function RunButtonRoom({ executeKey }: { executeKey?: string }) {
  return <>
    <span className="query-run-room" aria-hidden="true"><Icon name="play" /><span className="query-bar-label" data-long="" data-text="Run Selection" />{executeKey && <kbd data-text={executeKey} />}</span>
    <span className="query-run-room" data-room="cancel" aria-hidden="true"><Icon name="debug-stop" /><span className="query-bar-label" data-long="" data-text="Cancel" /><span className="query-elapsed" data-text={formatElapsed(3_599_000)} /></span>
  </>
}

const EMPTY_PARAM_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => new Map<string, { readonly count: number }>()
}

const EMPTY_HYGIENE_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => new Map<string, { readonly hints: readonly unknown[] }>()
}

const seenReadOnlyBlockedByDocs = new WeakMap<object, Map<string, number>>()

function readOnlyBlockedSeenMap(documents: { subscribe?(listener: () => void): () => void; getSnapshot?(): { readonly documents?: readonly { readonly id: string }[] } }): Map<string, number> {
  let map = seenReadOnlyBlockedByDocs.get(documents)
  if (!map) {
    map = new Map()
    seenReadOnlyBlockedByDocs.set(documents, map)
    documents.subscribe?.(() => {
      if (map!.size === 0 || typeof documents.getSnapshot !== 'function') return
      const docs = documents.getSnapshot()?.documents
      if (!Array.isArray(docs)) return
      const openIds = new Set(docs.map(doc => doc.id))
      for (const id of [...map!.keys()]) {
        if (!openIds.has(id)) map!.delete(id)
      }
    })
  }
  return map
}

/**
 * A query document's own bar holds Execute (morphing to Cancel with live elapsed time while running), the anchored
 * Execution Scope pill, the unified Plan ▾ menu, Client Statistics and the connection pickers, mounted inside the SQL
 * document below its editor group's tab strip. One tab stop enters the toolbar, then the arrow keys, Home and End move
 * between enabled controls. Pickers keep Up and Down and open with Alt+Down. When a control becomes disabled, focus
 * moves to its nearest enabled neighbor. F5 runs the query from the bar or editor.
 */
export default function QueryBar({ tabId, onActivate }: { tabId?: string; onActivate?: () => void }) {
  const { commands, documents, queries, connections, targets, bigQueryParameters, bigQueryCostHygiene, settings } = useWorkbench()
  const { tab, model, running, startedAt, busy, commandArgs, canExecute } = useQueryCommands(tabId)
  const backendStatus = useBackendStatus()
  const queryKey = tab?.id ?? ''
  const bqParamCount = useServiceSelector(bigQueryParameters ?? EMPTY_PARAM_STORE, snapshot => snapshot.get(queryKey)?.count ?? 0)
  const bqHygieneEnabled = useServiceSelector(settings, snapshot => snapshot.values['textEditor.googleSql.costHygieneHints'] !== false)
  const bqHygieneCount = useServiceSelector(bigQueryCostHygiene ?? EMPTY_HYGIENE_STORE, snapshot => (bqHygieneEnabled ? (snapshot.get(queryKey)?.hints.length ?? -1) : -1))
  const tranState = useServiceSelector(queries, snapshot => snapshot[queryKey]?.transaction?.tranState)
  const tranCount = useServiceSelector(queries, snapshot => snapshot[queryKey]?.transaction?.tranCount)
  const readOnlyBlocked = useServiceSelector(queries, snapshot => (tabId ?? tab?.id) ? snapshot[(tabId ?? tab?.id)!]?.readOnlyBlocked : undefined)
  const [lockPopoverOpen, setLockPopoverOpen] = useState(false)
  const prevQueryKeyRef = useRef(queryKey)
  useEffect(() => {
    const seen = readOnlyBlockedSeenMap(documents)
    if (prevQueryKeyRef.current !== queryKey) {
      prevQueryKeyRef.current = queryKey
      setLockPopoverOpen(false)
    }
    if (!queryKey) return
    if (busy || running) {
      if (lockPopoverOpen) setLockPopoverOpen(false)
      return
    }
    if (readOnlyBlocked && readOnlyBlocked.at !== seen.get(queryKey)) {
      seen.set(queryKey, readOnlyBlocked.at)
      setLockPopoverOpen(true)
    } else if (!readOnlyBlocked) {
      seen.delete(queryKey)
      if (lockPopoverOpen) setLockPopoverOpen(false)
    }
  }, [documents, queryKey, readOnlyBlocked, busy, running, lockPopoverOpen])
  const scope = useExecutionScope(tabId)
  const isMulti = !!tab?.multiMode
  const isCross = tab?.multiMode === 'cross'
  const isBigQuery = !!tab && documentProvider(tab) === 'bigquery' && !isMulti
  const canCancel = useCommandEnabled('query.cancel', commandArgs)
  // Reserved, but nothing is sent until its checks pass and its prompt is answered: Cancel stays, without the running color and time.
  const unsent = useUnsentRunWaiting(queryKey)
  // Keep keyboard focus on Cancel. The backend can offer a separate, confirmed close for a slow SQL cancellation.
  const canceling = useCanceling(queryKey)
  const offer = useServiceSelector(queries, snapshot => snapshot[queryKey]?.running?.sqlStops?.find(stop => stop.closeId))
  const closeId = canceling ? offer?.closeId : undefined
  const closeTarget = useServiceSelector(queries, snapshot => snapshot[queryKey]?.multiTargets?.find(target => target.targetKey === offer?.targetKey)?.label)
  // The button is Cancel to a press and by name at once, but keeps Execute's face until something of the run is seen.
  const { shown, waiting } = useRunLook(queryKey)
  const timed = startedAt !== undefined && !waiting && !canceling
  const keys = { execute: useKeybindingLabel('query.execute'), cancel: useKeybindingLabel('query.cancel') }
  const accent = useConnectionAccent(model.color)
  const accentStyle = accent ? { '--query-bar-accent': accent } as CSSProperties : undefined
  const environment = model.environment
  const bar = useRef<HTMLDivElement>(null)
  const last = useRef<Control>(undefined)
  const focused = useRef<Control>(undefined)
  const controls = () => [...bar.current?.querySelectorAll<Control>('button, select') ?? []]
  const settle = () => {
    const all = controls(), stop = toolbarStop(all, last.current)
    for (const control of all) control.tabIndex = control === stop ? 0 : -1
    const owner = bar.current?.ownerDocument ?? document
    const lost = focused.current, active = owner.activeElement
    if (!lost || (active === lost && !lost.disabled)) return
    // Focus went on by itself (to the query, a dialog): there is nothing to give back.
    if (active !== lost && active !== owner.body && active !== null) { focused.current = undefined; return }
    // Undefined while a document task disables every control: the render that ends it settles again.
    const target = toolbarReturn(all, lost)
    if (target && target !== active) target.focus()
  }
  useLayoutEffect(settle, [
    tabId, tab?.id, tab?.kind, tab?.provider, tab?.connectionId, isMulti, isCross, tab?.crossView,
    running, busy, canExecute, canCancel, model.live, model.connection?.id, model.connection?.lost, model.database,
    tranState, tranCount,
    Boolean(readOnlyBlocked),
    bqParamCount,
    bqHygieneCount
  ])
  const activate = (focusEditor = false) => {
    if (!tabId) return
    const wasActive = documents.getSnapshot().activeId === tabId
    onActivate?.()
    if (wasActive) return
    if (documents.getSnapshot().activeId !== tabId) documents.activate(tabId)
    if (focusEditor) documents.focusActive()
  }
  const beforeButtonExecute = () => {
    const owner = bar.current?.ownerDocument ?? document
    const focusInBar = !!bar.current?.contains(owner.activeElement)
    activate(!focusInBar)
  }
  // A menu choice is made in the menu, never left in the bar: the query has focus before the command runs, which may move
  // it on (an estimated plan's output). Escape and Tab return to the menu's button instead.
  const beforePlanChoice = () => { activate(); documents.focusActive() }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = event.target
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !isControl(from) || !controls().includes(from)) return
    // In the order drawn: a narrow bar has the open transaction's chip after the buttons.
    const drawn = controls().map(control => ({ control, left: control.getBoundingClientRect().left })).sort((a, b) => a.left - b.left).map(({ control }) => control)
    const next = toolbarMove(drawn, from, event.key)
    if (!next) return
    event.preventDefault()
    next.focus()
  }
  const onFocus = (event: FocusEvent<HTMLDivElement>) => {
    const control = event.target
    if (!isControl(control) || !controls().includes(control)) return
    activate(false)
    last.current = focused.current = control
    settle()
  }
  // The bar's blank parts (keepFocusOnChrome) and its buttons keep focus where it is. In another group's bar the press makes
  // that query the active one, so the keyboard goes there too: typing, F5 and Save then mean the same query.
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !isElement(event.target) || !event.currentTarget.contains(event.target)) return
    if (event.defaultPrevented || pressesBlank(event.nativeEvent, event.currentTarget)) activate(true)
  }
  // Chromium can blur a control that turns disabled after the render that disabled it; that blur has no related target.
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (isControl(event.target) && event.target.disabled && !event.relatedTarget) queueMicrotask(settle)
    else if (focused.current && focused.current === (event.target as EventTarget)) focused.current = undefined
  }
  const tag = environmentTag(environment)
  const disconnectedTargets = isMulti && !model.live && tab ? findDisconnectedEnabledTargets(tab.id, { documents, connections, targets }) : []
  const multiUnreadyHint = disconnectedTargets.length > 0
    ? formatDisconnectedTargetWarning(disconnectedTargets)
    : isCross
      ? 'Select at least 1 connected SQL Server and 1 connected BigQuery target to execute.'
      : 'Select at least 1 connected target to execute.'
  return <div className="query-bar" role="toolbar" aria-label="SQL Editor" data-query-bar="" data-run-starting={running && !shown ? '' : undefined} data-tab-id={tabId} data-bigquery={isBigQuery ? '' : undefined} data-multi-server={isMulti ? '' : undefined} data-cross-engine={isCross ? '' : undefined} data-connection-accent={accent ? '' : undefined} style={accentStyle} ref={bar} onPointerDown={onPointerDown} onKeyDown={onKeyDown} onFocus={onFocus} onBlur={onBlur}>
    <div className="query-bar-actions">
      {/* Same button element across Execute ↔ Cancel so keyboard focus rides the morph without dropping to body. */}
      <button type="button"
        className={`ui-button query-bar-action query-run ${shown ? 'cancel' : 'execute primary'}`}
        data-waiting={waiting && shown ? '' : undefined}
        data-selection={scope.selected && !shown ? '' : undefined}
        aria-label={closeId ? 'Close Connection' : running ? canceling ? cancelingLabel : 'Cancel' : scope.label}
        aria-disabled={running && canceling && !closeId || undefined}
        aria-keyshortcuts={running ? canceling ? undefined : keys.cancel?.aria : keys.execute?.aria}
        disabled={running ? !canCancel && !canceling : !canExecute}
        title={closeId ? `Close Connection · SQL Server session ${offer?.spid}${closeTarget ? ` on ${closeTarget}` : ''}. This ends the session and loses any open transaction, temporary tables and SET options.` : running
          ? canceling ? cancelingTitle : unsent ? withKey(`${unsent} · Cancel`, keys.cancel) : withKey('Cancel Executing Query', keys.cancel)
          : isMulti && !model.live
            ? multiUnreadyHint
            : model.connection?.lost ? lostHint(backendStatus) : withKey(scope.selected ? `${scope.label} · ${scope.detail}` : scope.label, keys.execute)}
        onPointerDown={keepFocus}
        onClick={() => {
          beforeButtonExecute()
          if (closeId) void queries.closeStoppingConnection(queryKey, closeId)
          else if (!(running && canceling)) void commands.execute(running ? 'query.cancel' : 'query.execute', commandArgs, 'toolbar')
        }}>
        <span className="query-run-face">{shown
          ? closeId ? <><Icon name="debug-disconnect" /><span className="query-bar-label" data-long="">Close Connection</span></>
            : canceling ? <><Icon name="loading" spin /><span className="query-bar-label" data-long="">{cancelingLabel}</span></>
            : <><Icon name="debug-stop" /><span className="query-bar-label" data-long={timed ? '' : undefined}>Cancel</span>{timed && <QueryElapsed startedAt={startedAt} />}</>
          : <><Icon name="play" /><span className="query-bar-label">{scope.selected ? <>Run<span data-long=""> Selection</span></> : scope.label}</span>{keys.execute && <kbd aria-hidden="true">{keys.execute.text}</kbd>}</>}</span>
        <RunButtonRoom executeKey={keys.execute?.text} />
      </button>
      {/* The label's room is there whatever it says, so an open transaction's chip appears in it and moves no button. A bar
          without that room draws the chip after the buttons. */}
      <span className="query-scope-room"><span className="query-scope-face"><span className="query-scope" data-selection={scope.selected ? '' : undefined} data-statement-preview={scope.statementPreview ? '' : undefined} data-cross-scope={isCross ? '' : undefined} title={scope.tooltip ?? (scope.selected ? `Execution scope: ${scope.detail}` : 'Execution scope: Entire query')}><span className="query-scope-text">{scope.statementPreview ? <StatementScope pill={scope.pill} lines={scope.detail} /> : scope.pill}</span></span>
        {!isMulti && tab && <ConnectedOpenTransactionChip tabId={tab.id} placement="below" variant="toolbar" />}
      </span></span>
      {isCross && <span className="query-readonly-pill" title="Cross-Engine queries are read-only (SELECT / WITH only).">
        <Icon name="lock" /><span className="query-readonly-label">SELECT-only</span>
      </span>}
      {isBigQuery && <ParameterPopover tabId={tab.id} />}
      {isBigQuery && <BigQueryCostChip tabId={tab.id} />}
      {isBigQuery && <BigQuerySessionChip tabId={tab.id} />}
      {!isMulti && !isBigQuery && <>
        <span className="query-bar-sep" aria-hidden="true" />
        <ParseButton args={commandArgs} onBeforeExecute={beforeButtonExecute} />
        <PlanMenuButton args={commandArgs} onBeforeExecute={beforePlanChoice} />
        <ClientStatisticsToggle args={commandArgs} onBeforeExecute={beforeButtonExecute} />
      </>}
      {tab && documentKind(tab) === 'sql' && !isCross && <ReadOnlyLockChip
        tabId={tab.id}
        locked={!!tab.readOnlyLock}
        disabled={busy || running}
        blocked={readOnlyBlocked}
        popoverOpen={lockPopoverOpen}
        onPopoverOpenChange={open => {
          if (busy || running) return
          if (readOnlyBlocked) {
            setLockPopoverOpen(open)
          } else {
            documents.update(tab.id, { readOnlyLock: !tab.readOnlyLock })
          }
        }}
        onNextBlocked={() => { queries.nextReadOnlyBlockedStatement(tab.id) }}
        onUnlock={() => {
          if (busy || running) return
          setLockPopoverOpen(false)
          documents.update(tab.id, { readOnlyLock: false })
          queries.clearReadOnlyBlocked(tab.id)
          documents.focusActive()
        }}
      />}
      {tab && <OutputIndicator tabId={tab.id} />}
    </div>
    <div className="query-connection" role="group" aria-label={isMulti ? 'Targets' : 'Connection'} data-multi-server={isMulti ? '' : undefined} data-lost={!isMulti && model.connection?.lost || undefined} data-connection-accent={accent ? '' : undefined} style={accentStyle}>
      {isMulti && tab ? <MultiTargetPopover tabId={tab.id} onActivate={() => activate(false)} /> : <>
        {accent && <span className="connection-swatch" style={{ background: accent }} aria-hidden="true" />}
        {tag && <span className="query-bar-environment"><span className="visually-hidden">Environment: </span><EnvironmentTag environment={environment} place="query" about={model.serverName} /></span>}
        <QueryPickers tabId={tabId} onActivate={() => activate(false)} />
      </>}
    </div>
  </div>
}

function ReadOnlyLockChip({
  tabId,
  locked,
  disabled,
  blocked,
  popoverOpen,
  onPopoverOpenChange,
  onNextBlocked,
  onUnlock
}: {
  readonly tabId: string
  readonly locked: boolean
  readonly disabled?: boolean
  readonly blocked: ReadOnlyBlockedState | undefined
  readonly popoverOpen: boolean
  readonly onPopoverOpenChange: (open: boolean) => void
  readonly onNextBlocked: () => void
  readonly onUnlock: () => void
}) {
  const triggerContent = <>
    <Icon name={locked ? 'lock' : 'unlock'} />
    <span className="query-bar-label">Read-Only</span>
  </>
  if (!blocked) {
    return (
      <button
        type="button"
        className="ui-button query-bar-action query-lock-button"
        data-tab-id={tabId}
        data-locked={locked ? '' : undefined}
        disabled={disabled}
        aria-pressed={locked}
        aria-label={locked ? 'Read-Only Lock (On)' : 'Read-Only Lock (Off)'}
        title={locked ? 'Read-Only mode is locked on this tab. Click to unlock writes.' : 'Lock this tab to Read-Only mode (SELECT and safe SET only).'}
        onPointerDown={keepFocus}
        onClick={() => onPopoverOpenChange(!popoverOpen)}
      >
        {triggerContent}
      </button>
    )
  }
  const blockedCount = blocked.statements.length
  // The statement Next went to last, else the first: the caret's own, so the message never talks about another line.
  const shownIndex = blocked.shown ?? 0, shown = blocked.statements[shownIndex]
  const reason = shownIndex > 0 ? shown?.readOnlyReason ?? blocked.summary : blocked.summary
  return (
    <StateChipPopover
      open={popoverOpen}
      onOpenChange={onPopoverOpenChange}
      tone="error"
      placement="below"
      align="start"
      dismissOnOutsideClick
      dismissOnModal
      autoFocusOnKeyboard
      triggerButton={{}}
      triggerClassName="query-bar-action query-lock-button"
      triggerTitle={`Blocked in Read-Only mode: ${reason}`}
      triggerAriaLabel="Read-Only Lock blocked execution"
      triggerDisabled={disabled}
      triggerDataAttributes={{ 'data-tab-id': tabId, 'data-locked': locked ? '' : undefined, 'data-blocked': '' }}
      triggerOnPointerDown={keepFocus}
      triggerContent={triggerContent}
      popoverClassName="safety-readonly-popover"
      popoverRole="dialog"
      popoverAriaLabel="Read-Only mode blocked execution"
      popoverAriaLive="polite"
    >
      <div className="safety-readonly-popover-head">
        <Icon name="lock" className="state-chip-popover-icon" />
        <div className="safety-readonly-popover-copy">
          <strong>Blocked in Read-Only mode</strong>
          <span>{reason}</span>
          {blockedCount > 1 && shown && <small>{`Line ${shown.startLine}, ${shownIndex + 1} of ${blockedCount}`}</small>}
        </div>
      </div>
      <div className="safety-readonly-popover-actions">
        {blockedCount > 0 && (
          <button type="button" className="ui-button" onPointerDown={keepFocus} onClick={onNextBlocked}>
            Next blocked statement
          </button>
        )}
        <button type="button" className="ui-button primary" disabled={disabled} onPointerDown={keepFocus} onClick={onUnlock}>
          Unlock Tab for Writes
        </button>
      </div>
    </StateChipPopover>
  )
}
