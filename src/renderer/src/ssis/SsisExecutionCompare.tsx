// In-place side-by-side comparison of two SSISDB executions (QOL-22):
// Header Delta Strip, Parameters & Overrides Diff (strictly redacting sensitive = 1 values),
// Task Duration Delta Table & Bars, and Data Flow Row-Count Deltas, with Open in SSIS Studio deep links.
import { useEffect, useMemo, useState } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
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
import Icon from '../Icon'
import Segmented from '../kit/Segmented'
import StatusPill from '../kit/StatusPill'
import { ssisTime } from './properties-view'
import type { SsisStudioDeepLinkTarget } from '../ssis-studio/services/ssisdb-bridge'

export interface SsisExecutionCompareProps {
  readonly leftModel: SsisExecutionModel
  readonly rightModel: SsisExecutionModel
  readonly connectionId?: string
  readonly serverLabel?: string
  readonly refreshing?: boolean
  readonly refreshDisabled?: boolean
  readonly onSwap?: () => void
  readonly onRefresh?: () => void
  readonly onOpenExecution?: (executionId: number) => void
  readonly onOpenInStudio?: (target: SsisStudioDeepLinkTarget) => void
  readonly onCopySummary?: (markdown: string) => Promise<boolean> | boolean
}

const sideTone = (running: boolean, tone: 'error' | 'warning' | 'muted' | undefined): StatusTone =>
  running ? 'running' : tone === 'error' ? 'critical' : tone === 'warning' ? 'warning' : tone === 'muted' ? 'neutral' : 'success'

