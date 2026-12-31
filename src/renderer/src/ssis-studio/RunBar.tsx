// Calm Pro Local Execution Bar & collapsible Build & Execution Output / Problems Dock (PR 5B + PR 7G).
// Zero inline <svg>, zero Unicode symbol/arrow glyphs (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type {
  SsisExecutionStatus,
  SsisNodeExecutionStatus
} from '../../../shared/ssis-studio/execution'
import { countMergedDiagnostics, mergeSsisDiagnostics, type SsisDiagnosticItem } from '../../../shared/ssis-studio/diagnostics'
import { formatPerfDuration, ssisPerfLimits, type SsisPerfSnapshot } from '../../../shared/ssis-studio/perf'
import {
  SSIS_TARGET_AUTO_ID,
  buildPortabilityBadge,
  type SsisExecutionTargetDescriptor,
  type SsisExecutionTargetsSnapshot,
  type SsisPortabilityReport
} from '../../../shared/ssis-studio/portability'
import type { IconId } from '../../../shared/icons'
import { isNode, ssisDocumentOf } from '../core/focus'
import { modalOpen } from '../core/modal'
import { observeResize, watchCovered, watchModals, windowOf, windows } from '../core/windows'
import ReservedLabel from '../kit/ReservedLabel'
import CornerCount from './CornerCount'
import ResizableDock from '../kit/ResizableDock'
import TabLabel from '../kit/TabLabel'
import type { DockLayoutControl } from './layout/useFlexPanes'
import Icon from '../Icon'
import ProblemsPanel from './ProblemsPanel'
import { allRunStatusLabels, runStatusChip } from './run-status-labels'
import ToolbarOverflow, { overflowFigure, overflowItem, overflowLabel, overflowLastLabel } from './ToolbarOverflow'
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

/** The run's own total: the snapshot keeps only the first spans of a long run, and the first tasks of an imported one, whose total is not known. */
const timelineTitle = (snapshot: SsisPerfSnapshot | null) => {
  if (!snapshot?.spans.length) return 'Timeline'
  const { spans, spansTruncated, totalSpanCount } = snapshot
  const count = spansTruncated ? totalSpanCount : spans.length
  const more = spansTruncated && count <= ssisPerfLimits.maxSpans ? 'more than ' : ''
  return `Timeline (${more}${count.toLocaleString()} span${count === 1 ? '' : 's'}${snapshot.isLive ? ' so far' : ''})`
}

