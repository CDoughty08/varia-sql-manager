import { Fragment, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { QueryMultiStatus } from '../../shared/contracts'
import { documentKind, isCustomKind, kindInfo, runsFresh, type QueryTab } from './documents'
import { useConnectionAccent, useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import { useTicker } from './core/useTicker'
import { observeResize } from './core/windows'
import { environmentPreset, environmentTag } from '../../shared/environments'
import { connectionPresets } from '../../shared/theme/connection-colors'
import EnvironmentTag from './EnvironmentTag'
import Icon from './Icon'
import { resolveMultiTargets } from './MultiTargetPopover'
import { queryStatusModel, type MultiQueryStatusTarget, type QueryStatusModel } from './results/query-status'
import type { TabResults } from './results/ResultsService'
import { useRunLook } from './results/use-running-look'
import type { LiveConnection } from './services/connections'
import { liveBigQuerySession, liveQuerySession, type QueryState } from './services/queries'
import { datasetOverride } from './BigQuerySessionChip'
import BigQuerySpendChip from './bigquery/BigQuerySpendChip'
import ConnectedOpenTransactionChip from './OpenTransactionPopover'
import { queryConnectionPresentation } from './query-connection'
import { connectionEdge } from './status-bar-appearance'

const redPresetColor = connectionPresets.find(preset => preset.name === 'red')!.stored
const purplePresetColor = connectionPresets.find(preset => preset.name === 'purple')!.stored

/** Derives the settled multi-server status so local failures (e.g. refuseReadOnly), backend loss, cancel, and timeout never show stale summaries. */
export function deriveMultiStatus(
  running: boolean,
  run: (Pick<TabResults, 'status' | 'closedFrom' | 'summary'> & { readonly multiSummary?: { readonly status: QueryMultiStatus } }) | undefined,
  query: (Pick<QueryState, 'error'> & { readonly multiSummary?: { readonly status: QueryMultiStatus } }) | undefined
): QueryMultiStatus | undefined {
  if (running) return undefined
  if (run) {
    const ended = run.status === 'closed' ? (run.closedFrom ?? run.summary?.status) : run.status
    if (ended === 'lost') return 'failed'
    if (run.multiSummary) return run.multiSummary.status
    if (ended === 'failed') return 'failed'
    if (ended === 'cancelled') return 'cancelled'
    if (ended === 'timedOut') return 'timedOut'
  }
  if (query?.error && !query?.multiSummary) return 'failed'
  return query?.multiSummary?.status
}

/** The least width that still shows some of a fact's name, the separator it draws before that included. */
function leastWidth(fact: Element): number {
  const separator = getComputedStyle(fact, '::before')
  return separator.content === 'none' ? 24 : 28 + (parseFloat(separator.marginLeft) || 0) + (parseFloat(separator.marginRight) || 0)
}

/** Marks the facts squeezed down to a letter or none, so that no separator is left standing for them. */
export function markSqueezed(facts: readonly HTMLElement[]): void {
  const squeezed = facts.map(fact => fact.scrollWidth > fact.clientWidth && fact.clientWidth < leastWidth(fact))
  facts.forEach((fact, index) => fact.toggleAttribute('data-squeezed', squeezed[index]))
}

/** The facts in a row. `facts` names what they show: other ones are measured anew. */
function Segments({ facts, children }: { readonly facts: string; readonly children: ReactNode }) {
  const row = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const segments = [...row.current!.querySelectorAll<HTMLElement>('.query-status-segment')]
    const mark = () => markSqueezed(segments)
    mark()
    const observer = observeResize(segments, mark)
    return () => observer.dispose()
  }, [facts])
  return <span ref={row} className="query-status-segments">{children}</span>
}

interface Props {
  readonly tab: QueryTab
  readonly connection?: LiveConnection
  /** SMO and SqlClient versions, for the tooltip. */
  readonly versions?: string
  /**
   * 'segment' (the default): the window's query's facts in its status bar. 'bar': SSMS's query window status bar,
   * below the query (or above it: Tools › Options › Text Editor › Editor Tab and Status Bar), with the connection's
   * colour as a 3px edge on the side facing the query. Without a query or value to describe it is an empty row of the same
   * height, so the editor area keeps its place.
   */
  readonly variant?: 'segment' | 'bar'
  /**
   * When true on 'segment', collapses the redundant plug icon and "Connected." label visually (keeping the status text
   * accessible for screen readers) so the online backend dot and connection facts read as one calm segment.
   */
  readonly compact?: boolean
}

