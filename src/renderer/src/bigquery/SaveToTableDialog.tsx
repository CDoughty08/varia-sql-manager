// Zero-requery "Save Results to BigQuery Table…" dialog (docs/bigquery.md): copies an unexpired query result
// destination table via a free BigQuery copy job (bigquery.copyToTable). Includes explicit destructive overwrite
// confirmation bound to the exact destination, with extra Production qualified-name confirmation.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { VariaApi } from '../../../shared/contracts'
import {
  bigQueryWriteDispositions, writeDispositionLabels,
  type BigQueryCopyToTableResult, type BigQueryWriteDisposition
} from '../../../shared/bigquery/copy'
import { isBigQueryName } from '../../../shared/bigquery/names'
import { environmentPreset } from '../../../shared/environments'
import { useOptionalWorkbench, useWorkbench } from '../core/WorkbenchContext'
import SubDialog from '../dialogs/SubDialog'
import Icon from '../Icon'
import { formatCopySuccessMessage, SaveToTableService, type SaveToTableRequest } from './SaveToTableService'

export function isProductionEnvironment(environment?: string): boolean {
  return environmentPreset(environment) === 'Production'
}

export interface SaveToTableDialogContentProps {
  readonly request: SaveToTableRequest
  readonly onClose: () => void
  readonly onSuccess?: (result: BigQueryCopyToTableResult) => void
  readonly api?: Partial<Pick<VariaApi, 'bigQueryCopyToTable' | 'bigQueryConnectionProjects' | 'databases'>>
  readonly service?: SaveToTableService
}

