import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from 'react'
import type { editor } from 'monaco-editor'
import {
  BIGQUERY_PREVIEW_SAMPLE,
  buildAttributedDiff,
  FORMAT_RULE_UI_BY_KEY,
  formattingReportBadgeCount,
  previewLinesMatchingRule,
  resolveDialectValue,
  sanitizeFormatDatabase,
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
import { skippedSpansOnShownLines } from '../services/sql-formatting'
import Segmented from '../kit/Segmented'
import StateChipPopover from '../kit/StateChipPopover'

export type PreviewSourceMode = 'tsqlSample' | 'bqSample' | 'currentEditor' | 'custom'
export type PreviewViewMode = 'formatted' | 'diff'

const previewSources: Record<PreviewSourceMode, string> = {
  tsqlSample: 'T-SQL Sample', bqSample: 'BigQuery Sample', currentEditor: 'Current Editor SQL', custom: 'Paste Custom SQL'
}

export const PREVIEW_MAX_LINES = 500
export const PREVIEW_MAX_CHARS = 32_768

export interface PreviewDetectSource {
  readonly mode: PreviewSourceMode
  readonly sql: string
  readonly dialect: SqlFormatDialect
}

const ruleLabel = (rule: string) => FORMAT_RULE_UI_BY_KEY[rule as SqlFormatRuleKey]?.label ?? rule

export interface LastRunFormattingReport {
  readonly report: FormatSqlResult['report']
  readonly profileName: string
  readonly dialect: SqlFormatDialect
  readonly sourceLabel: string
  readonly docId?: string
  readonly docVersion?: number
}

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
  /** Optional static SQL string (used in unit tests or when no live Monaco model is attached). */
  readonly currentEditorSql?: string
  /** Optional live Monaco model; subscribed ONLY when `sourceMode === 'currentEditor'` and debounced so typing never re-renders the Studio. */
  readonly activeEditorModel?: editor.ITextModel
  /** Active editor document ID (scopes `lastRunReport` to the active document in Current Editor SQL mode). */
  readonly activeEditorDocId?: string
  /** Active editor connection ID (forwarded in `formatSql` when previewing Current Editor SQL). */
  readonly activeEditorConnectionId?: string
  /** Active editor database/dataset (sanitized and forwarded in `formatSql` when previewing Current Editor SQL). */
  readonly activeEditorDatabase?: string
  readonly editorRulerColumn?: number
  readonly theme?: ThemeState['active']
  readonly lastRunReport?: LastRunFormattingReport | null
  readonly detectSourceRef?: MutableRefObject<(() => PreviewDetectSource) | null>
  readonly onApplyToEditor?: (formattedSql: string) => void | Promise<void>
  readonly onResultChange?: (result: FormatSqlResult | null, sourceSql: string) => void
}

const DEBOUNCE_MS = 140

export interface CappedPreviewSql {
  readonly text: string
  readonly totalLines: number
  readonly totalChars: number
  readonly truncated: boolean
  readonly truncatedByLines: boolean
  readonly truncatedByChars: boolean
}

function sliceSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  let end = maxChars
  if (end > 0 && end < text.length && text.charCodeAt(end - 1) === 13 && text.charCodeAt(end) === 10) end--
  if (end > 0 && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--
  return text.slice(0, end)
}

function countLinesFast(text: string): number {
  let lines = 1
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    if (ch === 13 /* \r */) {
      lines++
      if (text.charCodeAt(i + 1) === 10) i++
    } else if (ch === 10 /* \n */) {
      lines++
    }
  }
  return lines
}

