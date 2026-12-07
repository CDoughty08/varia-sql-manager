import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { SsisPickedFolder } from '../../../shared/ssis-studio/contracts'
import type {
  SsisDiffDeployView,
  SsisImportProjectInput,
  SsisImportProjectView,
  SsisImportSource,
  SsisListCatalogInput,
  SsisPickedIspacFile
} from '../../../shared/ssis-studio/deploy'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { isLiveConnection } from '../services/connection-availability'
import type { LiveConnection } from '../services/connections'
import Icon from '../Icon'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface ImportSsisdbModalProps {
  readonly connections: readonly LiveConnection[]
  readonly onListCatalog: (input: SsisListCatalogInput) => Promise<SsisDiffDeployView>
  readonly onPickIspacFile: () => Promise<SsisPickedIspacFile | null>
  readonly onPickFolder: () => Promise<SsisPickedFolder | null>
  readonly onImport: (input: SsisImportProjectInput) => Promise<SsisImportProjectView>
  readonly onCancelRequest: (requestId: string) => Promise<void>
  readonly onClose: () => void
}

function authBadgeOf(conn: LiveConnection): { readonly label: string; readonly isSqlAuth: boolean } {
  if (conn.options.provider === 'bigquery') return { label: 'BigQuery', isSqlAuth: false }
  const auth = conn.options.authentication
  if (auth === 'sql') return { label: 'SQL Auth', isSqlAuth: true }
  if (auth === 'windows') return { label: 'Windows Auth', isSqlAuth: false }
  return { label: 'Microsoft Entra', isSqlAuth: false }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

/**
 * Calm Pro Import from SSISDB / `.ispac` modal:
 * imports deployed projects via streaming `SSISDB.catalog.get_project` (Error 27123-aware) OR
 * unpacks a local `.ispac` archive chosen via OS file dialog into a Clean-Git `.sln`/`.dtproj`/`.varia/`
 * workspace with Zip-Slip refusal, allowlisted extensions, `.git` refusal, and a 256 MiB streaming cap.
 */
export default function ImportSsisdbModal({
  connections,
  onListCatalog,
  onPickIspacFile,
  onPickFolder,
  onImport,
  onCancelRequest,
  onClose
}: ImportSsisdbModalProps) {
  const sqlConnections = useMemo(
    () => connections.filter(c => isLiveConnection(c) && c.options.provider !== 'bigquery'),
    [connections]
  )

  const [source, setSource] = useState<SsisImportSource>(sqlConnections.length > 0 ? 'ssisdb' : 'localIspac')
  const [connectionId, setConnectionId] = useState(sqlConnections[0]?.id ?? '')
  const selectedConnection = sqlConnections.find(c => c.id === connectionId) ?? sqlConnections[0]

  const [catalogState, setCatalogState] = useState<SsisDiffDeployView | null>(null)
  const [catalogSearch, setCatalogSearch] = useState('')
  const [selectedFolder, setSelectedFolder] = useState('')
  const [selectedProject, setSelectedProject] = useState('')

  const [pickedFile, setPickedFile] = useState<SsisPickedIspacFile | null>(null)
  const [destination, setDestination] = useState<SsisPickedFolder | null>(null)
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [cleanGitMode, setCleanGitMode] = useState(true)
  const [extractScripts, setExtractScripts] = useState(true)
  const [createSolution, setCreateSolution] = useState(true)

  const [phase, setPhase] = useState<'idle' | 'catalog' | 'importing'>('idle')
  const [statusMessage, setStatusMessage] = useState('')
  const [error, setError] = useState('')
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null)

  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const aliveRef = useRef(true)
  const [formEl, setFormEl] = useState<HTMLFormElement | null>(null)

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  useEffect(() => {
    if (!formEl) return
    const target =
      formEl.querySelector<HTMLElement>('#ssis-import-conn:not(:disabled)')
      ?? formEl.querySelector<HTMLElement>('.ssis-mode-tab[aria-checked="true"]:not(:disabled)')
      ?? formEl.querySelector<HTMLElement>('.ssis-modal-body input:not(:disabled), .ssis-modal-body select:not(:disabled), .ssis-modal-body button:not(:disabled)')
    ;(target ?? formEl).focus()
  }, [formEl])

  const onListCatalogRef = useRef(onListCatalog)
  onListCatalogRef.current = onListCatalog
  const onCancelRequestRef = useRef(onCancelRequest)
  onCancelRequestRef.current = onCancelRequest
  const catalogSeqRef = useRef(0)
  const activeCatalogReqRef = useRef<string | null>(null)

  const cancelPendingCatalogLoad = useCallback(() => {
    const prevReq = activeCatalogReqRef.current
    if (prevReq) {
      activeCatalogReqRef.current = null
      void onCancelRequestRef.current(prevReq).catch(() => {})
    }
  }, [])

  const loadCatalog = useCallback(async (conn: LiveConnection) => {
    cancelPendingCatalogLoad()
    const seq = ++catalogSeqRef.current
    const reqId = crypto.randomUUID()
    activeCatalogReqRef.current = reqId
    setCatalogState(null)
    setCatalogSearch('')
    setSelectedFolder('')
    setSelectedProject('')
    setActiveRequestId(reqId)
    setPhase('catalog')
    setStatusMessage(`Loading SSISDB folders and projects from ${conn.displayName || conn.server}...`)
    setError('')
    try {
      const result = await onListCatalogRef.current({ connectionId: conn.id, requestId: reqId })
      if (!aliveRef.current || seq !== catalogSeqRef.current) return
      activeCatalogReqRef.current = null
      setCatalogState(result)
      const firstFolder = result.folders.find(f => f.projects.length > 0) ?? result.folders[0]
      if (firstFolder) {
        setSelectedFolder(firstFolder.name)
        setSelectedProject(firstFolder.projects[0]?.name ?? '')
      } else {
        setSelectedFolder('')
        setSelectedProject('')
      }
      if (!result.catalogAvailable && result.catalogError) {
        setError(result.catalogError)
      }
    } catch (err) {
      if (!aliveRef.current || seq !== catalogSeqRef.current) return
      activeCatalogReqRef.current = null
      setError(err instanceof Error ? err.message : 'Could not browse SSISDB catalog.')
    } finally {
      if (aliveRef.current && seq === catalogSeqRef.current) {
        setPhase('idle')
        setStatusMessage('')
        setActiveRequestId(current => (current === reqId ? null : current))
      }
    }
  }, [cancelPendingCatalogLoad])

  useEffect(() => {
    if (source !== 'ssisdb' || !selectedConnection) {
      catalogSeqRef.current++
      cancelPendingCatalogLoad()
      setCatalogState(null)
      setCatalogSearch('')
      setSelectedFolder('')
      setSelectedProject('')
      setPhase(current => (current === 'catalog' ? 'idle' : current))
      setStatusMessage('')
      setActiveRequestId(null)
      return
    }
    void loadCatalog(selectedConnection)
    return () => {
      catalogSeqRef.current++
      cancelPendingCatalogLoad()
    }
  }, [source, selectedConnection?.id, loadCatalog, cancelPendingCatalogLoad])

  const busy = phase !== 'idle'
  const importing = phase === 'importing'
  const localSqlAuth = selectedConnection ? authBadgeOf(selectedConnection).isSqlAuth : false
  const windowsAuthBlocked = source === 'ssisdb' && (catalogState?.windowsAuthBlocked ?? localSqlAuth)
  const windowsAuthMessage = catalogState?.windowsAuthMessage
    ?? 'Error 27123 (WINDOWS_AUTH_REQUIRED): SSISDB.catalog.get_project requires Windows Authentication on box SQL Server instances. Reconnect with Windows Authentication or import from a local .ispac file.'

  const catalogEntries = useMemo(() => {
    const rows: {
      readonly folderName: string
      readonly projectName: string
      readonly revisionLsn: number
      readonly packageCount: number
    }[] = []
    for (const folder of catalogState?.folders ?? []) {
      for (const proj of folder.projects) {
        rows.push({
          folderName: folder.name,
          projectName: proj.name,
          revisionLsn: proj.objectVersionLsn,
          packageCount: proj.packageCount
        })
      }
    }
    return rows
  }, [catalogState])

  const filteredCatalogEntries = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase()
    if (!q) return catalogEntries
    return catalogEntries.filter(entry =>
      entry.folderName.toLowerCase().includes(q)
      || entry.projectName.toLowerCase().includes(q)
      || `/ssisdb/${entry.folderName}/${entry.projectName}`.toLowerCase().includes(q)
    )
  }, [catalogEntries, catalogSearch])

  const selectedEntryVisible = useMemo(
    () => Boolean(selectedFolder && selectedProject && filteredCatalogEntries.some(
      entry => entry.folderName === selectedFolder && entry.projectName === selectedProject
    )),
    [filteredCatalogEntries, selectedFolder, selectedProject]
  )
  const close = useCallback(() => {
    catalogSeqRef.current++
    cancelPendingCatalogLoad()
    setPassword('')
    onClose()
    returnFocusTo(returnFocus)
  }, [cancelPendingCatalogLoad, onClose, returnFocus])

  const pickFile = async () => {
    if (importing) return
    setError('')
    try {
      const file = await onPickIspacFile()
      if (aliveRef.current && file) setPickedFile(file)
    } catch (err) {
      if (aliveRef.current) setError(err instanceof Error ? err.message : 'Could not select .ispac file.')
    }
  }

  const pickDestFolder = async () => {
    if (importing) return
    setError('')
    try {
      const folder = await onPickFolder()
      if (aliveRef.current && folder) setDestination(folder)
    } catch (err) {
      if (aliveRef.current) setError(err instanceof Error ? err.message : 'Could not select destination folder.')
    }
  }

  const cancelActive = async () => {
    if (!activeRequestId) return
    setStatusMessage(phase === 'catalog' ? 'Cancelling catalog load...' : 'Cancelling import...')
    try {
      await onCancelRequest(activeRequestId)
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : 'Could not cancel active operation.')
      }
    }
  }

  const submit = async () => {
    if (busy) return
    if (!destination) {
      setError('Choose a destination folder using Browse.')
      return
    }
    if (source === 'ssisdb') {
      if (!selectedConnection) { setError('Select a live SQL Server connection.'); return }
      if (windowsAuthBlocked) { setError(windowsAuthMessage); return }
      if (!selectedFolder || !selectedProject) { setError('Select a deployed SSISDB project to import.'); return }
      if (!selectedEntryVisible) { setError('The selected SSISDB project is hidden by the current filter. Select a visible project or clear the filter.'); return }
    } else if (!pickedFile) {
      setError('Select a local .ispac archive file using Browse.')
      return
    }

    const reqId = crypto.randomUUID()
    setActiveRequestId(reqId)
    setPhase('importing')
    setError('')
    setStatusMessage(source === 'ssisdb'
      ? `Streaming /SSISDB/${selectedFolder}/${selectedProject} and scaffolding Clean-Git workspace...`
      : `Unpacking ${pickedFile!.displayName} into Clean-Git workspace...`)

    try {
      await onImport({
        source,
        locationId: destination.locationId,
        ...(source === 'ssisdb'
          ? { connectionId: selectedConnection!.id, folderName: selectedFolder, projectName: selectedProject }
          : { ispacFileId: pickedFile!.fileId }),
        ...(password ? { password } : {}),
        cleanGitMode,
        extractScripts,
        createSolution,
        openAfterImport: true,
        requestId: reqId
      })
      if (!aliveRef.current) return
      setPassword('')
      close()
    } catch (err) {
      if (!aliveRef.current) return
      setError(err instanceof Error ? err.message : 'Import failed.')
      setPhase('idle')
      setStatusMessage('')
      setActiveRequestId(null)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    if ((event.key === 'Escape' || closesDialogWindow(event, platform)) && !importing) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  const canImport = !busy
    && !!destination
    && (source === 'localIspac'
      ? !!pickedFile
      : !!selectedConnection && !windowsAuthBlocked && selectedEntryVisible)

  const headingTitle = 'Import SSIS Project from SSISDB or .ispac'

  return <DialogWindow kind="ssisImport" title={headingTitle} onClose={() => { if (!importing) close() }}>
    <form
      ref={setFormEl}
      className="connection-modal ssis-modal ssis-import-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-import-title"
      aria-describedby="ssis-import-desc"
      tabIndex={-1}
      noValidate
      onSubmit={event => { event.preventDefault(); void submit() }}
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-import-title"
        title={headingTitle}
        icon="ssis-import"
        badges={<span className="ssis-pill info">Reverse-Engineer to Clean Git</span>}
        closeLabel="Close Import SSIS Project"
        disabled={importing}
        onClose={close}
      />

      <div className="connection-scroll ssis-modal-body">
        <p className="field-note" id="ssis-import-desc">
          Stream a deployed project via <code>SSISDB.catalog.get_project</code> or unpack a local <code>.ispac</code> archive into a Clean-Git <code>.sln</code> / <code>.dtproj</code> / <code>.varia/</code> workspace (256 MiB streaming cap, Zip-Slip hardened).
        </p>

        <div className="ssis-mode-tabs" role="radiogroup" aria-label="Import source">
          <button
            type="button"
            role="radio"
            aria-checked={source === 'ssisdb'}
            className={`ssis-mode-tab${source === 'ssisdb' ? ' is-active' : ''}`}
            disabled={importing}
            onClick={() => { setSource('ssisdb'); setError('') }}
          >
            <Icon name="database" />
            <span>SSISDB Catalog</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={source === 'localIspac'}
            className={`ssis-mode-tab${source === 'localIspac' ? ' is-active' : ''}`}
            disabled={importing}
            onClick={() => { setSource('localIspac'); setError('') }}
          >
            <Icon name="package" />
            <span>Local .ispac File</span>
          </button>
        </div>

        {source === 'ssisdb' ? <>
          <div className="ssis-form-grid">
            <div className="ssis-form-field ssis-form-span">
              <label htmlFor="ssis-import-conn">SQL Server connection</label>
              <div className="ssis-folder-row">
                <select
                  id="ssis-import-conn"
                  value={selectedConnection?.id ?? ''}
                  disabled={(busy && phase !== 'catalog') || sqlConnections.length === 0}
                  onChange={event => { setConnectionId(event.target.value); setError('') }}
                >
                  {sqlConnections.length === 0 && <option value="">No live SQL Server connections</option>}
                  {sqlConnections.map(c => <option key={c.id} value={c.id}>
                    {`${c.displayName || c.server} (${authBadgeOf(c).label})`}
                  </option>)}
                </select>
                <button
                  type="button"
                  className="ui-button"
                  data-control-variant="secondary"
                  disabled={busy || !selectedConnection}
                  onClick={() => { if (selectedConnection) void loadCatalog(selectedConnection) }}
                >
                  <Icon name={phase === 'catalog' ? 'loading' : 'refresh'} spin={phase === 'catalog'} />
                  <span>Refresh</span>
                </button>
              </div>
            </div>
          </div>

          {selectedConnection && windowsAuthBlocked && <div className="ssis-deploy-banner tone-err" role="alert">
            <Icon name="shield" />
            <div className="ssis-deploy-banner-copy">
              <strong>Error 27123 — Windows Authentication Required (WINDOWS_AUTH_REQUIRED)</strong>
              <span>{windowsAuthMessage}</span>
            </div>
          </div>}

          {catalogEntries.length > 0 && <div className="ssis-deploy-catalog-head">
            <div className="ssis-deploy-catalog-search">
              <Icon name="search" />
              <input
                type="search"
                aria-label="Filter SSISDB folders and projects"
                placeholder="Filter SSISDB folders and projects…"
                value={catalogSearch}
                disabled={importing}
                autoComplete="off"
                spellCheck={false}
                onChange={event => setCatalogSearch(event.target.value)}
              />
            </div>
            <span className="ssis-deploy-catalog-meta">
              {catalogSearch.trim()
                ? `${filteredCatalogEntries.length} of ${catalogEntries.length} ${catalogEntries.length === 1 ? 'project' : 'projects'}`
                : `${catalogEntries.length} ${catalogEntries.length === 1 ? 'project' : 'projects'}`}
            </span>
          </div>}

          <div className="ssis-import-catalog-list" role="listbox" aria-label="Deployed SSISDB projects">
            {filteredCatalogEntries.length === 0 ? <div className="ssis-diff-placeholder">
              {phase === 'catalog'
                ? 'Reading SSISDB catalog...'
                : catalogEntries.length > 0 && catalogSearch.trim()
                  ? `No deployed projects match "${catalogSearch.trim()}".`
                  : sqlConnections.length === 0
                    ? 'Connect to a SQL Server in SQL Workbench or switch to Local .ispac File.'
                    : 'No deployed projects found in SSISDB for this connection.'}
            </div> : filteredCatalogEntries.map(entry => {
              const active = entry.folderName === selectedFolder && entry.projectName === selectedProject
              return <button
                key={`${entry.folderName}/${entry.projectName}`}
                type="button"
                role="option"
                aria-selected={active}
                className={`ssis-import-catalog-row${active ? ' is-selected' : ''}`}
                disabled={busy}
                onClick={() => { setSelectedFolder(entry.folderName); setSelectedProject(entry.projectName); setError('') }}
              >
                <Icon name="ssis-package" />
                <span className="ssis-import-catalog-path">/SSISDB/{entry.folderName}/{entry.projectName}</span>
                <span className="ssis-pill neutral">LSN {entry.revisionLsn}</span>
                <span className="ssis-pill info">{entry.packageCount} {entry.packageCount === 1 ? 'pkg' : 'pkgs'}</span>
              </button>
            })}
          </div>
        </> : <div className="ssis-form-field">
          <label htmlFor="ssis-import-file">Local .ispac archive</label>
          <div className="ssis-folder-row">
            <input
              id="ssis-import-file"
              type="text"
              readOnly
              value={pickedFile ? `${pickedFile.displayName} (${formatBytes(pickedFile.sizeBytes)})` : ''}
              placeholder="Choose a local .ispac archive file..."
            />
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={busy}
              onClick={() => void pickFile()}
            >
              <Icon name="folder-opened" />
              <span>Browse .ispac...</span>
            </button>
          </div>
        </div>}

        <div className="ssis-form-grid">
          <div className="ssis-form-field ssis-form-span">
            <label htmlFor="ssis-import-dest">Destination folder</label>
            <div className="ssis-folder-row">
              <input
                id="ssis-import-dest"
                type="text"
                readOnly
                value={destination?.displayPath ?? ''}
                placeholder="Choose an empty or target workspace folder..."
              />
              <button
                type="button"
                className="ui-button"
                data-control-variant="secondary"
                disabled={busy}
                onClick={() => void pickDestFolder()}
              >
                <Icon name="folder-opened" />
                <span>Browse...</span>
              </button>
            </div>
          </div>

          <div className="ssis-form-field ssis-form-span">
            <label htmlFor="ssis-import-password">Archive password (optional — only if password-encrypted)</label>
            <div className="ssis-password-row">
              <input
                id="ssis-import-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                disabled={busy}
                autoComplete="off"
                placeholder="Leave blank for DontSaveSensitive or ServerStorage archives"
                onChange={event => { setPassword(event.target.value); setError('') }}
              />
              <button
                type="button"
                className="ui-button ssis-password-toggle"
                data-control-variant="secondary"
                aria-pressed={showPassword}
                disabled={busy}
                onClick={() => setShowPassword(v => !v)}
              >
                <Icon name="eye" />
                <span>{showPassword ? 'Hide' : 'Show'}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="ssis-import-options">
          <label className="ssis-checkbox-row">
            <input
              type="checkbox"
              checked={cleanGitMode}
              disabled={busy}
              onChange={event => setCleanGitMode(event.target.checked)}
            />
            <span>Clean-Git defaults (seed layout into <code>.varia/*.varia.json</code> and strip XML bloat)</span>
          </label>
          <label className="ssis-checkbox-row">
            <input
              type="checkbox"
              checked={extractScripts}
              disabled={busy}
              onChange={event => setExtractScripts(event.target.checked)}
            />
            <span>Extract embedded VSTA Script Tasks &amp; Components into <code>scripts/</code></span>
          </label>
          <label className="ssis-checkbox-row">
            <input
              type="checkbox"
              checked={createSolution}
              disabled={busy}
              onChange={event => setCreateSolution(event.target.checked)}
            />
            <span>Generate Visual Studio <code>.sln</code> wrapper</span>
          </label>
        </div>

        {statusMessage && busy && <div className="ssis-deploy-progress" role="status">
          <Icon name="sync" spin />
          <span className="ssis-deploy-progress-text">{statusMessage}</span>
          {activeRequestId && <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            onClick={() => void cancelActive()}
          >
            <Icon name="debug-stop" />
            <span>Cancel</span>
          </button>}
        </div>}

        {error && <div className="ssis-deploy-banner tone-err" role="alert">
          <Icon name="error" />
          <div className="ssis-deploy-banner-copy">
            <strong>Import Notice</strong>
            <span>{error}</span>
          </div>
        </div>}
      </div>

      <div className="ssis-deploy-footer">
        <div className="ssis-deploy-footer-left" />
        <div className="ssis-deploy-footer-right">
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={importing} onClick={close}>
            Cancel
          </button>
          <button type="submit" className="ui-button primary" disabled={!canImport}>
            <Icon name="ssis-import" />
            <span>Import &amp; Open Project</span>
          </button>
        </div>
      </div>
    </form>
  </DialogWindow>
}
