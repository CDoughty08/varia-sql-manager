// The Activity Monitor document: a header (state, interval, chart window, cost, Pause, Refresh, Split View), eight tiles
// with sparklines, any of them expanded as a chart, and the panes in one or two slots. Everything it shows comes from its live
// handle and from ActivityMonitorService, which keeps the monitor's choices across tab switches; it draws, and runs
// catalogue commands or service methods, nothing else.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import {
  activityIntervalsSeconds, activityPanes, chartWindowsMinutes, grantStatement, paneSpecs, pendingPaneNote, pendingPanes, probeSpecs, serverStatePermission, seriesSpecs, tileSpecs,
  type ActivityPane
} from '../../../shared/activity/catalog'
import type { IconId } from '../../../shared/icons'
import type { LiveProbeId } from '../../../shared/live/catalog'
import { chartSeriesColors } from '../../../shared/theme/charts'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { observeResize } from '../core/windows'
import { onScrollbarSize, scrollbarSize } from '../grid/scrollbar'
import Icon from '../Icon'
import { useTicker } from '../core/useTicker'
import DocumentFrame from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import { useFocusLost } from '../kit/focus-lost'
import { formatInterval, staleLabel } from '../kit/format'
import InlineError, { type ErrorAction } from '../kit/InlineError'
import { LivePill, StaleBadge } from '../kit/LivePill'
import StateChipPopover from '../kit/StateChipPopover'
import StatusPill from '../kit/StatusPill'
import Tile from '../kit/Tile'
import { ChartLink, type ChartSeries, type ChartSource } from '../live/ChartView'
import { ChartTableToggle, LiveChart } from '../live/LiveChart'
import type { LiveHandle, LiveSnapshot } from '../live/LiveService'
import { scaledRing, type RingReader } from '../live/ring'
import { freshness, pillStatus } from '../live/status'
import { paneFloor, probeSettings, splitLimits, splitRange, stackedPanes, type MonitorState, type PaneSlot } from './ActivityMonitorService'
import TabLabel from '../kit/TabLabel'
import { tileName } from '../kit/Tile'
import ProcessesPane from './panes/ProcessesPane'
import { FileIoPane, WaitsPane } from './panes/ResourcePanes'
import SessionTablePane from './panes/SessionTablePanes'
import SessionDetails from './SessionDetails'
import { skipCovered } from './covered-focus'
import { BufferPoolConfirm } from './BufferPoolConfirm'
import { KillConfirm } from './KillConfirm'
import RecentQueriesPane from './panes/RecentQueriesPane'
import TempDbMemoryPane from './panes/TempDbMemoryPane'
import ScrollStrip from '../kit/ScrollStrip'
import { followPointerDrag } from '../kit/pointer-drag'
import { chartScaleOf, gridRows, lateNote, lateProbes, latestValue, monitorFacts, monitorNotice, nextAnnouncement, overviewProbe, seriesIndex, tileReadings, type Announcement, type LateProbe, type MonitorNotice, type TileReading } from './tiles'

const noHandle = { subscribe: () => () => {}, getSnapshot: () => undefined }
const activitySettingKeys: readonly string[] = [
  'activityMonitor.fileLatencyWarningMs',
  'activityMonitor.fileLatencyErrorMs',
  ...new Set(tileSpecs.flatMap(tile => tile.thresholds.flatMap(spec => [spec.settings?.warning, spec.settings?.error].filter((k): k is string => k !== undefined))))
]
/** Where the panes sit side by side: below it they stack (D-am §3.2). */
export const sideBySideWidth = 1400

/** Leaf status badge so its 1 s clock updates freshness without re-rendering ActivityMonitor or its charts. */
function ActivityStateBadge({ documentId, snapshot, shown }: { readonly documentId: string; readonly snapshot: LiveSnapshot; readonly shown: readonly LiveProbeId[] }) {
  const now = useTicker(true)
  const fresh = freshness(snapshot, now, shown), pill = pillStatus(snapshot), late = fresh.stale ? lateProbes(snapshot, shown) : []
  // The permission banner says the overview's reason aloud itself.
  const spoken = monitorNotice(snapshot)?.kind === 'permission' ? late.filter(probe => probe.id !== overviewProbe) : late
  if (!pill) return null
  return <span className="activity-state">
    <LivePill {...pill} />
    {fresh.stale ? <StaleChip documentId={documentId} label={staleLabel(fresh.stale.since, now)} late={late} status={snapshot.status} /> : <StaleBadge updatedAt={fresh.updatedAt} now={now} />}
    {/* Read once, as the reason changes: the chip's own words are a time. */}
    <span className="visually-hidden" role="status">{spoken.map(probe => `${probe.title}: ${probe.message}`).join(' ')}</span>
  </span>
}

