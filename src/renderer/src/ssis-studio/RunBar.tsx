// Calm Pro Local Execution Bar & collapsible Build & Execution Output / Problems Dock (PR 5B + PR 7G).
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useEffect, useMemo, useState } from 'react'
import type {
  SsisExecutionLogEntry,
  SsisExecutionLogLevel,
  SsisExecutionStatus
} from '../../../shared/ssis-studio/execution'
import type { SsisDiagnosticItem } from '../../../shared/ssis-studio/diagnostics'
import type { SsisPerfSnapshot } from '../../../shared/ssis-studio/perf'
import type { IconId } from '../../../shared/icons'
import Icon from '../Icon'
import ProblemsPanel from './ProblemsPanel'
import ExecutionTimelineDock from './ExecutionTimelineDock'

export type ExecutionDockTab = 'output' | 'problems' | 'timeline'

export interface RunBarProps {
  readonly status: SsisExecutionStatus
  readonly startedAtMs?: number
  readonly elapsedMs?: number
  readonly selectedCount: number
  readonly selectedLabel?: string
  readonly pauseAtStart: boolean
  readonly outputOpen: boolean
  readonly activeDockTab?: ExecutionDockTab
  readonly errorCount: number
  readonly warningCount: number
  readonly problemErrorCount?: number
  readonly problemWarningCount?: number
  readonly problemInfoCount?: number
  readonly validating?: boolean
  readonly validateDisabledReason?: string
  readonly disabledReason?: string
  readonly hasPerfMetrics?: boolean
  readonly heatMapEnabled?: boolean
  readonly perfIsLive?: boolean
  readonly perfSourceLabel?: string
  readonly onToggleHeatMap?: () => void
  readonly onOpenImportSsisDb?: () => void
  readonly onToggleTimeline?: () => void
  readonly onRunPackage: () => void
  readonly onRunSelected: () => void
  readonly onValidatePackage?: () => void
  readonly onTogglePauseAtStart: () => void
  readonly onStop: () => void
  readonly onToggleOutput: () => void
  readonly onToggleProblems?: () => void
}

export interface ExecutionOutputDockProps {
  readonly open: boolean
  readonly activeTab?: ExecutionDockTab
  readonly onSelectTab?: (tab: ExecutionDockTab) => void
  readonly status: SsisExecutionStatus
  readonly packageName: string
  readonly ssisHostPid?: number
  readonly scriptProxyPid?: number
  readonly entries: readonly SsisExecutionLogEntry[]
  readonly errorCount: number
  readonly warningCount: number
  readonly droppedCount: number
  readonly summary?: string
  readonly linterDiagnostics?: readonly SsisDiagnosticItem[]
  readonly validationDiagnostics?: readonly SsisDiagnosticItem[]
  readonly linting?: boolean
  readonly validating?: boolean
  readonly lintError?: string
  readonly validationSummary?: string
  readonly validationStatus?: 'idle' | 'succeeded' | 'failed' | 'cancelled' | 'unsupported'
  readonly validationMode?: 'package' | 'project'
  readonly validationElapsedMs?: number
  readonly lintConfigLoaded?: boolean
  readonly diagnosticsTruncated?: boolean
  readonly validateDisabledReason?: string
  readonly perfSnapshot?: SsisPerfSnapshot | null
  readonly selectedNodeId?: string | null
  readonly heatMapEnabled?: boolean
  readonly onToggleHeatMap?: () => void
  readonly onOpenImportSsisDb?: () => void
  readonly onClearPerf?: () => void
  readonly onSelectPerfNode?: (nodeId: string, surface: 'controlFlow' | 'dataFlow', dataFlowTaskId?: string) => void
  readonly onRefreshLint?: () => void
  readonly onValidatePackage?: () => void
  readonly onClearValidation?: () => void
  readonly onJumpToDiagnostic?: (diagnostic: SsisDiagnosticItem) => void
  readonly onClear: () => void
  readonly onClose: () => void
}

export type OutputFilter = 'all' | 'error' | 'warning' | 'info' | 'rows'