export function capPreviewSql(
  sql: string,
  maxLines: number = PREVIEW_MAX_LINES,
  maxChars: number = PREVIEW_MAX_CHARS
): CappedPreviewSql {
  const totalChars = sql.length
  const totalLines = countLinesFast(sql)
  if (totalLines <= maxLines && totalChars <= maxChars) {
    return { text: sql, totalLines, totalChars, truncated: false, truncatedByLines: false, truncatedByChars: false }
  }
  let cutEnd = sql.length
  let seenLines = 1
  let truncatedByLines = false
  let truncatedByChars = false
  const limit = Math.min(sql.length, maxChars)
  for (let i = 0; i < limit; i++) {
    const ch = sql.charCodeAt(i)
    if (ch === 13 /* \r */ || ch === 10 /* \n */) {
      if (seenLines >= maxLines) {
        cutEnd = i
        truncatedByLines = true
        break
      }
      seenLines++
      if (ch === 13 && sql.charCodeAt(i + 1) === 10) i++
    }
  }
  if (!truncatedByLines && totalChars > maxChars) {
    cutEnd = maxChars
    truncatedByChars = true
  } else if (cutEnd > maxChars) {
    cutEnd = maxChars
    truncatedByChars = true
  }
  const text = sliceSurrogateSafe(sql, cutEnd)
  return {
    text,
    totalLines,
    totalChars,
    truncated: truncatedByLines || truncatedByChars,
    truncatedByLines,
    truncatedByChars
  }
}

/**
 * Reads at most `maxLines` / `maxChars` directly from a Monaco model without copying lines past the cap.
 */