export interface RunBarProps {
  readonly active?: boolean
  readonly status: SsisExecutionStatus
  readonly startedAtMs?: number
  readonly elapsedMs?: number
  /** The duration that the runner reports, where the time shown also has the start of the runner in it. */
  readonly engineMs?: number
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
  readonly onRestartWindowsHost?: () => void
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
  readonly trimmedCount?: number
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
  /** Whether a problem has a place to go to; without one its row has no arrow. */
  readonly canJumpToDiagnostic?: (diagnostic: SsisDiagnosticItem) => boolean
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

/** The Run Bar's time: a clock while the package runs, then the duration as the Timeline and the output give it. */
export function formatRunTime(ms: number, finished: boolean): string {
  return finished ? formatPerfDuration(ms) : formatElapsed(ms)
}

export default function RunBar({
  active = true,
  status,
  startedAtMs,
  elapsedMs,
  engineMs,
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
  onRestartWindowsHost,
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

  const closeTargetMenu = useCallback((restoreFocus = false) => {
    const menu = targetMenuRef.current
    const activeEl = menu?.ownerDocument.activeElement
    const wasInside = !!menu && isNode(activeEl) && menu.contains(activeEl)
    setTargetMenuOpen(false)
    setMenuPos(null)
    if (restoreFocus && wasInside) targetBtnRef.current?.focus({ preventScroll: true })
  }, [])

  useLayoutEffect(() => {
    if (!active && targetMenuOpen) closeTargetMenu(false)
  }, [active, targetMenuOpen, closeTargetMenu])

  const hasMenuPos = menuPos !== null
  useEffect(() => {
    if (!targetMenuOpen || !hasMenuPos) return
    const view = targetMenuRef.current ? windowOf(targetMenuRef.current) : targetBtnRef.current ? windowOf(targetBtnRef.current) : window
    const frame = view.requestAnimationFrame(() => {
      const menuEl = targetMenuRef.current
      if (!menuEl) return
      const activeEl = menuEl.ownerDocument.activeElement
      if (isNode(activeEl) && menuEl.contains(activeEl)) return
      const checked = menuEl.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
      const first = menuEl.querySelector<HTMLElement>('[role="menuitemradio"]')
      ;(checked ?? first ?? menuEl).focus({ preventScroll: true })
    })
    return () => view.cancelAnimationFrame(frame)
  }, [targetMenuOpen, hasMenuPos])

  useLayoutEffect(() => {
    if (!targetMenuOpen) {
      setMenuPos(null)
      return
    }
    const btn = targetBtnRef.current
    if (!btn) {
      setTargetMenuOpen(false)
      return
    }
    const doc = btn.ownerDocument
    const view = windowOf(btn)

    const updatePosition = (): boolean => {
      const rect = btn.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        closeTargetMenu(false)
        return false
      }
      const menuWidth = 310
      const vw = view.innerWidth || 1024
      const maxLeft = Math.max(8, vw - menuWidth - 8)
      const top = Math.round(rect.bottom + 4)
      const left = Math.round(Math.min(Math.max(8, rect.left), maxLeft))
      setMenuPos(prev => (prev && prev.top === top && prev.left === left ? prev : { top, left }))
      return true
    }

    if (modalOpen()) {
      closeTargetMenu(false)
      return
    }
    if (!updatePosition()) return

    const disposers: (() => void)[] = []
    const onPointerDown = (e: PointerEvent) => {
      const target = isNode(e.target) ? e.target : null
      if (target && (targetBtnRef.current?.contains(target) || targetMenuRef.current?.contains(target))) return
      closeTargetMenu(false)
    }
    const onFocusIn = (e: FocusEvent) => {
      const target = isNode(e.target) ? e.target : null
      if (target && (targetBtnRef.current?.contains(target) || targetMenuRef.current?.contains(target))) return
      closeTargetMenu(false)
    }
    // Dividers and the status bar keep focus by preventing this press, which then sends no mousedown.
    doc.addEventListener('pointerdown', onPointerDown, true)
    doc.addEventListener('focusin', onFocusIn, true)
    view.addEventListener('resize', updatePosition)
    view.addEventListener('scroll', updatePosition, true)
    disposers.push(() => {
      doc.removeEventListener('pointerdown', onPointerDown, true)
      doc.removeEventListener('focusin', onFocusIn, true)
      view.removeEventListener('resize', updatePosition)
      view.removeEventListener('scroll', updatePosition, true)
    })

    const observed: Element[] = []
    for (let at: Element | null = btn; at; at = at.parentElement) observed.push(at)
    const resizeObs = observeResize(observed, updatePosition)
    disposers.push(() => resizeObs.dispose())

    const covered = watchCovered(btn, () => closeTargetMenu(false))
    disposers.push(() => covered.dispose())

    type CloseWatcherLike = {
      addEventListener(type: 'close', listener: () => void): void
      removeEventListener(type: 'close', listener: () => void): void
      destroy(): void
    }
    const ViewCloseWatcher = (view as unknown as { CloseWatcher?: new () => CloseWatcherLike }).CloseWatcher
    if (typeof ViewCloseWatcher === 'function') {
      try {
        const watcher = new ViewCloseWatcher()
        const onClose = () => closeTargetMenu(true)
        watcher.addEventListener('close', onClose)
        disposers.push(() => {
          watcher.removeEventListener('close', onClose)
          watcher.destroy()
        })
      } catch {
        // CloseWatcher may be unavailable or disabled in headless/test environments.
      }
    }

    const adoption = windows.onDidAdopt(() => closeTargetMenu(false))
    disposers.push(() => adoption.dispose())

    const modalWatcher = watchModals(doc, () => closeTargetMenu(false))
    disposers.push(() => modalWatcher.dispose())
    if (typeof document !== 'undefined' && doc !== document) {
      const mainModalWatcher = watchModals(document, () => closeTargetMenu(false))
      disposers.push(() => mainModalWatcher.dispose())
    }

    return () => {
      for (const dispose of disposers) dispose()
    }
  }, [targetMenuOpen, closeTargetMenu])

  useEffect(() => {
    if (!isActive || startedAtMs === undefined) return
    setLiveNow(Date.now())
    const handle = setInterval(() => setLiveNow(Date.now()), 200)
    return () => clearInterval(handle)
  }, [isActive, startedAtMs])

  const shownElapsedMs = isActive && startedAtMs !== undefined
    ? Math.max(0, liveNow - startedAtMs)
    : (elapsedMs ?? 0)
  const shownElapsed = formatRunTime(shownElapsedMs, !isActive && status !== 'idle' && elapsedMs !== undefined)
  // The Timeline beside it gives what the runner reports.
  const elapsedTitle = isActive || engineMs === undefined || elapsedMs === undefined || formatPerfDuration(engineMs) === shownElapsed
    ? undefined
    : `${shownElapsed} in all, with starting the runner. The runner reports ${formatPerfDuration(engineMs)}, as the Timeline shows.`
  const chip = runStatusChip(status)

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
      return `Stop active SSIS execution on ${resolvedTarget.label}`
    }
    return 'Stop active local SSIS execution'
  }, [resolvedTarget])

  const showPortabilitySplitPill = !!(onTogglePortability || onSelectTarget)

  const runBlockedId = useId()
  const runBlockedReason = runBlocked ? (disabledReason || (status === 'starting' || status === 'running' ? 'A package run is already in progress.' : undefined)) : undefined
  const runBlockedReasonId = runBlockedReason ? runBlockedId : undefined

  return <div className="ssis-studio-run-bar" role="toolbar" aria-label="Local SSIS execution controls">
    <button
      type="button"
      className="ui-button primary ssis-run-btn ssis-run-package"
      disabled={runBlocked}
      title={runPackageTitle}
      aria-describedby={runBlockedReasonId}
      onClick={onRunPackage}
    >
      <Icon name="play" />
      <span>Run Package</span>
    </button>
    <span id={runBlockedId} className="visually-hidden">{runBlockedReason ?? ''}</span>

    <button
      type="button"
      {...overflowItem}
      className="ui-button ssis-run-btn"
      data-control-variant="secondary"
      aria-label="Run Selected"
      disabled={subsetBlocked}
      title={subsetTitle}
      onClick={onRunSelected}
    >
      <Icon name="play-circle" />
      <span {...overflowLabel(3)}>Run Selected</span>
    </button>

    {/* Before the buttons that fold first, so what a run changes in the bar never moves it. */}
    <button
      type="button"
      className="ui-button ssis-run-btn ssis-stop-btn"
      data-control-variant="secondary"
      aria-label="Stop"
      disabled={!isActive}
      title={stopTitle}
      onClick={onStop}
    >
      <Icon name="debug-stop" />
      <span {...overflowLabel(3)}>Stop</span>
    </button>

    {onRestartWindowsHost && <button
      type="button"
      {...overflowItem}
      className="ui-button ssis-run-btn"
      data-control-variant="secondary"
      aria-label="Restart Windows Host"
      title="Restart Windows Host for the next request without rerunning this package."
      onClick={onRestartWindowsHost}
    >
      <Icon name="debug-restart" />
      <span {...overflowLabel(2)}>Restart Windows Host</span>
    </button>}

    {onValidatePackage && <button
      type="button"
      {...overflowItem}
      className="ui-button ssis-run-btn ssis-validate-btn"
      data-control-variant="secondary"
      disabled={validateBlocked}
      aria-label={validating ? 'Validating…' : 'Validate Package'}
      title={effectiveValidateDisabledReason ?? 'Validate this package via Windows SSIS COM Executable.Validate(...) without executing tasks'}
      onClick={onValidatePackage}
    >
      <Icon name={validating ? 'loading' : 'verified'} spin={validating} />
      <span {...overflowLabel(2)}><ReservedLabel text={validating ? 'Validating…' : 'Validate Package'} options={['Validating…', 'Validate Package']} /></span>
    </button>}

    <button
      type="button"
      {...overflowItem}
      className={`ui-button ssis-run-btn${pauseAtStart ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={pauseAtStart}
      aria-label="Pause at Start"
      disabled={isActive}
      title={pauseAtStartTitle}
      onClick={onTogglePauseAtStart}
    >
      <Icon name="debug-pause" />
      <span {...overflowLabel(2)}><ReservedLabel text="Pause at Start" options={['Pause at Start']} /></span>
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
        onClick={() => {
          if (targetMenuOpen) closeTargetMenu(false)
          else setTargetMenuOpen(true)
        }}
        onKeyDown={e => {
          if (e.key === 'Escape' && targetMenuOpen) {
            e.preventDefault()
            e.stopPropagation()
            closeTargetMenu(false)
          } else if (e.key === 'ArrowDown' && !targetMenuOpen) {
            e.preventDefault()
            setTargetMenuOpen(true)
          }
        }}
      >
        <Icon name={targetIcon} />
        <span {...overflowLabel(1)} className="ssis-port-target-prefix">Target:</span>
        <span {...overflowLabel(3)} className="ssis-port-target-label">{targetDisplayLabel}</span>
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
        <span className="ssis-port-badge-glyph" aria-hidden="true">
          {effectivePortabilityLoading && !effectivePortabilityReport
            ? <Icon name="loading" spin />
            : <span className={`ssis-port-dot is-${portabilityBadge.tone}`} />}
        </span>
        <span {...overflowLabel(4)} className="ssis-port-badge-label"><ReservedLabel text={portabilityBadge.label} options={['Portability', 'Checking…', '100% Native']} /></span>
        {portabilityBadge.compactCount && <span className="ssis-port-badge-compact-count">{portabilityBadge.compactCount}</span>}
      </button>}

      {targetMenuOpen && menuPos && createPortal(<div
        ref={targetMenuRef}
        tabIndex={-1}
        className="ssis-port-target-menu"
        role="menu"
        aria-label="Execution targets"
        data-testid="ssis-target-selector-menu"
        data-ssis-doc-owner={ssisDocumentOf(targetBtnRef.current)}
        style={{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }}
        onKeyDown={e => {
          if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
            e.preventDefault()
            closeTargetMenu(true)
            return
          }
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            closeTargetMenu(true)
            return
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
            const items = [...(targetMenuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"], [role="menuitem"]') ?? [])]
            if (items.length === 0) return
            e.preventDefault()
            const ownerDoc = targetMenuRef.current?.ownerDocument ?? document
            const curIdx = items.indexOf(ownerDoc.activeElement as HTMLElement)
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
          <span>Execution target</span>
          {onRefreshTargets && <button
            type="button"
            role="menuitem"
            className="ui-button icon-button"
            title="Probe live target capabilities"
            aria-label="Refresh Target Capabilities"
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
            closeTargetMenu(false)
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
              closeTargetMenu(false)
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
              closeTargetMenu(false)
              onManageRemoteHosts()
            }}
          >
            <Icon name="remote" />
            <span>Manage Remote Execution Hosts…</span>
          </button>
        </div>}
      </div>, targetBtnRef.current?.ownerDocument?.body ?? document.body)}
    </div>}

    <span {...overflowLastLabel} className="ssis-bar-sep" aria-hidden="true" />

    {/* A debugger pause is the state: its chip takes the status chip's place, which stays only to be read out. */}
    <span className={debuggerBanner ? 'visually-hidden' : `ssis-pill ${chip.tone} ssis-run-status-chip`} title={chip.label} role="status" aria-live="polite">
      <Icon name={chip.icon} spin={chip.spin} />
      <span {...overflowLastLabel}><ReservedLabel text={chip.label} options={allRunStatusLabels} /></span>
    </span>
    {debuggerBanner}

    {/* Stays to be read out where the narrowest bars have no room for it. */}
    <span
      {...overflowFigure}
      className="ssis-run-timer"
      aria-label="Execution elapsed time"
      title={elapsedTitle}
      data-testid="ssis-run-elapsed"
    >
      <Icon name="watch" />
      <span>{shownElapsed}</span>
    </span>

    <div className="ssis-bar-spacer" />

    {onToggleHeatMap && <button
      type="button"
      {...overflowItem}
      className={`ui-button ssis-run-btn ssis-heatmap-pill${heatMapEnabled ? ' is-pressed' : ''}`}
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
      <span {...overflowLabel(2)}><ReservedLabel text="Heat Map" options={['Heat Map']} /></span>
      {/* Only an import says where its metrics are from: a badge that came with every run would fold the buttons after it. */}
      {hasPerfMetrics && perfImported && perfSourceLabel && <span {...overflowLabel(1)} className="ssis-sub-tab-count">{perfSourceLabel}</span>}
    </button>}

    {onOpenImportSsisDb && <button
      type="button"
      {...overflowItem}
      className="ui-button ssis-run-btn"
      data-control-variant="secondary"
      aria-label="Import SSISDB Run"
      title="Import historical execution telemetry and baselines from a connected SSISDB catalog"
      onClick={onOpenImportSsisDb}
    >
      <Icon name="history" />
      <span {...overflowLabel(1)}>Import SSISDB</span>
    </button>}

    {onToggleTimeline && <button
      type="button"
      {...overflowItem}
      className={`ui-button ssis-run-btn${timelineOpen ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={timelineOpen}
      aria-label="Timeline"
      title="Toggle Execution Timeline (Parallel Container Gantt)"
      onClick={onToggleTimeline}
    >
      <Icon name="graph" />
      <span {...overflowLabel(2)}><ReservedLabel text="Timeline" options={['Timeline']} /></span>
    </button>}

    {onToggleProblems && <button
      type="button"
      {...overflowItem}
      className={`ui-button ssis-run-btn ssis-run-counted${problemsOpen ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={problemsOpen}
      aria-label="Problems"
      title="Toggle Problems panel (Offline Linter & Validate Package diagnostics)"
      onClick={onToggleProblems}
    >
      <Icon name="warning" />
      <span {...overflowLabel(1)}><ReservedLabel text="Problems" options={['Problems']} /></span>
      <CornerCount errors={problemErrorCount} warnings={problemWarningCount} info={problemInfoCount} />
    </button>}

    <button
      type="button"
      {...overflowItem}
      className={`ui-button ssis-run-btn ssis-run-counted${execOutputOpen ? ' is-pressed' : ''}`}
      data-control-variant="secondary"
      aria-pressed={execOutputOpen}
      aria-label="Build & Execution Output"
      title="Toggle Build & Execution Output dock"
      onClick={onToggleOutput}
    >
      <Icon name="output" />
      <span {...overflowLabel(1)}><ReservedLabel text="Output" options={['Output']} /></span>
      <CornerCount errors={errorCount} warnings={warningCount} />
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
  trimmedCount,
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
  canJumpToDiagnostic,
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

  const problemCounts = useMemo(
    () => countMergedDiagnostics(mergeSsisDiagnostics(validationDiagnostics, linterDiagnostics, packageName)),
    [linterDiagnostics, validationDiagnostics, packageName]
  )

  if (!open) return null

  const jumpToOutputNode = onJumpToOutputNode ?? onSelectPerfNode

  const hostPids = `Host PID ${ssisHostPid}${scriptProxyPid !== undefined ? ` · Proxy PID ${scriptProxyPid}` : ''}`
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
          title="Build & Execution Output"
          className={`ssis-dock-tab${currentTab === 'output' ? ' is-active' : ''}`}
          onClick={() => selectTab('output')}
        >
          <Icon name="output" />
          <TabLabel text="Build & Execution Output" />
          <CornerCount errors={errorCount} warnings={warningCount} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={currentTab === 'problems'}
          title="Problems"
          className={`ssis-dock-tab${currentTab === 'problems' ? ' is-active' : ''}`}
          onClick={() => selectTab('problems')}
        >
          <Icon name="warning" />
          <TabLabel text="Problems" />
          <CornerCount errors={problemCounts.errors} warnings={problemCounts.warnings} info={problemCounts.total - problemCounts.errors - problemCounts.warnings} />
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={currentTab === 'timeline'}
          title={timelineTitle(perfSnapshot)}
          className={`ssis-dock-tab${currentTab === 'timeline' ? ' is-active' : ''}`}
          onClick={() => selectTab('timeline')}
        >
          <Icon name="graph" />
          <TabLabel text="Timeline" />
          {/* Any loop has more spans than fit over the icon, so a dot says that the run adds to them and the tooltip counts them. */}
          {perfSnapshot?.isLive && <span className="ssis-corner-count is-dot"><span className="live-dot" /></span>}
        </button>
      </div>

      <span className="ssis-exec-output-pkg">{packageName}</span>

      <div className="ssis-bar-spacer" />

      {currentTab === 'output' && ssisHostPid !== undefined && <span className="ssis-exec-meta-pid" title={hostPids}>{hostPids}</span>}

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
      starting={status === 'starting'}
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
      canJumpToDiagnostic={canJumpToDiagnostic ?? (() => false)}
      onJumpToDiagnostic={onJumpToDiagnostic ?? (() => {})}
    /> : <ExecutionOutputLog
      status={status}
      packageName={packageName}
      entries={entries}
      errorCount={errorCount}
      warningCount={warningCount}
      droppedCount={droppedCount}
      trimmedCount={trimmedCount}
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