/** "Stale since 22:44:03", which opens why: a failed sample moves nothing on the page. It goes by itself once a sample succeeds. */
function StaleChip({ documentId, label, late, status }: { readonly documentId: string; readonly label: string; readonly late: readonly LateProbe[]; readonly status: LiveSnapshot['status'] }) {
  const { activity } = useWorkbench()
  const [open, setOpen] = useState(false)
  const chip = useFocusLost<HTMLSpanElement>(() => activity.focusView(documentId))
  return <span ref={chip} className="activity-stale">
    <StateChipPopover open={open} onOpenChange={setOpen} tone="warning" placement="below" autoFocusOnKeyboard tabCloses triggerClassName="stale-badge" triggerDataAttributes={{ 'data-stale': '' }}
      triggerTitle="Show why the data is out of date" triggerContent={<><Icon name="warning" /><span>{label}</span></>}
      popoverClassName="activity-stale-popover" popoverAriaLabel="Why the data is out of date">
      <StaleReasons late={late} status={status} onFocusLost={() => activity.focusView(documentId)} />
    </StateChipPopover>
  </span>
}
function StaleReasons({ late, status, onFocusLost }: { readonly late: readonly LateProbe[]; readonly status: LiveSnapshot['status']; readonly onFocusLost: () => void }) {
  const box = useFocusLost<HTMLDivElement>(onFocusLost)
  return <div ref={box}>
    {late.map(probe => <InlineError key={probe.id} role="status" context={`Activity Monitor: ${probe.title}`} code={probe.code} message={`${probe.title}: ${probe.message}`} copy={!!probe.code} />)}
    <p className="activity-note">{lateNote(late, status)}</p>
  </div>
}