/**
 * The query's state sentence and its facts (server, login and SPID, database, time, rows), as SSMS's query window status
 * bar shows them; in the window's status bar, only the connection's (the results head says how the run went). A value
 * opened from the results names its kind only. Elapsed time and rows change while a query runs, so only the state
 * sentence is announced. In the bar, the connection's environment tag (PROD) leads the server segment; as a segment it
 * is left out, because the window's status bar already shows it just before, after the backend's state.
 */
export default function QueryStatusBar({ tab, connection, versions, variant = 'segment', compact = false }: Props) {
  const { settings, queries, results, targets, connections: connectionService } = useWorkbench()
  const rememberedTargets = useServiceSnapshot(targets)
  const allConnections = useServiceSnapshot(connectionService)
  const presentation = queryConnectionPresentation(tab, connection, rememberedTargets.find(target => target.id === tab.targetId), allConnections)
  const values = useServiceSnapshot(settings).values
  const query = useServiceSnapshot(queries)[tab.id]
  // One that was sent and is not seen running yet leaves what the bar said before it, also where that was what it waited for.
  const { running, shown, waiting } = useRunLook(tab.id), starting = !!query?.running && !running && !(shown && query.running.gated)
  const current = useServiceSnapshot(results)[tab.id], run = starting ? undefined : current
  const canceling = !!query?.running?.canceling
  // A run that only just started leaves what the bar said before it, so a quick one changes the text once, to its outcome.
  const said = useRef<{ readonly tabId: string; readonly model: QueryStatusModel }>(undefined)
  const saying = useRef<QueryStatusModel>(undefined)
  useLayoutEffect(() => { if (!starting) said.current = saying.current && { tabId: tab.id, model: saying.current } })
  const now = useTicker(running && variant === 'bar', 1000, run?.startedAt)

  const isMulti = !!tab.multiMode
  const multiResolved = isMulti ? resolveMultiTargets(tab, allConnections, rememberedTargets) : []
  const multiEnabled = multiResolved.filter(item => item.target.enabled)
  const multiProdTarget = multiEnabled.find(item => environmentPreset(item.environment) === 'Production')
  const multiProdCount = multiEnabled.filter(item => environmentPreset(item.environment) === 'Production').length
  const effectiveColor = isMulti
    ? (multiProdTarget ? (multiProdTarget.color ?? redPresetColor) : tab.multiMode === 'cross' ? purplePresetColor : multiEnabled.find(item => item.color)?.color)
    : presentation.color
  const accent = useConnectionAccent(effectiveColor)

  const bar = variant === 'bar', top = values['textEditor.statusBar.location'] === 'top'
  const className = bar ? 'query-context query-status-bar' : 'query-status'
  const location = bar ? top ? 'top' : 'bottom' : undefined
  const kind = documentKind(tab)
  if (bar && (!tab.id || isCustomKind(kind))) return <div className="query-status-bar" data-location={location} />
  if (kind !== 'sql') return <div className={className} role="status" aria-label="Query status" data-tone="value" data-location={location}><span>{kindInfo[kind].label}</span></div>

  let model: QueryStatusModel
  if (isMulti) {
    const statusTargets: MultiQueryStatusTarget[] = multiResolved.map(item => {
      const liveState = (item.target.targetId
        ? query?.multiTargets?.find(state => state.targetKey === item.target.targetId)
        : undefined)
        ?? (item.target.connectionId
          ? query?.multiTargets?.find(state => state.connectionId === item.target.connectionId
              && (!item.target.targetId || state.targetKey === item.target.connectionId))
          : undefined)
      return {
        provider: item.target.provider,
        connected: item.live,
        enabled: item.target.enabled,
        ...item.environment ? { environment: item.environment } : {},
        label: item.name,
        ...liveState ? { phase: liveState.phase } : {}
      }
    })
    model = queryStatusModel({
      multiMode: tab.multiMode,
      multiTargets: statusTargets,
      multiStatus: deriveMultiStatus(running || starting, run, query),
      database: tab.database,
      run,
      running,
      canceling,
      waiting,
      now,
      settings: values,
      variant
    })
  } else {
    const session = liveQuerySession(query, presentation.disconnected ? undefined : connection)
    const statusConnection = presentation.server ? { ...connection, server: presentation.server, displayName: presentation.shortLabel, disconnected: presentation.disconnected } : undefined
    // A BigQuery session's own default project or dataset is what applies, so the Dataset segment says that (Session defaults).
    const billing = connection?.options?.provider === 'bigquery' ? connection.options.project : undefined
    const override = connection?.providerId === 'bigquery' && !presentation.disconnected && !runsFresh(tab, values['queryExecution.bigQuery.queryMode']) ? datasetOverride(liveBigQuerySession(query, connection), billing, tab.database) : undefined
    model = queryStatusModel({ connection: statusConnection, database: override?.text ?? tab.database, session, run, running, canceling, waiting, now, settings: values, variant })
  }
  if (running && query?.running?.sqlStops?.some(stop => stop.rollingBack)) model = { ...model, text: 'SQL Server is rolling back…' }
  if (starting && said.current?.tabId === tab.id) model = said.current.model
  saying.current = model

  const quietReady = !bar && compact && model.tone === 'ready'
  const visibleSegments = !quietReady && isMulti
    ? model.segments.filter(segment => !(segment.key === 'server' && segment.text === model.text))
    : model.segments
  const showBarEnvironment = bar && (isMulti ? multiProdCount > 0 : !!environmentTag(presentation.environment))
  const barEnvironment = isMulti ? 'Production' : presentation.environment
  const barEnvironmentAbout = isMulti ? `${multiProdCount} Production ${multiProdCount === 1 ? 'target' : 'targets'}` : undefined

  // It appears as a run opens a transaction, on the side with room, so the facts stay put: before the bar's, which end at
  // the right, and after the segment's, which start beside the connection's dot. A long server name gives way to it.
  const transactionChip = !isMulti && <ConnectedOpenTransactionChip tabId={tab.id} placement={bar && top ? 'below' : 'above'} variant="status" />

  return <div className={className} role="status" aria-label="Query status" data-tone={model.tone} data-location={location} data-compact={quietReady ? 'true' : undefined} data-multi-server={isMulti ? 'true' : undefined} {...connectionEdge(bar ? accent : undefined)} title={[!bar && !quietReady && model.text, model.place, versions].filter(Boolean).join('\n')}>
    <span className={quietReady ? 'query-status-state visually-hidden' : 'query-status-state'}>{!quietReady && <Icon name={model.icon} spin={model.icon === 'loading'} />}<span className="query-status-text">{model.text}</span></span>
    <Segments facts={visibleSegments.map(segment => `${segment.key} ${segment.text}`).join('\n')}>
      {bar && transactionChip}
      {!isMulti && connection?.providerId === 'bigquery' && <BigQuerySpendChip placement={bar && top ? 'below' : 'above'} />}
      {showBarEnvironment && <span className="query-status-environment"><span className="visually-hidden">Environment: </span><EnvironmentTag environment={barEnvironment} place="queryStatus" about={barEnvironmentAbout} /></span>}
      {visibleSegments.map((segment, index) => <Fragment key={segment.key}>
        <span className={`query-status-segment query-status-${segment.key}`} aria-live={segment.key === 'time' || segment.key === 'rows' ? 'off' : undefined}>
          <span className="visually-hidden">{segment.label}: </span>{segment.key === 'login' ? <span className="status-session">{segment.text}</span> : segment.text}
        </span>
        {segment.room !== undefined && index < visibleSegments.length - 1 && <span className="status-spid-room" data-room={segment.room} aria-hidden="true" />}
      </Fragment>)}
    </Segments>
    {!bar && transactionChip}
  </div>
}
