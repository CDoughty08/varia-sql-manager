// Calm Pro Local Execution Bar & collapsible Build & Execution Output / Problems Dock (PR 5B + PR 7G).
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type {
  SsisExecutionStatus,
  SsisNodeExecutionStatus
} from '../../../shared/ssis-studio/execution'
import type { SsisDiagnosticItem } from '../../../shared/ssis-studio/diagnostics'
import type { SsisPerfSnapshot } from '../../../shared/ssis-studio/perf'
import {
  SSIS_TARGET_AUTO_ID,
  buildPortabilityBadge,
  type SsisExecutionTargetDescriptor,
  type SsisExecutionTargetsSnapshot,
  type SsisPortabilityReport
} from '../../../shared/ssis-studio/portability'
import type { IconId } from '../../../shared/icons'
import { windowOf } from '../core/windows'
import ReservedLabel from '../kit/ReservedLabel'
import ResizableDock from '../kit/ResizableDock'
import TabLabel from '../kit/TabLabel'
import type { DockLayoutControl } from './layout/useFlexPanes'
import Icon from '../Icon'
import ProblemsPanel from './ProblemsPanel'
import { allRunStatusLabels, runStatusLabels } from './run-status-labels'
import ToolbarOverflow, { overflowItem } from './ToolbarOverflow'
import ExecutionTimelineDock from './ExecutionTimelineDock'
import ExecutionOutputLog, {
  formatLogTime,
  type ExecutionOutputKnownNode,
  type ExecutionOutputLogEntry,
  type OutputFilter,
  type OutputViewMode
} from './ExecutionOutputLog'

export { formatLogTime }
export type { OutputFilter, OutputViewMode }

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
  readonly perfImported?: boolean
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
  readonly executionTargets?: SsisExecutionTargetsSnapshot | null
  readonly portabilityReport?: SsisPortabilityReport | null
  readonly portabilityLoading?: boolean
  readonly portabilityOpen?: boolean
  readonly onSelectTarget?: (targetId: string) => void
  readonly onRefreshTargets?: () => void
  readonly onManageRemoteHosts?: () => void
  readonly onTogglePortability?: () => void
  readonly debuggerBanner?: ReactNode
}

export interface ExecutionOutputDockProps {
  readonly open: boolean
  readonly activeTab?: ExecutionDockTab
  readonly onSelectTab?: (tab: ExecutionDockTab) => void
  readonly status: SsisExecutionStatus
  readonly packageName: string
  readonly ssisHostPid?: number
  readonly scriptProxyPid?: number
  readonly entries: readonly ExecutionOutputLogEntry[]
  readonly nodeStatuses?: Readonly<Record<string, SsisNodeExecutionStatus>>
  readonly knownNodes?: readonly ExecutionOutputKnownNode[]
  readonly defaultOutputViewMode?: OutputViewMode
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
  readonly validationStale?: boolean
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
  readonly onJumpToOutputNode?: (nodeId: string, surface: 'controlFlow' | 'dataFlow', dataFlowTaskId?: string) => void
  readonly onCopyOutputText?: (text: string) => Promise<void> | void
  readonly onRefreshLint?: () => void
  readonly onValidatePackage?: () => void
  readonly onClearValidation?: () => void
  readonly onJumpToDiagnostic?: (diagnostic: SsisDiagnosticItem) => void
  readonly onClear: () => void
  readonly onClose: () => void
  readonly dockLayout?: DockLayoutControl
}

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

