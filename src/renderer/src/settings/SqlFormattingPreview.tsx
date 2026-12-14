import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  BIGQUERY_PREVIEW_SAMPLE,
  buildAttributedDiff,
  FORMAT_RULE_UI_BY_KEY,
  formattingReportBadgeCount,
  previewLinesMatchingRule,
  resolveDialectValue,
  TSQL_PREVIEW_SAMPLE,
  type AttributedDiffLine,
  type EnabledStyleClasses,
  type FormatSqlResult,
  type SqlFormatBehavior,
  type SqlFormatDialect,
  type SqlFormatRuleKey,
  type SqlFormatStyleOptions
} from '../../../shared/formatting'
import type { ThemeState } from '../../../shared/theme/types'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'

export type PreviewSourceMode = 'tsqlSample' | 'bqSample' | 'currentEditor' | 'custom'
export type PreviewViewMode = 'formatted' | 'diff'

export const PREVIEW_MAX_LINES = 500

export interface SqlFormattingPreviewProps {
  readonly dialect: SqlFormatDialect
  readonly activeEditorDialect?: SqlFormatDialect
  readonly onDialectChange: (dialect: SqlFormatDialect) => void
  readonly options: SqlFormatStyleOptions
  readonly enabledClasses: EnabledStyleClasses
  readonly behavior: SqlFormatBehavior
  readonly baseVersion: number
  readonly profileName: string
  readonly hoveredRule: SqlFormatRuleKey | null
  readonly currentEditorSql?: string
  readonly editorRulerColumn?: number
  readonly theme?: ThemeState['active']
  readonly onApplyToEditor?: (formattedSql: string) => void | Promise<void>
  readonly onResultChange?: (result: FormatSqlResult | null, sourceSql: string) => void
}

const DEBOUNCE_MS = 140

function capPreviewSql(sql: string, maxLines: number): { readonly text: string; readonly totalLines: number; readonly truncated: boolean } {
  const normalized = sql.replace(/\r\n|\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length <= maxLines) {
    return { text: sql, totalLines: lines.length, truncated: false }
  }
  return {
    text: lines.slice(0, maxLines).join('\n'),
    totalLines: lines.length,
    truncated: true
  }
}

interface PreviewCodeLineProps {
  readonly lineNo: number
  readonly line: string
  readonly highlighted: boolean
  readonly overWidth: boolean
}

const PreviewCodeLine = memo(function PreviewCodeLine({ lineNo, line, highlighted, overWidth }: PreviewCodeLineProps) {
  return (
    <div
      className={'sql-fmt-code-line' + (highlighted ? ' is-rule-hl' : '') + (overWidth ? ' is-over-width' : '')}
      data-line={lineNo}
    >
      <span className="sql-fmt-code-ln">{lineNo}</span>
      <span className="sql-fmt-code-text">{line || ' '}</span>
    </div>
  )
})

interface PreviewDiffLineProps {
  readonly index: number
  readonly entry: AttributedDiffLine
  readonly selected: boolean
  readonly onToggle: (idx: number) => void
}

const PreviewDiffLine = memo(function PreviewDiffLine({ index, entry, selected, onToggle }: PreviewDiffLineProps) {
  return (
    <div
      role="listitem"
      className={`sql-fmt-diff-line is-${entry.kind}` + (selected ? ' is-selected' : '')}
      onClick={() => onToggle(index)}
    >
      <span className="sql-fmt-diff-sign">{entry.kind === 'added' ? '+' : entry.kind === 'removed' ? '-' : ' '}</span>
      <span className="sql-fmt-diff-ln">{entry.newLine ?? entry.oldLine ?? ''}</span>
      <span className="sql-fmt-diff-text">{entry.text || ' '}</span>
      {entry.attributedRules.length > 0 && (
        <span className="sql-fmt-diff-attrs" title="Why did this line change?">
          {entry.attributedRules.slice(0, 2).map(ruleKey => (
            <span key={ruleKey} className="sql-fmt-diff-tag">{FORMAT_RULE_UI_BY_KEY[ruleKey].label}</span>
          ))}
        </span>
      )}
    </div>
  )
})

