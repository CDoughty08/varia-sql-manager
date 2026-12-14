// In-place side-by-side comparison of two SSISDB executions (QOL-22):
// Header Delta Strip, Parameters & Overrides Diff (LocalGrid, strictly redacting sensitive = 1 values),
// Task Duration Delta Table & Bars (capped like Timeline, memoized rows), and Data Flow Row-Count Deltas
// (LocalGrid), with Open in SSIS Studio deep links.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import type { LiveTone } from '../../../shared/live/catalog.ts'
import type { LocalTableData } from '../../../shared/results/local-table.ts'
import {
  compareSsisExecutions,
  formatCompareDuration,
  formatComparisonSummaryMarkdown,
  formatSignedRowDelta,
  SENSITIVE_SOURCE_CHANGED_LABEL,
  SENSITIVE_SOURCE_UNCHANGED_LABEL,
  sortTaskCompareRows,
  type DataFlowCompareRow,
  type ParameterCompareRow,
  type TaskCompareRow,
  type TaskCompareSort
} from '../../../shared/ssis/execution-compare.ts'
import type { SsisExecutionModel } from '../../../shared/ssis/schema.ts'
import type { StatusTone } from '../../../shared/theme/tones'
import { useWorkbench } from '../core/WorkbenchContext'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import Segmented from '../kit/Segmented'
import StatusPill from '../kit/StatusPill'
import type { GridViewState } from '../results/ResultsService'
import { ssisTime } from './properties-view'
import type { SsisStudioDeepLinkTarget } from '../ssis-studio/services/ssisdb-bridge'

/** Task rows rendered by default before "Show all N tasks" (matches Timeline's bounded-DOM pattern). */
export const compareTaskRows = 25
/** Transient reset interval for the "Copied Summary" button label (ms). */
export const COPY_SUMMARY_RESET_MS = 2500

export interface SsisExecutionCompareProps {
  readonly leftModel: SsisExecutionModel
  readonly rightModel: SsisExecutionModel
  readonly connectionId?: string
  readonly serverLabel?: string
  readonly refreshing?: boolean
  readonly refreshDisabled?: boolean
  readonly grids?: { readonly parameters: GridViewState; readonly dataFlows: GridViewState }
  readonly onSwap?: () => void
  readonly onRefresh?: () => void
  readonly onOpenExecution?: (executionId: number) => void
  readonly onOpenInStudio?: (target: SsisStudioDeepLinkTarget) => void
  readonly onCopySummary?: (markdown: string) => Promise<boolean> | boolean
}

const sideTone = (running: boolean, tone: 'error' | 'warning' | 'muted' | undefined): StatusTone =>
  running ? 'running' : tone === 'error' ? 'critical' : tone === 'warning' ? 'warning' : tone === 'muted' ? 'neutral' : 'success'

const taskOutcomeLabel = (outcome: TaskCompareRow['leftStatus'], sideTruncated = false): string => {
  switch (outcome) {
    case 'succeeded': return 'Succeeded'
    case 'failed': return 'Failed'
    case 'running': return 'Running'
    case 'notRun': return 'Not run'
    case 'missing': return sideTruncated ? 'Truncated' : 'Absent'
  }
}

const taskOutcomeTone = (outcome: TaskCompareRow['leftStatus']): 'error' | 'warning' | 'success' | 'muted' => {
  switch (outcome) {
    case 'failed': return 'error'
    case 'running': return 'warning'
    case 'succeeded': return 'success'
    default: return 'muted'
  }
}

const parameterStatusLabel = (status: ParameterCompareRow['status']): string => {
  switch (status) {
    case 'changed': return 'Changed'
    case 'added': return 'Added'
    case 'removed': return 'Removed'
    case 'unchanged': return 'Unchanged'
  }
}

const parameterToneLabel = (tone: LiveTone): string | undefined =>
  tone === 'warning' ? 'Changed parameter' : undefined

const dataFlowToneLabel = (tone: LiveTone): string | undefined =>
  tone === 'warning' ? 'Decreased or removed data flow path' : undefined