export function SaveToTableDialogContent({ request, onClose, onSuccess, api: apiOverride, service: serviceOverride }: SaveToTableDialogContentProps) {
  const workbench = useOptionalWorkbench()
  const api = apiOverride ?? (typeof window !== 'undefined' ? window.varia : undefined)
  const notifications = workbench?.notifications
  const service = serviceOverride ?? workbench?.bigQuerySaveTable

  const projectId = useId(), datasetId = useId(), tableId = useId(), dispositionId = useId(), confirmId = useId(), prodTypeId = useId()
  const projectsListId = useId(), datasetsListId = useId()

  const [project, setProject] = useState(request.defaultProject)
  const [dataset, setDataset] = useState(request.defaultDataset ?? '')
  const [table, setTable] = useState('')
  const [disposition, setDisposition] = useState<BigQueryWriteDisposition>('WRITE_EMPTY')
  const [confirmedDestination, setConfirmedDestination] = useState<string | undefined>(undefined)
  const [prodTypedDestination, setProdTypedDestination] = useState('')
  const [projects, setProjects] = useState<readonly string[]>([request.defaultProject])
  const [datasets, setDatasets] = useState<readonly string[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const trimmedProject = project.trim()
  const trimmedDataset = dataset.trim()
  const trimmedTable = table.trim()
  const qualifiedDestination = `${trimmedProject}.${trimmedDataset}.${trimmedTable}`

  const clearConfirmation = () => {
    setConfirmedDestination(undefined)
    setProdTypedDestination('')
  }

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

  const validProject = isBigQueryName('project', trimmedProject)
  const validDataset = isBigQueryName('dataset', trimmedDataset)
  const validTable = isBigQueryName('table', trimmedTable)

  const isTruncate = disposition === 'WRITE_TRUNCATE'
  const isProd = isProductionEnvironment(request.environment)
  const confirmOverwrite = isTruncate && confirmedDestination === qualifiedDestination
  const truncateConfirmed = !isTruncate || (confirmOverwrite && (!isProd || prodTypedDestination.trim() === qualifiedDestination))
  const canSubmit = !submitting && validProject && validDataset && validTable && truncateConfirmed

  const submit = async () => {
    if (submittingRef.current || !canSubmit || !api?.bigQueryCopyToTable) return
    submittingRef.current = true
    setSubmitting(true)
    setError(undefined)
    const destination = { project: trimmedProject, dataset: trimmedDataset, table: trimmedTable }
    if (service) {
      const res = await service.executeCopy(request, destination, disposition, {
        api,
        notifications,
        isDialogOpen: () => mountedRef.current
      })
      if (!res.ok) {
        submittingRef.current = false
        if (mountedRef.current) {
          setError(res.error)
          setSubmitting(false)
        }
        return
      }
      onSuccess?.(res.value)
      if (mountedRef.current) onClose()
      return
    }
    // Fallback when rendered standalone without SaveToTableService: still report outcome unconditionally to notifications
    // even if the user closed the dialog mid-copy with Cancel or Escape.
    try {
      const res = await api.bigQueryCopyToTable({
        connectionId: request.connectionId,
        ...request.resultId !== undefined && request.generation !== undefined
          ? { resultId: request.resultId, generation: request.generation }
          : { jobId: request.jobId, ...request.location ? { location: request.location } : {} },
        destination,
        writeDisposition: disposition,
        ...request.readOnly !== undefined ? { readOnly: request.readOnly } : {}
      })
      if (!res.ok) {
        submittingRef.current = false
        if (mountedRef.current) {
          setError(res.error)
          setSubmitting(false)
        } else {
          notifications?.notify({ severity: 'error', message: `Save to BigQuery table failed: ${res.error}` })
        }
        return
      }
      notifications?.notify({ severity: 'info', message: formatCopySuccessMessage(res.value) })
      onSuccess?.(res.value)
      if (mountedRef.current) onClose()
    } catch (err) {
      submittingRef.current = false
      const message = err instanceof Error ? err.message : 'BigQuery copy job failed.'
      if (mountedRef.current) {
        setError(message)
        setSubmitting(false)
      } else {
        notifications?.notify({ severity: 'error', message: `Save to BigQuery table failed: ${message}` })
      }
    }
  }

  const sameAsDefaultProject = trimmedProject === request.defaultProject
  const displayDest = `${trimmedProject || '<project>'}.${trimmedDataset || '<dataset>'}.${trimmedTable || '<table>'}`

  return <SubDialog
    title="Save Results to BigQuery Table"
    okLabel={submitting ? 'Copying…' : isTruncate ? 'Overwrite Table' : 'Save to Table'}
    okDisabled={!canSubmit}
    destructive={isTruncate}
    onOk={() => void submit()}
    onCancel={onClose}
    className="bq-save-table-dialog"
    status={submitting ? 'Running free BigQuery copy job… (closing reports completion in notifications)' : 'Zero-requery copy job over the full query destination table (no query bytes billed)'}>
    <div className="property-grid">
      <div className="property-row">
        <span className="load-sample-label">Source</span>
        <span className="load-sample-source">
          {request.sourceLabel}
          {' — copies full query destination table'}
          {request.fullTableNote ? ` (${request.fullTableNote})` : ''}
        </span>
      </div>
      <div className="property-row">
        <label htmlFor={projectId}>Project</label>
        <input id={projectId} list={projectsListId} className="ui-field" type="text" spellCheck={false} maxLength={128} disabled={submitting}
          value={project} onChange={e => { setProject(e.target.value); clearConfirmation() }} aria-invalid={project.length > 0 && !validProject || undefined} />
        <datalist id={projectsListId}>{projects.map(p => <option key={p} value={p} />)}</datalist>
      </div>
      <div className="property-row">
        <label htmlFor={datasetId}>Dataset</label>
        <input id={datasetId} list={sameAsDefaultProject ? datasetsListId : undefined} className="ui-field" type="text" spellCheck={false} maxLength={1024} disabled={submitting}
          placeholder="analytics" value={dataset} onChange={e => { setDataset(e.target.value); clearConfirmation() }} aria-invalid={dataset.length > 0 && !validDataset || undefined} />
        {sameAsDefaultProject && <datalist id={datasetsListId}>{datasets.map(d => <option key={d} value={d} />)}</datalist>}
      </div>
      <div className="property-row">
        <label htmlFor={tableId}>Table</label>
        <input id={tableId} className="ui-field" type="text" spellCheck={false} maxLength={1024} disabled={submitting}
          placeholder="saved_results_2026" value={table} onChange={e => { setTable(e.target.value); clearConfirmation() }} aria-invalid={table.length > 0 && !validTable || undefined} />
      </div>
      <div className="property-row">
        <label htmlFor={dispositionId}>Write mode</label>
        <select id={dispositionId} className="ui-field" disabled={submitting} value={disposition} onChange={e => { setDisposition(e.target.value as BigQueryWriteDisposition); clearConfirmation() }}>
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
              ? `You are about to permanently replace all rows and schema in ${displayDest} on a Production-tagged connection.`
              : `Existing rows and schema in ${displayDest} will be permanently replaced.`}
          </p>
          <label className="checkbox-label" htmlFor={confirmId}>
            <input id={confirmId} type="checkbox" disabled={submitting} checked={confirmOverwrite} onChange={e => setConfirmedDestination(e.target.checked ? qualifiedDestination : undefined)} />
            I understand that existing table data will be permanently overwritten.
          </label>
          {isProd && (
            <div className="bq-truncate-prod-confirm">
              <label htmlFor={prodTypeId}>Type the qualified destination <code>{displayDest}</code> to confirm:</label>
              <input id={prodTypeId} className="ui-field" type="text" spellCheck={false} autoComplete="off" disabled={submitting}
                placeholder={displayDest} value={prodTypedDestination} onChange={e => setProdTypedDestination(e.target.value)} />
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
    service={bigQuerySaveTable}
    onClose={() => bigQuerySaveTable.close()}
  />
}