export default function ActivityMonitor({ documentId }: { readonly documentId: string }) {
  const workbench = useWorkbench()
  const { activity, connections } = workbench
  const state = useServiceSelector(activity, snapshot => snapshot.monitors[documentId])
  const tabConnectionId = useServiceSelector(workbench.documents, snapshot => snapshot.documents.find(item => item.id === documentId)?.connectionId)
  const connection = useServiceSelector(connections, list => tabConnectionId ? list.find(item => item.id === tabConnectionId) : undefined)
  const settingsKey = useServiceSelector(workbench.settings, snapshot => activitySettingKeys.map(key => String((snapshot.values as Record<string, unknown>)[key] ?? '')).join('|'))
  const settings = useMemo(() => workbench.settings.getSnapshot().values, [workbench.settings, settingsKey])
  // Data File I/O's thresholds are the settings' (they tone its rows in the backend), so a change reaches an open monitor.
  const warningMs = Number(settings['activityMonitor.fileLatencyWarningMs']), errorMs = Number(settings['activityMonitor.fileLatencyErrorMs'])
  useEffect(() => activity.setFilesFilter(documentId, { warningMs, errorMs }), [activity, documentId, warningMs, errorMs])
  // A new handle comes with Retry, which bumps the generation.
  const handle = useMemo(() => activity.handle(documentId), [activity, documentId, state?.generation]) // eslint-disable-line react-hooks/exhaustive-deps
  const snapshot = useSyncExternalStore(handle?.subscribe ?? noHandle.subscribe, handle?.getSnapshot ?? noHandle.getSnapshot)
  const link = useMemo(() => new ChartLink(), [handle])
  const stopped = activity.stoppedReason(documentId), paused = state?.paused
  const verbs = useMemo(() => [
    { command: 'activity.togglePause' as const, args: { tabId: documentId }, label: paused ? 'Resume' : 'Pause', icon: (paused ? 'play' : 'debug-pause') as IconId, reserve: 'Resume', labelSaysState: true, reason: stopped },
    { command: 'activity.refresh' as const, args: { tabId: documentId }, reason: stopped ?? (paused ? 'Resume sampling first.' : undefined) },
    { command: 'activity.toggleSplit' as const, args: { tabId: documentId } }
  ] as const, [documentId, stopped, paused])
  const liveFacts = useMemo(() => monitorFacts(connection), [connection])
  useLayoutEffect(() => {
    if (liveFacts.length > 0) activity.rememberServerFacts?.(documentId, liveFacts)
  }, [activity, documentId, liveFacts])
  // The way the last Tab went, for the focus it puts under the Details flyout: that one focus, and never a click's.
  const tabbed = useRef<-1 | 0 | 1>(0)
  if (!state) return null
  if (!handle || !snapshot) {
    const server = connection?.displayName || connection?.server || state.server
    const savedFacts = activity.serverFacts?.(documentId) ?? []
    const headerFacts = liveFacts.length > 0 ? liveFacts : savedFacts.length > 0 ? savedFacts : state.server ? [{ label: 'Server', value: state.server }] : []
    return <DocumentFrame id={`activity-${documentId}`} title="Activity Monitor" crumbs={[{ label: server, title: connection ? `${connection.server} · ${connection.serverVersion}` : state.server }]}
      verbs={verbs} facts={headerFacts} attributes={{ 'data-activity-monitor': documentId, 'data-activity-disconnected': '' }}
      body={<div className="document-body activity-layout"><div className="document-content"><InlineError className="activity-banner" role="status" copy={false} icon="debug-disconnect"
        message="The server was disconnected. Reconnect to it to continue monitoring."
        actions={[{ label: 'Reconnect…', run: () => void workbench.commands.execute('connection.reconnect', { keepFocus: true }, 'toolbar') }]} /></div></div>} />
  }
  const shown = probeSettings(state).flatMap(({ probe, paused }) => paused ? [] : [probe])
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // A dialog or popover opened from here is outside the page, though its keys bubble here.
    const own = event.currentTarget.contains(event.target as Node)
    tabbed.current = own && event.key === 'Tab' ? event.shiftKey ? -1 : 1 : 0
    if (!own || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey || !state.details) return
    event.preventDefault()
    event.stopPropagation()
    activity.closeDetails(documentId)
  }
  const server = connection?.displayName || connection?.server || state.server
  const ring = handle.ring(overviewProbe)
  const readings = tileReadings(ring, settings)
  const offline = !connection || snapshot.status === 'lost' || snapshot.ended?.ended === 'disconnected'
  const savedFacts = activity.serverFacts?.(documentId) ?? []
  const headerFacts = liveFacts.length > 0 ? liveFacts : savedFacts.length > 0 ? savedFacts : state.server ? [{ label: 'Server', value: state.server }] : []
  // A monitor that stopped says so at the end of its server line, so nothing under it moves. The other messages may be longer than a line.
  const notice = monitorNotice(snapshot), stoppedNotice = notice?.kind === 'lost' || notice?.kind === 'disconnected'
  const banner = <Banner notice={notice} documentId={documentId} login={connection?.login} version={connection?.productVersion ?? connection?.serverVersion} edition={connection?.engineEdition} />
  return <DocumentFrame id={`activity-${documentId}`} title="Activity Monitor" crumbs={[{ label: server, title: connection ? `${connection.server} · ${connection.serverVersion}` : state.server }]}
    state={<ActivityStateBadge documentId={documentId} snapshot={snapshot} shown={shown} />} onKeyDown={keyDown}
    tools={<HeaderTools state={state} snapshot={snapshot} shown={shown} />} verbs={verbs} facts={headerFacts} factsEnd={stoppedNotice ? banner : undefined}
    attributes={{ 'data-activity-monitor': documentId, ...offline ? { 'data-activity-disconnected': '' } : {} }}
    // The Details flyout lies over the monitor's right side, so nothing under it changes size; the rest stays usable (nonmodal).
    body={<div className="document-body activity-layout" onPointerDownCapture={() => { tabbed.current = 0 }} onFocus={event => {
      const way = tabbed.current
      tabbed.current = 0
      if (state.details && way) skipCovered(event.target, event.currentTarget, way)
    }}>
      <div className="document-content">
        <div className="activity-body">
          {!stoppedNotice && banner}
          <Tiles documentId={documentId} connectionId={tabConnectionId} server={server} state={state} handle={handle} readings={readings} snapshot={snapshot} />
          {state.expanded.length > 0 && <Charts count={state.expanded.length}>
            {state.expanded.map(index => <ExpandedChart key={index} index={index} handle={handle} state={state} link={link} />)}
          </Charts>}
          <Panes state={state} ring={ring} handle={handle} snapshot={snapshot} />
        </div>
      </div>
      {state.details && <SessionDetails monitorId={documentId} details={state.details} planBusy={!!state.planBusy} />}
      {state.bufferPoolAsk && <BufferPoolConfirm monitorId={documentId} />}
      {state.kill && <KillConfirm monitorId={documentId} kill={state.kill} />}
    </div>} />
}