/** LocalGrid table model for Parameters & Overrides Diff (sensitive values strictly redacted). */
export function compareParametersTable(
  rows: readonly ParameterCompareRow[],
  leftId: number,
  rightId: number
): LocalTableData {
  return {
    columns: [
      { name: 'Scope' },
      { name: 'Parameter' },
      { name: 'Type' },
      { name: 'Status' },
      { name: `Baseline (#${leftId})` },
      { name: `Target (#${rightId})` },
      { name: 'Source' },
      { name: 'Tone', role: 'tone' }
    ],
    rows: rows.map(row => {
      const sensitiveLabel = row.sensitiveStatusLabel
        ?? (row.sourceChanged ? SENSITIVE_SOURCE_CHANGED_LABEL : SENSITIVE_SOURCE_UNCHANGED_LABEL)
      const leftCell = row.sensitive
        ? sensitiveLabel
        : row.leftValue !== undefined ? displayText(row.leftValue) : null
      const rightCell = row.sensitive
        ? sensitiveLabel
        : row.rightValue !== undefined ? displayText(row.rightValue) : null
      const sourceCell = row.sourceChanged
        ? `${row.leftSourceDetail ?? '—'} -> ${row.rightSourceDetail ?? '—'}`
        : (row.rightSourceDetail ?? row.leftSourceDetail ?? '—')
      const tone = row.status === 'unchanged' ? '' : 'warning'
      return [
        row.scope,
        displayText(row.name),
        row.dataType,
        parameterStatusLabel(row.status),
        leftCell,
        rightCell,
        sourceCell,
        tone
      ]
    })
  }
}

/** LocalGrid table model for Data Flow Row-Count Deltas. */
export function compareDataFlowsTable(
  rows: readonly DataFlowCompareRow[],
  leftId: number,
  rightId: number
): LocalTableData {
  return {
    columns: [
      { name: 'Data Flow Task' },
      { name: 'Source / Destination Path' },
      { name: `Baseline (#${leftId}) Rows`, kind: 'number' },
      { name: `Target (#${rightId}) Rows`, kind: 'number' },
      { name: 'Row Delta' },
      { name: 'Buffers' },
      { name: 'Tone', role: 'tone' }
    ],
    rows: rows.map(row => [
      displayText(row.task),
      `${displayText(row.sourceComponent)} -> ${displayText(row.destinationComponent)}`,
      row.leftRows !== undefined ? String(row.leftRows) : null,
      row.rightRows !== undefined ? String(row.rightRows) : null,
      row.deltaText,
      `${row.leftBuffers ?? '—'} / ${row.rightBuffers ?? '—'}`,
      row.status === 'decreased' || row.status === 'removed' ? 'warning' : ''
    ])
  }
}

