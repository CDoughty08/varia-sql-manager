import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { SsisExpressionEditorRequest } from '../../../shared/ssis-studio/expression-hook'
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
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface ExpressionEditorModalProps {
  readonly request: SsisExpressionEditorRequest
  readonly evaluate: (input: SsisEvaluateExpressionInput) => Promise<SsisEvaluateExpressionResult>
  readonly onApply: (expression: string) => void
  readonly onCancel: () => void
}

interface LocalOverrideState {
  readonly value: string
  readonly isNull: boolean
  readonly dataType?: string
}

function formatVariableToken(scope: string, name: string): string {
  return scope === 'Column' ? `[${name}]` : `@[${scope}::${name}]`
}

function parseSsisBoolPreview(raw: string): 'True' | 'False' {
  const normalized = raw.trim().toLowerCase()
  return normalized === 'true' || normalized === '1' || normalized === '-1' ? 'True' : 'False'
}

export default function ExpressionEditorModal({
  request,
  evaluate,
  onApply,
  onCancel
}: ExpressionEditorModalProps) {
  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [expression, setExpression] = useState(request.initialExpression)
  const [overrides, setOverrides] = useState<Readonly<Record<string, LocalOverrideState>>>({})
  const [result, setResult] = useState<SsisEvaluateExpressionResult | null>(null)
  const [evaluatedExpression, setEvaluatedExpression] = useState<string | null>(null)
  const [evaluating, setEvaluating] = useState(false)
  const [evalTransportError, setEvalTransportError] = useState('')
  const [pickerQuery, setPickerQuery] = useState('')
  const [fnCategory, setFnCategory] = useState<'All' | 'NULL' | 'String' | 'Date/Time' | 'Math'>('All')
  const [footerTip, setFooterTip] = useState('Double-click any variable, parameter, function, or type cast to insert at cursor.')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const [textareaEl, setTextareaEl] = useState<HTMLTextAreaElement | null>(null)
  const setTextarea = useCallback((el: HTMLTextAreaElement | null) => {
    textareaRef.current = el
    setTextareaEl(el)
  }, [])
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

  // Build IPC overrides payload combining request variables' previews (for non-package contexts) and user overrides.
  const ipcOverrides = useMemo<Readonly<Record<string, SsisExpressionOverrideInput>>>(() => {
    const map: Record<string, SsisExpressionOverrideInput> = {}
    for (const [token, entry] of Object.entries(overrides)) {
      map[token] = {
        ...(entry.isNull ? {} : { value: entry.value }),
        isNull: entry.isNull,
        ...(entry.dataType ? { dataType: entry.dataType } : {})
      }
    }
    return map
  }, [overrides])

  // Live backend evaluation with debounce, delayed spinner, & stale-sequence protection.
  useEffect(() => {
    const seq = ++evalSeqRef.current
    if (!expression.trim()) {
      setResult(null)
      setEvaluatedExpression(null)
      setEvalTransportError('')
      setEvaluating(false)
      return
    }
    setEvaluating(false)
    const spinnerTimer = window.setTimeout(() => {
      if (evalSeqRef.current === seq) setEvaluating(true)
    }, 250)
    const debounceTimer = window.setTimeout(() => {
      void evaluate({
        ...(request.projectId ? { projectId: request.projectId } : {}),
        ...(request.packageId ? { packageId: request.packageId } : {}),
        ...(request.scopeId ? { scopeId: request.scopeId } : {}),
        expression,
        ...(Object.keys(ipcOverrides).length > 0 ? { overrides: ipcOverrides } : {})
      }).then(res => {
        if (evalSeqRef.current !== seq) return
        window.clearTimeout(spinnerTimer)
        setResult(res)
        setEvaluatedExpression(expression)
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
  }, [evaluate, expression, ipcOverrides, request.packageId, request.projectId, request.scopeId])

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
    const list = request.variables ?? []
    if (!query) return list
    return list.filter(v =>
      v.name.toLowerCase().includes(query)
      || v.scope.toLowerCase().includes(query)
      || v.dataType.toLowerCase().includes(query)
      || formatVariableToken(v.scope, v.name).toLowerCase().includes(query)
    )
  }, [query, request.variables])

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

  const diagnostics = result?.diagnostics ?? []
  const errorCount = diagnostics.filter(d => d.severity === 'error').length
  const warningCount = diagnostics.filter(d => d.severity === 'warning').length
  const referencedVars = result?.referencedVariables ?? []

  // Map diagnostic spans onto highlight segments only when they match the current expression text.
  const spansMatchExpression = evaluatedExpression === expression
  const errorSpans = useMemo(
    () => (spansMatchExpression ? diagnostics.filter(d => d.severity === 'error') : []),
    [diagnostics, spansMatchExpression]
  )
  const warningSpans = useMemo(
    () => (spansMatchExpression ? diagnostics.filter(d => d.severity === 'warning') : []),
    [diagnostics, spansMatchExpression]
  )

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
    if (evaluating && !result) return { tone: 'info', text: 'Evaluating…' }
    if (!result) return { tone: 'neutral', text: 'Ready' }
    if (!result.valid || errorCount > 0) return { tone: 'error', text: `${errorCount || 1} ${errorCount === 1 ? 'Error' : 'Errors'}` }
    if (warningCount > 0) return { tone: 'warn', text: `Valid (${warningCount} ${warningCount === 1 ? 'Warning' : 'Warnings'}) · ${result.resultType}` }
    return { tone: 'ok', text: `Valid · ${result.resultType}` }
  }, [errorCount, evalTransportError, evaluating, expression, result, warningCount])

  const windowTitle = request.propertyName
    ? `SSIS Expression Editor — ${request.targetLabel} (${request.propertyName})`
    : `SSIS Expression Editor — ${request.targetLabel}`

  return <DialogWindow
    kind="ssisExpression"
    title={windowTitle}
    backdropClassName="ssis-expr-backdrop"
    onBackdropMouseDown={onCancel}
    onClose={onCancel}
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
          onCancel()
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
        </>}
        closeLabel="Close Expression Editor"
        onClose={onCancel}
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
              {evaluating && <span className="ssis-expr-eval-spinner"><Icon name="loading" /></span>}
            </div>
            <div className="ssis-expr-live-value" role="status" aria-live="polite">
              {evalTransportError
                ? <span className="ssis-expr-err-text">{evalTransportError}</span>
                : !expression.trim()
                  ? <span className="ssis-muted-cell">(empty)</span>
                  : result?.valid
                    ? result.isNull
                      ? <span className="ssis-pill neutral">NULL</span>
                      : <span>{result.resultValue ?? ''}</span>
                    : <span className="ssis-expr-err-text">
                      {diagnostics.find(d => d.severity === 'error')?.message ?? 'Expression has syntax or type errors.'}
                    </span>}
            </div>

            {diagnostics.length > 0 && <ul className="ssis-expr-diags" aria-label="Expression diagnostics">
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
            </ul>}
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
          <div className="ssis-search-box ssis-picker-search">
            <Icon name="search" />
            <input
              type="search"
              value={pickerQuery}
              aria-label="Filter variables, functions, and type casts"
              placeholder="Filter variables, functions, and type casts…"
              onChange={event => setPickerQuery(event.target.value)}
            />
          </div>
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
            <div className="ssis-expr-ref-list" role="listbox" aria-label="Variables and parameters">
              {filteredVars.length === 0 ? <div className="ssis-expr-ref-empty">No matching variables.</div>
                : filteredVars.map(v => {
                  const token = formatVariableToken(v.scope, v.name)
                  const tip = `${token} (${v.dataType})${v.valuePreview ? ` = ${v.valuePreview}` : ''}`
                  return <button
                    key={token}
                    type="button"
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
          </div>

          {/* Column 2: SSIS Functions */}
          <div className="ssis-expr-ref-col">
            <div className="ssis-expr-ref-hdr">
              <span>SSIS Functions</span>
              <span className="ssis-expr-ref-hint">Double-click to insert</span>
            </div>
            <div className="ssis-expr-ref-list" role="listbox" aria-label="SSIS built-in functions">
              {filteredFunctions.length === 0 ? <div className="ssis-expr-ref-empty">No matching functions.</div>
                : filteredFunctions.map(fn => <button
                  key={fn.name}
                  type="button"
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
            </div>
          </div>

          {/* Column 3: Type Casts */}
          <div className="ssis-expr-ref-col">
            <div className="ssis-expr-ref-hdr">
              <span>Type Casts</span>
              <span className="ssis-expr-ref-hint">Double-click to insert</span>
            </div>
            <div className="ssis-expr-ref-list" role="listbox" aria-label="SSIS type casts">
              {filteredCasts.length === 0 ? <div className="ssis-expr-ref-empty">No matching type casts.</div>
                : filteredCasts.map(cast => <button
                  key={cast.snippet}
                  type="button"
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
            </div>
          </div>
        </div>
      </div>

      <footer className="dialog-footer ssis-expr-footer">
        <span className="ssis-expr-tip" title={footerTip}>{footerTip}</span>
        <div className="ssis-toolbar-grow" />
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => setExpression('')}>
          Clear
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="ui-button primary"
          onClick={() => onApply(expression)}
        >
          Apply Expression
        </button>
      </footer>
    </div>
  </DialogWindow>
}