/** The interval picker, the chart window and what sampling costs. */
function HeaderTools({ state, snapshot, shown }: { readonly state: MonitorState; readonly snapshot: LiveSnapshot; readonly shown: readonly LiveProbeId[] }) {
  const { activity } = useWorkbench()
  const running = Object.entries(snapshot.probes).filter(([, probe]) => probe.state !== 'paused' && probe.state !== 'unavailable')
  const sampled = running.filter(([, probe]) => probe.costMs !== undefined)
  // Always there, at one width: paused or stopped it is what the shown probes last cost, which the snapshot keeps, and before
  // the first sample it is a dash.
  const costs = sampled.length ? sampled : Object.entries(snapshot.probes).filter(([id, probe]) => (shown as readonly string[]).includes(id) && probe.costMs !== undefined)
  const cost = costs.reduce((sum, [, probe]) => sum + probe.costMs!, 0)
  const titled = (id: string) => probeSpecs[id as keyof typeof probeSpecs]?.title ?? id
  // The interval may have been changed since it last sampled, so a paused probe says its cost alone.
  const detail = sampled.length ? running.map(([id, probe]) => `${titled(id)}: every ${formatInterval(probe.effectiveIntervalMs)}${probe.costMs === undefined ? '' : `, last ${Math.round(probe.costMs)} ms`}`).join('\n')
    : costs.map(([id, probe]) => `${titled(id)}: ${Math.round(probe.costMs!)} ms`).join('\n')
  // Two compact pickers (Calm Pro's "Last 15 min"), so the title and its state keep their room in the one header row.
  return <>
    <select className="activity-select" aria-label="Refresh Interval" value={String(state.intervalSeconds)} onChange={event => activity.setInterval(state.id, Number(event.target.value))}>
      {activityIntervalsSeconds.map(seconds => <option key={seconds} value={String(seconds)}>Every {formatInterval(seconds * 1_000)}</option>)}
    </select>
    <select className="activity-select" aria-label="Chart Window" value={String(state.windowMinutes)} onChange={event => activity.setWindow(state.id, Number(event.target.value))}>
      {chartWindowsMinutes.map(minutes => <option key={minutes} value={String(minutes)}>Last {formatInterval(minutes * 60_000)}</option>)}
    </select>
    <span className="activity-cost" title={`What a sample costs on the server\n${!costs.length ? 'No sample yet' : sampled.length ? detail : `When it last sampled:\n${detail}`}`}>
      <Icon name="watch" /><span className="visually-hidden">Sample cost </span><span className="activity-cost-value">{costs.length ? `${Math.round(cost).toLocaleString('en-US')} ms` : '—'}</span>
    </span>
  </>
}

/** Why the monitor cannot show the server now, and what to do: one document-level message, never a modal. A sample that
 *  failed is not one of them: the figures stay, and the header's Stale chip says why. */