const TaskDeltaRow = memo(function TaskDeltaRow({
  row,
  maxDurationMs,
  leftTasksTruncated,
  rightTasksTruncated,
  onOpenTaskInStudio
}: {
  readonly row: TaskCompareRow
  readonly maxDurationMs: number
  readonly leftTasksTruncated: boolean
  readonly rightTasksTruncated: boolean
  readonly onOpenTaskInStudio?: (row: TaskCompareRow) => void
}) {
  const scale = maxDurationMs > 0 ? maxDurationMs : 1
  const leftPct = row.leftDurationMs !== undefined ? Math.min(100, Math.max(row.leftDurationMs > 0 ? 2 : 0, (row.leftDurationMs / scale) * 100)) : 0
  const rightPct = row.rightDurationMs !== undefined ? Math.min(100, Math.max(row.rightDurationMs > 0 ? 2 : 0, (row.rightDurationMs / scale) * 100)) : 0

  return <tr className="ssis-cmp-task-row" data-class={row.classification} data-status-changed={row.statusChanged ? '' : undefined}>
    <td className="ssis-cmp-task-name" style={{ paddingInlineStart: `${8 + Math.min(row.depth, 5) * 12}px` }} title={row.path}>
      <span className="ssis-cmp-task-title">{displayText(row.name)}</span>
      {(row.leftRuns > 1 || row.rightRuns > 1) && (
        <span className="ssis-cmp-runs-chip" title={`Baseline ${row.leftRuns} runs, Target ${row.rightRuns} runs`}>
          {row.leftRuns}/{row.rightRuns}x
        </span>
      )}
    </td>
    <td className="ssis-cmp-task-bars">
      <div className="ssis-cmp-bar-stack" aria-label={`Baseline ${formatCompareDuration(row.leftDurationMs)}, Target ${formatCompareDuration(row.rightDurationMs)}`}>
        <div className="ssis-cmp-bar-track">
          <span className="ssis-cmp-bar is-left" style={{ width: `${leftPct.toFixed(1)}%` }} />
        </div>
        <div className="ssis-cmp-bar-track">
          <span className={`ssis-cmp-bar is-right is-${row.classification}`} style={{ width: `${rightPct.toFixed(1)}%` }} />
        </div>
      </div>
    </td>
    <td className="ssis-cmp-num">{formatCompareDuration(row.leftDurationMs)}</td>
    <td className="ssis-cmp-num">{formatCompareDuration(row.rightDurationMs)}</td>
    <td className="ssis-cmp-num ssis-cmp-delta" data-class={row.classification}>{row.deltaText}</td>
    <td className="ssis-cmp-status-cell">
      {row.statusChanged ? <span className="ssis-cmp-status-change">
        <span className="ssis-cmp-status-tag" data-tone={taskOutcomeTone(row.leftStatus)}>{taskOutcomeLabel(row.leftStatus, leftTasksTruncated)}</span>
        <Icon name="arrow-right" />
        <span className="ssis-cmp-status-tag" data-tone={taskOutcomeTone(row.rightStatus)}>{taskOutcomeLabel(row.rightStatus, rightTasksTruncated)}</span>
      </span> : <span className="ssis-cmp-status-tag" data-tone={taskOutcomeTone(row.rightStatus)}>{taskOutcomeLabel(row.rightStatus, rightTasksTruncated)}</span>}
    </td>
    {onOpenTaskInStudio && <td className="ssis-cmp-action-cell">
      <button
        type="button"
        className="ssis-tool ssis-cmp-studio-btn"
        title={`Open ${row.name} in SSIS Studio with Heat Map overlay`}
        aria-label={`Open ${row.name} in SSIS Studio`}
        onClick={() => onOpenTaskInStudio(row)}
      >
        <Icon name="ssis-package" />
      </button>
    </td>}
  </tr>
})

