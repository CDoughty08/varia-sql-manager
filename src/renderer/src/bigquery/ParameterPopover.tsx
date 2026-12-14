import { useEffect, useRef, useState, type PointerEvent } from 'react'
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
  const [draftArrayItem, setDraftArrayItem] = useState<Record<string, string>>({})
  const lastOpenReq = useRef(state?.openRequestSeq ?? 0)

  useEffect(() => {
    setOpen(false)
    setDraftArrayItem({})
    lastOpenReq.current = bigQueryParameters?.stateFor(tabId)?.openRequestSeq ?? 0
  }, [tabId, bigQueryParameters])

  useEffect(() => {
    if (!state) {
      setOpen(false)
      lastOpenReq.current = 0
      return
    }
    if (state.openRequestSeq > lastOpenReq.current) {
      lastOpenReq.current = state.openRequestSeq
      setOpen(true)
    }
  }, [state])

  useEffect(() => {
    if (open && (!state || state.extracted.mode === 'none')) {
      setOpen(false)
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

  return (
    <StateChipPopover
      open={open}
      onOpenChange={setOpen}
      tone={tone}
      placement="below"
      align="start"
      dismissOnOutsideClick
      dismissOnModal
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

      <div className="bigquery-params-list">
        {state.rows.map(row => {
          const { binding } = row
          const draft = draftArrayItem[row.key] ?? ''
          const errorId = row.error ? `bq-param-err-${tabId}-${row.key.replace(/[^a-zA-Z0-9_-]/g, '_')}` : undefined
          const canSetEmpty = row.unset && !binding.isArray && !binding.isNull && (binding.type === 'STRING' || binding.type === 'BYTES')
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
                  </div>
                </div>
              ) : binding.type === 'BOOL' ? (() => {
                const normalizedBool = binding.value.trim().toLowerCase()
                const boolValue = !row.unset && (normalizedBool === 'true' || normalizedBool === 'false') ? normalizedBool : ''
                return (
                  <select
                    className="ui-field bigquery-params-input"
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