const taskOutcomeLabel = (outcome: TaskCompareRow['leftStatus']): string => {
  switch (outcome) {
    case 'succeeded': return 'Succeeded'
    case 'failed': return 'Failed'
    case 'running': return 'Running'
    case 'notRun': return 'Not run'
    case 'missing': return 'Absent'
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

function ParamDiffRow({ row }: { readonly row: ParameterCompareRow }) {
  return <tr className="ssis-cmp-param-row" data-status={row.status} data-sensitive={row.sensitive ? '' : undefined}>
    <td className="ssis-cmp-scope-cell"><span className="ssis-cmp-badge">{row.scope}</span></td>
    <td className="ssis-cmp-name-cell">
      <span className="ssis-cmp-param-name">{displayText(row.name)}</span>
      <span className="ssis-cmp-param-type">{row.dataType}</span>
    </td>
    {row.sensitive ? <>
      <td className="ssis-cmp-value-cell ssis-cmp-sensitive-cell" colSpan={2}>
        <span className="ssis-cmp-sensitive-pill" data-changed={row.sourceChanged ? '' : undefined}>
          <Icon name="lock" />
          <span>{row.sensitiveStatusLabel ?? (row.sourceChanged ? SENSITIVE_SOURCE_CHANGED_LABEL : SENSITIVE_SOURCE_UNCHANGED_LABEL)}</span>
        </span>
      </td>
    </> : <>
      <td className="ssis-cmp-value-cell" title={row.leftValue ?? ''}>
        <span className="ssis-cmp-val-text">{row.leftValue !== undefined ? displayText(row.leftValue) : '—'}</span>
      </td>
      <td className="ssis-cmp-value-cell" title={row.rightValue ?? ''}>
        <span className="ssis-cmp-val-text">{row.rightValue !== undefined ? displayText(row.rightValue) : '—'}</span>
      </td>
    </>}
    <td className="ssis-cmp-source-cell">
      <span className="ssis-cmp-source-pair" data-changed={row.sourceChanged ? '' : undefined}>
        <span className="ssis-cmp-source-tag">{row.leftSourceDetail ?? '—'}</span>
        {row.sourceChanged && <>
          <Icon name="arrow-right" />
          <span className="ssis-cmp-source-tag is-target">{row.rightSourceDetail ?? '—'}</span>
        </>}
      </span>
    </td>
  </tr>
}

function TaskDeltaRow({
  row,
  maxDurationMs,
  onOpenTaskInStudio
}: {
  readonly row: TaskCompareRow
  readonly maxDurationMs: number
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
        <span className="ssis-cmp-status-tag" data-tone={taskOutcomeTone(row.leftStatus)}>{taskOutcomeLabel(row.leftStatus)}</span>
        <Icon name="arrow-right" />
        <span className="ssis-cmp-status-tag" data-tone={taskOutcomeTone(row.rightStatus)}>{taskOutcomeLabel(row.rightStatus)}</span>
      </span> : <span className="ssis-cmp-status-tag" data-tone={taskOutcomeTone(row.rightStatus)}>{taskOutcomeLabel(row.rightStatus)}</span>}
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
}

function DataFlowDeltaRow({
  row,
  onOpenDataFlowInStudio
}: {
  readonly row: DataFlowCompareRow
  readonly onOpenDataFlowInStudio?: (row: DataFlowCompareRow) => void
}) {
  return <tr className="ssis-cmp-df-row" data-status={row.status}>
    <td className="ssis-cmp-df-task" title={row.path}>{displayText(row.task)}</td>
    <td className="ssis-cmp-df-path" title={`${row.sourceComponent} -> ${row.destinationComponent}`}>
      <span>{displayText(row.sourceComponent)}</span>
      <Icon name="arrow-right" />
      <span>{displayText(row.destinationComponent)}</span>
    </td>
    <td className="ssis-cmp-num">{row.leftRows !== undefined ? row.leftRows.toLocaleString('en-US') : '—'}</td>
    <td className="ssis-cmp-num">{row.rightRows !== undefined ? row.rightRows.toLocaleString('en-US') : '—'}</td>
    <td className="ssis-cmp-num ssis-cmp-delta" data-df-status={row.status}>{row.deltaText}</td>
    <td className="ssis-cmp-num">{row.leftBuffers ?? '—'} / {row.rightBuffers ?? '—'}</td>
    {onOpenDataFlowInStudio && <td className="ssis-cmp-action-cell">
      <button
        type="button"
        className="ssis-tool ssis-cmp-studio-btn"
        title={`Open ${row.task} Data Flow in SSIS Studio`}
        aria-label={`Open ${row.task} Data Flow in SSIS Studio`}
        onClick={() => onOpenDataFlowInStudio(row)}
      >
        <Icon name="ssis-dataflow" />
      </button>
    </td>}
  </tr>
}

export default function SsisExecutionCompare({
  leftModel,
  rightModel,
  connectionId,
  serverLabel,
  refreshing = false,
  refreshDisabled = false,
  onSwap,
  onRefresh,
  onOpenExecution,
  onOpenInStudio,
  onCopySummary
}: SsisExecutionCompareProps) {
  const comparison = useMemo(() => compareSsisExecutions(leftModel, rightModel), [leftModel, rightModel])
  const { header } = comparison

  const [paramsChangedOnly, setParamsChangedOnly] = useState(false)
  const [tasksSort, setTasksSort] = useState<TaskCompareSort>('absDelta')
  const [tasksChangedOnly, setTasksChangedOnly] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => { setCopied(false) }, [leftModel.overview.id, rightModel.overview.id])

  const visibleParams = useMemo(
    () => paramsChangedOnly ? comparison.parameters.filter(p => p.status !== 'unchanged') : comparison.parameters,
    [comparison.parameters, paramsChangedOnly]
  )

  const visibleTasks = useMemo(() => {
    const filtered = tasksChangedOnly
      ? comparison.tasks.filter(t => t.classification !== 'unchanged' || t.statusChanged)
      : comparison.tasks
    return sortTaskCompareRows(filtered, tasksSort)
  }, [comparison.tasks, tasksChangedOnly, tasksSort])

  const handleCopy = async () => {
    const markdown = formatComparisonSummaryMarkdown(comparison)
    if (onCopySummary) {
      const ok = await onCopySummary(markdown)
      setCopied(Boolean(ok))
      return
    }
    if (typeof window !== 'undefined' && window.varia?.writeClipboardText) {
      const res = await window.varia.writeClipboardText(markdown).catch(() => ({ ok: false as const }))
      setCopied(res.ok)
    }
  }

  const buildStudioTarget = (extra?: Partial<SsisStudioDeepLinkTarget>): SsisStudioDeepLinkTarget => ({
    folder: rightModel.overview.folder,
    project: rightModel.overview.project,
    package: rightModel.overview.package,
    executionId: rightModel.overview.id,
    ...(connectionId ? { connectionId } : {}),
    ...(serverLabel ?? rightModel.overview.server ? { serverLabel: serverLabel ?? rightModel.overview.server } : {}),
    execution: rightModel,
    ...extra
  })

  const openOverallInStudio = onOpenInStudio
    ? () => onOpenInStudio(buildStudioTarget({ openTimeline: true }))
    : undefined

  const openTaskInStudio = onOpenInStudio
    ? (row: TaskCompareRow) => onOpenInStudio(buildStudioTarget({
        ...(row.executableId ? { taskDtsId: row.executableId } : {}),
        taskPath: row.path,
        taskName: row.name,
        surface: 'controlFlow',
        openTimeline: true
      }))
    : undefined

  const openDataFlowInStudio = onOpenInStudio
    ? (row: DataFlowCompareRow) => onOpenInStudio(buildStudioTarget({
        dataFlowTaskName: row.task,
        dataFlowComponent: row.destinationComponent || row.sourceComponent,
        taskName: row.task,
        surface: 'dataFlow',
        openTimeline: true
      }))
    : undefined

  const pathSummary = `${displayText(header.right.folder)} \\ ${displayText(header.right.project)} \\ ${displayText(header.right.package)}`
  const serverDisplay = serverLabel ?? header.right.server ?? header.left.server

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

    {/* Parameters & Overrides Diff */}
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
        <div className="ssis-cmp-table-wrap">
          <table className="ssis-cmp-table">
            <thead>
              <tr>
                <th>Scope</th>
                <th>Parameter</th>
                <th>Baseline (#{header.left.id})</th>
                <th>Target (#{header.right.id})</th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {visibleParams.map(row => <ParamDiffRow key={row.key} row={row} />)}
            </tbody>
          </table>
        </div>
      )}
    </section>

    {/* Task Duration Delta Table & Bars */}
    <section className="ssis-cmp-section" aria-label="Task duration deltas">
      <div className="ssis-cmp-section-head">
        <div className="ssis-cmp-section-title-group">
          <h3 className="ssis-cmp-section-title">Task Duration Deltas</h3>
          <span className="ssis-cmp-section-count">
            {comparison.tasks.length} tasks · {comparison.regressionTaskCount} slower · {comparison.improvementTaskCount} faster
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
              {visibleTasks.map(row => (
                <TaskDeltaRow
                  key={row.key}
                  row={row}
                  maxDurationMs={comparison.maxTaskDurationMs}
                  onOpenTaskInStudio={openTaskInStudio}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>

    {/* Data Flow Row-Count Deltas */}
    <section className="ssis-cmp-section" aria-label="Data flow row-count deltas">
      <div className="ssis-cmp-section-head">
        <div className="ssis-cmp-section-title-group">
          <h3 className="ssis-cmp-section-title">Data Flow Row-Count Deltas</h3>
          <span className="ssis-cmp-section-count">
            {comparison.dataFlows.length} paths · {comparison.changedDataFlowCount} changed
          </span>
        </div>
      </div>

      {comparison.dataFlows.length === 0 ? (
        <p className="ssis-properties-note">
          No Data Flow statistics (<code>catalog.execution_data_statistics</code>) were recorded for either run. Row counts appear at Basic, Performance, and Verbose logging levels.
        </p>
      ) : (
        <div className="ssis-cmp-table-wrap">
          <table className="ssis-cmp-table">
            <thead>
              <tr>
                <th>Data Flow Task</th>
                <th>Source / Destination Path</th>
                <th className="ssis-cmp-num">Baseline Rows</th>
                <th className="ssis-cmp-num">Target Rows</th>
                <th className="ssis-cmp-num">Row Delta</th>
                <th className="ssis-cmp-num">Buffers</th>
                {openDataFlowInStudio && <th className="ssis-cmp-action-col">Studio</th>}
              </tr>
            </thead>
            <tbody>
              {comparison.dataFlows.map(row => (
                <DataFlowDeltaRow key={row.key} row={row} onOpenDataFlowInStudio={openDataFlowInStudio} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  </div>
}
