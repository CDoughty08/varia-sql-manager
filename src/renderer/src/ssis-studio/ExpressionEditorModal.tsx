import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { pageTitle } from '../../../shared/page-title'
import type { SsisExpressionEditorRequest, SsisExpressionRequestScope } from '../../../shared/ssis-studio/expression-hook'
import { expressionOverrides, formatVariableToken, type SsisExpressionOverrides } from '../../../shared/ssis-studio/expression-overrides'
import type { SsisExpressionScope } from '../../../shared/ssis-studio/expression-scope'
import {
  ssisExpressionFunctionCatalog,
  ssisTypeCastCatalog,
  tokenizeSsisExpressionForHighlight,
  type SsisEvaluateExpressionInput,
  type SsisEvaluateExpressionResult,
  type SsisExpressionDiagnosticView,
  type SsisExpressionOverrideInput
} from '../../../shared/ssis-studio/expressions'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import SearchField from '../kit/SearchField'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface ExpressionEditorModalProps {
  readonly request: SsisExpressionEditorRequest
  /** Reads what the expression can use, for a request that does not list it. */
  readonly loadScope?: (request: SsisExpressionEditorRequest) => Promise<SsisExpressionScope>
  readonly evaluate: (input: SsisEvaluateExpressionInput) => Promise<SsisEvaluateExpressionResult>
  readonly onApply: (expression: string) => void
  readonly onCancel: () => void
  /** After every edit: whether the text differs from the one it opened with. */
  readonly onEdited?: (changed: boolean) => void
  /** Another number brings the window forward, because something waits for this expression. */
  readonly raise?: number
}

type ScopeState = SsisExpressionScope & { readonly status: 'loading' | 'ready' | 'failed' }
const loadingScope: ScopeState = { status: 'loading', variables: [] }

interface LocalOverrideState {
  readonly value: string
  readonly isNull: boolean
  readonly dataType?: string
}

function parseSsisBoolPreview(raw: string): 'True' | 'False' {
  const normalized = raw.trim().toLowerCase()
  return normalized === 'true' || normalized === '1' || normalized === '-1' ? 'True' : 'False'
}

