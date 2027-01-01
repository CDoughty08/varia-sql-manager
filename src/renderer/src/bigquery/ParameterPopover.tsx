import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type PointerEvent } from 'react'
import {
  BIGQUERY_PARAMETER_SCALAR_TYPES,
  parseBigQueryBytes,
  placeholderForParameterType,
  type BigQueryParameterScalarType
} from '../../../shared/bigquery/parameters'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import Icon from '../Icon'
import { revealBy } from '../kit/document-frame'
import StateChipPopover from '../kit/StateChipPopover'
import type { BigQueryParameterBinding } from './BigQueryParameterService'

const keepFocus = (event: PointerEvent<HTMLButtonElement>) => { if (event.button === 0) event.preventDefault() }

const EMPTY_PARAMS_STORE = {
  subscribe: () => () => {},
  getSnapshot: () => new Map<string, undefined>()
}

// StateChipPopover focuses the keyboard trigger’s target and Execute can refocus an open list.
// In both cases reveal its label and error, or just the input for an array taller than the list.
function revealParameter({ currentTarget, target }: FocusEvent<HTMLDivElement>) {
  if (!target.hasAttribute('data-autofocus')) return
  const view = currentTarget.getBoundingClientRect()
  const row = target.closest('.bigquery-params-row')?.getBoundingClientRect()
  const item = row && row.height <= view.height ? row : target.getBoundingClientRect()
  currentTarget.scrollTop += revealBy(item.top, item.bottom, view.top, view.bottom)
}

function byteHint(raw: string) {
  const bytes = parseBigQueryBytes(raw)
  return bytes ? `${bytes.count} ${bytes.count === 1 ? 'byte' : 'bytes'}, from ${bytes.encoding}. ` : ''
}

interface ParameterRowProps {
  readonly tabId: string
  readonly rowKey: string
  readonly label: string
  readonly binding: BigQueryParameterBinding
  readonly unset: boolean
  readonly error?: string
  readonly invalidItemIndex?: number
  readonly draft: string
  readonly isAutoFocusRow: boolean
  readonly onUpdate: (key: string, patch: Partial<BigQueryParameterBinding>) => void
  readonly onDraftChange: (key: string, value: string) => void
  readonly onAddArrayItem: (key: string, existing: readonly string[], valueToAdd: string) => void
}

