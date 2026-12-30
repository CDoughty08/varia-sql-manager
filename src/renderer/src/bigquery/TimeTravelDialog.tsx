// BigQuery Time Travel (`FOR SYSTEM_TIME AS OF`) Helper dialog (docs/bigquery.md): supports Query at Point in Time
// (15 min ago, 1 hr ago, 24 hr ago, custom UTC within the time-travel window) and Restore / Clone at Time
// (`CREATE TABLE <dest> CLONE <src> FOR SYSTEM_TIME AS OF TIMESTAMP '...'`). Freezes each clicked preset timestamp
// so the opened SQL matches the preview verbatim, while re-validating against the live clock on Open.
import { useCallback, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import type { VariaApi } from '../../../shared/contracts'
import {
  buildTimeTravelCloneSql, buildTimeTravelQuerySql, clampTimeTravelWindowHours, formatUtcInput, timeTravelPresets,
  validateCloneDestination, validateTimeTravelTimestamp,
  type TimeTravelMode, type TimeTravelPresetId
} from '../../../shared/bigquery/time-travel'
import { isBigQueryName } from '../../../shared/bigquery/names'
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

  const modeId = useId(), modeLabelId = useId(), customTsId = useId(), destProjId = useId(), destDsId = useId(), destTblId = useId(), tsErrorId = useId(), destErrorId = useId()
  const readNow = () => nowMs ?? Date.now()
  const [mode, setMode] = useState<TimeTravelMode>(request.initialMode)
  const [preset, setPreset] = useState<TimeTravelPresetId>('1h')
  const [presetTimestampMs, setPresetTimestampMs] = useState<number>(() => readNow() - 60 * 60 * 1000)
  const [customUtc, setCustomUtc] = useState(() => formatUtcInput(readNow() - 60 * 60 * 1000))
  const [windowHours, setWindowHours] = useState(() => clampTimeTravelWindowHours(request.maxTimeTravelHours))
  const [submitError, setSubmitError] = useState<string | undefined>(undefined)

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

  const evaluateAt = (now: number) => {
    if (preset !== 'custom') {
      return validateTimeTravelTimestamp(presetTimestampMs, now, windowHours)
    }
    return validateTimeTravelTimestamp(customUtc, now, windowHours)
  }

  const previewNow = readNow()
  const tsValidation = evaluateAt(previewNow)

  const destRef = useMemo(
    () => ({ project: destProject.trim(), dataset: destDataset.trim(), table: destTable.trim() }),
    [destProject, destDataset, destTable]
  )
  const destError = mode === 'clone' ? validateCloneDestination(destRef, request) : undefined
  const invalidDestProj = mode === 'clone' && !isBigQueryName('project', destRef.project)
  const invalidDestDs = mode === 'clone' && !isBigQueryName('dataset', destRef.dataset)
  const invalidDestTbl = mode === 'clone' && (!isBigQueryName('table', destRef.table) || (!invalidDestProj && !invalidDestDs && !!destError))

  const buildSqlFor = (timestampIso: string): string => {
    if (mode === 'query') return buildTimeTravelQuerySql(request, timestampIso)
    return buildTimeTravelCloneSql(request, destRef, timestampIso)
  }

  const sql = tsValidation.valid && tsValidation.timestampIso && !destError
    ? buildSqlFor(tsValidation.timestampIso)
    : ''

  const subscribeConnections = useCallback(
    (listener: () => void) => (connections?.subscribe ? connections.subscribe(listener) : () => {}),
    [connections]
  )
  const connLive = useSyncExternalStore(
    subscribeConnections,
    () => {
      if (!connections) return true
      const conn = connections.get(request.connectionId)
      return !!conn && !conn.lost && (!conn.lifecycle || conn.lifecycle.state === 'connected')
    }
  )
  const disconnected = !connLive

  const canSubmit = !disconnected && tsValidation.valid && !destError && sql.length > 0

  const handleOpen = () => {
    if (connections) {
      const liveConn = connections.get(request.connectionId)
      if (!liveConn || liveConn.lost || (liveConn.lifecycle && liveConn.lifecycle.state !== 'connected')) {
        setSubmitError('The BigQuery connection is no longer connected.')
        return
      }
    }
    // Re-validate the frozen preset or custom timestamp against the live clock at click time so aged-out
    // timestamps are caught while guaranteeing the opened SQL matches the reviewed preview verbatim.
    const liveNow = readNow()
    const liveValidation = evaluateAt(liveNow)
    if (!liveValidation.valid || !liveValidation.timestampIso) {
      setSubmitError(liveValidation.error ?? 'Timestamp is outside the time-travel window.')
      return
    }
    if (destError) return
    setSubmitError(undefined)
    const freshSql = buildSqlFor(liveValidation.timestampIso)
    if (onOpenSql) {
      onOpenSql(freshSql)
      onClose()
      return
    }
    if (documents) {
      const conn = connections?.get(request.connectionId)
      const defaultDs = conn && request.project === conn.server ? request.dataset : (conn?.database ?? '')
      documents.newQuery(freshSql + '\n', undefined, request.connectionId, defaultDs)
      documents.focusActive()
    }
    onClose()
  }

  const windowDays = (windowHours / 24).toFixed(windowHours % 24 === 0 ? 0 : 1)
  const tsError = disconnected
    ? 'The BigQuery connection is no longer connected.'
    : (submitError ?? (!tsValidation.valid ? tsValidation.error : undefined))

  return <SubDialog
    title="BigQuery Time Travel"
    okLabel="Open SQL in New Tab"
    okDisabled={!canSubmit}
    onOk={handleOpen}
    onCancel={onClose}
    className="bq-time-travel-dialog"
    status={disconnected ? 'Connection lost — reconnect before opening Time Travel SQL.' : `Time-travel window: up to ${windowDays} days (${windowHours} hr)`}>
    <div className="property-grid">
      <div className="property-row">
        <span className="load-sample-label">Source Table</span>
        <span className="load-sample-source"><code>{`${request.project}.${request.dataset}.${request.table}`}</code></span>
      </div>
      <div className="property-row">
        <span className="load-sample-label" id={modeLabelId}>Action</span>
        <Segmented id={modeId} labelledBy={modeLabelId} segments={modeChoices} value={mode} onChange={next => { setMode(next as TimeTravelMode); setSubmitError(undefined) }} />
      </div>
      <div className="property-row">
        <span className="load-sample-label">Point in Time</span>
        <div className="bq-tt-presets" role="group" aria-label="Time travel presets">
          {timeTravelPresets.map(p => (
            <button key={p.id} type="button" className={'bq-tt-preset' + (preset === p.id ? ' active' : '')} aria-pressed={preset === p.id}
              onClick={() => {
                const frozen = readNow() - p.minutes * 60 * 1000
                setPreset(p.id)
                setPresetTimestampMs(frozen)
                setCustomUtc(formatUtcInput(frozen))
                setSubmitError(undefined)
              }}>
              {p.label}
            </button>
          ))}
          <button type="button" className={'bq-tt-preset' + (preset === 'custom' ? ' active' : '')} aria-pressed={preset === 'custom'}
            onClick={() => { setPreset('custom'); setSubmitError(undefined) }}>
            Custom UTC…
          </button>
        </div>
      </div>

      {preset === 'custom' && (
        <div className="property-row">
          <label htmlFor={customTsId}>UTC Timestamp</label>
          <input id={customTsId} className="ui-field" type="text" spellCheck={false} maxLength={64}
            placeholder="YYYY-MM-DD HH:MM:SS" value={customUtc} onChange={e => { setCustomUtc(e.target.value); setSubmitError(undefined) }}
            aria-invalid={!!tsError || undefined} aria-describedby={tsErrorId} />
        </div>
      )}

      {/* Always there, empty while the time is fine, so an error moves nothing. */}
      <p className="field-note bq-tt-error" id={tsErrorId} data-tone="error" role="alert">{tsError}</p>

      {mode === 'clone' && <>
        <div className="property-row">
          <label htmlFor={destProjId}>Clone Project</label>
          <input id={destProjId} className="ui-field" type="text" spellCheck={false} maxLength={128}
            value={destProject} onChange={e => setDestProject(e.target.value)} aria-invalid={invalidDestProj || undefined} aria-describedby={invalidDestProj ? destErrorId : undefined} />
        </div>
        <div className="property-row">
          <label htmlFor={destDsId}>Clone Dataset</label>
          <input id={destDsId} className="ui-field" type="text" spellCheck={false} maxLength={1024}
            value={destDataset} onChange={e => setDestDataset(e.target.value)} aria-invalid={invalidDestDs || undefined} aria-describedby={invalidDestDs ? destErrorId : undefined} />
        </div>
        <div className="property-row">
          <label htmlFor={destTblId}>Clone Table</label>
          <input id={destTblId} className="ui-field" type="text" spellCheck={false} maxLength={1024}
            value={destTable} onChange={e => setDestTable(e.target.value)} aria-invalid={invalidDestTbl || undefined} aria-describedby={invalidDestTbl ? destErrorId : undefined} />
        </div>
        <p className="field-note bq-tt-error" id={destErrorId} data-tone="error" role="alert">{destError}</p>
      </>}

      <div className="bq-tt-preview-wrap">
        <span className="load-sample-label">Generated GoogleSQL</span>
        <pre className="bq-tt-preview" tabIndex={0} aria-label="Generated Time Travel SQL">{sql || '-- Fix the highlighted fields to preview SQL.'}</pre>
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
