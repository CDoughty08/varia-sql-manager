import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import {
  BIGQUERY_PARAMETER_SCALAR_TYPES,
  placeholderForParameterType,
  type BigQueryParameterScalarType
} from '../../../shared/bigquery/parameters'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import StateChipPopover from '../kit/StateChipPopover'

const keepFocus = (event: PointerEvent<HTMLButtonElement>) => { if (event.button === 0) event.preventDefault() }

const EMPTY_PARAMS_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => new Map<string, undefined>()
}

/**
 * Zero-shift `Parameters (N)` toolbar chip + `.state-chip-popover` for BigQuery query tabs.
 * Supports all 12 BigQuery scalar types, `ARRAY<T>` item lists, `NULL` toggles, live validation,
 * and mixed `NAMED`/`POSITIONAL` mode blocking. All values remain strictly session-only in memory.
 */
export default function ParameterPopover({ tabId }: { readonly tabId: string | undefined }) {
  const { bigQueryParameters } = useWorkbench()
  const state = useServiceSelector(bigQueryParameters ?? EMPTY_PARAMS_STORE, snapshot => (tabId ? snapshot.get(tabId) : undefined))
  const [open, setOpen] = useState(false)
  const [autoFocusFromRequest, setAutoFocusFromRequest] = useState(false)
  const [draftArrayItem, setDraftArrayItem] = useState<Record<string, string>>({})
  const lastOpenReq = useRef(state?.openRequestSeq ?? 0)
  const focusedOpenReq = useRef(state?.openRequestSeq ?? 0)
  const listRef = useRef<HTMLDivElement | null>(null)

  const focusFirstInput = useCallback((node: HTMLDivElement | null, seq: number) => {
    if (!node || focusedOpenReq.current === seq) return
    const target = node.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)')
      ?? node.querySelector<HTMLElement>('.bigquery-params-row[data-unset] .bigquery-params-input:not(:disabled)')
      ?? node.querySelector<HTMLElement>('.bigquery-params-input:not(:disabled)')
    if (target) {
      focusedOpenReq.current = seq
      target.focus({ preventScroll: true })
    }
  }, [])

  useEffect(() => {
    setOpen(false)
    setAutoFocusFromRequest(false)
    setDraftArrayItem({})
    const seq = bigQueryParameters?.stateFor(tabId)?.openRequestSeq ?? 0
    lastOpenReq.current = seq
    focusedOpenReq.current = seq
  }, [tabId, bigQueryParameters])

  useEffect(() => {
    if (!state) {
      setOpen(false)
      setAutoFocusFromRequest(false)
      lastOpenReq.current = 0
      focusedOpenReq.current = 0
      return
    }
    if (state.openRequestSeq > lastOpenReq.current) {
      lastOpenReq.current = state.openRequestSeq
      setAutoFocusFromRequest(true)
      setOpen(true)
    }
  }, [state])

  useLayoutEffect(() => {
    if (!open || !autoFocusFromRequest || !state) return
    focusFirstInput(listRef.current, state.openRequestSeq)
  }, [open, autoFocusFromRequest, state, focusFirstInput])

  useEffect(() => {
    if (open && (!state || state.extracted.mode === 'none')) {
      setOpen(false)
      setAutoFocusFromRequest(false)
    }
  }, [open, state])

  if (!tabId || !state || state.extracted.mode === 'none') return null

  const mixed = state.extracted.mode === 'mixed'
  const tone = mixed || state.hasErrors ? 'error' : 'info'
  const modeLabel = mixed
    ? 'Mixed mode (invalid)'
    : state.extracted.mode === 'named'
      ? 'Named (@param)'
      : 'Positional (?)'
  const errorRowCount = state.rows.filter(r => r.error).length
  const issueCount = errorRowCount > 0 ? errorRowCount : (state.globalError ? 1 : 0)
  const chipLabel = `Parameters (${state.count})`
  const triggerAriaLabel = mixed
    ? `${chipLabel} (mixed mode error)`
    : state.hasErrors
      ? `${chipLabel} (${issueCount} ${issueCount === 1 ? 'issue' : 'issues'})`
      : chipLabel
  const chipTitle = mixed
    ? state.extracted.error
    : state.hasErrors
      ? `Query parameters need attention (${issueCount}): ${state.error}`
      : `${state.count} BigQuery query ${state.count === 1 ? 'parameter' : 'parameters'} (${modeLabel}). Session-only in memory.`

  const addArrayItem = (key: string, existing: readonly string[], valueToAdd: string) => {
    bigQueryParameters.updateBinding(tabId, key, { arrayValues: [...existing, valueToAdd] })
    setDraftArrayItem(prev => ({ ...prev, [key]: '' }))
  }

  const firstFocusKey = state.rows.find(r => r.unset && !r.binding.isNull)?.key
    ?? state.rows.find(r => !r.binding.isNull)?.key

  return (
    <StateChipPopover
      open={open}
      onOpenChange={next => {
        setOpen(next)
        if (!next) setAutoFocusFromRequest(false)
      }}
      tone={tone}
      placement="below"
      align="start"
      dismissOnOutsideClick
      dismissOnModal
      autoFocusPopover={autoFocusFromRequest}
      autoFocusOnKeyboard
      triggerClassName="ui-button query-bar-action bigquery-params-chip"
      triggerTitle={chipTitle}
      triggerAriaLabel={triggerAriaLabel}
      triggerDataAttributes={{
        'data-tab-id': tabId,
        'data-bq-params-mode': state.extracted.mode,
        'data-has-errors': state.hasErrors ? '' : undefined
      }}
      triggerOnPointerDown={keepFocus}
      triggerContent={
        <>
          <Icon name="symbol-parameter" />
          <span className="bigquery-params-chip-label">{chipLabel}</span>
          {(mixed || state.hasErrors) && <Icon name="warning" className="bigquery-params-chip-warn" />}
        </>
      }
      popoverClassName="bigquery-params-popover"
      popoverRole="dialog"
      popoverAriaLabel="BigQuery Query Parameters"
    >
      <div className="bigquery-params-head">
        <div className="bigquery-params-title-row">
          <strong>Query Parameters</strong>
          <span className="bigquery-params-mode-badge" data-mixed={mixed ? '' : undefined}>{modeLabel}</span>
        </div>
        <span className="bigquery-params-session-note">Session-only · never saved to disk or history</span>
      </div>

      {state.globalError && (
        <div className="bigquery-params-mixed-error" role="alert">
          <Icon name="error" />
          <span>{state.globalError}</span>
        </div>
      )}

      {state.count > state.rows.length && (
        <div className="bigquery-params-session-note">
          Showing first {state.rows.length} of {state.count} parameters.
        </div>
      )}

      <div className="bigquery-params-list" ref={listRef}>
        {state.rows.map(row => {
          const { binding } = row
          const draft = draftArrayItem[row.key] ?? ''
          const errorId = row.error ? `bq-param-err-${tabId}-${row.key.replace(/[^a-zA-Z0-9_-]/g, '_')}` : undefined
          const canSetEmpty = row.unset && !binding.isArray && !binding.isNull && (binding.type === 'STRING' || binding.type === 'BYTES')
          const isAutoFocusRow = row.key === firstFocusKey
          return (
            <div
              key={row.key}
              className="bigquery-params-row"
              data-invalid={row.error ? '' : undefined}
              data-unset={row.unset ? '' : undefined}
            >
              <div className="bigquery-params-row-top">
                <code className="bigquery-params-name">{row.label}</code>
                {row.unset && <span className="bigquery-params-unset-badge">Unset</span>}
                <select
                  className="ui-field bigquery-params-type"
                  aria-label={`Type for ${row.label}`}
                  value={binding.type}
                  onChange={e => bigQueryParameters.updateBinding(tabId, row.key, { type: e.target.value as BigQueryParameterScalarType })}
                >
                  {BIGQUERY_PARAMETER_SCALAR_TYPES.map(t => (
                    <option key={t} value={t}>{binding.isArray ? `ARRAY<${t}>` : t}</option>
                  ))}
                </select>
                <label className="bigquery-params-toggle" title="Bind as ARRAY<T>">
                  <input
                    type="checkbox"
                    aria-label={`ARRAY for ${row.label}`}
                    checked={binding.isArray}
                    onChange={e => bigQueryParameters.updateBinding(tabId, row.key, { isArray: e.target.checked })}
                  />
                  <span>ARRAY</span>
                </label>
                <label className="bigquery-params-toggle" title="Bind SQL NULL">
                  <input
                    type="checkbox"
                    aria-label={`NULL for ${row.label}`}
                    checked={binding.isNull}
                    onChange={e => bigQueryParameters.updateBinding(tabId, row.key, { isNull: e.target.checked })}
                  />
                  <span>NULL</span>
                </label>
              </div>

              {binding.isNull ? (
                <input
                  type="text"
                  className="ui-field bigquery-params-input"
                  aria-label={`Value for ${row.label}`}
                  value=""
                  placeholder="NULL"
                  disabled
                />
              ) : binding.isArray ? (
                <div className="bigquery-params-array">
                  {binding.arrayValues.length > 0 && (
                    <div className="bigquery-params-array-items">
                      {binding.arrayValues.map((item, idx) => (
                        <div key={`${row.key}-${idx}`} className="bigquery-params-array-item">
                          <input
                            type="text"
                            className="ui-field bigquery-params-input"
                            aria-label={`${row.label} item ${idx + 1}`}
                            aria-invalid={row.error ? true : undefined}
                            aria-describedby={errorId}
                            value={item}
                            placeholder={placeholderForParameterType(binding.type)}
                            onChange={e => {
                              const next = [...binding.arrayValues]
                              next[idx] = e.target.value
                              bigQueryParameters.updateBinding(tabId, row.key, { arrayValues: next })
                            }}
                          />
                          <button
                            type="button"
                            className="ui-button bigquery-params-array-remove"
                            aria-label={`Remove ${row.label} item ${idx + 1}`}
                            onClick={() => {
                              const next = binding.arrayValues.filter((_, i) => i !== idx)
                              bigQueryParameters.updateBinding(tabId, row.key, { arrayValues: next })
                            }}
                          >
                            <Icon name="close" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="bigquery-params-array-add">
                    <input
                      type="text"
                      className="ui-field bigquery-params-input"
                      data-autofocus={isAutoFocusRow ? '' : undefined}
                      aria-label={`Add item to ${row.label}`}
                      aria-invalid={row.error ? true : undefined}
                      aria-describedby={errorId}
                      value={draft}
                      placeholder={`Add ${binding.type} item (${placeholderForParameterType(binding.type)})`}
                      onChange={e => setDraftArrayItem(prev => ({ ...prev, [row.key]: e.target.value }))}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          addArrayItem(row.key, binding.arrayValues, draft)
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="ui-button"
                      aria-label={`Add to ${row.label}`}
                      onClick={() => addArrayItem(row.key, binding.arrayValues, draft)}
                    >
                      <Icon name="add" /> Add
                    </button>
                    {binding.arrayValues.length === 0 && !binding.allowEmptyArray && (
                      <button
                        type="button"
                        className="ui-button bigquery-params-set-empty"
                        title={`Explicitly bind ${row.label} to an empty ARRAY<${binding.type}>`}
                        aria-label={`Confirm empty array for ${row.label}`}
                        onClick={() => bigQueryParameters.updateBinding(tabId, row.key, { allowEmptyArray: true })}
                      >
                        []
                      </button>
                    )}
                  </div>
                  {binding.arrayValues.length === 0 && binding.allowEmptyArray && (
                    <div className="bigquery-params-session-note">Bound as empty array ([])</div>
                  )}
                </div>
              ) : binding.type === 'BOOL' ? (() => {
                const normalizedBool = binding.value.trim().toLowerCase()
                const boolValue = !row.unset && (normalizedBool === 'true' || normalizedBool === 'false') ? normalizedBool : ''
                return (
                  <select
                    className="ui-field bigquery-params-input"
                    data-autofocus={isAutoFocusRow ? '' : undefined}
                    aria-label={`Value for ${row.label}`}
                    aria-invalid={row.error ? true : undefined}
                    aria-describedby={errorId}
                    value={boolValue}
                    onChange={e => {
                      if (e.target.value === 'true' || e.target.value === 'false') {
                        bigQueryParameters.updateBinding(tabId, row.key, { value: e.target.value })
                      }
                    }}
                  >
                    {boolValue === '' && <option value="" disabled>Choose true or false…</option>}
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                )
              })() : (
                <div className="bigquery-params-value-row">
                  <input
                    type="text"
                    className="ui-field bigquery-params-input"
                    data-autofocus={isAutoFocusRow ? '' : undefined}
                    aria-label={`Value for ${row.label}`}
                    aria-invalid={row.error ? true : undefined}
                    aria-describedby={errorId}
                    value={binding.value}
                    placeholder={row.unset ? `Required (${placeholderForParameterType(binding.type)})` : placeholderForParameterType(binding.type)}
                    onChange={e => bigQueryParameters.updateBinding(tabId, row.key, { value: e.target.value })}
                  />
                  {canSetEmpty && (
                    <button
                      type="button"
                      className="ui-button bigquery-params-set-empty"
                      title={`Explicitly bind ${row.label} to an empty ${binding.type} value`}
                      aria-label={`Set empty ${binding.type} for ${row.label}`}
                      onClick={() => bigQueryParameters.updateBinding(tabId, row.key, { value: '', set: true })}
                    >
                      &apos;&apos;
                    </button>
                  )}
                </div>
              )}

              {row.error && <div id={errorId} className="bigquery-params-row-error">{row.error}</div>}
            </div>
          )
        })}
      </div>

      <div className="bigquery-params-foot">
        <button type="button" className="ui-button" onClick={() => bigQueryParameters.clearTab(tabId)}>
          Reset values
        </button>
        <button type="button" className="ui-button" onClick={() => setOpen(false)}>
          Close
        </button>
      </div>
    </StateChipPopover>
  )
}