function Banner({ notice, documentId, login, version, edition }: { readonly notice: MonitorNotice | undefined; readonly documentId: string; readonly login?: string; readonly version?: string; readonly edition?: number }) {
  const { activity, commands } = useWorkbench()
  const [copied, setCopied] = useState<boolean>()
  const retry: ErrorAction = { label: 'Retry', run: () => activity.retry(documentId) }
  // The banner goes away once the server is back: the focus stays with this page.
  const reconnect: ErrorAction = { label: 'Reconnect…', run: () => void commands.execute('connection.reconnect', { keepFocus: true }, 'toolbar') }
  // Every banner is the kit's InlineError with the same class, so all of them have the same inset in the same box.
  switch (notice?.kind) {
    case undefined: return null
    case 'lost': return <InlineError className="activity-banner" inline message={notice.message ?? 'The SQL backend stopped, so the monitor stopped with it.'} code={notice.code}
      actions={[reconnect]} />
    case 'disconnected': return <InlineError className="activity-banner" inline role="status" copy={false} icon="debug-disconnect" message="The server was disconnected. Reconnect to it to continue monitoring." actions={[reconnect]} />
    case 'ended': return <InlineError className="activity-banner" inline message={notice.message} code={notice.code} actions={[retry]} />
    case 'permission': {
      const major = version ? Number.parseInt(version, 10) : undefined, permission = serverStatePermission(Number.isFinite(major) ? major : undefined, edition)
      const copy: ErrorAction[] = login ? [{ label: 'Copy GRANT statement', run: () => { void window.varia.writeClipboardText(grantStatement(login, major, edition)).then(result => setCopied(result.ok), () => setCopied(false)) } }] : []
      return <InlineError className="activity-banner" inline role="status" code="PERMISSION_DENIED" message={`Activity Monitor needs ${permission} to show server activity and other sessions.`} actions={[...copy, retry]}>
        {copied !== undefined && <p className="activity-note" role="status">{copied ? 'GRANT statement copied. Varia never runs it.' : 'The statement could not be copied.'}</p>}
      </InlineError>
    }
    // A server the monitor does not cover: nothing a Retry could change.
    case 'unavailable': return <InlineError className="activity-banner" inline role="status" copy={false} message={notice.message} />
  }
}

/** The eight tiles: SSMS's four charts first. Activating one expands its chart below. */
function Tiles({ documentId, connectionId, server, state, handle, readings, snapshot }: { readonly documentId: string; readonly connectionId?: string; readonly server: string; readonly state: MonitorState; readonly handle: LiveHandle; readonly readings: readonly TileReading[]; readonly snapshot: LiveSnapshot }) {
  const { activity, commands, connections } = useWorkbench()
  const connectionLive = useServiceSelector(connections, () => !!connectionId && connections.isLiveSqlServer(connectionId))
  const [announcement, setAnnouncement] = useState<Announcement>()
  // A crossing is said once, when it happens; a tile that calms down or stays says nothing. The service keeps the tones
  // last shown, so a tab switch, which remounts this view, says nothing again.
  useEffect(() => {
    const said = activity.noteTones(documentId, readings)
    if (said) setAnnouncement(previous => nextAnnouncement(previous, said))
  }, [activity, documentId, readings])
  const notice = monitorNotice(snapshot)
  const missing = notice?.kind === 'permission' ? 'No permission' : notice?.kind === 'unavailable' ? 'Not available' : undefined
  return <section className="activity-tiles" aria-label="Server overview" data-activity-region="tiles">
    {tileSpecs.map((tile, index) => {
      const reading = readings[index], expanded = state.expanded.includes(index), context = missing ?? reading.context
      const hasDeadlocks = tile.secondary.includes('deadlocks') && !!connectionId
      // The caption and figures may be cut in a narrow tile, so the tooltip says the whole tile, as its name does.
      return <div key={tile.caption} className="activity-tile" title={tileName({ ...reading, context })} data-expanded={expanded ? '' : undefined} data-has-deadlocks={hasDeadlocks ? '' : undefined} onClick={event => { if (!(event.target as Element).closest('button')) activity.toggleTile(documentId, index) }}>
        <Tile caption={reading.caption} value={reading.value} unit={reading.unit} drawnUnit={reading.drawnUnit} context={context} brief={missing ?? reading.brief} tone={reading.tone} reserveContext stale={reading.stale}>
          <Sparkline handle={handle} series={tile.series} title={tile.caption} windowMinutes={state.windowMinutes} />
        </Tile>
        {hasDeadlocks && (
          <button
            type="button"
            className="activity-tile-deadlocks"
            aria-label="View Recent Deadlocks"
            disabled={!connectionLive}
            title={connectionLive ? 'View recent deadlocks from system_health' : `Reconnect to ${server} to view its recent deadlocks`}
            onClick={event => {
              event.stopPropagation()
              void commands.execute('deadlocks.recent', { connectionId }, 'toolbar')
            }}>
            <Icon name="deadlock" />
          </button>
        )}
        <button type="button" className="activity-tile-toggle" aria-pressed={expanded} aria-label={`${tile.caption} chart`} title={expanded ? 'Hide the chart' : 'Show the chart'}
          data-activity-focus={index === 0 ? '' : undefined} onClick={() => activity.toggleTile(documentId, index)}>
          <Icon name={expanded ? 'chevron-up' : 'graph-line'} />
        </button>
      </div>
    })}
    {/* Keyed by the announcement, so the same sentence again is a new node, which screen readers speak again. */}
    <p className="visually-hidden" role="status" aria-live="polite">{announcement && <span key={announcement.id}>{announcement.text}</span>}</p>
  </section>
}