function SsisExecutionCompareInner({
  leftModel,
  rightModel,
  connectionId,
  serverLabel,
  refreshing = false,
  refreshDisabled = false,
  grids,
  onSwap,
  onRefresh,
  onOpenExecution,
  onOpenInStudio,
  onCopySummary
}: SsisExecutionCompareProps) {
  const { notifications } = useWorkbench()
  const comparison = useMemo(() => compareSsisExecutions(leftModel, rightModel), [leftModel, rightModel])
  const { header } = comparison

  const [paramsChangedOnly, setParamsChangedOnly] = useState(false)
  const [tasksSort, setTasksSort] = useState<TaskCompareSort>('absDelta')
  const [tasksChangedOnly, setTasksChangedOnly] = useState(false)
  const [tasksExpanded, setTasksExpanded] = useState(false)
  const [activeDataFlowRow, setActiveDataFlowRow] = useState<number | undefined>(undefined)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    clearCopyTimer()
    setCopied(false)
    setTasksExpanded(false)
    setActiveDataFlowRow(undefined)
  }, [leftModel.overview.id, rightModel.overview.id, clearCopyTimer])

  useEffect(() => clearCopyTimer, [clearCopyTimer])

  const visibleParams = useMemo(
    () => paramsChangedOnly ? comparison.parameters.filter(p => p.status !== 'unchanged') : comparison.parameters,
    [comparison.parameters, paramsChangedOnly]
  )
  const paramsTable = useMemo(
    () => compareParametersTable(visibleParams, header.left.id, header.right.id),
    [visibleParams, header.left.id, header.right.id]
  )
  const paramRowKeys = useMemo(() => visibleParams.map(row => row.key), [visibleParams])

  const visibleTasks = useMemo(() => {
    const filtered = tasksChangedOnly
      ? comparison.tasks.filter(t => t.classification !== 'unchanged' || t.statusChanged)
      : comparison.tasks
    return sortTaskCompareRows(filtered, tasksSort)
  }, [comparison.tasks, tasksChangedOnly, tasksSort])

  const displayedTasks = useMemo(
    () => tasksExpanded || visibleTasks.length <= compareTaskRows ? visibleTasks : visibleTasks.slice(0, compareTaskRows),
    [visibleTasks, tasksExpanded]
  )

  const dataFlowsTable = useMemo(
    () => compareDataFlowsTable(comparison.dataFlows, header.left.id, header.right.id),
    [comparison.dataFlows, header.left.id, header.right.id]
  )
  const dataFlowRowKeys = useMemo(() => comparison.dataFlows.map(row => row.key), [comparison.dataFlows])

  const reportCopyError = useCallback((detail?: string) => {
    clearCopyTimer()
    setCopied(false)
    notifications.notify({
      severity: 'error',
      message: detail ? `Could not copy comparison summary: ${detail}` : 'Could not copy comparison summary to the clipboard.'
    })
  }, [clearCopyTimer, notifications])

  const markCopied = useCallback(() => {
    clearCopyTimer()
    setCopied(true)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      setCopied(false)
    }, COPY_SUMMARY_RESET_MS)
  }, [clearCopyTimer])

  const handleCopy = useCallback(async () => {
    const markdown = formatComparisonSummaryMarkdown(comparison)
    if (onCopySummary) {
      try {
        const ok = await onCopySummary(markdown)
        if (ok) markCopied()
        else reportCopyError()
      } catch (failure) {
        reportCopyError(failure instanceof Error ? failure.message : String(failure))
      }
      return
    }
    if (typeof window !== 'undefined' && window.varia?.writeClipboardText) {
      try {
        const res = await window.varia.writeClipboardText(markdown)
        if (res.ok) markCopied()
        else reportCopyError(res.error)
      } catch (failure) {
        reportCopyError(failure instanceof Error ? failure.message : String(failure))
      }
      return
    }
    reportCopyError('clipboard is not available.')
  }, [comparison, onCopySummary, markCopied, reportCopyError])

  const buildStudioTarget = useCallback((extra?: Partial<SsisStudioDeepLinkTarget>): SsisStudioDeepLinkTarget => ({
    folder: rightModel.overview.folder,
    project: rightModel.overview.project,
    package: rightModel.overview.package,
    executionId: rightModel.overview.id,
    ...(connectionId ? { connectionId } : {}),
    ...(serverLabel ?? rightModel.overview.server ? { serverLabel: serverLabel ?? rightModel.overview.server } : {}),
    execution: rightModel,
    ...extra
  }), [rightModel, connectionId, serverLabel])

  const openOverallInStudio = useMemo(
    () => onOpenInStudio ? () => onOpenInStudio(buildStudioTarget({ openTimeline: true })) : undefined,
    [onOpenInStudio, buildStudioTarget]
  )

  const openTaskInStudio = useMemo(
    () => onOpenInStudio
      ? (row: TaskCompareRow) => onOpenInStudio(buildStudioTarget({
          ...(row.executableId ? { taskDtsId: row.executableId } : {}),
          taskPath: row.path,
          taskName: row.name,
          surface: 'controlFlow',
          openTimeline: true
        }))
      : undefined,
    [onOpenInStudio, buildStudioTarget]
  )

  const openDataFlowInStudio = useMemo(
    () => onOpenInStudio
      ? (row: DataFlowCompareRow) => onOpenInStudio(buildStudioTarget({
          dataFlowTaskName: row.task,
          dataFlowComponent: row.destinationComponent || row.sourceComponent,
          taskName: row.task,
          surface: 'dataFlow',
          openTimeline: true
        }))
      : undefined,
    [onOpenInStudio, buildStudioTarget]
  )

  const handleActivateDataFlow = useCallback((rowIndex: number) => {
    if (!openDataFlowInStudio) return false
    const row = comparison.dataFlows[rowIndex]
    if (!row) return false
    openDataFlowInStudio(row)
    return true
  }, [openDataFlowInStudio, comparison.dataFlows])

  const selectedDataFlow = activeDataFlowRow !== undefined
    ? comparison.dataFlows[activeDataFlowRow]
    : comparison.dataFlows[0]

  const pathSummary = `${displayText(header.right.folder)} \\ ${displayText(header.right.project)} \\ ${displayText(header.right.package)}`
  const serverDisplay = serverLabel ?? header.right.server ?? header.left.server

  const truncationNote = comparison.leftTasksTruncated && comparison.rightTasksTruncated
    ? `Showing the first ${leftModel.tasks.length.toLocaleString('en-US')} baseline tasks and ${rightModel.tasks.length.toLocaleString('en-US')} target tasks; unmatched tasks may fall past the catalog cap.`
    : comparison.leftTasksTruncated
      ? `Showing the first ${leftModel.tasks.length.toLocaleString('en-US')} baseline tasks; tasks only in target may fall past the baseline cap.`
      : comparison.rightTasksTruncated
        ? `Showing the first ${rightModel.tasks.length.toLocaleString('en-US')} target tasks; tasks only in baseline may fall past the target cap.`
        : undefined

  return <div className="ssis-compare-doc" data-ssis-compare={`${header.left.id}:${header.right.id}`}>
    {/* Header Delta Strip */}
    <section className="ssis-cmp-header-strip" aria-label="Execution comparison summary">
      <div className="ssis-cmp-header-top">
        <div className="ssis-cmp-identity">
          <h2 className="ssis-cmp-title">
            <Icon name="git-compare" />
            <span>Execution #{header.left.id} vs #{header.right.id}</span>
          </h2>
          <span className="ssis-cmp-path" title={pathSummary}>
            {serverDisplay && <><strong>{displayText(serverDisplay)}</strong> · </>}
            {pathSummary}
          </span>
          {!header.samePackage && (
            <span className="ssis-cmp-badge is-warning" title="Baseline and Target executions belong to different packages">
              Different packages
            </span>
          )}
        </div>
        <div className="ssis-cmp-toolbar" role="toolbar" aria-label="Comparison actions">
          {onSwap && <button type="button" className="ssis-tool" onClick={onSwap} title="Swap Baseline and Target sides">
            <Icon name="arrow-swap" />Swap Sides
          </button>}
          {onRefresh && <button type="button" className="ssis-tool" disabled={refreshing || refreshDisabled} onClick={onRefresh} title="Refresh both executions">
            <Icon name={refreshing ? 'loading' : 'refresh'} spin={refreshing} />Refresh
          </button>}
          <button type="button" className="ssis-tool" onClick={() => void handleCopy()} title="Copy Markdown comparison summary (sensitive values excluded)">
            <Icon name={copied ? 'check' : 'copy'} />{copied ? 'Copied Summary' : 'Copy Comparison Summary'}
          </button>
          {openOverallInStudio && <button
            type="button"
            className="ssis-tool ssis-cmp-studio-primary"
            onClick={openOverallInStudio}
            title={`Open ${header.right.package} in SSIS Studio with Execution #${header.right.id} Heat Map overlay`}
          >
            <Icon name="ssis-package" />Open in SSIS Studio
          </button>}
        </div>
      </div>

      <div className="ssis-cmp-sides">
        <div className="ssis-cmp-side-card" data-side="left">
          <div className="ssis-cmp-side-head">
            <span className="ssis-cmp-side-role">Baseline</span>
            {onOpenExecution ? (
              <button type="button" className="link-button ssis-cmp-exec-link" onClick={() => onOpenExecution(header.left.id)}>
                Execution #{header.left.id}
              </button>
            ) : <strong className="ssis-cmp-exec-id">Execution #{header.left.id}</strong>}
            <StatusPill tone={sideTone(header.left.running, header.left.statusTone)} label={header.left.statusLabel} />
          </div>
          <div className="ssis-cmp-side-meta">
            <span>Started {ssisTime(header.left.started) || '—'}</span>
            <span>Duration <strong>{formatCompareDuration(header.left.durationMs)}</strong></span>
            {header.left.environment && <span>Env <strong>{displayText(header.left.environment)}</strong></span>}
            <span>{header.left.errors} errors · {header.left.warnings} warnings</span>
          </div>
        </div>

        <div className="ssis-cmp-delta-hero" data-direction={header.durationDirection} aria-label="Total duration delta">
          <span className="ssis-cmp-delta-hero-caption">Duration delta</span>
          <strong className="ssis-cmp-delta-hero-value">{header.durationDeltaText}</strong>
          <div className="ssis-cmp-delta-hero-pills">
            {header.statusChanged && <span className="ssis-cmp-mini-pill is-warning">Status changed</span>}
            {header.environmentChanged && <span className="ssis-cmp-mini-pill is-info">Environment changed</span>}
            {(header.left.totalRows > 0 || header.right.totalRows > 0) && (
              <span className="ssis-cmp-mini-pill">
                Rows {formatSignedRowDelta(header.rowDelta, header.rowDeltaPercent)}
              </span>
            )}
          </div>
        </div>

        <div className="ssis-cmp-side-card" data-side="right">
          <div className="ssis-cmp-side-head">
            <span className="ssis-cmp-side-role">Target</span>
            {onOpenExecution ? (
              <button type="button" className="link-button ssis-cmp-exec-link" onClick={() => onOpenExecution(header.right.id)}>
                Execution #{header.right.id}
              </button>
            ) : <strong className="ssis-cmp-exec-id">Execution #{header.right.id}</strong>}
            <StatusPill tone={sideTone(header.right.running, header.right.statusTone)} label={header.right.statusLabel} />
          </div>
          <div className="ssis-cmp-side-meta">
            <span>Started {ssisTime(header.right.started) || '—'}</span>
            <span>Duration <strong>{formatCompareDuration(header.right.durationMs)}</strong></span>
            {header.right.environment && <span>Env <strong>{displayText(header.right.environment)}</strong></span>}
            <span>{header.right.errors} errors · {header.right.warnings} warnings</span>
          </div>
        </div>
      </div>
    </section>

    {/* Parameters & Overrides Diff (LocalGrid) */}
    <section className="ssis-cmp-section" aria-label="Parameters and overrides diff">
      <div className="ssis-cmp-section-head">
        <div className="ssis-cmp-section-title-group">
          <h3 className="ssis-cmp-section-title">Parameters &amp; Overrides Diff</h3>
          <span className="ssis-cmp-section-count">
            {comparison.changedParameterCount} changed of {comparison.parameters.length}
            {comparison.sensitiveParameterCount > 0 && ` · ${comparison.sensitiveParameterCount} sensitive protected`}
          </span>
        </div>
        <div className="ssis-cmp-section-controls">
          <label className="checkbox-label ssis-cmp-toggle">
            <input type="checkbox" checked={paramsChangedOnly} onChange={e => setParamsChangedOnly(e.target.checked)} />
            <span>Changed only</span>
          </label>
        </div>
      </div>

      {visibleParams.length === 0 ? (
        <p className="ssis-properties-note">
          {comparison.parameters.length === 0
            ? 'No parameter values were recorded for either execution.'
            : 'All recorded parameters and override sources match between both executions.'}
        </p>
      ) : (
        <LocalGrid
          table={paramsTable}
          label="Parameters and overrides diff"
          preset="page"
          fit
          maxRows={12}
          filterable
          suggestedName={`Compare-${header.left.id}-${header.right.id}-Parameters`}
          state={grids?.parameters}
          rowKeys={paramRowKeys}
          toneLabel={parameterToneLabel}
        />
      )}
    </section>

    {/* Task Duration Delta Table & Bars (bounded + memoized) */}
    <section className="ssis-cmp-section" aria-label="Task duration deltas">
      <div className="ssis-cmp-section-head">
        <div className="ssis-cmp-section-title-group">
          <h3 className="ssis-cmp-section-title">Task Duration Deltas</h3>
          <span className="ssis-cmp-section-count">
            {comparison.tasks.length} tasks
            {comparison.failedTaskCount > 0 && ` · ${comparison.failedTaskCount} failed`}
            {` · ${comparison.slowerTaskCount} slower · ${comparison.fasterTaskCount} faster`}
          </span>
        </div>
        <div className="ssis-cmp-section-controls">
          <label className="checkbox-label ssis-cmp-toggle">
            <input type="checkbox" checked={tasksChangedOnly} onChange={e => setTasksChangedOnly(e.target.checked)} />
            <span>Changes only</span>
          </label>
          <span id={`ssis-cmp-task-sort-label-${header.left.id}-${header.right.id}`} className="visually-hidden">Task sort order</span>
          <Segmented
            id={`ssis-cmp-task-sort-${header.left.id}-${header.right.id}`}
            labelledBy={`ssis-cmp-task-sort-label-${header.left.id}-${header.right.id}`}
            segments={[
              { value: 'absDelta', label: 'Largest delta' },
              { value: 'regressionFirst', label: 'Regressions' },
              { value: 'executionOrder', label: 'Execution order' }
            ]}
            value={tasksSort}
            onChange={v => setTasksSort(v as TaskCompareSort)}
          />
        </div>
      </div>

      {visibleTasks.length === 0 ? (
        <p className="ssis-properties-note">
          {comparison.tasks.length === 0
            ? 'The catalog recorded no task execution statistics for either run.'
            : 'No task duration regressions, improvements, or status changes matched the current filter.'}
        </p>
      ) : (
        <>
          <div className="ssis-cmp-table-wrap">
            <table className="ssis-cmp-table ssis-cmp-tasks-table">
              <thead>
                <tr>
                  <th>Executable / Task</th>
                  <th>Baseline vs Target</th>
                  <th className="ssis-cmp-num">Baseline</th>
                  <th className="ssis-cmp-num">Target</th>
                  <th className="ssis-cmp-num">Delta</th>
                  <th>Status</th>
                  {openTaskInStudio && <th className="ssis-cmp-action-col">Studio</th>}
                </tr>
              </thead>
              <tbody>
                {displayedTasks.map(row => (
                  <TaskDeltaRow
                    key={row.key}
                    row={row}
                    maxDurationMs={comparison.maxTaskDurationMs}
                    leftTasksTruncated={comparison.leftTasksTruncated}
                    rightTasksTruncated={comparison.rightTasksTruncated}
                    onOpenTaskInStudio={openTaskInStudio}
                  />
                ))}
              </tbody>
            </table>
          </div>
          {visibleTasks.length > compareTaskRows && (
            <button
              type="button"
              className="link-button ssis-timeline-more"
              aria-expanded={tasksExpanded}
              onClick={() => setTasksExpanded(prev => !prev)}
            >
              {tasksExpanded ? 'Show fewer tasks' : `Show all ${visibleTasks.length.toLocaleString('en-US')} tasks`}
            </button>
          )}
        </>
      )}
      {truncationNote && <p className="ssis-properties-note" role="status">{truncationNote}</p>}
    </section>

    {/* Data Flow Row-Count Deltas (LocalGrid) */}
    <section className="ssis-cmp-section" aria-label="Data flow row-count deltas">
      <div className="ssis-cmp-section-head">
        <div className="ssis-cmp-section-title-group">
          <h3 className="ssis-cmp-section-title">Data Flow Row-Count Deltas</h3>
          <span className="ssis-cmp-section-count">
            {comparison.dataFlows.length} paths · {comparison.changedDataFlowCount} changed
          </span>
        </div>
        {openDataFlowInStudio && selectedDataFlow && (
          <div className="ssis-cmp-section-controls">
            <button
              type="button"
              className="ssis-tool"
              title={`Open ${selectedDataFlow.task} Data Flow in SSIS Studio`}
              onClick={() => openDataFlowInStudio(selectedDataFlow)}
            >
              <Icon name="ssis-dataflow" />Open Data Flow in SSIS Studio
            </button>
          </div>
        )}
      </div>

      {comparison.dataFlows.length === 0 ? (
        <p className="ssis-properties-note">
          No Data Flow statistics (<code>catalog.execution_data_statistics</code>) were recorded for either run. Row counts appear at Verbose logging level (or a custom logging level that captures data statistics).
        </p>
      ) : (
        <LocalGrid
          table={dataFlowsTable}
          label="Data flow row-count deltas"
          preset="page"
          fit
          maxRows={12}
          filterable
          suggestedName={`Compare-${header.left.id}-${header.right.id}-DataFlows`}
          state={grids?.dataFlows}
          rowKeys={dataFlowRowKeys}
          toneLabel={dataFlowToneLabel}
          onActiveRow={setActiveDataFlowRow}
          onActivateRow={openDataFlowInStudio ? handleActivateDataFlow : undefined}
        />
      )}
    </section>
  </div>
}

const SsisExecutionCompare = memo(SsisExecutionCompareInner)
export default SsisExecutionCompare