export default function SqlFormattingPreview({
  dialect,
  activeEditorDialect,
  onDialectChange,
  options,
  enabledClasses,
  behavior,
  baseVersion,
  profileName,
  hoveredRule,
  currentEditorSql,
  editorRulerColumn,
  theme,
  onApplyToEditor,
  onResultChange
}: SqlFormattingPreviewProps) {
  const [sourceMode, setSourceMode] = useState<PreviewSourceMode>(dialect === 'bigquery' ? 'bqSample' : 'tsqlSample')
  const [customSql, setCustomSql] = useState(TSQL_PREVIEW_SAMPLE)
  const [viewMode, setViewMode] = useState<PreviewViewMode>('formatted')
  const [reportOpen, setReportOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [backendStatus, setBackendStatus] = useState<string>('')
  const [retryNonce, setRetryNonce] = useState(0)
  const [resultState, setResultState] = useState<{
    readonly result: FormatSqlResult
    readonly sourceSql: string
    readonly dialect: SqlFormatDialect
    readonly requestKey: string
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const [selectedDiffLine, setSelectedDiffLine] = useState<number | null>(null)
  const seqRef = useRef(0)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  // Lock preview dialect to `activeEditorDialect` whenever source is `'currentEditor'`.
  const effectiveDialect: SqlFormatDialect = sourceMode === 'currentEditor' && activeEditorDialect
    ? activeEditorDialect
    : dialect

  // Keep sample aligned when user switches preview dialect while on canned sample.
  useEffect(() => {
    if (sourceMode === 'tsqlSample' && dialect === 'bigquery') setSourceMode('bqSample')
    else if (sourceMode === 'bqSample' && dialect === 'tsql') setSourceMode('tsqlSample')
  }, [dialect, sourceMode])

  useEffect(() => {
    if (sourceMode === 'currentEditor' && activeEditorDialect && dialect !== activeEditorDialect) {
      onDialectChange(activeEditorDialect)
    }
  }, [sourceMode, activeEditorDialect, dialect, onDialectChange])

  const rawSourceSql = useMemo(() => {
    if (sourceMode === 'tsqlSample') return TSQL_PREVIEW_SAMPLE
    if (sourceMode === 'bqSample') return BIGQUERY_PREVIEW_SAMPLE
    if (sourceMode === 'currentEditor') return currentEditorSql?.trim() ? currentEditorSql : TSQL_PREVIEW_SAMPLE
    return customSql
  }, [sourceMode, currentEditorSql, customSql])

  const cappedSource = useMemo(() => capPreviewSql(rawSourceSql, PREVIEW_MAX_LINES), [rawSourceSql])
  const sourceSql = cappedSource.text

  const effectiveEditorRuler = editorRulerColumn !== undefined && Number.isFinite(editorRulerColumn) && editorRulerColumn >= 40 && editorRulerColumn <= 240
    ? Math.trunc(editorRulerColumn)
    : 100

  // Synchronous request fingerprint so changing rules/source/dialect invalidates stale results before useEffect runs (H-R3-2).
  const requestKey = useMemo(
    () => JSON.stringify([sourceSql, effectiveDialect, enabledClasses, options, { ...behavior, lintOnlyMode: false }, baseVersion, profileName, effectiveEditorRuler, retryNonce]),
    [sourceSql, effectiveDialect, enabledClasses, options, behavior, baseVersion, profileName, effectiveEditorRuler, retryNonce]
  )

  // Debounced live call to real backend `language.formatSql` with clean supersession.
  useEffect(() => {
    const seq = ++seqRef.current
    const formatApi = window.varia?.formatSql
    if (!formatApi) {
      setLoading(false)
      setBackendStatus('Formatter backend unavailable in this environment.')
      return () => { seqRef.current += 1 }
    }
    setLoading(true)
    const timer = window.setTimeout(() => {
      void formatApi({
        sql: sourceSql,
        dialect: effectiveDialect === 'bigquery' ? 'bigquery' : 'sqlserver',
        enabledClasses,
        options,
        behavior: { ...behavior, lintOnlyMode: false },
        baseVersion,
        profileName,
        editorRulerColumn: effectiveEditorRuler
      }).then(response => {
        if (seq !== seqRef.current) return
        setLoading(false)
        if (!response.ok) {
          setBackendStatus(response.error || 'Formatter backend is restarting…')
          return
        }
        setBackendStatus('')
        setResultState({ result: response.value, sourceSql, dialect: effectiveDialect, requestKey })
        onResultChange?.(response.value, rawSourceSql)
      }).catch(() => {
        if (seq !== seqRef.current) return
        setLoading(false)
        setBackendStatus('Formatter backend is restarting… showing last output.')
      })
    }, DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      seqRef.current += 1
    }
  }, [sourceSql, rawSourceSql, effectiveDialect, enabledClasses, options, behavior, baseVersion, profileName, effectiveEditorRuler, requestKey, retryNonce, onResultChange])

  // Never serve a stale result from another sourceSql, dialect, or rule set (H-R2-1, H-R3-2).
  const resultMatchesRequest = resultState !== null && resultState.requestKey === requestKey
  const matchedResult = resultMatchesRequest ? resultState.result : null
  const effectiveOutput = matchedResult && !matchedResult.aborted ? matchedResult.formattedSql : sourceSql
  const report = matchedResult?.report
  const aborted = matchedResult?.aborted === true
  const badgeCount = formattingReportBadgeCount(report)

  const maxLineWidthMode = resolveDialectValue(options.maxLineWidthMode, effectiveDialect)
  const configuredWidth = resolveDialectValue(options.maxLineWidth, effectiveDialect)
  const effectiveWidth = maxLineWidthMode === 'editorRuler' ? effectiveEditorRuler : configuredWidth
  const showRuler = (maxLineWidthMode === 'fixed' || maxLineWidthMode === 'editorRuler') && effectiveWidth >= 40 && effectiveWidth <= 240
  const rulerLabel = maxLineWidthMode === 'editorRuler'
    ? `Ruler ${effectiveWidth} cols (editor)`
    : showRuler
      ? `Ruler ${effectiveWidth} cols`
      : 'Ruler off'

  const allOutputLines = useMemo(() => effectiveOutput.replace(/\r\n|\r/g, '\n').split('\n'), [effectiveOutput])
  const outputTruncated = cappedSource.truncated || allOutputLines.length > PREVIEW_MAX_LINES
  const outputLines = useMemo(
    () => allOutputLines.length > PREVIEW_MAX_LINES ? allOutputLines.slice(0, PREVIEW_MAX_LINES) : allOutputLines,
    [allOutputLines]
  )
  const visibleOutputText = useMemo(() => outputLines.join('\n'), [outputLines])

  const highlightedLines = useMemo(
    () => previewLinesMatchingRule(visibleOutputText, hoveredRule),
    [visibleOutputText, hoveredRule]
  )

  const allDiffLines = useMemo(
    () => viewMode === 'diff' ? buildAttributedDiff(sourceSql, effectiveOutput, options, effectiveDialect, report, enabledClasses) : [],
    [viewMode, sourceSql, effectiveOutput, options, effectiveDialect, report, enabledClasses]
  )
  const diffTruncated = allDiffLines.length > PREVIEW_MAX_LINES
  const diffLines = useMemo(
    () => diffTruncated ? allDiffLines.slice(0, PREVIEW_MAX_LINES) : allDiffLines,
    [allDiffLines, diffTruncated]
  )

  const hoveredUi = hoveredRule ? FORMAT_RULE_UI_BY_KEY[hoveredRule] : null
  const dialectMismatch = Boolean(activeEditorDialect && effectiveDialect !== activeEditorDialect)
  const canApplyToEditor = sourceMode === 'currentEditor'
    && !dialectMismatch
    && !loading
    && !backendStatus
    && resultMatchesRequest
    && !aborted
    && Boolean(currentEditorSql?.trim())
  const canCopy = resultMatchesRequest && !loading && !backendStatus && !aborted

  const handleCopy = useCallback(async () => {
    if (!canCopy) return
    try {
      const textToCopy = outputTruncated ? visibleOutputText : effectiveOutput
      const res = await window.varia?.writeClipboardText(textToCopy)
      if (res?.ok) {
        setCopied(true)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          setCopied(false)
        }, 1500)
      }
    } catch { /* ignore */ }
  }, [canCopy, effectiveOutput, outputTruncated, visibleOutputText])

  const handleToggleDiffLine = useCallback((idx: number) => {
    setSelectedDiffLine(current => current === idx ? null : idx)
  }, [])

  const syntaxVars = theme ? {
    '--sql-kw': theme.syntax.keyword.foreground,
    '--sql-fn': theme.syntax.predefined.foreground,
    '--sql-str': theme.syntax.string.foreground,
    '--sql-num': theme.syntax.number.foreground,
    '--sql-cm': theme.syntax.comment.foreground
  } as CSSProperties : undefined

  const reportTone = aborted || (report && (!report.verified || !report.idempotent))
    ? 'error'
    : badgeCount > 0 ? 'warning' : 'success'

  const selectSource = (mode: PreviewSourceMode) => {
    setSourceMode(mode)
    if (mode === 'tsqlSample') onDialectChange('tsql')
    else if (mode === 'bqSample') onDialectChange('bigquery')
    else if (mode === 'currentEditor' && activeEditorDialect) onDialectChange(activeEditorDialect)
  }

  const totalLineCount = cappedSource.truncated ? cappedSource.totalLines : allOutputLines.length

  return (
    <div className="sql-fmt-preview" data-sql-fmt-preview style={syntaxVars}>
      <div className="sql-fmt-preview-bar">
        <div className="sql-fmt-preview-bar-group">
          <span className="sql-fmt-preview-title">Live Preview</span>
          <select
            className="ui-field sql-fmt-compact-select"
            aria-label="Preview SQL source"
            value={sourceMode}
            onChange={event => selectSource(event.target.value as PreviewSourceMode)}
          >
            <option value="tsqlSample">T-SQL Sample</option>
            <option value="bqSample">BigQuery Sample</option>
            <option value="currentEditor" disabled={!currentEditorSql?.trim()}>Current Editor SQL</option>
            <option value="custom">Paste Custom SQL</option>
          </select>
          <div className="chip-group dense" role="group" aria-label="Preview view mode">
            <button type="button" className="chip" aria-pressed={viewMode === 'formatted'} onClick={() => setViewMode('formatted')}>Formatted</button>
            <button type="button" className="chip" aria-pressed={viewMode === 'diff'} onClick={() => setViewMode('diff')}>Diff</button>
          </div>
        </div>
        <div className="sql-fmt-preview-bar-group">
          <StateChipPopover
            open={reportOpen}
            onOpenChange={setReportOpen}
            tone={reportTone}
            placement="below"
            align="start"
            dismissOnModal={false}
            triggerClassName="chip sql-fmt-report-chip"
            triggerAriaLabel={`Formatting Report (${badgeCount} items)`}
            triggerDataAttributes={{ 'data-sql-fmt-report-trigger': 'true' }}
            triggerContent={
              <>
                <Icon name={aborted ? 'error' : badgeCount > 0 ? 'warning' : 'verified'} />
                <span>Report · {badgeCount}</span>
              </>
            }
            popoverClassName="sql-fmt-report-popover"
            popoverAriaLabel="Formatting Report"
          >
            <div className="sql-fmt-report-head">
              <strong>Formatting Report</strong>
              <span className="sql-fmt-report-status" data-tone={reportTone}>
                {aborted ? 'Aborted (Source Kept)' : report?.verified ? (report.idempotent ? 'Verified · Idempotent' : 'Verified · Non-idempotent') : 'Unverified'}
              </span>
            </div>
            {aborted && matchedResult?.abortReason && (
              <p className="sql-fmt-report-abort">{matchedResult.abortReason}</p>
            )}
            {report && (
              <div className="sql-fmt-report-grid">
                <div className="sql-fmt-report-metric"><span>Layout</span><strong>{report.changedTokensByClass.layout}</strong></div>
                <div className="sql-fmt-report-metric"><span>Casing</span><strong>{report.changedTokensByClass.casing}</strong></div>
                <div className="sql-fmt-report-metric"><span>Normalize</span><strong>{report.changedTokensByClass.normalize}</strong></div>
                <div className="sql-fmt-report-metric"><span>Rewrite</span><strong>{report.changedTokensByClass.rewrite}</strong></div>
              </div>
            )}
            {report && report.linesOverWidth > 0 && (
              <div className="sql-fmt-report-section">
                <span className="sql-fmt-report-label">Lines over width ({effectiveWidth} cols): {report.linesOverWidth}</span>
              </div>
            )}
            {report && report.conflicts.length > 0 && (
              <div className="sql-fmt-report-section">
                <span className="sql-fmt-report-label">Conflicts ({report.conflicts.length})</span>
                <ul className="sql-fmt-report-list">
                  {report.conflicts.map((item, idx) => <li key={`${item.rule}-${idx}`}><code>{item.rule}</code>: {item.message}</li>)}
                </ul>
              </div>
            )}
            {report && report.inactiveRules.length > 0 && (
              <div className="sql-fmt-report-section">
                <span className="sql-fmt-report-label">Inactive / skipped rules ({report.inactiveRules.length})</span>
                <ul className="sql-fmt-report-list">
                  {report.inactiveRules.slice(0, 12).map((item, idx) => (
                    <li key={`${item.rule}-${idx}`}><code>{item.rule}</code> · {item.reason}</li>
                  ))}
                  {report.inactiveRules.length > 12 && <li>+{report.inactiveRules.length - 12} more</li>}
                </ul>
              </div>
            )}
            {report && report.ambiguousColumns.length > 0 && (
              <div className="sql-fmt-report-section">
                <span className="sql-fmt-report-label">Ambiguous columns left unqualified ({report.ambiguousColumns.length})</span>
                <ul className="sql-fmt-report-list">
                  {report.ambiguousColumns.map(col => <li key={col}><code>{col}</code></li>)}
                </ul>
              </div>
            )}
            {report && report.skippedSpans.length > 0 && (
              <div className="sql-fmt-report-section">
                <span className="sql-fmt-report-label">Skipped / fmt: off / parse-error spans ({report.skippedSpans.length})</span>
                <ul className="sql-fmt-report-list">
                  {report.skippedSpans.map((span, idx) => (
                    <li key={`${span.kind}-${span.startLine}-${idx}`}>
                      <strong>{span.kind}</strong> L{span.startLine}–{span.endLine}: {span.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {report && report.sentinelsMasked > 0 && (
              <div className="sql-fmt-report-section">
                <span className="sql-fmt-report-label">Template/SQLCMD sentinels preserved: {report.sentinelsMasked}</span>
              </div>
            )}
            {!report && <p className="sql-fmt-report-empty">Waiting for formatter preview result…</p>}
          </StateChipPopover>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            data-control-size="dense"
            disabled={!canCopy}
            title={
              aborted
                ? 'Copy blocked: verification failed and source was preserved.'
                : !resultMatchesRequest || loading
                  ? 'Waiting for formatted output…'
                  : backendStatus
                    ? 'Copy unavailable while formatter backend is unavailable.'
                    : outputTruncated
                      ? `Copy formatted preview (first ${PREVIEW_MAX_LINES} lines)`
                      : 'Copy formatted SQL'
            }
            onClick={() => void handleCopy()}
          >
            <Icon name={copied ? 'check' : 'copy'} />
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          {onApplyToEditor && (
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              data-control-size="dense"
              disabled={!canApplyToEditor}
              title={
                aborted
                  ? 'Apply blocked: verification failed.'
                  : sourceMode !== 'currentEditor'
                    ? 'Switch preview source to Current Editor SQL to apply'
                    : dialectMismatch
                      ? 'Apply disabled: preview dialect does not match active editor dialect'
                      : !currentEditorSql?.trim()
                        ? 'Active editor has no SQL to apply'
                        : loading || !resultMatchesRequest
                          ? 'Waiting for formatted output of current editor SQL…'
                          : backendStatus
                            ? 'Apply unavailable while formatter backend is unavailable.'
                            : 'Apply selected formatting profile to active editor'
              }
              onClick={() => { if (canApplyToEditor) void onApplyToEditor(effectiveOutput) }}
            >
              Apply
            </button>
          )}
        </div>
      </div>

      {/* Fixed-height status strip for zero-shift backend/abort/truncation feedback */}
      <div className="sql-fmt-preview-status" data-tone={aborted ? 'error' : backendStatus ? 'warning' : 'neutral'}>
        <span className="sql-fmt-preview-status-text">
          {aborted
            ? `Verification aborted — source preserved (${matchedResult?.abortReason ?? 'token mismatch'}). Apply and Copy are disabled.`
            : backendStatus
              ? backendStatus
              : loading
                ? 'Formatting preview…'
                : `${effectiveDialect === 'bigquery' ? 'BigQuery' : 'T-SQL'} · ${rulerLabel} · ${report?.changed ? 'Formatted' : 'Matches source'}${outputTruncated ? ` · Preview capped at ${PREVIEW_MAX_LINES} of ${totalLineCount.toLocaleString('en-US')} lines` : ''}`}
        </span>
        {backendStatus && (
          <button
            type="button"
            className="ui-button sql-fmt-retry-btn"
            data-control-variant="secondary"
            data-control-size="dense"
            onClick={() => {
              setBackendStatus('')
              setRetryNonce(n => n + 1)
            }}
          >
            Retry
          </button>
        )}
      </div>

      <div className="sql-fmt-preview-body">
        {sourceMode === 'custom' && (
          <textarea
            className="ui-field sql-fmt-custom-input"
            aria-label="Custom SQL input for live preview"
            spellCheck={false}
            value={customSql}
            onChange={event => setCustomSql(event.target.value)}
            placeholder="Paste T-SQL or BigQuery SQL here to preview formatting live…"
          />
        )}

        <div className="sql-fmt-preview-viewport" role="region" aria-label="SQL formatting live preview output">
          {viewMode === 'formatted' ? (
            <div className="sql-fmt-code-surface">
              {showRuler && (
                <div
                  className="sql-fmt-width-ruler"
                  data-ruler-col={effectiveWidth}
                  style={{ left: `calc(40px + ${effectiveWidth}ch)` }}
                  title={`Max line width: ${effectiveWidth} columns`}
                  aria-hidden="true"
                />
              )}
              {outputLines.map((line, index) => {
                const lineNo = index + 1
                return (
                  <PreviewCodeLine
                    key={lineNo}
                    lineNo={lineNo}
                    line={line}
                    highlighted={highlightedLines.has(lineNo)}
                    overWidth={showRuler && line.length > effectiveWidth}
                  />
                )
              })}
              {outputTruncated && (
                <div className="sql-fmt-preview-truncated" data-preview-truncated="true">
                  Showing first {PREVIEW_MAX_LINES} of {totalLineCount.toLocaleString('en-US')} lines in preview. Apply formats the full editor document.
                </div>
              )}
            </div>
          ) : (
            <div className="sql-fmt-diff-surface" role="list" aria-label="Formatting diff with rule attribution">
              {diffLines.map((entry, idx) => (
                <PreviewDiffLine
                  key={idx}
                  index={idx}
                  entry={entry}
                  selected={selectedDiffLine === idx}
                  onToggle={handleToggleDiffLine}
                />
              ))}
              {(diffTruncated || cappedSource.truncated) && (
                <div className="sql-fmt-preview-truncated" data-preview-truncated="true">
                  Diff preview capped at {PREVIEW_MAX_LINES} rows ({totalLineCount.toLocaleString('en-US')} source lines total).
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Fixed-height hover mini-snippet slot (zero layout shift!) */}
      <div className="sql-fmt-hover-card" aria-live="polite">
        {hoveredUi ? (
          <>
            <div className="sql-fmt-hover-head">
              <strong>{hoveredUi.label}</strong>
              <span>{hoveredUi.description}</span>
            </div>
            <div className="sql-fmt-hover-snippets">
              <div className="sql-fmt-mini-box">
                <span className="sql-fmt-mini-label">Before</span>
                <pre>{hoveredUi.beforeSnippet}</pre>
              </div>
              <span className="sql-fmt-mini-arrow" aria-hidden="true"><Icon name="arrow-right" /></span>
              <div className="sql-fmt-mini-box">
                <span className="sql-fmt-mini-label">After</span>
                <pre>{hoveredUi.afterSnippet}</pre>
              </div>
            </div>
          </>
        ) : (
          <div className="sql-fmt-hover-placeholder">
            Hover or focus any rule on the left to highlight affected lines above and inspect a Before / After mini-snippet.
          </div>
        )}
      </div>
    </div>
  )
}