/** A ring view for a series charted in another unit than it is sent in (wait ms per second as tasks). */
function useChartHandle(handle: LiveHandle, factor: number) {
  return useMemo(() => ({
    ring: (probe: LiveProbeId): RingReader | undefined => { const ring = handle.ring(probe); return ring && scaledRing(ring, factor) },
    onTick: handle.onTick.bind(handle),
    onRings: handle.onRings.bind(handle),
    getSnapshot: handle.getSnapshot.bind(handle),
    subscribe: handle.subscribe.bind(handle)
  }) satisfies ChartSource, [handle, factor])
}

function Sparkline({ handle, series, title, windowMinutes }: { readonly handle: LiveHandle; readonly series: string; readonly title: string; readonly windowMinutes: number }) {
  const { scale, factor } = chartScaleOf(series)
  const chartHandle = useChartHandle(handle, factor)
  const entries = useMemo<ChartSeries[]>(() => [{ index: seriesIndex(series), label: title, color: chartSeriesColors[0], style: 'area' }], [series, title])
  const chartWindow = useMemo(() => ({ spanMs: windowMinutes * 60_000, end: 'live' as const }), [windowMinutes])
  return <LiveChart handle={chartHandle} probe={overviewProbe} title={title} series={entries} scale={scale} window={chartWindow} variant="sparkline" labels="none" surface="tile.background" className="activity-sparkline" />
}

/** The expanded charts, any number of them: each row keeps a chart's floor (styles.css reads --activity-chart-rows), so
 *  the charts never shrink into the panes; a document too short for all of them scrolls. */
function Charts({ count, children }: { readonly count: number; readonly children: ReactNode }) {
  const box = useRef<HTMLElement>(null)
  const [rows, setRows] = useState(1)
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const view = element.ownerDocument.defaultView ?? window
    const measure = () => setRows(gridRows(count, view.getComputedStyle(element).gridTemplateColumns))
    measure()
    const watch = observeResize(element, measure)
    return () => watch.dispose()
  }, [count])
  return <section ref={box} className="activity-charts" aria-label="Charts" data-activity-region="charts" style={{ '--activity-chart-rows': rows } as CSSProperties}>{children}</section>
}

/** A tile's chart, expanded: its value and secondary series over the window, with axes, the linked crosshair and "View as
 *  table" (its last 60 samples). */