export function formatElapsed(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms))
  const totalTenths = Math.floor(clamped / 100)
  const tenths = totalTenths % 10
  const totalSec = Math.floor(totalTenths / 10)
  const secs = totalSec % 60
  const mins = Math.floor(totalSec / 60)
  const pad2 = (n: number) => (n < 10 ? `0${n}` : `${n}`)
  return `${pad2(mins)}:${pad2(secs)}.${tenths}`
}

export function formatLogTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '--:--:--'
  const pad2 = (n: number) => (n < 10 ? `0${n}` : `${n}`)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

function statusChipInfo(status: SsisExecutionStatus): { readonly label: string; readonly tone: string; readonly icon: IconId; readonly spin?: boolean } {
  switch (status) {
    case 'starting': return { label: 'Starting', tone: 'info', icon: 'loading', spin: true }
    case 'paused': return { label: 'Paused', tone: 'warn', icon: 'debug-pause' }
    case 'running': return { label: 'Running', tone: 'accent', icon: 'loading', spin: true }
    case 'succeeded': return { label: 'Succeeded', tone: 'ok', icon: 'pass' }
    case 'failed': return { label: 'Failed', tone: 'err', icon: 'error' }
    case 'cancelled': return { label: 'Cancelled', tone: 'neutral', icon: 'circle-slash' }
    default: return { label: 'Idle', tone: 'neutral', icon: 'circle-outline' }
  }
}

