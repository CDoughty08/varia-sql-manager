// Zero-requery "Save Results to BigQuery Table…" dialog (docs/bigquery.md): copies an unexpired query result
// destination table via a free BigQuery copy job (bigquery.copyToTable). Includes explicit destructive overwrite
// confirmation for WRITE_TRUNCATE, with extra Production environment safeguard.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { VariaApi } from '../../../shared/contracts'
import { formatBytes } from '../../../shared/bigquery/cost'
import {
  bigQueryWriteDispositions, writeDispositionLabels,
  type BigQueryCopyToTableResult, type BigQueryWriteDisposition
} from '../../../shared/bigquery/copy'
import { isBigQueryName } from '../../../shared/bigquery/names'
import { useOptionalWorkbench, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import Icon from '../Icon'
import type { SaveToTableRequest } from './SaveToTableService'

export function isProductionEnvironment(environment?: string): boolean {
  if (!environment) return false
  const lower = environment.trim().toLowerCase()
  return lower === 'production' || lower === 'prod' || lower.startsWith('prod-') || lower.includes('production')
}

export interface SaveToTableDialogContentProps {
  readonly request: SaveToTableRequest
  readonly onClose: () => void
  readonly onSuccess?: (result: BigQueryCopyToTableResult) => void
  readonly api?: Partial<Pick<VariaApi, 'bigQueryCopyToTable' | 'bigQueryConnectionProjects' | 'databases'>>
}

export function SaveToTableDialogContent({ request, onClose, onSuccess, api: apiOverride }: SaveToTableDialogContentProps) {
  const workbench = useOptionalWorkbench()
  const api = apiOverride ?? (typeof window !== 'undefined' ? window.varia : undefined)
  const notifications = workbench?.notifications

  const projectId = useId(), datasetId = useId(), tableId = useId(), dispositionId = useId(), confirmId = useId(), prodTypeId = useId()
  const projectsListId = useId(), datasetsListId = useId()

  const [project, setProject] = useState(request.defaultProject)
  const [dataset, setDataset] = useState(request.defaultDataset ?? '')
  const [table, setTable] = useState('')
  const [disposition, setDisposition] = useState<BigQueryWriteDisposition>('WRITE_EMPTY')
  const [confirmOverwrite, setConfirmOverwrite] = useState(false)
  const [prodTypedTable, setProdTypedTable] = useState('')
  const [projects, setProjects] = useState<readonly string[]>([request.defaultProject])
  const [datasets, setDatasets] = useState<readonly string[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    setConfirmOverwrite(false)
    setProdTypedTable('')
  }, [disposition])

  // Load accessible projects and datasets for autocomplete (free metadata calls).
  useEffect(() => {
    if (!api) return
    let cancelled = false
    if (api.bigQueryConnectionProjects) {
      void api.bigQueryConnectionProjects({ connectionId: request.connectionId }).then(res => {
        if (cancelled || !res.ok) return
        const ids = [...new Set([request.defaultProject, ...res.value.projects.map(p => p.id)])]
        setProjects(ids)
      }).catch(() => {})
    }
    if (api.databases) {
      void api.databases(request.connectionId).then(res => {
        if (cancelled || !res.ok) return
        setDatasets(res.value.map(d => d.name))
      }).catch(() => {})
    }
    return () => { cancelled = true }
  }, [api, request.connectionId, request.defaultProject])

  const trimmedProject = project.trim()
  const trimmedDataset = dataset.trim()
  const trimmedTable = table.trim()
  const validProject = isBigQueryName('project', trimmedProject)
  const validDataset = isBigQueryName('dataset', trimmedDataset)
  const validTable = isBigQueryName('table', trimmedTable)

  const isTruncate = disposition === 'WRITE_TRUNCATE'
  const isProd = isProductionEnvironment(request.environment)
  const truncateConfirmed = !isTruncate || (confirmOverwrite && (!isProd || prodTypedTable.trim() === trimmedTable))
  const canSubmit = !submitting && validProject && validDataset && validTable && truncateConfirmed

  const submit = async () => {
    if (!canSubmit || !api?.bigQueryCopyToTable) return
    setSubmitting(true)
    setError(undefined)
    try {
      const res = await api.bigQueryCopyToTable({
        connectionId: request.connectionId,
        ...request.resultId !== undefined && request.generation !== undefined
          ? { resultId: request.resultId, generation: request.generation }
          : { jobId: request.jobId, ...request.location ? { location: request.location } : {} },
        destination: { project: trimmedProject, dataset: trimmedDataset, table: trimmedTable },
        writeDisposition: disposition
      })
      if (!mountedRef.current) return
      if (!res.ok) {
        setError(res.error)
        setSubmitting(false)
        return
      }
      const saved = res.value
      const destPath = `${saved.destination.project}.${saved.destination.dataset}.${saved.destination.table}`
      const detailParts: string[] = []
      if (saved.rowsCopied !== undefined) detailParts.push(`${saved.rowsCopied.toLocaleString('en-US')} rows`)
      if (saved.bytesCopied !== undefined) detailParts.push(formatBytes(saved.bytesCopied))
      notifications?.notify({
        severity: 'info',
        message: `Saved results to BigQuery table ${destPath}${detailParts.length ? ` (${detailParts.join(', ')})` : ''} with a free copy job.`
      })
      onSuccess?.(saved)
      onClose()
    } catch (err) {
      if (!mountedRef.current) return
      setError(err instanceof Error ? err.message : 'BigQuery copy job failed.')
      setSubmitting(false)
    }
  }

  const sameAsDefaultProject = trimmedProject === request.defaultProject

  return <SubDialog
    title="Save Results to BigQuery Table"
    okLabel={submitting ? 'Copying…' : isTruncate ? 'Overwrite Table' : 'Save to Table'}
    okDisabled={!canSubmit}
    destructive={isTruncate}
    onOk={() => void submit()}
    onCancel={onClose}
    className="bq-save-table-dialog"
    status={submitting ? 'Running free BigQuery copy job…' : 'Zero-requery copy job (no query bytes billed)'}>
    <div className="property-grid">
      <div className="property-row">
        <span className="load-sample-label">Source</span>
        <span className="load-sample-source">{request.sourceLabel}</span>
      </div>
      <div className="property-row">
        <label htmlFor={projectId}>Project</label>
        <input id={projectId} list={projectsListId} className="ui-field" type="text" spellCheck={false} maxLength={128} disabled={submitting}
          value={project} onChange={e => setProject(e.target.value)} aria-invalid={project.length > 0 && !validProject || undefined} />
        <datalist id={projectsListId}>{projects.map(p => <option key={p} value={p} />)}</datalist>
      </div>
      <div className="property-row">
        <label htmlFor={datasetId}>Dataset</label>
        <input id={datasetId} list={sameAsDefaultProject ? datasetsListId : undefined} className="ui-field" type="text" spellCheck={false} maxLength={1024} disabled={submitting}
          placeholder="analytics" value={dataset} onChange={e => setDataset(e.target.value)} aria-invalid={dataset.length > 0 && !validDataset || undefined} />
        {sameAsDefaultProject && <datalist id={datasetsListId}>{datasets.map(d => <option key={d} value={d} />)}</datalist>}
      </div>
      <div className="property-row">
        <label htmlFor={tableId}>Table</label>
        <input id={tableId} className="ui-field" type="text" spellCheck={false} maxLength={1024} disabled={submitting}
          placeholder="saved_results_2026" value={table} onChange={e => setTable(e.target.value)} aria-invalid={table.length > 0 && !validTable || undefined} />
      </div>
      <div className="property-row">
        <label htmlFor={dispositionId}>Write mode</label>
        <select id={dispositionId} className="ui-field" disabled={submitting} value={disposition} onChange={e => setDisposition(e.target.value as BigQueryWriteDisposition)}>
          {bigQueryWriteDispositions.map(mode => <option key={mode} value={mode}>{writeDispositionLabels[mode].label}</option>)}
        </select>
      </div>
      <p className="field-note">{writeDispositionLabels[disposition].detail}</p>

      {isTruncate && (
        <div className={'bq-truncate-warning' + (isProd ? ' bq-truncate-prod' : '')} role="alert">
          <div className="bq-truncate-warning-head">
            <Icon name="warning" />
            <strong>{isProd ? `Production connection (${request.environment}): Destructive overwrite` : 'Destructive overwrite (WRITE_TRUNCATE)'}</strong>
          </div>
          <p>
            {isProd
              ? `You are about to permanently replace all rows and schema in ${trimmedProject || '<project>'}.${trimmedDataset || '<dataset>'}.${trimmedTable || '<table>'} on a Production-tagged connection.`
              : `Existing rows and schema in ${trimmedProject || '<project>'}.${trimmedDataset || '<dataset>'}.${trimmedTable || '<table>'} will be permanently replaced.`}
          </p>
          <label className="checkbox-label" htmlFor={confirmId}>
            <input id={confirmId} type="checkbox" disabled={submitting} checked={confirmOverwrite} onChange={e => setConfirmOverwrite(e.target.checked)} />
            I understand that existing table data will be permanently overwritten.
          </label>
          {isProd && (
            <div className="bq-truncate-prod-confirm">
              <label htmlFor={prodTypeId}>Type the destination table name <code>{trimmedTable || '<table>'}</code> to confirm:</label>
              <input id={prodTypeId} className="ui-field" type="text" spellCheck={false} autoComplete="off" disabled={submitting}
                placeholder={trimmedTable || 'Destination table name'} value={prodTypedTable} onChange={e => setProdTypedTable(e.target.value)} />
            </div>
          )}
        </div>
      )}

      {error && <p className="field-note bq-dialog-error" data-tone="error" role="alert">{error}</p>}
    </div>
  </SubDialog>
}

const noSubscribe = () => () => {}
const emptySaveTableState = { request: undefined } as const
const noSaveTableSnapshot = () => emptySaveTableState

export default function SaveToTableDialog() {
  const { bigQuerySaveTable } = useWorkbench()
  const { request } = useSyncExternalStore(
    bigQuerySaveTable?.subscribe ?? noSubscribe,
    bigQuerySaveTable?.getSnapshot ?? noSaveTableSnapshot,
    bigQuerySaveTable?.getSnapshot ?? noSaveTableSnapshot
  )
  if (!request || !bigQuerySaveTable) return null
  return <SaveToTableDialogContent
    key={`${request.connectionId}|${request.resultId ?? request.jobId ?? ''}`}
    request={request}
    onClose={() => bigQuerySaveTable.close()}
  />
}