function ExpandedChart({ index, handle, state, link }: { readonly index: number; readonly handle: LiveHandle; readonly state: MonitorState; readonly link: ChartLink }) {
  const { activity } = useWorkbench()
  const tile = tileSpecs[index]
  const { scale, factor } = chartScaleOf(tile.series)
  const chartHandle = useChartHandle(handle, factor)
  // Secondary series in the same unit share the axis (read and write latency do not share Database I/O's MB/s).
  const series = useMemo<ChartSeries[]>(() => [tile.series, ...tile.secondary.filter(id => chartScaleOf(id).scale.unit === scale.unit && chartScaleOf(id).factor === factor)]
    .map((id, at) => ({ index: seriesIndex(id), label: seriesSpecs[id]!.label, color: chartSeriesColors[at % chartSeriesColors.length], style: at === 0 ? 'area' : 'line' })), [tile, scale.unit, factor])
  const chartWindow = useMemo(() => ({ spanMs: state.windowMinutes * 60_000, end: 'live' as const }), [state.windowMinutes])
  const [tableShown, setTableShown] = useState(false)
  const [caption, setCaption] = useState<HTMLElement | null>(null)
  const headerToggle = useRef<HTMLButtonElement>(null)
  return <div className="activity-chart">
    <div className="activity-chart-head">
      <h2 className="activity-chart-title" title={tile.caption}>{tile.caption}</h2>
      <span ref={setCaption} className="activity-chart-caption" />
      <ChartTableToggle ref={headerToggle} shown={tableShown} onToggle={() => setTableShown(!tableShown)} />
      <button type="button" className="activity-chart-close" aria-label={`Hide the ${tile.caption} chart`} title="Hide the chart" onClick={() => activity.toggleTile(state.id, index)}><Icon name="close" /></button>
    </div>
    <LiveChart handle={chartHandle} probe={overviewProbe} title={tile.caption} series={series} scale={scale} window={chartWindow} labels="axes" surface="tile.background" link={link} tableRows={60} tableShown={tableShown} tableToggle={false} headerToggle={headerToggle} captionSlot={caption} className="activity-chart-plot" />
  </div>
}

/** The panes: one slot, or two side by side (stacked in a narrow document) with a splitter between them. */
function Panes({ state, ring, handle, snapshot }: { readonly state: MonitorState; readonly ring: RingReader | undefined; readonly handle: LiveHandle; readonly snapshot: LiveSnapshot }) {
  const { activity } = useWorkbench()
  const box = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  const [height, setHeight] = useState(0)
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return
    const measure = () => { setWide(element.clientWidth >= sideBySideWidth); setHeight(element.clientHeight) }
    measure()
    const watch = observeResize(element, measure)
    return () => watch.dispose()
  }, [])
  const orientation = wide ? 'row' : 'column'
  const floor = paneFloor(useSyncExternalStore(onScrollbarSize, scrollbarSize))
  const { minimum, maximum } = splitRange(wide ? undefined : height, floor)
  const within = (ratio: number) => Math.min(maximum, Math.max(minimum, ratio)), ratio = within(state.splitRatio)
  // A stopped monitor counts nothing: the ring still holds its last sample.
  const blocked = snapshot.status === 'ended' || snapshot.status === 'lost' ? 0 : latestValue(ring, 'blockedSessions')
  const drag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const element = box.current
    if (!element || event.button !== 0) return
    event.preventDefault()
    const bounds = element.getBoundingClientRect()
    followPointerDrag(event.currentTarget, event.pointerId, moved => activity.setSplitRatio(state.id, within(wide ? (moved.clientX - bounds.left) / bounds.width : (moved.clientY - bounds.top) / bounds.height)))
  }
  const splitterKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === (wide ? 'ArrowLeft' : 'ArrowUp') ? -splitLimits.step : event.key === (wide ? 'ArrowRight' : 'ArrowDown') ? splitLimits.step : undefined
    const jump = event.key === 'Home' ? minimum : event.key === 'End' ? maximum : undefined
    if (step === undefined && jump === undefined) return
    event.preventDefault()
    activity.setSplitRatio(state.id, jump ?? within(ratio + step!))
  }
  const reset = () => activity.setSplitRatio(state.id, within(splitLimits.default))
  const first = Math.round(ratio * 1000) / 10
  // Stacked, each pane keeps its own floor and both together a larger one, which leaves the splitter room to move; side by
  // side they share the height.
  const style = !state.split ? undefined : wide ? { gridTemplateColumns: `minmax(0, ${first}fr) auto minmax(0, ${100 - first}fr)` }
    : { gridTemplateRows: `minmax(${floor}px, ${first}fr) auto minmax(${floor}px, ${100 - first}fr)`, flexBasis: stackedPanes.comfortable, minHeight: stackedPanes.both }
  return <div ref={box} className="activity-panes" data-orientation={orientation} data-split={state.split ? '' : undefined} style={style}>
    <Pane state={state} slot="primary" blocked={blocked} handle={handle} snapshot={snapshot} />
    {state.split && <>
      <div className="varia-sash activity-splitter" role="separator" tabIndex={0} aria-orientation={wide ? 'vertical' : 'horizontal'} aria-label="Resize the panes"
        aria-valuemin={Math.round(minimum * 100)} aria-valuemax={Math.round(maximum * 100)} aria-valuenow={Math.round(ratio * 100)}
        title="Drag to resize · Double-click to reset" onPointerDown={drag} onKeyDown={splitterKey} onDoubleClick={reset} />
      <Pane state={state} slot="secondary" blocked={blocked} handle={handle} snapshot={snapshot} />
    </>}
  </div>
}