export default function RunBar({
  status,
  startedAtMs,
  elapsedMs,
  selectedCount,
  selectedLabel,
  pauseAtStart,
  outputOpen,
  activeDockTab = 'output',
  errorCount,
  warningCount,
  problemErrorCount = 0,
  problemWarningCount = 0,
  problemInfoCount = 0,
  validating = false,
  validateDisabledReason,
  disabledReason,
  hasPerfMetrics = false,
  heatMapEnabled = false,
  perfIsLive = false,
  perfSourceLabel,
  onToggleHeatMap,
  onOpenImportSsisDb,
  onToggleTimeline,
  onRunPackage,
  onRunSelected,
  onValidatePackage,
  onTogglePauseAtStart,
  onStop,
  onToggleOutput,
  onToggleProblems
}: RunBarProps) {
  const isActive = status === 'starting' || status === 'paused' || status === 'running'
  const [liveNow, setLiveNow] = useState(() => Date.now())

  useEffect(() => {
    if (!isActive || startedAtMs === undefined) return
    setLiveNow(Date.now())
    const handle = setInterval(() => setLiveNow(Date.now()), 200)
    return () => clearInterval(handle)
  }, [isActive, startedAtMs])

  const shownElapsedMs = isActive && startedAtMs !== undefined
    ? Math.max(0, liveNow - startedAtMs)
    : (elapsedMs ?? 0)
  const chip = statusChipInfo(status)

  const runBlocked = isActive || !!disabledReason
  const subsetBlocked = runBlocked || selectedCount === 0
  const effectiveValidateDisabledReason = validateDisabledReason ?? disabledReason
  const validateBlocked = isActive || validating || !!effectiveValidateDisabledReason
  const subsetTitle = disabledReason
    ? disabledReason
    : selectedCount === 0
      ? 'Select a container or Ctrl+Click one or more Control Flow tasks to run a subset'
      : selectedLabel
        ? `Run selected: ${selectedLabel}`
        : `Run ${selectedCount} selected executable${selectedCount === 1 ? '' : 's'} in memory without modifying .dtsx`

  const problemsOpen = outputOpen && activeDockTab === 'problems'
  const timelineOpen = outputOpen && activeDockTab === 'timeline'
  const execOutputOpen = outputOpen && activeDockTab === 'output'
  const totalProblems = problemErrorCount + problemWarningCount + problemInfoCount

  return <div className="ssis-run-bar" role="toolbar" aria-label="Local SSIS execution controls">
    <button
      type="button"
      className="ui-button primary ssis-run-btn"
      disabled={runBlocked}
      title={disabledReason ?? 'Execute the full package locally in memory via Varia.SsisHost'}
      onClick={onRunPackage}
    >
      <Icon name="play" />
      <span>Run Package</span>
    </button>

    <button
      type="button"
      className="ui-button ssis-run-btn"
      data-control-variant="secondary"
      disabled={subsetBlocked}
      title={subsetTitle}
      onClick={onRunSelected}
    >
      <Icon name="play" />
      <span>{selectedCount > 0 ? `Run Selected (${selectedCount})` : 'Run Selected'}</span>
    </button>

    {onValidatePackage && <button
      type="button"
      className="ui-button ssis-run-btn ssis-validate-btn"
      data-control-variant="secondary"
      disabled={validateBlocked}
      title={effectiveValidateDisabledReason ?? 'Validate this package via Windows SSIS COM Executable.Validate(...) without executing tasks'}
      onClick={onValidatePackage}
    >
      <Icon name={validating ? 'loading' : 'verified'} spin={validating} />
      <span>{validating ? 'Validating...' : 'Validate Package'}</span>
    </button>}

    <button
      type="button"
      className={`ui-button ssis-run-btn${pauseAtStart ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={pauseAtStart}
      disabled={isActive}
      title="Pause before the first task and surface Varia.SsisHost & .NET Script Proxy PIDs for debugger attach"
      onClick={onTogglePauseAtStart}
    >
      <Icon name="debug-pause" />
      <span>Pause at Start</span>
    </button>

    <button
      type="button"
      className="ui-button ssis-run-btn ssis-stop-btn"
      data-control-variant="secondary"
      disabled={!isActive}
      title="Stop active local SSIS execution (CANCEL)"
      onClick={onStop}
    >
      <Icon name="debug-stop" />
      <span>Stop</span>
    </button>

    <span className="ssis-bar-sep" aria-hidden="true" />

    <span className={`ssis-pill ${chip.tone} ssis-run-status-chip`} role="status" aria-live="polite">
      <Icon name={chip.icon} spin={chip.spin} />
      <span>{chip.label}</span>
    </span>

    {(isActive || (elapsedMs !== undefined && status !== 'idle')) && <span
      className="ssis-run-timer"
      aria-label="Execution elapsed time"
      data-testid="ssis-run-elapsed"
    >
      <Icon name="watch" />
      <span>{formatElapsed(shownElapsedMs)}</span>
    </span>}

    <div className="ssis-bar-spacer" />

    {onToggleHeatMap && <button
      type="button"
      className={`ui-button ssis-run-btn ssis-heatmap-pill${heatMapEnabled ? (hasPerfMetrics ? ' is-pressed is-heat-active' : ' is-pressed') : ''}`}
      data-control-variant="secondary"
      aria-pressed={heatMapEnabled}
      title={hasPerfMetrics
        ? `Toggle performance Heat Map overlay on canvas (${perfSourceLabel ?? 'Performance Metrics'})`
        : heatMapEnabled
          ? 'Heat Map armed — metrics will overlay live as soon as the package runs or an SSISDB run is imported'
          : 'Enable Heat Map overlay (arms live telemetry for the next local run or imported SSISDB run)'}
      onClick={onToggleHeatMap}
    >
      <Icon name="graph-line" />
      <span>Heat Map</span>
      {hasPerfMetrics && perfSourceLabel && <span className={`ssis-sub-tab-count ssis-run-source-badge${perfIsLive ? ' is-live' : ''}`}>{perfSourceLabel}</span>}
    </button>}

    {onOpenImportSsisDb && <button
      type="button"
      className="ui-button ssis-run-btn ssis-run-compactable"
      data-control-variant="secondary"
      aria-label="Import SSISDB Run"
      title="Import historical execution telemetry and baselines from a connected SSISDB catalog"
      onClick={onOpenImportSsisDb}
    >
      <Icon name="history" />
      <span className="ssis-run-compact-label">Import SSISDB</span>
    </button>}

    {onToggleTimeline && <button
      type="button"
      className={`ui-button ssis-run-btn${timelineOpen ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={timelineOpen}
      title="Toggle Execution Timeline (Parallel Container Gantt)"
      onClick={onToggleTimeline}
    >
      <Icon name="graph" />
      <span>Timeline</span>
    </button>}

    {onToggleProblems && <button
      type="button"
      className={`ui-button ssis-run-btn ssis-run-compactable${problemsOpen ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={problemsOpen}
      aria-label="Problems"
      title="Toggle Problems panel (Offline Linter & Validate Package diagnostics)"
      onClick={onToggleProblems}
    >
      <Icon name="warning" />
      <span className="ssis-run-compact-label">Problems</span>
      {problemErrorCount > 0 && <span className="ssis-sub-tab-count is-err" title={`${problemErrorCount} ${problemErrorCount === 1 ? 'error' : 'errors'}`}>{problemErrorCount}</span>}
      {problemWarningCount > 0 && <span className="ssis-sub-tab-count is-warn" title={`${problemWarningCount} ${problemWarningCount === 1 ? 'warning' : 'warnings'}`}>{problemWarningCount}</span>}
      {problemErrorCount === 0 && problemWarningCount === 0 && totalProblems > 0 && <span className="ssis-sub-tab-count" title={`${problemInfoCount} info`}>{totalProblems}</span>}
    </button>}

    <button
      type="button"
      className={`ui-button ssis-run-btn ssis-run-compactable${execOutputOpen ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={execOutputOpen}
      aria-label="Build & Execution Output"
      title="Toggle Build & Execution Output dock"
      onClick={onToggleOutput}
    >
      <Icon name="output" />
      <span className="ssis-run-compact-label">Output</span>
      {errorCount > 0 && <span className="ssis-sub-tab-count is-err" title={`${errorCount} ${errorCount === 1 ? 'error' : 'errors'}`}>{errorCount}</span>}
      {warningCount > 0 && <span className="ssis-sub-tab-count is-warn" title={`${warningCount} ${warningCount === 1 ? 'warning' : 'warnings'}`}>{warningCount}</span>}
    </button>
  </div>
}

function matchesFilter(level: SsisExecutionLogLevel, filter: OutputFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'info') return level === 'info' || level === 'progress'
  return level === filter
}

export function ExecutionOutputDock({
  open,
  activeTab = 'output',
  onSelectTab,
  status,
  packageName,
  ssisHostPid,
  scriptProxyPid,
  entries,
  errorCount,
  warningCount,
  droppedCount,
  summary,
  linterDiagnostics = [],
  validationDiagnostics = [],
  linting = false,
  validating = false,
  lintError,
  validationSummary,
  validationStatus = 'idle',
  validationMode,
  validationElapsedMs,
  lintConfigLoaded = false,
  diagnosticsTruncated = false,
  validateDisabledReason,
  perfSnapshot = null,
  selectedNodeId = null,
  heatMapEnabled = false,
  onToggleHeatMap,
  onOpenImportSsisDb,
  onClearPerf,
  onSelectPerfNode,
  onRefreshLint,
  onValidatePackage,
  onClearValidation,
  onJumpToDiagnostic,
  onClear,
  onClose
}: ExecutionOutputDockProps) {
  const [filter, setFilter] = useState<OutputFilter>('all')
  const [search, setSearch] = useState('')
  const [internalTab, setInternalTab] = useState<ExecutionDockTab>(activeTab)

  useEffect(() => {
    setInternalTab(activeTab)
  }, [activeTab])

  const currentTab = onSelectTab ? activeTab : internalTab
  const selectTab = (tab: ExecutionDockTab) => {
    if (onSelectTab) onSelectTab(tab)
    else setInternalTab(tab)
  }

  const rowEventCount = useMemo(
    () => entries.reduce((acc, e) => acc + (e.level === 'rows' ? 1 : 0), 0),
    [entries]
  )
  const infoEventCount = useMemo(
    () => entries.reduce((acc, e) => acc + (e.level === 'info' || e.level === 'progress' ? 1 : 0), 0),
    [entries]
  )

  const problemCounts = useMemo(() => {
    let errors = 0
    let warnings = 0
    let total = 0
    for (const d of validationDiagnostics) {
      total++
      if (d.severity === 'error') errors++
      else if (d.severity === 'warning') warnings++
    }
    for (const d of linterDiagnostics) {
      total++
      if (d.severity === 'error') errors++
      else if (d.severity === 'warning') warnings++
    }
    return { total, errors, warnings }
  }, [linterDiagnostics, validationDiagnostics])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return entries.filter(entry => {
      if (!matchesFilter(entry.level, filter)) return false
      if (!q) return true
      return entry.source.toLowerCase().includes(q) || entry.message.toLowerCase().includes(q)
    })
  }, [entries, filter, search])

  if (!open) return null

  return <section
    className={`ssis-exec-output-dock${currentTab === 'timeline' ? ' is-timeline' : ''}`}
    aria-label={currentTab === 'problems' ? 'Problems' : currentTab === 'timeline' ? 'Execution Timeline' : 'Build & Execution Output'}
  >
    <div className="ssis-exec-output-bar">
      <div className="ssis-dock-tabs" role="tablist" aria-label="Bottom dock views">
        <button
          type="button"
          role="tab"
          aria-selected={currentTab === 'output'}
          className={`ssis-dock-tab${currentTab === 'output' ? ' is-active' : ''}`}
          onClick={() => selectTab('output')}
        >
          <Icon name="output" />
          <span>Build &amp; Execution Output</span>
          {errorCount > 0 && <span className="ssis-sub-tab-count is-err">{errorCount}</span>}
          {warningCount > 0 && <span className="ssis-sub-tab-count is-warn">{warningCount}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={currentTab === 'problems'}
          className={`ssis-dock-tab${currentTab === 'problems' ? ' is-active' : ''}`}
          onClick={() => selectTab('problems')}
        >
          <Icon name="warning" />
          <span>Problems</span>
          {problemCounts.errors > 0 && <span className="ssis-sub-tab-count is-err">{problemCounts.errors}</span>}
          {problemCounts.warnings > 0 && <span className="ssis-sub-tab-count is-warn">{problemCounts.warnings}</span>}
          {problemCounts.errors === 0 && problemCounts.warnings === 0 && problemCounts.total > 0 && <span className="ssis-sub-tab-count">{problemCounts.total}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={currentTab === 'timeline'}
          className={`ssis-dock-tab${currentTab === 'timeline' ? ' is-active' : ''}`}
          onClick={() => selectTab('timeline')}
        >
          <Icon name="graph" />
          <span>Timeline</span>
          {perfSnapshot?.isLive && <span className="ssis-sub-tab-count is-live">Live</span>}
          {perfSnapshot && perfSnapshot.spans.length > 0 && <span className="ssis-sub-tab-count">{perfSnapshot.spans.length}</span>}
        </button>
      </div>

      <span className="ssis-exec-output-pkg">{packageName}</span>

      {currentTab === 'output' && <>
        <span className="ssis-bar-sep" aria-hidden="true" />
        <div className="ssis-exec-filter-group" role="tablist" aria-label="Output event filters">
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            className={`ssis-exec-filter-btn${filter === 'all' ? ' is-active' : ''}`}
            onClick={() => setFilter('all')}
          >
            All ({entries.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'error'}
            className={`ssis-exec-filter-btn${filter === 'error' ? ' is-active' : ''}`}
            onClick={() => setFilter('error')}
          >
            Errors ({errorCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'warning'}
            className={`ssis-exec-filter-btn${filter === 'warning' ? ' is-active' : ''}`}
            onClick={() => setFilter('warning')}
          >
            Warnings ({warningCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'info'}
            className={`ssis-exec-filter-btn${filter === 'info' ? ' is-active' : ''}`}
            onClick={() => setFilter('info')}
          >
            Info ({infoEventCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'rows'}
            className={`ssis-exec-filter-btn${filter === 'rows' ? ' is-active' : ''}`}
            onClick={() => setFilter('rows')}
          >
            Row Counts ({rowEventCount})
          </button>
        </div>

        <div className="ssis-bar-spacer" />

        {ssisHostPid !== undefined && <span className="ssis-exec-meta-pid">
          Host PID {ssisHostPid}{scriptProxyPid !== undefined ? ` · Proxy PID ${scriptProxyPid}` : ''}
        </span>}

        <div className="ssis-exec-search-box">
          <Icon name="filter" />
          <input
            type="search"
            aria-label="Filter execution output"
            placeholder="Filter events…"
            value={search}
            onChange={event => setSearch(event.target.value)}
          />
        </div>

        <button
          type="button"
          className="ui-button icon-button"
          title="Clear execution output"
          aria-label="Clear execution output"
          disabled={entries.length === 0}
          onClick={onClear}
        >
          <Icon name="clear-all" />
        </button>
      </>}

      {(currentTab === 'problems' || currentTab === 'timeline') && <div className="ssis-bar-spacer" />}

      <button
        type="button"
        className="ui-button icon-button"
        title="Hide dock"
        aria-label="Hide Build & Execution Output"
        onClick={onClose}
      >
        <Icon name="chevron-down" />
      </button>
    </div>

    {currentTab === 'timeline' ? <ExecutionTimelineDock
      snapshot={perfSnapshot}
      selectedNodeId={selectedNodeId}
      heatMapEnabled={heatMapEnabled}
      onToggleHeatMap={onToggleHeatMap}
      onOpenImportSsisDb={onOpenImportSsisDb}
      onClear={onClearPerf}
      onSelectNode={onSelectPerfNode}
    /> : currentTab === 'problems' ? <ProblemsPanel
      packageName={packageName}
      linterDiagnostics={linterDiagnostics}
      validationDiagnostics={validationDiagnostics}
      linting={linting}
      validating={validating}
      lintError={lintError}
      validationSummary={validationSummary}
      validationStatus={validationStatus}
      validationMode={validationMode}
      validationElapsedMs={validationElapsedMs}
      configLoaded={lintConfigLoaded}
      truncated={diagnosticsTruncated}
      validateDisabledReason={validateDisabledReason}
      onRefreshLint={onRefreshLint ?? (() => {})}
      onValidatePackage={onValidatePackage ?? (() => {})}
      onClearValidation={onClearValidation}
      onJumpToDiagnostic={onJumpToDiagnostic ?? (() => {})}
    /> : <div className="ssis-exec-output-body" role="log" aria-live="polite">
      {droppedCount > 0 && <div className="ssis-exec-log-row is-warning">
        <span className="ssis-exec-log-ts">--:--:--</span>
        <span className="ssis-exec-log-lvl">WARN</span>
        <span className="ssis-exec-log-src">Varia.SsisHost</span>
        <span className="ssis-exec-log-msg">Bounded event queue throttled {droppedCount.toLocaleString()} burst info/progress events.</span>
      </div>}

      {filtered.length === 0 ? <div className="ssis-exec-output-empty">
        {entries.length === 0
          ? (summary || (status === 'idle' ? 'Run the package or selected tasks to stream live IDTSEvents and Data Flow row counts here.' : 'Waiting for execution events…'))
          : 'No execution events match the active filter.'}
      </div> : filtered.map(entry => <div
        key={`${entry.seq}:${entry.timestamp}`}
        className={`ssis-exec-log-row is-${entry.level}`}
      >
        <span className="ssis-exec-log-ts">{formatLogTime(entry.timestamp)}</span>
        <span className="ssis-exec-log-lvl">{entry.level.toUpperCase()}</span>
        <span className="ssis-exec-log-src" title={entry.source}>{entry.source}</span>
        <span className="ssis-exec-log-msg">
          {entry.message}
          {entry.rows !== undefined && <span className="ssis-exec-log-rows">{entry.rows.toLocaleString()} rows</span>}
        </span>
      </div>)}
    </div>}
  </section>
}
