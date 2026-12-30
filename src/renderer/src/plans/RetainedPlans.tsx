import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps } from 'react'
import { useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import EmptyState from '../kit/EmptyState'
import { useFocusLost } from '../kit/focus-lost'
import { formatDateClock } from '../kit/format'
import StateChipPopover from '../kit/StateChipPopover'
import Summary from '../kit/Summary'
import { runStatusWords } from '../results/status'
import { documentOwner } from '../live/LiveService'
import PlanViewer from './PlanViewer'
import type { PlanMissingIndexTarget } from './PlanProperties'
import { isPlanSqlConnection, resolvePlanSqlConnectionId } from './missing-index-script'
import PlanComparison from './PlanComparison'
import { retainedPlanLimits, type RetainedPlan } from './RetainedPlansService'
import type { ExternalStore } from '../core/types'

function useOptionalSelector<T, R>(store: ExternalStore<T> | undefined, select: (snapshot: T) => R, fallback: R): R {
  const subscribe = store?.subscribe ?? (() => () => {})
  const read = () => store?.getSnapshot ? select(store.getSnapshot()) : fallback
  return useSyncExternalStore(subscribe, read, read)
}

const types = { actual: 'Actual', estimated: 'Estimated', 'query-returned': 'SQL-returned (capture type unspecified)' } as const
const size = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MiB`
const position = (entry: RetainedPlan) => `${entry.batchNumber ? `Batch ${entry.batchNumber}` : 'Batch unavailable'}, repetition ${entry.iteration}`
const description = (entry: RetainedPlan) => `${entry.label} · ${position(entry)} · ${entry.context.name} · ${formatDateClock(entry.context.startedAt)}${entry.pinned ? ' · Pinned' : ''}`

/** Dockview unmounts background tabs. Also release the viewers if the editor, SQL workspace or main window hides. */
export function PlanHistoryDocument({ documentId }: { documentId: string }) {
  const { documents, panes, editorGroups, live } = useWorkbench()
  const owner = useMemo(() => documentOwner(documentId, documents, panes, editorGroups), [documentId, documents, panes, editorGroups])
  const visible = useSyncExternalStore(owner.subscribe, owner.visible)
  const hidden = useSyncExternalStore(live.page.subscribe, () => live.page.hidden() || !!live.page.workspaceHidden?.())
  return visible && !hidden ? <div className="document-view" data-plan-history={documentId}><RetainedPlans active /></div> : null
}

export default function RetainedPlans({ active, openQueryTab }: { active: boolean; openQueryTab?(sql: string, target: PlanMissingIndexTarget): void }) {
  const { retainedPlans, planHistory, documents, files, planPreparation, connections } = useWorkbench()
  const history = useServiceSnapshot(retainedPlans), busy = useServiceSnapshot(documents).busy
  const { selected, picks } = useServiceSnapshot(planHistory)
  const entry = history.entries.find(entry => entry.id === selected) ?? history.entries[0]
  const entryConnectionId = useOptionalSelector(connections, list => {
    const id = entry?.context.connectionId
    if (!id) return undefined
    const conn = list.find(item => item.id === id)
    return isPlanSqlConnection(conn) ? id : undefined
  }, entry?.context.connectionId)
  const entryDatabase = entry ? (entry.outcome.database || entry.context.database || undefined) : undefined
  const sources = useMemo(() => entry ? [{ key: entry.sourceKey, label: entry.label, batchNumber: entry.batchNumber, iteration: entry.iteration,
    batchLabel: `${types[entry.captureType]} · ${position(entry)}`, read: async () => entry.xml }] : [], [entry?.id])
  const open = (save = false) => {
    if (!entry) return
    const name = `${types[entry.captureType].split(' ')[0]} Plan.sqlplan`
    if (save) { void files.saveCopy(name, entry.xml, 'sqlplan'); return }
    documents.openText({ name, text: entry.xml, kind: 'sqlplan' })
    documents.focusActive()
  }
  const comparisonInputRef = useRef<HTMLSelectElement | null>(null)
  const compareButtonRef = useRef<HTMLButtonElement | null>(null)
  const pendingFocus = useRef<'comparison' | 'compare' | undefined>(undefined)
  const focusComparisonInput = useCallback(() => { comparisonInputRef.current?.focus({ preventScroll: true }) }, [])
  const focusCompareButton = useCallback(() => { compareButtonRef.current?.focus({ preventScroll: true }) }, [])
  const inComparison = Boolean(picks)
  useLayoutEffect(() => {
    const target = pendingFocus.current
    pendingFocus.current = undefined
    if (inComparison && target === 'comparison') focusComparisonInput()
    else if (!inComparison && target === 'compare') focusCompareButton()
  }, [inComparison, focusComparisonInput, focusCompareButton])
  const beginComparison = () => {
    pendingFocus.current = 'comparison'
    planHistory.beginComparison()
  }
  const endComparison = () => {
    pendingFocus.current = 'compare'
    planHistory.endComparison()
  }
  if (picks) return <PlanComparison active={active} close={endComparison} firstInputRef={comparisonInputRef} onCloseFocusLost={focusCompareButton} />
  return <RetainedPlansList
    active={active}
    entry={entry}
    history={history}
    busy={busy}
    sources={sources}
    entryConnectionId={entryConnectionId}
    entryDatabase={entryDatabase}
    compareButtonRef={compareButtonRef}
    onCompareFocusLost={focusComparisonInput}
    onSelect={id => planHistory.select(id)}
    onPin={entry ? () => retainedPlans.pin(entry.id, !entry.pinned) : undefined}
    onOpen={() => open()}
    onSaveAs={() => open(true)}
    onCompare={beginComparison}
    onRemove={entry ? () => retainedPlans.remove(entry.id) : undefined}
    onClearUnpinned={() => retainedPlans.clear()}
    onClearAll={() => retainedPlans.clear(true)}
    openQueryTab={openQueryTab ?? (documents?.newQuery ? (sql, target) => {
      const targetConn = resolvePlanSqlConnectionId(target.connectionId, connections) ?? null
      documents.newQuery(sql, target.title, targetConn, target.database, false)
      documents.focusActive?.()
    } : undefined)}
    openDocument={entry ? (_, target) => {
      const doc = documents.openText({ name: 'Retained Plan.sqlplan', text: entry.xml, kind: 'sqlplan' }); if (target) planPreparation.requestXml(doc.id, { ...target, revision: undefined }); documents.focusActive()
    } : undefined}
  />
}

function RetainedPlansList({
  active, entry, history, busy, sources, entryConnectionId, entryDatabase,
  compareButtonRef, onCompareFocusLost, onSelect, onPin, onOpen, onSaveAs, onCompare, onRemove, onClearUnpinned, onClearAll, openQueryTab, openDocument
}: {
  active: boolean
  entry: RetainedPlan | undefined
  history: { readonly entries: readonly RetainedPlan[]; readonly bytes: number; readonly pending: number; readonly notice?: string }
  busy: boolean
  sources: { readonly key: string; readonly label: string; readonly batchNumber?: number; readonly iteration: number; readonly batchLabel: string; read(): Promise<string> }[]
  entryConnectionId: string | undefined
  entryDatabase: string | undefined
  compareButtonRef: { current: HTMLButtonElement | null }
  onCompareFocusLost(): void
  onSelect(id: string): void
  onPin?: () => void
  onOpen(): void
  onSaveAs(): void
  onCompare(): void
  onRemove?: () => void
  onClearUnpinned(): void
  onClearAll(): void
  openQueryTab?(sql: string, target: PlanMissingIndexTarget): void
  openDocument?: ComponentProps<typeof PlanViewer>['openDocument']
}) {
  const focusLostCompare = useFocusLost<HTMLButtonElement>(onCompareFocusLost)
  const setCompareRef = useCallback((element: HTMLButtonElement | null) => {
    compareButtonRef.current = element
    focusLostCompare.current = element
  }, [compareButtonRef, focusLostCompare])
  const [confirmClearAll, setConfirmClearAll] = useState(false)
  const selectRef = useRef<HTMLSelectElement>(null)
  const clearAllButton = useRef<HTMLButtonElement>(null)
  const confirmTextId = useId()
  const pinnedCount = history.entries.filter(item => item.pinned).length
  useEffect(() => {
    if (confirmClearAll && pinnedCount === 0) setConfirmClearAll(false)
  }, [confirmClearAll, pinnedCount])
  // A button that its own press turns off leaves the keyboard on one that still works.
  const focusCompare = () => compareButtonRef.current?.focus({ preventScroll: true })
  const clearUnpinned = () => {
    onClearUnpinned()
    if (pinnedCount > 0) selectRef.current?.focus({ preventScroll: true })
    else focusCompare()
  }
  const removeCurrent = () => {
    if (!onRemove) return
    const lastEntry = history.entries.length <= 1
    onRemove()
    if (lastEntry) focusCompare()
  }
  const clearAll = () => {
    setConfirmClearAll(false)
    onClearAll()
    focusCompare()
  }
  return <section className="retained-plans" aria-label="Retained plans" data-retained-plans="">
    <div className="retained-plan-controls">
      <label>Snapshot <select ref={selectRef} className="ui-field" aria-label="Snapshot (Retained Plan)" value={entry?.id ?? ''} disabled={!entry} onChange={event => onSelect(event.target.value)}>
        {!entry && <option value="">No retained plans</option>}
        {history.entries.map(item => <option key={item.id} value={item.id}>{description(item)}</option>)}
      </select></label>
      <button type="button" className="ui-button" data-control-variant="secondary" disabled={!entry} aria-label={entry?.pinned ? 'Unpin Snapshot' : 'Pin Snapshot'} onClick={onPin}>{entry?.pinned ? 'Unpin' : 'Pin'}</button>
      <button type="button" className="ui-button" data-control-variant="secondary" disabled={!entry || busy} aria-label="Open Snapshot Document" onClick={onOpen}>Open</button>
      <button type="button" className="ui-button" data-control-variant="secondary" disabled={!entry || busy} aria-label="Save As… (Plan)" onClick={onSaveAs}>Save As…</button>
      <button ref={setCompareRef} type="button" className="ui-button" data-control-variant="secondary" onClick={onCompare}>Compare Plans</button>
      <button type="button" className="ui-button" data-control-variant="secondary" disabled={!entry} aria-label="Remove Snapshot" onClick={removeCurrent}>Remove</button>
      <button type="button" className="ui-button" data-control-variant="secondary" disabled={!history.pending && !history.entries.some(entry => !entry.pinned)} onClick={clearUnpinned}>Clear Unpinned</button>
      <button ref={clearAllButton} type="button" className="ui-button" data-control-variant="secondary" disabled={!history.pending && !history.entries.length} aria-haspopup={pinnedCount > 0 ? 'dialog' : undefined} onClick={() => { if (pinnedCount > 0) setConfirmClearAll(true); else clearAll() }}>Clear All Snapshots</button>
    </div>
    {confirmClearAll && pinnedCount > 0 && <StateChipPopover open anchor={() => clearAllButton.current} onOpenChange={open => { if (!open) setConfirmClearAll(false) }} tone="warning" placement="below" align="end" autoFocusPopover
      popoverRole="alertdialog" popoverAriaLabel="Clear All Snapshots" popoverAriaDescribedBy={confirmTextId}>
      {dismiss => <div className="qs-confirm-popover">
        <p id={confirmTextId}>Clear all {history.entries.length} {history.entries.length === 1 ? 'snapshot' : 'snapshots'}, including {pinnedCount} pinned {pinnedCount === 1 ? 'plan' : 'plans'}? Snapshots exist only in memory and cannot be recovered.</p>
        <div className="qs-confirm-actions">
          <button type="button" className="ui-button danger" onClick={clearAll}>Clear All Snapshots</button>
          <button type="button" className="ui-button" data-control-variant="secondary" data-autofocus="" onClick={dismiss}>Cancel</button>
        </div>
      </div>}
    </StateChipPopover>}
    <div className="retained-plan-budget">{history.entries.length} / {retainedPlanLimits.entries} snapshots · {size(history.bytes)} / {size(retainedPlanLimits.bytes)} · In memory for this window; save XML to persist.
      {history.pending > 0 && <span> · Copying {history.pending} execution(s)…</span>}</div>
    {history.notice && <div className="retained-plan-notice" role="status">{history.notice}</div>}
    {entry ? <>
      <details className="retained-plan-metadata" key={'metadata:' + entry.id}>
        <Summary>{types[entry.captureType]}{entry.context.estimateMode ? ` · ${entry.context.estimateMode === 'session' ? 'Query session' : 'Isolated'}` : ''} · {runStatusWords[entry.outcome.status]}{entry.partialExecution ? ' · Partial execution' : ''}{entry.incomplete ? ' · Incomplete document' : ''}{entry.xmlTruncated ? ' · Truncated XML' : ''} · {entry.context.server ?? 'Server unavailable'} / {entry.context.database}</Summary>
        <dl>
          <dt>Source</dt><dd>{entry.context.file ?? entry.context.name}</dd>
          <dt>Execution</dt><dd>{entry.context.executionId} · {formatDateClock(entry.context.startedAt)} → {formatDateClock(entry.outcome.endedAt)}{entry.outcome.elapsedMs !== undefined ? ` · ${entry.outcome.elapsedMs} ms` : ''}</dd>
          <dt>SQL context</dt><dd>{entry.context.sqlScope === 'selection' ? 'Selected SQL' : 'SQL document'}, starting at line {entry.context.startLine}; requested database {entry.context.database}{entry.outcome.database ? `; final database ${entry.outcome.database}` : ''}</dd>
          <dt>Plan source</dt><dd>{entry.sourceKey} · {position(entry)}{entry.row !== undefined ? `, row ${entry.row + 1}` : ''}</dd>
          <dt>Session</dt><dd>{entry.outcome.spid !== undefined ? `SPID ${entry.outcome.spid}` : 'SPID unavailable'}{entry.outcome.login ? ` · ${entry.outcome.login}` : ''}</dd>
          <dt>Capture</dt><dd>{entry.captureType === 'actual' ? 'Completed Extended Events capture' : entry.captureType === 'estimated' ? 'Estimated plan request (SQL was compiled without execution)' : 'SQL-returned Showplan XML; capture type was not supplied by SQL Server'}{entry.context.includeLivePlan ? ' · Live capture requested' : ''}</dd>
          {entry.outcome.error && <><dt>Execution error</dt><dd>{entry.outcome.error}</dd></>}
        </dl>
        <pre aria-label="Captured SQL context">{entry.context.sql}</pre>
      </details>
      {active && <PlanViewer key={'viewer:' + entry.id} sources={sources} identity={'retained:' + entry.id}
        connectionId={entryConnectionId} database={entryDatabase}
        openQueryTab={openQueryTab}
        openDocument={openDocument} />}
    </> : <EmptyState icon="execution-plan" title="No retained plans" detail="Completed actual and estimated plan documents are copied here automatically. Pin a snapshot to protect it from history eviction. Closing results or query tabs keeps this history." />}
  </section>
}