export default function ExpressionEditorModal({
  request,
  loadScope,
  evaluate,
  onApply,
  onCancel,
  onEdited,
  raise = 0
}: ExpressionEditorModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [expression, setExpression] = useState(request.initialExpression)
  // The columns of a Data Flow come with the request; the package's variables beside them do not.
  const loadsScope = Boolean(loadScope) && !request.variables?.some(variable => variable.scope !== 'Column')
  const [loadedScope, setLoadedScope] = useState(loadingScope)
  const scope = useMemo<ScopeState>(() => loadsScope ? loadedScope : { status: 'ready', variables: [], scopeId: request.scopeId }, [loadsScope, loadedScope, request.scopeId])
  const [overrides, setOverrides] = useState<Readonly<Record<string, LocalOverrideState>>>({})
  const [result, setResult] = useState<SsisEvaluateExpressionResult | null>(null)
  const [evaluatedExpression, setEvaluatedExpression] = useState<string | null>(null)
  const [evaluatedOverridesKey, setEvaluatedOverridesKey] = useState<string>('')
  const [evaluating, setEvaluating] = useState(false)
  const [evalTransportError, setEvalTransportError] = useState('')
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [pickerQuery, setPickerQuery] = useState('')
  const [fnCategory, setFnCategory] = useState<'All' | 'NULL' | 'String' | 'Date/Time' | 'Math'>('All')
  const [footerTip, setFooterTip] = useState('Double-click any variable, parameter, function, or type cast to insert at cursor.')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [textareaEl, setTextareaEl] = useState<HTMLTextAreaElement | null>(null)
  const setTextarea = useCallback((el: HTMLTextAreaElement | null) => {
    textareaRef.current = el
    setTextareaEl(el)
  }, [])
  useEffect(() => {
    if (!loadsScope || !loadScope) return
    let stale = false
    setLoadedScope(loadingScope)
    loadScope(request).then(
      loaded => { if (!stale) setLoadedScope({ ...loaded, status: 'ready' }) },
      () => { if (!stale) setLoadedScope({ status: 'failed', variables: [] }) }
    )
    return () => { stale = true }
  }, [loadScope, loadsScope, request])
  const [followed, setFollowed] = useState<{ readonly request: SsisExpressionEditorRequest; readonly scope: SsisExpressionRequestScope } | null>(null)
  useEffect(() => request.followScope?.(later => setFollowed({ request, scope: later })), [request])
  const requestScope = followed?.request === request ? followed.scope : request
  const variables = useMemo(() => [...requestScope.variables ?? [], ...scope.variables], [requestScope.variables, scope.variables])

  const highlightRef = useRef<HTMLDivElement | null>(null)
  const evalSeqRef = useRef(0)

  const syncEditorScroll = useCallback(() => {
    const ta = textareaRef.current
    const hl = highlightRef.current
    if (!ta || !hl) return
    hl.scrollTop = ta.scrollTop
    hl.scrollLeft = ta.scrollLeft
  }, [])

  // Focus textarea once mounted inside DialogWindow (OS window portal or in-page fallback).
  useEffect(() => {
    textareaEl?.focus()
  }, [textareaEl])

  useEffect(() => {
    if (raise === 0) return
    textareaRef.current?.focus()
    setFooterTip('Apply or cancel this expression first: what it belongs to waits for it.')
  }, [raise])

  // The test values typed here win over what the caller knows better than the saved package.
  const { overrides: latestOverrides, problem: overridesProblem } = useMemo(() => {
    const typed = Object.entries(overrides).map(([token, entry]): [string, SsisExpressionOverrideInput] => [token, {
      ...(entry.isNull ? {} : { value: entry.value }),
      isNull: entry.isNull,
      ...(entry.dataType ? { dataType: entry.dataType } : {})
    }])
    return expressionOverrides({ expression, variables: requestScope.variables, savedPackage: Boolean(request.packageId), typed: Object.fromEntries(typed) })
  }, [expression, overrides, request.packageId, requestScope.variables])

  const ipcOverridesKey = useMemo(() => JSON.stringify(latestOverrides), [latestOverrides])
  const removedKey = JSON.stringify(requestScope.removedVariables ?? [])
  // Another preview in the list is no reason to evaluate again.
  const ipcOverrides = useMemo(() => JSON.parse(ipcOverridesKey) as SsisExpressionOverrides, [ipcOverridesKey])
  const removedNames = useMemo(() => JSON.parse(removedKey) as readonly string[], [removedKey])

  // Where the expression stands is known once the package has been read.
  const awaitsScope = Boolean(request.scopeId) && scope.status === 'loading'

  // Live backend evaluation with debounce, delayed spinner, & stale-sequence protection.
  useEffect(() => {
    const seq = ++evalSeqRef.current
    setEvalTransportError('')
    if (!expression.trim()) {
      setResult(null)
      setEvaluatedExpression(null)
      setEvaluatedOverridesKey('')
      setEvaluating(false)
      return
    }
    setEvaluating(false)
    if (awaitsScope) return
    if (overridesProblem) {
      setEvalTransportError(overridesProblem)
      return
    }
    const spinnerTimer = window.setTimeout(() => {
      if (evalSeqRef.current === seq) setEvaluating(true)
    }, 250)
    const debounceTimer = window.setTimeout(() => {
      void evaluate({
        ...(request.projectId ? { projectId: request.projectId } : {}),
        ...(request.packageId ? { packageId: request.packageId } : {}),
        ...(scope.scopeId ? { scopeId: scope.scopeId } : {}),
        ...(scope.parentScopeIds ? { parentScopeIds: scope.parentScopeIds } : {}),
        expression,
        ...(Object.keys(ipcOverrides).length > 0 ? { overrides: ipcOverrides } : {}),
        ...(removedNames.length ? { removedVariables: removedNames } : {}),
        ...(request.allowAssignment ? { allowAssignment: true } : {})
      }).then(res => {
        if (evalSeqRef.current !== seq) return
        window.clearTimeout(spinnerTimer)
        setResult(res)
        setEvaluatedExpression(expression)
        setEvaluatedOverridesKey(ipcOverridesKey)
        setEvalTransportError('')
        setEvaluating(false)
      }, err => {
        if (evalSeqRef.current !== seq) return
        window.clearTimeout(spinnerTimer)
        setEvalTransportError(err instanceof Error ? err.message : 'Expression evaluation failed.')
        setEvaluating(false)
      })
    }, 110)
    return () => {
      evalSeqRef.current += 1
      window.clearTimeout(debounceTimer)
      window.clearTimeout(spinnerTimer)
    }
  }, [awaitsScope, evaluate, expression, ipcOverrides, ipcOverridesKey, overridesProblem, request.allowAssignment, request.packageId, request.projectId, removedNames, scope.parentScopeIds, scope.scopeId])

  const highlightSegments = useMemo(() => tokenizeSsisExpressionForHighlight(expression), [expression])

  const insertAtCursor = useCallback((snippet: string) => {
    const el = textareaRef.current
    const start = el ? el.selectionStart : expression.length
    const end = el ? el.selectionEnd : expression.length
    const next = expression.slice(0, start) + snippet + expression.slice(end)
    setExpression(next)
    // Focus synchronously so immediate typing (including Space) goes to the textarea rather than re-triggering the picker button.
    el?.focus()
    // Position cursor inside empty parens like FUNC() or before first comma like SUBSTRING(, 1, 10)
    const parenIdx = snippet.indexOf('(')
    const cursorOffset = parenIdx >= 0 && (snippet[parenIdx + 1] === ')' || snippet[parenIdx + 1] === ',')
      ? parenIdx + 1
      : snippet.length
    const raf = el?.ownerDocument.defaultView?.requestAnimationFrame ?? window.requestAnimationFrame
    raf(() => {
      if (!textareaRef.current) return
      textareaRef.current.focus()
      const pos = start + cursorOffset
      textareaRef.current.setSelectionRange(pos, pos)
      syncEditorScroll()
    })
  }, [expression, syncEditorScroll])

  const focusDiagnosticSpan = (diag: SsisExpressionDiagnosticView) => {
    const el = textareaRef.current
    if (!el) return
    el.focus()
    const start = Math.max(0, Math.min(expression.length, diag.start))
    const end = Math.max(start, Math.min(expression.length, diag.start + Math.max(1, diag.length)))
    el.setSelectionRange(start, end)
    syncEditorScroll()
  }

  const updateOverride = (token: string, patch: Partial<LocalOverrideState>, fallbackType?: string) => {
    setOverrides(prev => {
      const existing = prev[token] ?? { value: '', isNull: false, dataType: fallbackType }
      return { ...prev, [token]: { ...existing, ...patch } }
    })
  }

  const clearOverride = (token: string) => {
    setOverrides(prev => {
      const next = { ...prev }
      delete next[token]
      return next
    })
  }

  const query = pickerQuery.trim().toLowerCase()

  const filteredVars = useMemo(() => {
    if (!query) return variables
    return variables.filter(v =>
      v.name.toLowerCase().includes(query)
      || v.scope.toLowerCase().includes(query)
      || v.dataType.toLowerCase().includes(query)
      || formatVariableToken(v.scope, v.name).toLowerCase().includes(query)
    )
  }, [query, variables])
  const variablesNote = scope.status === 'loading' ? 'Loading variables…'
    : scope.status === 'failed' ? 'The variables of the package could not be read.'
      : filteredVars.length > 0 ? '' : query ? 'No matching variables.' : 'No variables or parameters here.'

  const filteredFunctions = useMemo(() => ssisExpressionFunctionCatalog.filter(fn => {
    if (fnCategory !== 'All' && fn.category !== fnCategory) return false
    if (!query) return true
    return fn.name.toLowerCase().includes(query)
      || fn.signature.toLowerCase().includes(query)
      || fn.description.toLowerCase().includes(query)
  }), [fnCategory, query])

  const filteredCasts = useMemo(() => ssisTypeCastCatalog.filter(c => {
    if (!query) return true
    return c.snippet.toLowerCase().includes(query)
      || c.label.toLowerCase().includes(query)
      || c.description.toLowerCase().includes(query)
  }), [query])

  // Map diagnostic spans & live preview strictly when they match the current expression text and overrides.
  const spansMatchExpression = evaluatedExpression === expression
  const resultMatchesCurrent = spansMatchExpression && evaluatedOverridesKey === ipcOverridesKey
  const activeResult = resultMatchesCurrent ? result : null
  const diagnostics = activeResult?.diagnostics ?? []
  const errorCount = diagnostics.filter(d => d.severity === 'error').length
  const warningCount = diagnostics.filter(d => d.severity === 'warning').length
  const referencedVars = result?.referencedVariables ?? []

  const errorSpans = useMemo(
    () => (spansMatchExpression ? diagnostics.filter(d => d.severity === 'error') : []),
    [diagnostics, spansMatchExpression]
  )
  const warningSpans = useMemo(
    () => (spansMatchExpression ? diagnostics.filter(d => d.severity === 'warning') : []),
    [diagnostics, spansMatchExpression]
  )

  const isDirty = expression !== request.initialExpression
  const onEditedRef = useRef(onEdited)
  onEditedRef.current = onEdited
  useEffect(() => { onEditedRef.current?.(isDirty) }, [expression, isDirty])

  const requestCancel = useCallback(() => {
    if (isDirty) {
      setConfirmDiscard(true)
      return
    }
    onCancel()
  }, [isDirty, onCancel])

  const handlePickerItemKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>, snippet: string) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      event.stopPropagation()
      insertAtCursor(snippet)
    }
  }, [insertAtCursor])

  const segmentSeverity = (start: number, length: number): 'error' | 'warning' | null => {
    const end = start + length
    if (errorSpans.some(d => start < d.start + Math.max(1, d.length) && end > d.start)) return 'error'
    if (warningSpans.some(d => start < d.start + Math.max(1, d.length) && end > d.start)) return 'warning'
    return null
  }

  const statusPill = useMemo(() => {
    if (!expression.trim()) return { tone: 'neutral', text: 'Empty Expression' }
    if (evalTransportError) return { tone: 'error', text: 'Evaluation Unavailable' }
    if (!activeResult) return evaluating ? { tone: 'info', text: 'Evaluating…' } : { tone: 'neutral', text: 'Evaluating…' }
    if (!activeResult.valid || errorCount > 0) return { tone: 'error', text: `${errorCount || 1} ${errorCount === 1 ? 'Error' : 'Errors'}` }
    if (warningCount > 0) return { tone: 'warn', text: `Valid (${warningCount} ${warningCount === 1 ? 'Warning' : 'Warnings'}) · ${activeResult.resultType}` }
    return { tone: 'ok', text: `Valid · ${activeResult.resultType}` }
  }, [activeResult, errorCount, evalTransportError, evaluating, expression, warningCount])

  const windowTitle = pageTitle('SSIS Expression Editor', request.propertyName ? `${request.targetLabel} (${request.propertyName})` : request.targetLabel)

  return <DialogWindow
    kind="ssisExpression"
    title={windowTitle}
    backdropClassName="ssis-expr-backdrop"
    onBackdropMouseDown={requestCancel}
    onClose={requestCancel}
    raise={raise > 0 ? raise : undefined}
  >
    <div
      className="connection-modal ssis-expr-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-expr-modal-title"
      onKeyDown={event => {
        trapFocus(event)
        if (event.key === 'Escape' || closesDialogWindow(event, platform)) {
          event.preventDefault()
          event.stopPropagation()
          if (confirmDiscard) {
            setConfirmDiscard(false)
          } else {
            requestCancel()
          }
        } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          onApply(expression)
        }
      }}
    >
      <DialogHeading
        id="ssis-expr-modal-title"
        className="ssis-expr-header"
        title="SSIS Expression Editor"
        icon="ssis-expression"
        badges={<>
          <span className="ssis-pill accent">{request.targetLabel}</span>
          {request.propertyName && <span className="ssis-pill neutral">Target: {request.propertyName}</span>}
          {isDirty && <span className="ssis-pill warn">Unsaved</span>}
        </>}
        closeLabel="Close Expression Editor"
        onClose={requestCancel}
      />

      <div className="connection-scroll ssis-expr-body">
        {/* Single overlaid syntax-highlighted expression editor (transparent textarea over pure-React token layer) */}
        <div className="ssis-expr-editor-box">
          <div ref={highlightRef} className="ssis-expr-highlight-layer" aria-hidden="true">
            {highlightSegments.length === 0
              ? <span className="ssis-tok-cmt">Enter an SSIS expression (e.g. &quot;\\\\archive\\\\&quot; + (DT_WSTR, 10)@[$Project::TargetBatchDate])</span>
              : <>
                {highlightSegments.map((seg, idx) => {
                  const sev = segmentSeverity(seg.start, seg.length)
                  return <span
                    key={`${seg.start}-${idx}`}
                    className={`ssis-tok-${seg.kind}${sev ? ` is-diag-${sev}` : ''}`}
                  >
                    {seg.text}
                  </span>
                })}
                {expression.endsWith('\n') ? ' ' : null}
              </>}
          </div>
          <textarea
            ref={setTextarea}
            className="ssis-expr-textarea"
            aria-label="SSIS Expression Input"
            spellCheck={false}
            value={expression}
            onScroll={syncEditorScroll}
            onChange={event => setExpression(event.target.value)}
          />
        </div>

        {/* Live Evaluated Preview + Interactive Test Overrides */}
        <div className="ssis-expr-live-card" aria-label="Live Evaluation Preview">
          <div className="ssis-expr-live-main">
            <div className="ssis-expr-live-head">
              <span className="ssis-expr-eyebrow">Live Evaluated Preview</span>
              <span className={`ssis-pill ${statusPill.tone}`}>{statusPill.text}</span>
              {evaluating && <span className="ssis-expr-eval-spinner"><Icon name="loading" spin /></span>}
            </div>
            <div className="ssis-expr-live-value" role="status" aria-live="polite">
              {evalTransportError
                ? <span className="ssis-expr-err-text">{evalTransportError}</span>
                : !expression.trim()
                  ? <span className="ssis-muted-cell">(empty)</span>
                  : !activeResult
                    ? <span className="ssis-muted-cell">Evaluating…</span>
                    : activeResult.valid
                      ? activeResult.isNull
                        ? <span className="ssis-pill neutral">NULL</span>
                        : <span>{activeResult.resultValue ?? ''}</span>
                      : errorCount > 0
                        ? <span className="ssis-muted-cell">No value while the expression has errors</span>
                        : <span className="ssis-expr-err-text">Expression has syntax or type errors.</span>}
            </div>

            <div className="ssis-expr-diag-area" aria-live="polite">{diagnostics.length > 0 && <ul className="ssis-expr-diags" aria-label="Expression diagnostics">
              {diagnostics.map((diag, idx) => <li key={`${diag.code}-${diag.start}-${idx}`}>
                <button
                  type="button"
                  className={`ssis-expr-diag-row is-${diag.severity}`}
                  onClick={() => focusDiagnosticSpan(diag)}
                >
                  <Icon name={diag.severity === 'error' ? 'error' : diag.severity === 'warning' ? 'warning' : 'info'} />
                  <span className="ssis-expr-diag-code">{diag.code}</span>
                  <span className="ssis-expr-diag-msg">{diag.message}</span>
                  <span className="ssis-expr-diag-span">pos {diag.start + 1}</span>
                </button>
              </li>)}
            </ul>}</div>
          </div>

          <div className="ssis-expr-overrides" aria-label="Interactive Test Overrides">
            <div className="ssis-expr-eyebrow">Test Overrides (Live Sandbox)</div>
            {referencedVars.length === 0 ? <p className="ssis-expr-overrides-empty">
              Reference variables, parameters, or columns (e.g. <code>@[User::Count]</code> or <code>[GrossAmt]</code>) to override values during preview.
            </p> : <div className="ssis-expr-override-list">
              {referencedVars.map(refItem => {
                const local = overrides[refItem.token]
                const isBool = refItem.dataType === 'DT_BOOL'
                const currentVal = local
                  ? local.value
                  : (refItem.sensitive ? '' : (refItem.resolvedValue ?? ''))
                return <div key={refItem.token} className="ssis-expr-override-row">
                  <div className="ssis-expr-override-label" title={`${refItem.token} (${refItem.dataType})`}>
                    {refItem.sensitive && <Icon name="lock" />}
                    <code>{refItem.name}</code>
                    <span className="ssis-expr-override-type">{refItem.dataType}</span>
                  </div>
                  <div className="ssis-expr-override-controls">
                    {isBool ? <select
                      className="ui-field ssis-grid-select"
                      aria-label={`Test override for ${refItem.token}`}
                      disabled={!!local?.isNull}
                      value={parseSsisBoolPreview(currentVal)}
                      onChange={event => updateOverride(refItem.token, { value: event.target.value, isNull: false }, refItem.dataType)}
                    >
                      <option value="False">False</option>
                      <option value="True">True</option>
                    </select> : <input
                      type="text"
                      className="ui-field ssis-grid-input"
                      aria-label={`Test override for ${refItem.token}`}
                      placeholder={refItem.sensitive ? 'Sample value…' : 'Override…'}
                      disabled={!!local?.isNull}
                      value={local?.isNull ? 'NULL' : currentVal}
                      onChange={event => updateOverride(refItem.token, { value: event.target.value, isNull: false }, refItem.dataType)}
                    />}
                    <label className="ssis-override-empty-toggle" title="Force NULL to test NULL propagation">
                      <input
                        type="checkbox"
                        aria-label={`Set ${refItem.token} to NULL`}
                        checked={!!local?.isNull}
                        onChange={event => updateOverride(refItem.token, { isNull: event.target.checked, value: local?.value ?? '' }, refItem.dataType)}
                      />
                      <span>NULL</span>
                    </label>
                    {local && <button
                      type="button"
                      className="ui-button icon-button"
                      title="Reset override to design value"
                      aria-label={`Reset override for ${refItem.token}`}
                      onClick={() => clearOverride(refItem.token)}
                    >
                      <Icon name="discard" />
                    </button>}
                  </div>
                </div>
              })}
            </div>}
          </div>
        </div>

        {/* 3-Column Double-Click-to-Insert Reference Picker */}
        <div className="ssis-expr-picker-bar">
          <SearchField className="ssis-picker-search" label="Filter variables, functions, and type casts" placeholder="Filter variables, functions, and type casts…" value={pickerQuery} onChange={setPickerQuery} />
          <div className="ssis-fn-cat-chips" role="tablist" aria-label="Function categories">
            {(['All', 'NULL', 'String', 'Date/Time', 'Math'] as const).map(cat => <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={fnCategory === cat}
              className={`ssis-cat-chip${fnCategory === cat ? ' is-active' : ''}`}
              onClick={() => setFnCategory(cat)}
            >
              {cat}
            </button>)}
          </div>
        </div>

        <div className="ssis-expr-ref-grid" aria-label="Expression reference picker">
          {/* Column 1: Variables & Parameters */}
          <div className="ssis-expr-ref-col">
            <div className="ssis-expr-ref-hdr">
              <span>Variables &amp; Parameters</span>
              <span className="ssis-expr-ref-hint">Double-click to insert</span>
            </div>
            {filteredVars.length === 0
              ? <div className="ssis-expr-ref-list" role="status" aria-label="Variables and parameters"><div className="ssis-expr-ref-empty">{variablesNote}</div></div>
              : <><div className="ssis-expr-ref-list" role="listbox" aria-label="Variables and parameters">
                {filteredVars.map(v => {
                  const token = formatVariableToken(v.scope, v.name)
                  const tip = `${token} (${v.dataType})${v.valuePreview ? ` = ${v.valuePreview}` : ''}`
                  return <button
                    key={token}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="ssis-expr-ref-item"
                    title={`${token} (${v.dataType}) — Double-click or press Enter to insert`}
                    onMouseEnter={() => setFooterTip(tip)}
                    onFocus={() => setFooterTip(tip)}
                    onKeyDown={event => handlePickerItemKeyDown(event, token)}
                    onDoubleClick={() => insertAtCursor(token)}
                  >
                    <code>{token}</code>
                    <span className="ssis-expr-ref-meta">{v.valuePreview || v.dataType}</span>
                  </button>
                })}
              </div>
              {variablesNote && <div className="ssis-expr-ref-empty" role="status">{variablesNote}</div>}</>}
          </div>

          {/* Column 2: SSIS Functions */}
          <div className="ssis-expr-ref-col">
            <div className="ssis-expr-ref-hdr">
              <span>SSIS Functions</span>
              <span className="ssis-expr-ref-hint">Double-click to insert</span>
            </div>
            {filteredFunctions.length === 0
              ? <div className="ssis-expr-ref-list" role="status" aria-label="SSIS built-in functions"><div className="ssis-expr-ref-empty">No matching functions.</div></div>
              : <div className="ssis-expr-ref-list" role="listbox" aria-label="SSIS built-in functions">
                {filteredFunctions.map(fn => <button
                  key={fn.name}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="ssis-expr-ref-item"
                  title={`${fn.signature} — ${fn.description}`}
                  onMouseEnter={() => setFooterTip(`${fn.signature} — ${fn.description}`)}
                  onFocus={() => setFooterTip(`${fn.signature} — ${fn.description}`)}
                  onKeyDown={event => handlePickerItemKeyDown(event, fn.insertSnippet)}
                  onDoubleClick={() => insertAtCursor(fn.insertSnippet)}
                >
                  <code>{fn.name}</code>
                  <span className="ssis-expr-ref-meta">{fn.category}</span>
                </button>)}
              </div>}
          </div>

          {/* Column 3: Type Casts */}
          <div className="ssis-expr-ref-col">
            <div className="ssis-expr-ref-hdr">
              <span>Type Casts</span>
              <span className="ssis-expr-ref-hint">Double-click to insert</span>
            </div>
            {filteredCasts.length === 0
              ? <div className="ssis-expr-ref-list" role="status" aria-label="SSIS type casts"><div className="ssis-expr-ref-empty">No matching type casts.</div></div>
              : <div className="ssis-expr-ref-list" role="listbox" aria-label="SSIS type casts">
                {filteredCasts.map(cast => <button
                  key={cast.snippet}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="ssis-expr-ref-item"
                  title={`${cast.snippet} — ${cast.description}`}
                  onMouseEnter={() => setFooterTip(`${cast.snippet} — ${cast.description}`)}
                  onFocus={() => setFooterTip(`${cast.snippet} — ${cast.description}`)}
                  onKeyDown={event => handlePickerItemKeyDown(event, cast.snippet)}
                  onDoubleClick={() => insertAtCursor(cast.snippet)}
                >
                  <code>{cast.snippet}</code>
                  <span className="ssis-expr-ref-meta">{cast.label}</span>
                </button>)}
              </div>}
          </div>
        </div>
      </div>

      <DialogFooter
        className="ssis-expr-footer"
        confirm={confirmDiscard ? {
          message: 'Closing discards your unsaved expression changes.',
          discardLabel: 'Discard & Close',
          onKeep: () => setConfirmDiscard(false),
          onDiscard: onCancel
        } : undefined}
      >
        <span className="ssis-expr-tip" title={footerTip}>{footerTip}</span>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => setExpression('')}>
          Clear
        </button>
        <button
          type="button"
          className="ui-button primary"
          onClick={() => onApply(expression)}
        >
          Apply Expression
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={requestCancel}>
          Cancel
        </button>
      </DialogFooter>
    </div>
  </DialogWindow>
}
