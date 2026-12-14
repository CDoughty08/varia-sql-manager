// BigQuery Time Travel (`FOR SYSTEM_TIME AS OF`) Helper dialog (docs/bigquery.md): supports Query at Point in Time
// (15 min ago, 1 hr ago, 24 hr ago, custom UTC within the time-travel window) and Restore / Clone at Time
// (`CREATE TABLE <dest> CLONE <src> FOR SYSTEM_TIME AS OF TIMESTAMP '...'`). Opens generated SQL in a new query tab.
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import type { VariaApi } from '../../../shared/contracts'
import {
  buildTimeTravelCloneSql, buildTimeTravelQuerySql, clampTimeTravelWindowHours, formatUtcInput, timeTravelPresets,
  validateCloneDestination, validateTimeTravelTimestamp,
  type TimeTravelMode, type TimeTravelPresetId
} from '../../../shared/bigquery/time-travel'
import { useOptionalWorkbench, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import Segmented from '../kit/Segmented'
import type { TimeTravelRequest } from './TimeTravelService'

const modeChoices = [
  { value: 'query', label: 'Query at Point in Time' },
  { value: 'clone', label: 'Restore / Clone at Time' }
] as const

export interface TimeTravelDialogContentProps {
  readonly request: TimeTravelRequest
  readonly nowMs?: number
  readonly onOpenSql?: (sql: string) => void
  readonly onClose: () => void
  readonly api?: Partial<Pick<VariaApi, 'bigQueryProperties'>>
}

export function TimeTravelDialogContent({ request, nowMs, onOpenSql, onClose, api: apiOverride }: TimeTravelDialogContentProps) {
  const workbench = useOptionalWorkbench()
  const api = apiOverride ?? (typeof window !== 'undefined' ? window.varia : undefined)
  const documents = workbench?.documents
  const connections = workbench?.connections

  const modeId = useId(), modeLabelId = useId(), customTsId = useId(), destProjId = useId(), destDsId = useId(), destTblId = useId()
  const [anchorNow] = useState(() => nowMs ?? Date.now())
  const [mode, setMode] = useState<TimeTravelMode>(request.initialMode)
  const [preset, setPreset] = useState<TimeTravelPresetId>('1h')
  const [customUtc, setCustomUtc] = useState(() => formatUtcInput(anchorNow - 60 * 60 * 1000))
  const [windowHours, setWindowHours] = useState(() => clampTimeTravelWindowHours(request.maxTimeTravelHours))

  const [destProject, setDestProject] = useState(request.project)
  const [destDataset, setDestDataset] = useState(request.dataset)
  const [destTable, setDestTable] = useState(`${request.table}_restored`)

  // Lazily fetch the dataset's configured maxTimeTravelHours (free datasets.get via bigquery.properties).
  useEffect(() => {
    if (request.maxTimeTravelHours !== undefined || !api?.bigQueryProperties) return
    let cancelled = false
    void api.bigQueryProperties({
      connectionId: request.connectionId,
      requestId: crypto.randomUUID(),
      kind: 'bqDataset',
      project: request.project,
      dataset: request.dataset,
      name: request.dataset
    }).then(res => {
      if (cancelled || !res.ok) return
      const hours = res.value.dataset?.maxTimeTravelHours
      if (hours !== undefined) setWindowHours(clampTimeTravelWindowHours(hours))
    }).catch(() => {})
    return () => { cancelled = true }
  }, [api, request.connectionId, request.project, request.dataset, request.maxTimeTravelHours])

  const tsValidation = useMemo(() => {
    if (preset !== 'custom') {
      const found = timeTravelPresets.find(p => p.id === preset)!
      return validateTimeTravelTimestamp(anchorNow - found.minutes * 60 * 1000, anchorNow, windowHours)
    }
    return validateTimeTravelTimestamp(customUtc, anchorNow, windowHours)
  }, [preset, customUtc, anchorNow, windowHours])

  const destRef = useMemo(
    () => ({ project: destProject.trim(), dataset: destDataset.trim(), table: destTable.trim() }),
    [destProject, destDataset, destTable]
  )
  const destError = mode === 'clone' ? validateCloneDestination(destRef, request) : undefined

  const sql = useMemo(() => {
    if (!tsValidation.valid || !tsValidation.timestampIso) return ''
    if (mode === 'query') return buildTimeTravelQuerySql(request, tsValidation.timestampIso)
    if (destError) return ''
    return buildTimeTravelCloneSql(request, destRef, tsValidation.timestampIso)
  }, [mode, request, destRef, destError, tsValidation])

  const canSubmit = tsValidation.valid && !destError && sql.length > 0

  const handleOpen = () => {
    if (!canSubmit) return
    if (onOpenSql) {
      onOpenSql(sql)
      onClose()
      return
    }
    if (documents) {
      const conn = connections?.get(request.connectionId)
      const defaultDs = conn && request.project === conn.server ? request.dataset : (conn?.database ?? '')
      documents.newQuery(sql + '\n', undefined, request.connectionId, defaultDs)
      documents.focusActive()
    }
    onClose()
  }

  const windowDays = (windowHours / 24).toFixed(windowHours % 24 === 0 ? 0 : 1)

  return <SubDialog
    title="BigQuery Time Travel"
    okLabel="Open SQL in New Tab"
    okDisabled={!canSubmit}
    onOk={handleOpen}
    onCancel={onClose}
    className="bq-time-travel-dialog"
    status={`Time-travel window: up to ${windowDays} days (${windowHours} hr)`}>
    <div className="property-grid">
      <div className="property-row">
        <span className="load-sample-label">Source table</span>
        <span className="load-sample-source"><code>{`${request.project}.${request.dataset}.${request.table}`}</code></span>
      </div>
      <div className="property-row">
        <span className="load-sample-label" id={modeLabelId}>Action</span>
        <Segmented id={modeId} labelledBy={modeLabelId} segments={modeChoices} value={mode} onChange={next => setMode(next as TimeTravelMode)} />
      </div>
      <div className="property-row">
        <span className="load-sample-label">Point in time</span>
        <div className="bq-tt-presets" role="group" aria-label="Time travel presets">
          {timeTravelPresets.map(p => (
            <button key={p.id} type="button" className={'bq-tt-preset' + (preset === p.id ? ' active' : '')} aria-pressed={preset === p.id}
              onClick={() => { setPreset(p.id); setCustomUtc(formatUtcInput(anchorNow - p.minutes * 60 * 1000)) }}>
              {p.label}
            </button>
          ))}
          <button type="button" className={'bq-tt-preset' + (preset === 'custom' ? ' active' : '')} aria-pressed={preset === 'custom'}
            onClick={() => setPreset('custom')}>
            Custom UTC…
          </button>
        </div>
      </div>

      {preset === 'custom' && (
        <div className="property-row">
          <label htmlFor={customTsId}>UTC timestamp</label>
          <input id={customTsId} className="ui-field" type="text" spellCheck={false} maxLength={64}
            placeholder="YYYY-MM-DD HH:MM:SS" value={customUtc} onChange={e => setCustomUtc(e.target.value)}
            aria-invalid={!tsValidation.valid || undefined} />
        </div>
      )}

      {!tsValidation.valid && tsValidation.error && (
        <p className="field-note bq-dialog-error" data-tone="error" role="alert">{tsValidation.error}</p>
      )}

      {mode === 'clone' && <>
        <div className="property-row">
          <label htmlFor={destProjId}>Clone project</label>
          <input id={destProjId} className="ui-field" type="text" spellCheck={false} maxLength={128}
            value={destProject} onChange={e => setDestProject(e.target.value)} />
        </div>
        <div className="property-row">
          <label htmlFor={destDsId}>Clone dataset</label>
          <input id={destDsId} className="ui-field" type="text" spellCheck={false} maxLength={1024}
            value={destDataset} onChange={e => setDestDataset(e.target.value)} />
        </div>
        <div className="property-row">
          <label htmlFor={destTblId}>Clone table</label>
          <input id={destTblId} className="ui-field" type="text" spellCheck={false} maxLength={1024}
            value={destTable} onChange={e => setDestTable(e.target.value)} />
        </div>
        {destError && <p className="field-note bq-dialog-error" data-tone="error" role="alert">{destError}</p>}
      </>}

      <div className="bq-tt-preview-wrap">
        <span className="load-sample-label">Generated GoogleSQL</span>
        <pre className="bq-tt-preview" aria-label="Generated Time Travel SQL">{sql || '-- Fix the highlighted fields to preview SQL.'}</pre>
      </div>
    </div>
  </SubDialog>
}

const noSubscribe = () => () => {}
const emptyTimeTravelState = { request: undefined } as const
const noTimeTravelSnapshot = () => emptyTimeTravelState

export default function TimeTravelDialog() {
  const { bigQueryTimeTravel } = useWorkbench()
  const { request } = useSyncExternalStore(
    bigQueryTimeTravel?.subscribe ?? noSubscribe,
    bigQueryTimeTravel?.getSnapshot ?? noTimeTravelSnapshot,
    bigQueryTimeTravel?.getSnapshot ?? noTimeTravelSnapshot
  )
  if (!request || !bigQueryTimeTravel) return null
  return <TimeTravelDialogContent
    key={`${request.connectionId}|${request.project}.${request.dataset}.${request.table}|${request.initialMode}`}
    request={request}
    onClose={() => bigQueryTimeTravel.close()}
  />
}