/** One pane slot: a tab per pane (the badge on Blocking counts blocked sessions), and the chosen pane's body. */
function Pane({ state, slot, blocked, handle, snapshot }: { readonly state: MonitorState; readonly slot: PaneSlot; readonly blocked: number; readonly handle: LiveHandle; readonly snapshot: LiveSnapshot }) {
  const { activity } = useWorkbench()
  const facts = useSyncExternalStore(activity.facts.subscribe, () => activity.factsOf(state.id))
  const list = useRef<HTMLDivElement>(null)
  const current = state[slot], base = `activity-${state.id}-${slot}`
  const choose = (pane: ActivityPane, focus: boolean) => {
    activity.setPane(state.id, slot, pane)
    if (focus) list.current?.querySelector<HTMLElement>(`[data-activity-pane="${pane}"]`)?.focus()
  }
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = activityPanes.indexOf(current), last = activityPanes.length - 1
    const next = event.key === 'ArrowRight' ? Math.min(last, at + 1) : event.key === 'ArrowLeft' ? Math.max(0, at - 1) : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined
    if (next === undefined) return
    event.preventDefault()
    choose(activityPanes[next], true)
  }
  return <section className="activity-pane" aria-label={slot === 'primary' ? 'First pane' : 'Second pane'} data-activity-region={slot}>
    <ScrollStrip className="activity-pane-tabs" role="group" label={slot === 'primary' ? 'First pane tabs' : 'Second pane tabs'} chosen='[role="tab"][aria-selected="true"]'>
      <div ref={list} className="activity-pane-tablist" role="tablist" aria-label={slot === 'primary' ? 'First pane' : 'Second pane'} onKeyDown={keyDown}>
        {activityPanes.map(pane => <button key={pane} type="button" role="tab" className="page-tab" id={`${base}-${pane}`} data-activity-pane={pane} aria-selected={pane === current} aria-controls={`${base}-panel`}
          tabIndex={pane === current ? 0 : -1} onClick={() => choose(pane, false)}>
          <TabLabel text={paneSpecs[pane].title} />
          {/* Its room is always there, so blocking that starts or ends moves no tab. */}
          {paneSpecs[pane].badge === 'blocked' && <span className="activity-tab-count">{blocked > 0 && <StatusPill tone="critical" size="small" icon={null} label={blocked > 99 ? '99+' : String(Math.round(blocked))} title={`${Math.round(blocked).toLocaleString('en-US')} blocked sessions`} />}</span>}
        </button>)}
      </div>
    </ScrollStrip>
    <div className="activity-pane-body" role="tabpanel" id={`${base}-panel`} aria-labelledby={`${base}-${current}`}>
      {current === 'processes' && <ProcessesPane state={state} handle={handle} snapshot={snapshot} facts={facts} labelledBy={`${base}-${current}`} />}
      {(current === 'blocking' || current === 'activeQueries') && <SessionTablePane key={current} table={current} state={state} handle={handle} snapshot={snapshot} />}
      {current === 'waits' && <WaitsPane state={state} handle={handle} snapshot={snapshot} />}
      {current === 'fileIo' && <FileIoPane state={state} handle={handle} snapshot={snapshot} />}
      {current === 'recentQueries' && <RecentQueriesPane state={state} handle={handle} snapshot={snapshot} />}
      {current === 'tempdbMemory' && <TempDbMemoryPane state={state} handle={handle} snapshot={snapshot} />}
      {pendingPanes.includes(current) && <EmptyState icon="pulse" title={paneSpecs[current].title} detail={pendingPaneNote(current)} />}
    </div>
  </section>
}