function statusChipInfo(status: SsisExecutionStatus): { readonly tone: string; readonly icon: IconId; readonly spin?: boolean } {
  switch (status) {
    case 'starting': return { tone: 'info', icon: 'loading', spin: true }
    case 'paused': return { tone: 'warn', icon: 'debug-pause' }
    case 'running': return { tone: 'accent', icon: 'loading', spin: true }
    case 'succeeded': return { tone: 'ok', icon: 'pass' }
    case 'failed': return { tone: 'err', icon: 'error' }
    case 'cancelled': return { tone: 'neutral', icon: 'circle-slash' }
    default: return { tone: 'neutral', icon: 'circle-outline' }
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
  perfImported = false,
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
  onToggleProblems,
  executionTargets = null,
  portabilityReport = null,
  portabilityLoading = false,
  portabilityOpen = false,
  onSelectTarget,
  onRefreshTargets,
  onManageRemoteHosts,
  onTogglePortability,
  debuggerBanner
}: RunBarProps) {
  const isActive = status === 'starting' || status === 'paused' || status === 'running'
  const [liveNow, setLiveNow] = useState(() => Date.now())
  const [targetMenuOpen, setTargetMenuOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ readonly top: number; readonly left: number } | null>(null)
  const targetBtnRef = useRef<HTMLButtonElement | null>(null)
  const targetMenuRef = useRef<HTMLDivElement | null>(null)

  const hasMenuPos = menuPos !== null
  useEffect(() => {
    if (!targetMenuOpen || !hasMenuPos) return
    const view = targetMenuRef.current ? windowOf(targetMenuRef.current) : targetBtnRef.current ? windowOf(targetBtnRef.current) : window
    const frame = view.requestAnimationFrame(() => {
      const menuEl = targetMenuRef.current
      if (!menuEl) return
      const checked = menuEl.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
      const first = menuEl.querySelector<HTMLElement>('[role="menuitemradio"]')
      ;(checked ?? first ?? menuEl).focus()
    })
    return () => view.cancelAnimationFrame(frame)
  }, [targetMenuOpen, hasMenuPos])

  useEffect(() => {
    if (!targetMenuOpen) return
    const updatePosition = () => {
      const rect = targetBtnRef.current?.getBoundingClientRect()
      if (!rect) return
      if (rect.width === 0 && rect.height === 0) {
        setTargetMenuOpen(false)
        return
      }
      const menuWidth = 310
      const maxLeft = Math.max(8, window.innerWidth - menuWidth - 8)
      setMenuPos({
        top: Math.round(rect.bottom + 4),
        left: Math.round(Math.min(Math.max(8, rect.left), maxLeft))
      })
    }
    updatePosition()
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (target && (targetBtnRef.current?.contains(target) || targetMenuRef.current?.contains(target))) return
      setTargetMenuOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [targetMenuOpen])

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

  const resolvedTarget: SsisExecutionTargetDescriptor | undefined = useMemo(() => {
    if (!executionTargets) return undefined
    return executionTargets.targets.find(t => t.targetId === executionTargets.resolvedTargetId)
      ?? executionTargets.targets[0]
  }, [executionTargets])

  const selectedTargetId = executionTargets?.selectedTargetId ?? SSIS_TARGET_AUTO_ID
  const targetDisplayLabel = useMemo(() => {
    if (!executionTargets || !resolvedTarget) return 'Auto'
    if (selectedTargetId === SSIS_TARGET_AUTO_ID) {
      return `Auto (${resolvedTarget.shortLabel})`
    }
    return resolvedTarget.label
  }, [executionTargets, resolvedTarget, selectedTargetId])

  const targetCompactLabel = useMemo(() => {
    if (!resolvedTarget) return 'Auto'
    return selectedTargetId === SSIS_TARGET_AUTO_ID ? 'Auto' : resolvedTarget.shortLabel
  }, [resolvedTarget, selectedTargetId])

  const targetIcon: IconId = resolvedTarget?.kind === 'hybridSplit'
    ? 'arrow-swap'
    : resolvedTarget?.kind === 'remoteWindows'
      ? 'remote'
      : resolvedTarget?.kind === 'localCrossPlatform'
        ? 'layers'
        : 'ssis-host'

  const effectivePortabilityReport = useMemo(() => {
    if (!portabilityReport) return null
    if (resolvedTarget && portabilityReport.resolvedTargetId && portabilityReport.resolvedTargetId !== resolvedTarget.targetId) {
      return null
    }
    return portabilityReport
  }, [portabilityReport, resolvedTarget])

  const effectivePortabilityLoading = portabilityLoading || (Boolean(portabilityReport) && !effectivePortabilityReport)

  const portabilityBadge = useMemo(
    () => buildPortabilityBadge(effectivePortabilityReport, effectivePortabilityLoading),
    [effectivePortabilityReport, effectivePortabilityLoading]
  )

  const runPackageTitle = useMemo(() => {
    if (disabledReason) return disabledReason
    if (resolvedTarget?.kind === 'remoteWindows') {
      return `Execute the full package on remote host ${resolvedTarget.label}`
    }
    if (resolvedTarget?.kind === 'hybridSplit') {
      return `Execute the full package via Hybrid Split (${resolvedTarget.label})`
    }
    if (resolvedTarget?.kind === 'localCrossPlatform') {
      return `Execute the full package locally via ${resolvedTarget.label}`
    }
    return 'Execute the full package locally in memory via Varia.SsisHost'
  }, [disabledReason, resolvedTarget])

  const pauseAtStartTitle = useMemo(() => {
    if (resolvedTarget?.kind === 'remoteWindows') {
      return `Pause before the first task on ${resolvedTarget.label} for debugger attach`
    }
    if (resolvedTarget?.kind === 'localCrossPlatform' || resolvedTarget?.kind === 'hybridSplit') {
      return `Pause before the first task for debugger attach (${resolvedTarget.label})`
    }
    return 'Pause before the first task and surface Varia.SsisHost & .NET Script Proxy PIDs for debugger attach'
  }, [resolvedTarget])

  const stopTitle = useMemo(() => {
    if (resolvedTarget && resolvedTarget.kind !== 'localWindows') {
      return `Stop active SSIS execution on ${resolvedTarget.label} (CANCEL)`
    }
    return 'Stop active local SSIS execution (CANCEL)'
  }, [resolvedTarget])

  const showPortabilitySplitPill = !!(onTogglePortability || onSelectTarget)

  return <div className="ssis-studio-run-bar" role="toolbar" aria-label="Local SSIS execution controls">
    <button
      type="button"
      className="ui-button primary ssis-run-btn ssis-run-package"
      disabled={runBlocked}
      title={runPackageTitle}
      onClick={onRunPackage}
    >
      <Icon name="play" />
      <span>Run Package</span>
    </button>

    <button
      type="button"
      {...overflowItem}
      className="ui-button ssis-run-btn"
      data-control-variant="secondary"
      disabled={subsetBlocked}
      title={subsetTitle}
      onClick={onRunSelected}
    >
      <Icon name="play" />
      <span>Run Selected</span>
    </button>

    {/* Before the buttons that fold first, so what a run changes in the bar never moves it. */}
    <button
      type="button"
      className="ui-button ssis-run-btn ssis-stop-btn ssis-run-compactable-md"
      data-control-variant="secondary"
      aria-label="Stop"
      disabled={!isActive}
      title={stopTitle}
      onClick={onStop}
    >
      <Icon name="debug-stop" />
      <span className="ssis-run-compact-label-md">Stop</span>
    </button>

    {onValidatePackage && <button
      type="button"
      {...overflowItem}
      className="ui-button ssis-run-btn ssis-validate-btn ssis-run-compactable-md"
      data-control-variant="secondary"
      disabled={validateBlocked}
      aria-label={validating ? 'Validating…' : 'Validate Package'}
      title={effectiveValidateDisabledReason ?? 'Validate this package via Windows SSIS COM Executable.Validate(...) without executing tasks'}
      onClick={onValidatePackage}
    >
      <Icon name={validating ? 'loading' : 'verified'} spin={validating} />
      <span className="ssis-run-compact-label-md"><ReservedLabel text={validating ? 'Validating…' : 'Validate Package'} options={['Validating…', 'Validate Package']} /></span>
    </button>}

    <button
      type="button"
      {...overflowItem}
      className={`ui-button ssis-run-btn ssis-run-compactable-md${pauseAtStart ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={pauseAtStart}
      aria-label="Pause at Start"
      disabled={isActive}
      title={pauseAtStartTitle}
      onClick={onTogglePauseAtStart}
    >
      <Icon name="debug-pause" />
      <span className="ssis-run-compact-label-md">Pause at Start</span>
    </button>

    {showPortabilitySplitPill && <div
      className="ssis-port-split-pill"
      role="group"
      aria-label="Execution target and portability"
      data-testid="ssis-port-split-pill"
    >
      <button
        ref={targetBtnRef}
        type="button"
        className={`ui-button ssis-run-btn ssis-port-target-btn${resolvedTarget?.kind === 'hybridSplit' ? ' is-hybrid' : ''}${targetMenuOpen ? ' is-pressed' : ''}`}
        data-control-variant="secondary"
        aria-haspopup="menu"
        aria-expanded={targetMenuOpen}
        aria-label={`Execution Target: ${targetDisplayLabel}`}
        title={`Execution Target: ${targetDisplayLabel} (click to switch target or inspect capabilities)`}
        data-testid="ssis-target-selector-btn"
        onClick={() => setTargetMenuOpen(v => !v)}
        onKeyDown={e => {
          if (e.key === 'Escape' && targetMenuOpen) {
            e.preventDefault()
            e.stopPropagation()
            setTargetMenuOpen(false)
          } else if (e.key === 'ArrowDown' && !targetMenuOpen) {
            e.preventDefault()
            setTargetMenuOpen(true)
          }
        }}
      >
        <Icon name={targetIcon} />
        <span className="ssis-port-target-prefix">Target:</span>
        <span className="ssis-port-target-label">{targetDisplayLabel}</span>
        <span className="ssis-port-target-label-compact">{targetCompactLabel}</span>
        <Icon name="chevron-down" />
      </button>

      {onTogglePortability && <button
        type="button"
        className={`ui-button ssis-run-btn ssis-port-badge-btn is-${portabilityBadge.tone}${portabilityOpen ? ' is-pressed' : ''}`}
        data-control-variant="secondary"
        aria-expanded={portabilityOpen}
        aria-label={`Portability: ${portabilityBadge.label}`}
        title={portabilityBadge.title}
        data-testid="ssis-portability-badge-btn"
        onClick={onTogglePortability}
      >
        {effectivePortabilityLoading && !effectivePortabilityReport
          ? <Icon name="loading" spin />
          : <span className={`ssis-port-dot is-${portabilityBadge.tone}`} aria-hidden="true" />}
        <span className="ssis-port-badge-label">{portabilityBadge.label}</span>
        {portabilityBadge.compactCount && <span className="ssis-port-badge-compact-count">{portabilityBadge.compactCount}</span>}
      </button>}

      {targetMenuOpen && menuPos && createPortal(<div
        ref={targetMenuRef}
        tabIndex={-1}
        className="ssis-port-target-menu"
        role="menu"
        aria-label="Execution targets"
        data-testid="ssis-target-selector-menu"
        style={{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }}
        onKeyDown={e => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            setTargetMenuOpen(false)
            targetBtnRef.current?.focus()
            return
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
            const items = [...(targetMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]') ?? [])]
            if (items.length === 0) return
            e.preventDefault()
            const curIdx = items.indexOf(document.activeElement as HTMLElement)
            let nextIdx = 0
            if (e.key === 'Home') nextIdx = 0
            else if (e.key === 'End') nextIdx = items.length - 1
            else if (e.key === 'ArrowDown') nextIdx = curIdx >= 0 ? (curIdx + 1) % items.length : 0
            else nextIdx = curIdx >= 0 ? (curIdx - 1 + items.length) % items.length : items.length - 1
            items[nextIdx]?.focus()
          }
        }}
      >
        <div className="ssis-port-target-menu-hdr">
          <span>Execution Target</span>
          {onRefreshTargets && <button
            type="button"
            className="ui-button icon-button"
            title="Probe live target capabilities"
            aria-label="Refresh target capabilities"
            onClick={() => onRefreshTargets()}
          >
            <Icon name="refresh" />
          </button>}
        </div>

        <button
          type="button"
          role="menuitemradio"
          aria-checked={selectedTargetId === SSIS_TARGET_AUTO_ID}
          className={`ssis-port-target-option${selectedTargetId === SSIS_TARGET_AUTO_ID ? ' is-selected' : ''}`}
          data-testid="ssis-target-option-auto"
          onClick={() => {
            setTargetMenuOpen(false)
            onSelectTarget?.(SSIS_TARGET_AUTO_ID)
            targetBtnRef.current?.focus()
          }}
        >
          <div className="ssis-port-target-option-top">
            <Icon name={selectedTargetId === SSIS_TARGET_AUTO_ID ? 'check' : 'circle-outline'} />
            <strong>Auto</strong>
            <span className={`ssis-port-target-state ${resolvedTarget?.available ? 'is-ready' : 'is-preview'}`}>
              {resolvedTarget ? resolvedTarget.shortLabel : 'Best Available'}
            </span>
          </div>
          <div className="ssis-port-target-option-sub">
            Automatically selects the best available runtime for this workstation.
          </div>
        </button>

        {(executionTargets?.targets ?? []).map(target => {
          const isSelected = selectedTargetId === target.targetId
          const caps = target.capabilities
          const metaParts = [
            `${caps.os}/${caps.arch}`,
            ...(caps.ssisBand ? [`Band ${caps.ssisBand}`] : []),
            ...(caps.latencyMs !== undefined ? [`${caps.latencyMs} ms`] : [])
          ]
          return <button
            key={target.targetId}
            type="button"
            role="menuitemradio"
            aria-checked={isSelected}
            className={`ssis-port-target-option${isSelected ? ' is-selected' : ''}${!target.available ? ' is-preview' : ''}`}
            data-testid={`ssis-target-option-${target.targetId}`}
            onClick={() => {
              setTargetMenuOpen(false)
              onSelectTarget?.(target.targetId)
              targetBtnRef.current?.focus()
            }}
          >
            <div className="ssis-port-target-option-top">
              <Icon name={isSelected ? 'check' : target.kind === 'hybridSplit' ? 'arrow-swap' : target.kind === 'remoteWindows' ? 'remote' : target.kind === 'localCrossPlatform' ? 'layers' : 'ssis-host'} />
              <strong>{target.label}</strong>
              <span className={`ssis-port-target-state ${!target.available ? 'is-preview' : target.kind === 'hybridSplit' ? 'is-hybrid' : 'is-ready'}`}>
                {target.available ? (target.kind === 'hybridSplit' ? 'Hybrid Split' : 'Ready') : target.kind === 'localCrossPlatform' ? 'Preview' : 'Unavailable'}
              </span>
            </div>
            <div className="ssis-port-target-option-meta">
              {metaParts.map((part, idx) => <span key={idx}>{part}</span>)}
              {caps.supportsWindowsAuth && <span>WinAuth</span>}
              {caps.supportsMsdtc && <span>MSDTC</span>}
              {caps.supportsUnixOdbc && <span>UnixODBC</span>}
            </div>
            {!target.available && target.unavailableReason && <div className="ssis-port-target-option-sub">
              {target.unavailableReason}
            </div>}
          </button>
        })}

        {onManageRemoteHosts && <div className="ssis-port-target-menu-footer">
          <button
            type="button"
            role="menuitem"
            className="ui-button ssis-port-manage-remote-btn"
            data-control-variant="secondary"
            data-control-size="dense"
            onClick={() => {
              setTargetMenuOpen(false)
              onManageRemoteHosts()
            }}
          >
            <Icon name="remote" />
            <span>Manage Remote Execution Hosts…</span>
          </button>
        </div>}
      </div>, targetBtnRef.current?.ownerDocument?.body ?? document.body)}
    </div>}

    <span className="ssis-bar-sep" aria-hidden="true" />

    {/* A debugger pause is the state: its chip takes the status chip's place, which stays only to be read out. */}
    <span className={debuggerBanner ? 'visually-hidden' : `ssis-pill ${chip.tone} ssis-run-status-chip`} title={runStatusLabels[status]} role="status" aria-live="polite">
      <Icon name={chip.icon} spin={chip.spin} />
      <ReservedLabel text={runStatusLabels[status]} options={allRunStatusLabels} />
    </span>
    {debuggerBanner}

    <span
      className="ssis-run-timer"
      aria-label="Execution elapsed time"
      data-testid="ssis-run-elapsed"
    >
      <Icon name="watch" />
      <span>{formatElapsed(shownElapsedMs)}</span>
    </span>

    <div className="ssis-bar-spacer" />

    {onToggleHeatMap && <button
      type="button"
      {...overflowItem}
      className={`ui-button ssis-run-btn ssis-heatmap-pill ssis-run-compactable-md${heatMapEnabled ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={heatMapEnabled}
      aria-label="Heat Map"
      title={hasPerfMetrics
        ? `Toggle performance Heat Map overlay on canvas (${perfSourceLabel ?? 'Performance Metrics'})`
        : heatMapEnabled
          ? 'Heat Map armed — metrics will overlay live as soon as the package runs or an SSISDB run is imported'
          : 'Enable Heat Map overlay (arms live telemetry for the next local run or imported SSISDB run)'}
      onClick={onToggleHeatMap}
    >
      <Icon name="graph-line" />
      <span className="ssis-run-compact-label-md"><ReservedLabel text="Heat Map" options={['Heat Map']} /></span>
      {/* Only an import says where its metrics are from: a badge that came with every run would fold the buttons after it. */}
      {hasPerfMetrics && perfImported && perfSourceLabel && <span className="ssis-sub-tab-count ssis-run-source-badge">{perfSourceLabel}</span>}
    </button>}

    {onOpenImportSsisDb && <button
      type="button"
      {...overflowItem}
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
      {...overflowItem}
      className={`ui-button ssis-run-btn ssis-run-compactable-md${timelineOpen ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={timelineOpen}
      aria-label="Timeline"
      title="Toggle Execution Timeline (Parallel Container Gantt)"
      onClick={onToggleTimeline}
    >
      <Icon name="graph" />
      <span className="ssis-run-compact-label-md"><ReservedLabel text="Timeline" options={['Timeline']} /></span>
    </button>}

    {onToggleProblems && <button
      type="button"
      {...overflowItem}
      className={`ui-button ssis-run-btn ssis-run-compactable${problemsOpen ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={problemsOpen}
      aria-label="Problems"
      title="Toggle Problems panel (Offline Linter & Validate Package diagnostics)"
      onClick={onToggleProblems}
    >
      <Icon name="warning" />
      <span className="ssis-run-compact-label"><ReservedLabel text="Problems" options={['Problems']} /></span>
      {problemErrorCount > 0 && <span className="ssis-sub-tab-count is-err" title={`${problemErrorCount} ${problemErrorCount === 1 ? 'error' : 'errors'}`}>{problemErrorCount}</span>}
      {problemWarningCount > 0 && <span className="ssis-sub-tab-count is-warn" title={`${problemWarningCount} ${problemWarningCount === 1 ? 'warning' : 'warnings'}`}>{problemWarningCount}</span>}
      {problemErrorCount === 0 && problemWarningCount === 0 && totalProblems > 0 && <span className="ssis-sub-tab-count" title={`${problemInfoCount} info`}>{totalProblems}</span>}
    </button>}

    <button
      type="button"
      {...overflowItem}
      className={`ui-button ssis-run-btn ssis-run-compactable${execOutputOpen ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={execOutputOpen}
      aria-label="Build & Execution Output"
      title="Toggle Build & Execution Output dock"
      onClick={onToggleOutput}
    >
      <Icon name="output" />
      <span className="ssis-run-compact-label"><ReservedLabel text="Output" options={['Output']} /></span>
      {errorCount > 0 && <span className="ssis-sub-tab-count is-err" title={`${errorCount} ${errorCount === 1 ? 'error' : 'errors'}`}>{errorCount}</span>}
      {warningCount > 0 && <span className="ssis-sub-tab-count is-warn" title={`${warningCount} ${warningCount === 1 ? 'warning' : 'warnings'}`}>{warningCount}</span>}
    </button>
    <ToolbarOverflow />
  </div>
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
  nodeStatuses,
  knownNodes,
  defaultOutputViewMode = 'grouped',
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
  validationStale = false,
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
  onJumpToOutputNode,
  onCopyOutputText,
  onRefreshLint,
  onValidatePackage,
  onClearValidation,
  onJumpToDiagnostic,
  onClear,
  onClose,
  dockLayout
}: ExecutionOutputDockProps) {
  const [internalTab, setInternalTab] = useState<ExecutionDockTab>(activeTab)

  useEffect(() => {
    setInternalTab(activeTab)
  }, [activeTab])

  const currentTab = onSelectTab ? activeTab : internalTab
  const selectTab = (tab: ExecutionDockTab) => {
    if (onSelectTab) onSelectTab(tab)
    else setInternalTab(tab)
  }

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

  if (!open) return null

  const jumpToOutputNode = onJumpToOutputNode ?? onSelectPerfNode

  return <ResizableDock
    as="section"
    side="bottom"
    className={`ssis-exec-output-dock${currentTab === 'timeline' ? ' is-timeline' : ''}`}
    aria-label={currentTab === 'problems' ? 'Problems' : currentTab === 'timeline' ? 'Execution Timeline' : 'Build & Execution Output'}
    label="Resize Build & Execution Output"
    storageKey="ssis.pkg.outputDock"
    defaultSize={286}
    minSize={140}
    maxSize={720}
    minOtherSize={160}
    maxShare={0.72}
    size={dockLayout?.size}
    effectiveMin={dockLayout?.effectiveMin}
    effectiveMax={dockLayout?.effectiveMax}
    onDragPreview={dockLayout?.onDragPreview}
    onSizeChange={dockLayout?.onSizeChange}
    onSizeReset={dockLayout?.onSizeReset}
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
          <TabLabel text="Build & Execution Output" />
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
          <TabLabel text="Problems" />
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
          <TabLabel text="Timeline" />
          {perfSnapshot?.isLive && <span className="ssis-sub-tab-count is-live">Live</span>}
          {perfSnapshot && perfSnapshot.spans.length > 0 && <span className="ssis-sub-tab-count">{perfSnapshot.spans.length}</span>}
        </button>
      </div>

      <span className="ssis-exec-output-pkg">{packageName}</span>

      <div className="ssis-bar-spacer" />

      {currentTab === 'output' && ssisHostPid !== undefined && <span className="ssis-exec-meta-pid">
        Host PID {ssisHostPid}{scriptProxyPid !== undefined ? ` · Proxy PID ${scriptProxyPid}` : ''}
      </span>}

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
      validationStale={validationStale}
      configLoaded={lintConfigLoaded}
      truncated={diagnosticsTruncated}
      validateDisabledReason={validateDisabledReason}
      onRefreshLint={onRefreshLint ?? (() => {})}
      onValidatePackage={onValidatePackage ?? (() => {})}
      onClearValidation={onClearValidation}
      onJumpToDiagnostic={onJumpToDiagnostic ?? (() => {})}
    /> : <ExecutionOutputLog
      status={status}
      packageName={packageName}
      entries={entries}
      errorCount={errorCount}
      warningCount={warningCount}
      droppedCount={droppedCount}
      summary={summary}
      nodeStatuses={nodeStatuses}
      perfSnapshot={perfSnapshot}
      knownNodes={knownNodes}
      defaultViewMode={defaultOutputViewMode}
      onJumpToNode={jumpToOutputNode}
      onCopyText={onCopyOutputText}
      onClear={onClear}
    />}
  </ResizableDock>
}