export function readCappedModelSql(
  model: editor.ITextModel,
  maxLines: number = PREVIEW_MAX_LINES,
  maxChars: number = PREVIEW_MAX_CHARS
): CappedPreviewSql {
  if (typeof model.getLineCount === 'function' && typeof model.getLineContent === 'function') {
    const totalLines = Math.max(1, model.getLineCount())
    const totalChars = typeof model.getValueLength === 'function' ? model.getValueLength() : undefined
    if (totalLines <= maxLines && (totalChars === undefined || totalChars <= maxChars)) {
      return capPreviewSql(model.getValue(), maxLines, maxChars)
    }
    const eol = typeof model.getEOL === 'function' ? (model.getEOL() || '\n') : '\n'
    const parts: string[] = []
    let len = 0
    let truncatedByChars = false
    const lineLimit = Math.min(totalLines, maxLines)
    for (let ln = 1; ln <= lineLimit; ln++) {
      const piece = ln === 1 ? model.getLineContent(ln) : `${eol}${model.getLineContent(ln)}`
      if (len + piece.length > maxChars) {
        parts.push(sliceSurrogateSafe(piece, maxChars - len))
        len = maxChars
        truncatedByChars = true
        break
      }
      parts.push(piece)
      len += piece.length
    }
    const truncatedByLines = totalLines > maxLines && !truncatedByChars
    return {
      text: parts.join(''),
      totalLines,
      totalChars: totalChars ?? len,
      truncated: truncatedByLines || truncatedByChars || totalLines > maxLines || (totalChars !== undefined && totalChars > maxChars),
      truncatedByLines,
      truncatedByChars
    }
  }
  return capPreviewSql(model.getValue(), maxLines, maxChars)
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = Math.floor(Math.random() * 16)
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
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
  activeEditorModel,
  activeEditorDocId,
  activeEditorConnectionId,
  activeEditorDatabase,
  editorRulerColumn,
  theme,
  lastRunReport,
  detectSourceRef,
  onApplyToEditor,
  onResultChange
}: SqlFormattingPreviewProps) {
  const [sourceMode, setSourceMode] = useState<PreviewSourceMode>(dialect === 'bigquery' ? 'bqSample' : 'tsqlSample')
  const [customSql, setCustomSql] = useState(TSQL_PREVIEW_SAMPLE)
  const [viewMode, setViewMode] = useState<PreviewViewMode>('formatted')
  const viewId = useId()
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
  const [liveEditorSnapshot, setLiveEditorSnapshot] = useState<CappedPreviewSql | null>(() => {
    if (sourceMode !== 'currentEditor' || !activeEditorModel || activeEditorModel.isDisposed?.()) return null
    try { return readCappedModelSql(activeEditorModel) } catch { return null }
  })
  const seqRef = useRef(0)
  const copyTimerRef = useRef<number | null>(null)
  const onResultChangeRef = useRef(onResultChange)
  onResultChangeRef.current = onResultChange

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  // Subscribe to `activeEditorModel.onDidChangeContent` ONLY while previewing Current Editor SQL (SF7),
  // debounced so edits never re-render the Studio rule list and edits past the cap never bump `sourceSql`.
  useEffect(() => {
    if (sourceMode !== 'currentEditor' || !activeEditorModel || activeEditorModel.isDisposed?.()) {
      return
    }
    const readNow = () => {
      if (activeEditorModel.isDisposed?.()) return
      try {
        const next = readCappedModelSql(activeEditorModel)
        setLiveEditorSnapshot(prev => (
          prev
          && prev.text === next.text
          && prev.totalLines === next.totalLines
          && prev.totalChars === next.totalChars
          && prev.truncated === next.truncated
          && prev.truncatedByLines === next.truncatedByLines
          && prev.truncatedByChars === next.truncatedByChars
        ) ? prev : next)
      } catch { /* ignore */ }
    }
    readNow()
    if (typeof activeEditorModel.onDidChangeContent !== 'function') return
    let debounceTimer: number | null = null
    const sub = activeEditorModel.onDidChangeContent(() => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null
        readNow()
      }, DEBOUNCE_MS)
    })
    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      sub?.dispose?.()
    }
  }, [sourceMode, activeEditorModel])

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

  // Expose live Detect Style source getter so Detect Style always scans the selected preview source & dialect (SF6).
  useEffect(() => {
    if (!detectSourceRef) return
    detectSourceRef.current = () => {
      if (sourceMode === 'tsqlSample') return { mode: 'tsqlSample', sql: TSQL_PREVIEW_SAMPLE, dialect: 'tsql' }
      if (sourceMode === 'bqSample') return { mode: 'bqSample', sql: BIGQUERY_PREVIEW_SAMPLE, dialect: 'bigquery' }
      if (sourceMode === 'custom') return { mode: 'custom', sql: customSql, dialect: effectiveDialect }
      const editorFullSql = activeEditorModel && !activeEditorModel.isDisposed?.()
        ? activeEditorModel.getValue()
        : (currentEditorSql ?? '')
      return { mode: 'currentEditor', sql: editorFullSql, dialect: effectiveDialect }
    }
    return () => {
      if (detectSourceRef.current) detectSourceRef.current = null
    }
  }, [detectSourceRef, sourceMode, customSql, effectiveDialect, activeEditorModel, currentEditorSql])

  const hasCurrentEditorOption = useMemo(() => {
    if (currentEditorSql !== undefined) return true
    return Boolean(activeEditorModel && !activeEditorModel.isDisposed?.())
  }, [currentEditorSql, activeEditorModel])

  const cappedSource = useMemo<CappedPreviewSql>(() => {
    if (sourceMode === 'tsqlSample') return capPreviewSql(TSQL_PREVIEW_SAMPLE)
    if (sourceMode === 'bqSample') return capPreviewSql(BIGQUERY_PREVIEW_SAMPLE)
    if (sourceMode === 'custom') return capPreviewSql(customSql)
    if (activeEditorModel && !activeEditorModel.isDisposed?.()) {
      const snap = liveEditorSnapshot ?? readCappedModelSql(activeEditorModel)
      return snap.text.trim()
        ? snap
        : { text: '', totalLines: 0, totalChars: 0, truncated: false, truncatedByLines: false, truncatedByChars: false }
    }
    if (currentEditorSql?.trim()) {
      return capPreviewSql(currentEditorSql)
    }
    return { text: '', totalLines: 0, totalChars: 0, truncated: false, truncatedByLines: false, truncatedByChars: false }
  }, [sourceMode, customSql, activeEditorModel, liveEditorSnapshot, currentEditorSql])

  const sourceSql = cappedSource.text
  const isEmptyCurrentEditor = sourceMode === 'currentEditor' && sourceSql.trim().length === 0

  // Mirror `runFormat`: send `editorRulerColumn` ONLY when the ruler is explicitly configured (40–240), never fabricating 100 when off/0 (SF1).
  const validEditorRuler = editorRulerColumn !== undefined && Number.isFinite(editorRulerColumn) && editorRulerColumn >= 40 && editorRulerColumn <= 240
    ? Math.trunc(editorRulerColumn)
    : undefined

  // Forward editor indent/tabs, connectionId, and sanitized database when previewing Current Editor SQL so preview matches Apply (SF3).
  const editorInputs = useMemo(() => {
    if (sourceMode !== 'currentEditor') {
      return {
        connectionId: undefined as string | undefined,
        database: undefined as string | undefined,
        editorIndentSize: undefined as number | undefined,
        editorInsertSpaces: undefined as boolean | undefined
      }
    }
    let editorIndentSize: number | undefined
    let editorInsertSpaces: boolean | undefined
    if (activeEditorModel && !activeEditorModel.isDisposed?.() && typeof activeEditorModel.getOptions === 'function') {
      try {
        const opts = activeEditorModel.getOptions()
        if (typeof opts?.indentSize === 'number' && Number.isFinite(opts.indentSize)) {
          editorIndentSize = Math.max(1, Math.min(8, Math.trunc(opts.indentSize)))
        }
        if (typeof opts?.insertSpaces === 'boolean') {
          editorInsertSpaces = opts.insertSpaces
        }
      } catch { /* ignore */ }
    }
    const formatDialect = effectiveDialect === 'bigquery' ? 'bigquery' : 'sqlserver'
    return {
      connectionId: activeEditorConnectionId || undefined,
      database: sanitizeFormatDatabase(activeEditorDatabase, formatDialect),
      editorIndentSize,
      editorInsertSpaces
    }
  }, [sourceMode, activeEditorModel, activeEditorConnectionId, activeEditorDatabase, effectiveDialect])

  const previewBehavior = useMemo(() => ({ ...behavior, lintOnlyMode: false }), [behavior])

  // Synchronous request fingerprint keyed on the capped preview payload so edits past the cap do NOT re-run the effect (SF4).
  const requestKey = useMemo(
    () => JSON.stringify([
      isEmptyCurrentEditor,
      sourceSql,
      effectiveDialect,
      enabledClasses,
      options,
      previewBehavior,
      baseVersion,
      profileName,
      validEditorRuler ?? null,
      editorInputs.connectionId ?? null,
      editorInputs.database ?? null,
      editorInputs.editorIndentSize ?? null,
      editorInputs.editorInsertSpaces ?? null,
      retryNonce
    ]),
    [
      isEmptyCurrentEditor,
      sourceSql,
      effectiveDialect,
      enabledClasses,
      options,
      previewBehavior,
      baseVersion,
      profileName,
      validEditorRuler,
      editorInputs.connectionId,
      editorInputs.database,
      editorInputs.editorIndentSize,
      editorInputs.editorInsertSpaces,
      retryNonce
    ]
  )

  const latestRequestRef = useRef({
    isEmptyCurrentEditor,
    sourceSql,
    effectiveDialect,
    enabledClasses,
    options,
    previewBehavior,
    baseVersion,
    profileName,
    validEditorRuler,
    editorInputs,
    requestKey
  })
  latestRequestRef.current = {
    isEmptyCurrentEditor,
    sourceSql,
    effectiveDialect,
    enabledClasses,
    options,
    previewBehavior,
    baseVersion,
    profileName,
    validEditorRuler,
    editorInputs,
    requestKey
  }

  // Debounced live call to real backend `language.formatSql` keyed solely on `requestKey`, cancelling superseded requests via `languageCancel`.
  useEffect(() => {
    const seq = ++seqRef.current
    const snap = latestRequestRef.current
    if (snap.isEmptyCurrentEditor) {
      setLoading(false)
      setBackendStatus('')
      setResultState(null)
      onResultChangeRef.current?.(null, '')
      return () => { seqRef.current += 1 }
    }
    const formatApi = window.varia?.formatSql
    if (!formatApi) {
      setLoading(false)
      setBackendStatus('Formatter backend unavailable in this environment.')
      return () => { seqRef.current += 1 }
    }
    let dispatchedRequestId: string | null = null
    let settled = false
    setLoading(true)
    const timer = window.setTimeout(() => {
      const requestId = typeof window.varia?.languageCancel === 'function' ? makeUuid() : undefined
      dispatchedRequestId = requestId ?? null
      void formatApi({
        sql: snap.sourceSql,
        dialect: snap.effectiveDialect === 'bigquery' ? 'bigquery' : 'sqlserver',
        ...snap.editorInputs.connectionId ? { connectionId: snap.editorInputs.connectionId } : {},
        ...snap.editorInputs.database ? { database: snap.editorInputs.database } : {},
        enabledClasses: snap.enabledClasses,
        options: snap.options,
        behavior: snap.previewBehavior,
        baseVersion: snap.baseVersion,
        profileName: snap.profileName,
        ...snap.editorInputs.editorIndentSize !== undefined ? { editorIndentSize: snap.editorInputs.editorIndentSize } : {},
        ...snap.editorInputs.editorInsertSpaces !== undefined ? { editorInsertSpaces: snap.editorInputs.editorInsertSpaces } : {},
        ...snap.validEditorRuler !== undefined ? { editorRulerColumn: snap.validEditorRuler } : {},
        ...requestId ? { requestId } : {}
      }).then(response => {
        settled = true
        if (seq !== seqRef.current) return
        setLoading(false)
        if (!response.ok) {
          setBackendStatus(response.error || 'Formatter backend is restarting…')
          return
        }
        setBackendStatus('')
        setResultState({ result: response.value, sourceSql: snap.sourceSql, dialect: snap.effectiveDialect, requestKey: snap.requestKey })
        onResultChangeRef.current?.(response.value, snap.sourceSql)
      }).catch(() => {
        settled = true
        if (seq !== seqRef.current) return
        setLoading(false)
        setBackendStatus('Formatter backend is restarting… showing last output.')
      })
    }, DEBOUNCE_MS)
    return () => {
      window.clearTimeout(timer)
      seqRef.current += 1
      if (dispatchedRequestId && !settled) {
        void window.varia?.languageCancel?.([dispatchedRequestId]).catch?.(() => {})
      }
    }
  }, [requestKey])

  // Never serve a stale result from another sourceSql, dialect, or rule set (H-R2-1, H-R3-2).
  const resultMatchesRequest = resultState !== null && resultState.requestKey === requestKey
  const matchedResult = resultMatchesRequest ? resultState.result : null
  const effectiveOutput = matchedResult && !matchedResult.aborted ? matchedResult.formattedSql : sourceSql
  const report = matchedResult?.report
  const aborted = matchedResult?.aborted === true
  // The report names lines of the text shown beside it, not of the source.
  const shownSkippedSpans = useMemo(
    () => report ? skippedSpansOnShownLines(sourceSql, effectiveOutput, report.skippedSpans, aborted) : [],
    [report, sourceSql, effectiveOutput, aborted]
  )
  const isTruncated = cappedSource.truncated
  // Scope last-run editor report strictly to Current Editor SQL for the matching document & version (SF4).
  const activeModelVersion = activeEditorModel && !activeEditorModel.isDisposed?.() && typeof activeEditorModel.getAlternativeVersionId === 'function'
    ? activeEditorModel.getAlternativeVersionId()
    : undefined
  const scopedLastRunReport = sourceMode === 'currentEditor'
    && !isEmptyCurrentEditor
    && lastRunReport
    && (lastRunReport.docId === undefined || activeEditorDocId === undefined || lastRunReport.docId === activeEditorDocId)
    && (lastRunReport.docVersion === undefined || activeModelVersion === undefined || lastRunReport.docVersion === activeModelVersion)
    ? lastRunReport
    : null
  const lastRunSkippedCount = scopedLastRunReport?.report.skippedSpans.filter(s => s.kind !== 'fmtOff' && s.kind !== 'fmtSkip').length ?? 0
  const badgeCount = formattingReportBadgeCount(report) + lastRunSkippedCount
  const reportLabel = badgeCount ? `Report · ${badgeCount} ${badgeCount === 1 ? 'issue' : 'issues'}` : 'Report'

  const maxLineWidthMode = resolveDialectValue(options.maxLineWidthMode, effectiveDialect)
  const configuredWidth = resolveDialectValue(options.maxLineWidth, effectiveDialect)
  const effectiveWidth = maxLineWidthMode === 'editorRuler'
    ? (validEditorRuler ?? configuredWidth)
    : configuredWidth
  const showRuler = (maxLineWidthMode === 'fixed' || maxLineWidthMode === 'editorRuler') && effectiveWidth >= 40 && effectiveWidth <= 240
  const rulerLabel = maxLineWidthMode === 'editorRuler'
    ? (validEditorRuler !== undefined
      ? `Ruler ${validEditorRuler} cols (editor)`
      : `${effectiveWidth} cols (profile default — editor ruler off)`)
    : showRuler
      ? `Ruler ${effectiveWidth} cols`
      : 'Ruler off'

  const allOutputLines = useMemo(() => effectiveOutput.replace(/\r\n|\r/g, '\n').split('\n'), [effectiveOutput])
  const outputTruncated = isTruncated || allOutputLines.length > PREVIEW_MAX_LINES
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
    () => viewMode === 'diff' && !isEmptyCurrentEditor
      ? buildAttributedDiff(sourceSql, effectiveOutput, options, effectiveDialect, report, enabledClasses, { maxRows: PREVIEW_MAX_LINES + 1 })
      : [],
    [viewMode, isEmptyCurrentEditor, sourceSql, effectiveOutput, options, effectiveDialect, report, enabledClasses]
  )
  const diffTruncated = allDiffLines.length > PREVIEW_MAX_LINES
  const diffLines = useMemo(
    () => diffTruncated ? allDiffLines.slice(0, PREVIEW_MAX_LINES) : allDiffLines,
    [allDiffLines, diffTruncated]
  )

  const hoveredUi = hoveredRule ? FORMAT_RULE_UI_BY_KEY[hoveredRule] : null
  const dialectMismatch = Boolean(activeEditorDialect && effectiveDialect !== activeEditorDialect)
  const hasNonEmptyEditorSql = activeEditorModel
    ? Boolean(!activeEditorModel.isDisposed?.() && (liveEditorSnapshot ? liveEditorSnapshot.text.trim() : readCappedModelSql(activeEditorModel).text.trim()))
    : Boolean(currentEditorSql?.trim())
  // When the preview slice was truncated at 500 lines / 32 KB, a parse abort only describes the cut slice — Apply formats the full editor document (SF4).
  const applyBlockedByAbort = aborted && !isTruncated
  const canApplyToEditor = sourceMode === 'currentEditor'
    && !isEmptyCurrentEditor
    && !dialectMismatch
    && !loading
    && !backendStatus
    && resultMatchesRequest
    && !applyBlockedByAbort
    && hasNonEmptyEditorSql
  const canCopy = !isEmptyCurrentEditor && resultMatchesRequest && !loading && !backendStatus && !aborted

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
    : badgeCount > 0 ? 'warning' : report ? 'success' : 'info'

  const selectSource = (mode: PreviewSourceMode) => {
    setSourceMode(mode)
    if (mode === 'tsqlSample') onDialectChange('tsql')
    else if (mode === 'bqSample') onDialectChange('bigquery')
    else if (mode === 'currentEditor' && activeEditorDialect) onDialectChange(activeEditorDialect)
  }

  const totalLineCount = cappedSource.truncated ? cappedSource.totalLines : allOutputLines.length
  const capSummaryLabel = cappedSource.truncatedByChars
    ? `${Math.round(PREVIEW_MAX_CHARS / 1024)} KB`
    : `${PREVIEW_MAX_LINES} lines`

  const applyLabel = 'Apply to query'
  const queryScope = onApplyToEditor && canApplyToEditor ? ` “${applyLabel}” formats the whole query.` : ''
  const disabledActions = onApplyToEditor ? `“${applyLabel}” and Copy are disabled.` : 'Copy is disabled.'
  const previewStatus = isEmptyCurrentEditor
    ? 'Active editor is empty'
    : aborted && isTruncated
      ? `Preview slice truncated at ${capSummaryLabel} and could not parse (${matchedResult?.abortReason ?? 'truncated mid-statement'}).${queryScope}`
      : aborted
        ? `Verification aborted — source preserved (${matchedResult?.abortReason ?? 'token mismatch'}). ${disabledActions}`
        : backendStatus
          ? backendStatus
          : loading
            ? 'Formatting preview…'
            : `${effectiveDialect === 'bigquery' ? 'BigQuery' : 'T-SQL'} · ${rulerLabel} · ${report?.changed ? 'Formatted' : 'Matches source'}${outputTruncated ? ` · Preview capped at ${capSummaryLabel} (${totalLineCount.toLocaleString('en-US')} lines total)` : ''}`

  return (
    <div className="sql-fmt-preview" role="region" aria-label="SQL formatting live preview" data-sql-fmt-preview style={syntaxVars}>
      <div className="sql-fmt-preview-bar">
        <div className="sql-fmt-preview-bar-group">
          <span className="sql-fmt-preview-title">Live Preview</span>
          <select
            className="ui-field sql-fmt-compact-select"
            aria-label="Preview SQL source"
            title={previewSources[sourceMode]}
            value={sourceMode}
            onChange={event => selectSource(event.target.value as PreviewSourceMode)}
          >
            {Object.entries(previewSources).map(([mode, label]) =>
              <option key={mode} value={mode} disabled={mode === 'currentEditor' && !hasCurrentEditorOption}>{label}</option>
            )}
          </select>
          <Segmented id={viewId} label="Preview view mode" value={viewMode} onChange={value => setViewMode(value as typeof viewMode)}
            segments={[{ value: 'formatted', label: 'Formatted' }, { value: 'diff', label: 'Diff' }]} />
          <StateChipPopover
            open={reportOpen}
            onOpenChange={setReportOpen}
            autoFocusOnKeyboard
            tone={reportTone}
            placement="below"
            align="start"
            dismissOnModal={false}
            triggerClassName="chip sql-fmt-report-chip"
            triggerAriaLabel={`Formatting ${reportLabel}`}
            triggerTitle={`Formatting ${reportLabel}`}
            triggerDataAttributes={{ 'data-sql-fmt-report-trigger': 'true' }}
            triggerContent={
              <>
                <Icon name={reportTone === 'success' ? 'verified' : reportTone} />
                {badgeCount > 0 && <span>{badgeCount}</span>}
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
            {isTruncated && (
              <p className="sql-fmt-report-note" data-report-truncated-slice="true">
                Preview truncated to first {PREVIEW_MAX_LINES} lines / {Math.round(PREVIEW_MAX_CHARS / 1024)} KB — report covers previewed slice only.
              </p>
            )}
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
                  {report.conflicts.map((item, idx) => <li key={`${item.rule}-${idx}`}><strong>{ruleLabel(item.rule)}</strong>: {item.message}</li>)}
                </ul>
              </div>
            )}
            {report && report.inactiveRules.length > 0 && (
              <div className="sql-fmt-report-section">
                <span className="sql-fmt-report-label">Inactive / skipped rules ({report.inactiveRules.length})</span>
                <ul className="sql-fmt-report-list">
                  {report.inactiveRules.slice(0, 12).map((item, idx) => (
                    <li key={`${item.rule}-${idx}`}><strong>{ruleLabel(item.rule)}</strong> · {item.reason}</li>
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
                  {shownSkippedSpans.map((span, idx) => (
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
            {scopedLastRunReport && scopedLastRunReport.report.skippedSpans.length > 0 && (
              <div className="sql-fmt-report-section" data-last-run-report="true">
                <span className="sql-fmt-report-label">
                  Last editor run ({scopedLastRunReport.profileName} · {scopedLastRunReport.dialect === 'bigquery' ? 'BigQuery' : 'T-SQL'}) — skipped spans ({scopedLastRunReport.report.skippedSpans.length})
                </span>
                <ul className="sql-fmt-report-list">
                  {scopedLastRunReport.report.skippedSpans.map((span, idx) => (
                    <li key={`last-${span.kind}-${span.startLine}-${idx}`}>
                      <strong>{span.kind}</strong> L{span.startLine}–{span.endLine}: {span.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {!report && !scopedLastRunReport && <p className="sql-fmt-report-empty">{isEmptyCurrentEditor ? 'Active editor is empty.' : 'Waiting for formatter preview result…'}</p>}
          </StateChipPopover>
        </div>
        <div className="sql-fmt-preview-bar-group">
          <button
            type="button"
            className="ui-button icon-button"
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
            <span className="visually-hidden">{copied ? 'Copied' : 'Copy'}</span>
          </button>
          {onApplyToEditor && (
            <button
              type="button"
              className="ui-button sql-fmt-apply"
              data-control-variant="secondary"
              data-control-size="dense"
              disabled={!canApplyToEditor}
              title={
                applyBlockedByAbort
                  ? `“${applyLabel}” is disabled because verification failed.`
                  : sourceMode !== 'currentEditor'
                    ? 'Switch preview source to Current Editor SQL to apply'
                    : dialectMismatch
                      ? `“${applyLabel}” is disabled because the preview dialect differs from the active editor.`
                      : !hasNonEmptyEditorSql
                        ? 'Active editor has no SQL to apply'
                        : loading || !resultMatchesRequest
                          ? 'Waiting for formatted output of current editor SQL…'
                          : backendStatus
                            ? `“${applyLabel}” requires the formatter backend.`
                            : isTruncated && aborted
                              ? `The preview ends mid-statement.${queryScope}`
                              : 'Apply selected formatting profile to active editor'
              }
              onClick={() => { if (canApplyToEditor) void onApplyToEditor(effectiveOutput) }}
            >
              {applyLabel}
            </button>
          )}
        </div>
      </div>

      {/* Fixed-height status strip for zero-shift backend/abort/truncation feedback */}
      <div className="sql-fmt-preview-status" data-tone={applyBlockedByAbort ? 'error' : (aborted || backendStatus) ? 'warning' : 'neutral'}>
        <span className="sql-fmt-preview-status-text" title={previewStatus}>
          {previewStatus}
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
          {isEmptyCurrentEditor ? (
            <div className="sql-fmt-preview-empty" data-empty-current-editor="true">
              Active editor is empty. Type SQL in the active query tab or switch the preview source.
            </div>
          ) : viewMode === 'formatted' ? (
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
                  Showing first {PREVIEW_MAX_LINES} lines / {Math.round(PREVIEW_MAX_CHARS / 1024)} KB ({totalLineCount.toLocaleString('en-US')} lines total) in preview — report covers previewed slice only.{queryScope}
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
                  Diff preview capped at {PREVIEW_MAX_LINES} rows / {Math.round(PREVIEW_MAX_CHARS / 1024)} KB ({totalLineCount.toLocaleString('en-US')} source lines total).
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
            Hover over a rule or focus it to highlight the affected lines and compare the SQL before and after formatting.
          </div>
        )}
      </div>
    </div>
  )
}