const ParameterRow = memo(function ParameterRow({
  tabId,
  rowKey,
  label,
  binding,
  unset,
  error,
  invalidItemIndex,
  draft,
  isAutoFocusRow,
  onUpdate,
  onDraftChange,
  onAddArrayItem
}: ParameterRowProps) {
  const errorId = error ? `bq-param-err-${tabId}-${rowKey.replace(/[^a-zA-Z0-9_-]/g, '_')}` : undefined
  const bytesId = binding.type === 'BYTES' && !binding.isNull ? `bq-param-bytes-${tabId}-${rowKey}` : undefined
  // Always there for a type that can be empty, so the field keeps its width and the button the focus.
  const canBeEmpty = binding.type === 'STRING' || binding.type === 'BYTES'
  const isEmpty = !unset && binding.value === ''
  return (
    <div
      className="bigquery-params-row"
      data-invalid={error ? '' : undefined}
      data-unset={unset ? '' : undefined}
    >
      <div className="bigquery-params-row-top">
        <code className="bigquery-params-name">{label}</code>
        {unset && <span className="bigquery-params-unset-badge">Unset</span>}
        <select
          className="ui-field bigquery-params-type"
          aria-label={`Type for ${label}`}
          value={binding.type}
          onChange={e => onUpdate(rowKey, { type: e.target.value as BigQueryParameterScalarType })}
        >
          {BIGQUERY_PARAMETER_SCALAR_TYPES.map(t => (
            <option key={t} value={t}>{binding.isArray ? `ARRAY<${t}>` : t}</option>
          ))}
        </select>
        <label className="bigquery-params-toggle" title="Bind as ARRAY<T>">
          <input
            type="checkbox"
            aria-label={`ARRAY for ${label}`}
            checked={binding.isArray}
            onChange={e => onUpdate(rowKey, { isArray: e.target.checked })}
          />
          <span>ARRAY</span>
        </label>
        <label className="bigquery-params-toggle" title="Bind SQL NULL">
          <input
            type="checkbox"
            aria-label={`NULL for ${label}`}
            data-autofocus={isAutoFocusRow && binding.isNull ? '' : undefined}
            checked={binding.isNull}
            onChange={e => onUpdate(rowKey, { isNull: e.target.checked })}
          />
          <span>NULL</span>
        </label>
      </div>

      {binding.isNull ? (
        <input
          type="text"
          className="ui-field bigquery-params-input"
          aria-label={`Value for ${label}`}
          value=""
          placeholder="NULL"
          disabled
        />
      ) : binding.isArray ? (() => {
        const focusAdd = invalidItemIndex === undefined
        return (
          <div className="bigquery-params-array">
            {binding.arrayValues.length > 0 && (
              <div className="bigquery-params-array-items">
                {binding.arrayValues.map((item, idx) => <Fragment key={`${rowKey}-${idx}`}>
                  <div className="bigquery-params-array-item">
                    <input
                      type="text"
                      className="ui-field bigquery-params-input"
                      data-autofocus={isAutoFocusRow && idx === invalidItemIndex ? '' : undefined}
                      aria-label={`${label} item ${idx + 1}`}
                      aria-invalid={idx === invalidItemIndex || undefined}
                      aria-describedby={idx === invalidItemIndex ? errorId : bytesId && `${bytesId}-${idx}`}
                      value={item}
                      placeholder={placeholderForParameterType(binding.type)}
                      onChange={e => {
                        const next = [...binding.arrayValues]
                        next[idx] = e.target.value
                        onUpdate(rowKey, { arrayValues: next })
                      }}
                    />
                    <button
                      type="button"
                      className="ui-button bigquery-params-array-remove"
                      aria-label={`Remove ${label} item ${idx + 1}`}
                      onClick={() => {
                        const next = binding.arrayValues.filter((_, i) => i !== idx)
                        onUpdate(rowKey, { arrayValues: next })
                      }}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                  {bytesId && <small id={`${bytesId}-${idx}`}>{item && byteHint(item)}</small>}
                </Fragment>)}
              </div>
            )}
            <div className="bigquery-params-array-add">
              <input
                type="text"
                className="ui-field bigquery-params-input"
                data-autofocus={isAutoFocusRow && focusAdd ? '' : undefined}
                aria-label={`Add Item to ${label}`}
                aria-invalid={error && focusAdd ? true : undefined}
                aria-describedby={(focusAdd ? errorId : undefined) ?? bytesId}
                value={draft}
                placeholder={`Add ${binding.type} item (${placeholderForParameterType(binding.type)})`}
                onChange={e => onDraftChange(rowKey, e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    onAddArrayItem(rowKey, binding.arrayValues, draft)
                  }
                }}
              />
              <button
                type="button"
                className="ui-button"
                aria-label={`Add to ${label}`}
                onClick={() => onAddArrayItem(rowKey, binding.arrayValues, draft)}
              >
                <Icon name="add" /> Add
              </button>
              {binding.arrayValues.length === 0 && (
                <button
                  type="button"
                  className="ui-button bigquery-params-set-empty" data-control-variant="secondary"
                  title={`Send ${label} as an empty ARRAY<${binding.type}>`}
                  aria-label={`Empty Array for ${label}`}
                  aria-pressed={!!binding.allowEmptyArray}
                  onClick={() => onUpdate(rowKey, { allowEmptyArray: !binding.allowEmptyArray })}
                >
                  Empty Array
                </button>
              )}
            </div>
          </div>
        )
      })() : binding.type === 'BOOL' ? (() => {
        const normalizedBool = binding.value.trim().toLowerCase()
        const boolValue = !unset && (normalizedBool === 'true' || normalizedBool === 'false') ? normalizedBool : ''
        return (
          <select
            className="ui-field bigquery-params-input"
            data-autofocus={isAutoFocusRow ? '' : undefined}
            aria-label={`Value for ${label}`}
            aria-invalid={error ? true : undefined}
            aria-describedby={errorId}
            value={boolValue}
            onChange={e => {
              if (e.target.value === 'true' || e.target.value === 'false') {
                onUpdate(rowKey, { value: e.target.value })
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
            aria-label={`Value for ${label}`}
            aria-invalid={error ? true : undefined}
            aria-describedby={errorId ?? bytesId}
            value={binding.value}
            placeholder={unset ? `Required (${placeholderForParameterType(binding.type)})` : placeholderForParameterType(binding.type)}
            onChange={e => onUpdate(rowKey, { value: e.target.value })}
          />
          {canBeEmpty && (
            <button
              type="button"
              className="ui-button bigquery-params-set-empty" data-control-variant="secondary"
              title={`Send ${label} as an empty ${binding.type} value`}
              aria-label={`Empty ${binding.type === 'BYTES' ? 'Bytes' : 'String'} for ${label}`}
              aria-pressed={isEmpty}
              onClick={() => onUpdate(rowKey, { value: '', set: !isEmpty })}
            >
              {binding.type === 'BYTES' ? 'Empty Bytes' : 'Empty String'}
            </button>
          )}
        </div>
      )}

      {bytesId && <small id={bytesId}>
        {binding.isArray ? draft && byteHint(draft) : !unset && byteHint(binding.value)}
        Use <code>0x</code> for hex or <code>base64:</code> to force Base64.
      </small>}
      {error && <div id={errorId} className="bigquery-params-row-error">{error}</div>}
    </div>
  )
})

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
  const prevTabIdRef = useRef(tabId)
  const focusedOpenReq = useRef(state?.consumedOpenSeq ?? 0)
  const listRef = useRef<HTMLDivElement | null>(null)

  const focusFirstInput = useCallback((node: HTMLDivElement | null, seq: number) => {
    if (!node || focusedOpenReq.current === seq) return
    const target = node.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)')
      ?? node.querySelector<HTMLElement>('.bigquery-params-row[data-invalid] .bigquery-params-input:not(:disabled)')
      ?? node.querySelector<HTMLElement>('.bigquery-params-row[data-unset] .bigquery-params-input:not(:disabled)')
      ?? node.querySelector<HTMLElement>('.bigquery-params-input:not(:disabled)')
      ?? node.querySelector<HTMLElement>('select:not(:disabled)')
    if (target) {
      focusedOpenReq.current = seq
      target.focus({ preventScroll: true })
    }
  }, [])

  const handleUpdate = useCallback((key: string, patch: Partial<BigQueryParameterBinding>) => {
    if (tabId && bigQueryParameters) bigQueryParameters.updateBinding(tabId, key, patch)
  }, [bigQueryParameters, tabId])

  const handleDraftChange = useCallback((key: string, value: string) => {
    setDraftArrayItem(prev => ({ ...prev, [key]: value }))
  }, [])

  const handleAddArrayItem = useCallback((key: string, existing: readonly string[], valueToAdd: string) => {
    if (!tabId || !bigQueryParameters || valueToAdd.length === 0) return
    bigQueryParameters.updateBinding(tabId, key, { arrayValues: [...existing, valueToAdd] })
    setDraftArrayItem(prev => ({ ...prev, [key]: '' }))
  }, [bigQueryParameters, tabId])

  useEffect(() => {
    if (prevTabIdRef.current !== tabId) {
      prevTabIdRef.current = tabId
      setOpen(false)
      setAutoFocusFromRequest(false)
      setDraftArrayItem({})
      focusedOpenReq.current = bigQueryParameters?.stateFor(tabId)?.consumedOpenSeq ?? 0
    }
  }, [tabId, bigQueryParameters])

  useEffect(() => {
    if (!state) {
      setOpen(false)
      setAutoFocusFromRequest(false)
      focusedOpenReq.current = 0
      return
    }
    if (tabId && state.openRequestSeq > state.consumedOpenSeq) {
      setAutoFocusFromRequest(true)
      setOpen(true)
      bigQueryParameters?.acknowledgeOpenRequest?.(tabId, state.openRequestSeq)
    }
  }, [state, tabId, bigQueryParameters])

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
  const stale = state.stale === true
  const showErrorTone = !stale && (mixed || state.hasErrors)
  const tone = showErrorTone ? 'error' : 'info'
  const modeLabel = mixed
    ? 'Mixed mode (invalid)'
    : state.extracted.mode === 'named'
      ? 'Named (@param)'
      : 'Positional (?)'
  const paged = state.count > state.rows.length
  const errorRowCount = state.rows.filter(r => r.error).length
  const issueCount = errorRowCount > 0 ? errorRowCount : (state.globalError ? 1 : 0)
  // A page's invalid rows do not describe the whole document. Report the query limit on every page.
  const issueLabel = paged ? 'full query exceeds parameter limit' : `${issueCount} ${issueCount === 1 ? 'issue' : 'issues'}`
  const chipLabel = `Parameters (${state.count})`
  const triggerAriaLabel = stale
    ? `${chipLabel} (stale — click to refresh)`
    : mixed
      ? `${chipLabel} (mixed mode error)`
      : state.hasErrors
        ? `${chipLabel} (${issueLabel})`
        : state.unsetCount > 0 ? `${chipLabel} (${state.unsetCount} unset)` : chipLabel
  const chipTitle = stale
    ? 'Live parameter scan paused above 250K characters. Click to refresh parameters.'
    : mixed || paged
      ? state.globalError
      : state.hasErrors
        ? `Query parameters need attention (${issueCount}): ${state.error}`
        : `${state.count} BigQuery query ${state.count === 1 ? 'parameter' : 'parameters'} (${modeLabel})${state.unsetCount > 0 ? `, ${state.unsetCount} without a value yet` : ''}. Session-only in memory.`

  const requested = autoFocusFromRequest && state.openRequestKey
  const requestedRow = state.rows.find(r => r.key === requested)
  const alert = requestedRow && !requestedRow.error && state.openRequestError ? state.openRequestError : state.globalError
  const firstFocusKey = requestedRow?.key
    ?? state.rows.find(r => (r.unset || !!r.error) && !r.binding.isNull)?.key
    ?? state.rows.find(r => !r.binding.isNull)?.key

  return (
    <StateChipPopover
      open={open}
      onOpenChange={next => {
        if (next && tabId) {
          const extracted = bigQueryParameters?.extractOnDemand?.(tabId)
          if (extracted && extracted.mode === 'none') {
            setOpen(false)
            setAutoFocusFromRequest(false)
            return
          }
        }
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
        'data-has-errors': showErrorTone ? '' : undefined,
        'data-stale': stale ? '' : undefined
      }}
      triggerOnPointerDown={keepFocus}
      triggerContent={
        <>
          {/* In the same place, so a refused run moves nothing after the button. */}
          <Icon name={showErrorTone ? 'warning' : 'symbol-parameter'} />
          <span className="bigquery-params-chip-count"><span className="bigquery-params-chip-label">Parameters </span>({state.count})</span>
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

      {alert && (
        <div className="bigquery-params-mixed-error" role="alert">
          <Icon name="error" />
          <span>{alert}</span>
        </div>
      )}

      {paged && (
        <div className="bigquery-params-title-row" role="group" aria-label="Parameter pages">
          <button type="button" className="ui-button" data-control-variant="secondary"
            disabled={state.rowOffset === 0} onClick={() => bigQueryParameters.movePage(tabId, -1)}>Previous</button>
          <span className="bigquery-params-session-note" role="status">
            {state.rowOffset > 0
              ? `Showing parameters ${state.rowOffset + 1}–${state.rowOffset + state.rows.length} of ${state.count}.`
              : `Showing first ${state.rows.length} of ${state.count} parameters.`}
          </span>
          <button type="button" className="ui-button" data-control-variant="secondary"
            disabled={state.rowOffset + state.rows.length >= state.count} onClick={() => bigQueryParameters.movePage(tabId, 1)}>Next</button>
        </div>
      )}

      <div key={state.rowOffset} className="bigquery-params-list" ref={listRef} onFocus={revealParameter}>
        {state.rows.map(row => (
          <ParameterRow
            key={row.key}
            tabId={tabId}
            rowKey={row.key}
            label={row.label}
            binding={row.binding}
            unset={row.unset}
            error={row.error}
            invalidItemIndex={row.invalidItemIndex}
            draft={draftArrayItem[row.key] ?? ''}
            isAutoFocusRow={row.key === firstFocusKey}
            onUpdate={handleUpdate}
            onDraftChange={handleDraftChange}
            onAddArrayItem={handleAddArrayItem}
          />
        ))}
      </div>

      <div className="bigquery-params-foot">
        <button type="button" className="ui-button" onClick={() => bigQueryParameters.clearTab(tabId)}>
          Reset Values
        </button>
        <button type="button" className="ui-button" onClick={() => { setOpen(false); setAutoFocusFromRequest(false) }}>
          Close
        </button>
      </div>
    </StateChipPopover>
  )
}
