// Calm Pro Historical SSISDB Execution Run Picker Modal (PR 7F).
// Zero inline <svg>, zero raw DOM HTML sinks, zero color literals.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { SsisCatalogFolderView } from '../../../shared/ssis-studio/deploy'
import {
  formatPerfDuration,
  type SsisPerfRunSummaryView,
  type SsisPerfSnapshot
} from '../../../shared/ssis-studio/perf'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { isBackdropPress } from '../kit/backdrop'
import Icon from '../Icon'
import { trapFocus } from '../trap-focus'

export interface SsisPerfServerOption {
  readonly id: string
  readonly label: string
}

export interface SsisPerfImportModalProps {
  readonly open: boolean
  readonly packageId: string
  readonly packageName: string
  readonly defaultProjectName?: string
  readonly connections: readonly SsisPerfServerOption[]
  readonly onListCatalog: (connectionId: string) => Promise<readonly SsisCatalogFolderView[]>
  readonly onListRuns: (input: {
    readonly connectionId: string
    readonly folderName: string
    readonly projectName: string
    readonly packageName: string
  }) => Promise<{
    readonly catalogAvailable: boolean
    readonly error?: string | null
    readonly runs: readonly SsisPerfRunSummaryView[]
    readonly truncated: boolean
  }>
  readonly onLoadRun: (input: {
    readonly connectionId: string
    readonly executionId: number
    readonly packageId: string
  }, serverLabel: string) => Promise<SsisPerfSnapshot>
  readonly onImported: (snapshot: SsisPerfSnapshot) => void
  readonly onClose: () => void
}

function normalizePackageFileName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return ''
  return trimmed.toLowerCase().endsWith('.dtsx') ? trimmed : `${trimmed}.dtsx`
}

function formatRunDate(iso: string | null | undefined): string {
  if (!iso) return '--'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function toneForRunStatus(status: number): string {
  if (status === 7 || status === 9) return 'ok'
  if (status === 4 || status === 6) return 'err'
  if (status === 2 || status === 5 || status === 1) return 'accent'
  return 'neutral'
}

export default function SsisPerfImportModal({
  open,
  packageId,
  packageName,
  defaultProjectName = '',
  connections,
  onListCatalog,
  onListRuns,
  onLoadRun,
  onImported,
  onClose
}: SsisPerfImportModalProps) {
  const [connectionId, setConnectionId] = useState('')
  const [folders, setFolders] = useState<readonly SsisCatalogFolderView[]>([])
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [projectName, setProjectName] = useState(defaultProjectName)
  const [pkgName, setPkgName] = useState(() => normalizePackageFileName(packageName))
  const [runs, setRuns] = useState<readonly SsisPerfRunSummaryView[]>([])
  const [runsTruncated, setRunsTruncated] = useState(false)
  const [runsLoading, setRunsLoading] = useState(false)
  const [runsLoadedOnce, setRunsLoadedOnce] = useState(false)
  const [selectedExecId, setSelectedExecId] = useState<number | null>(null)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState('')
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const onListCatalogRef = useRef(onListCatalog)
  onListCatalogRef.current = onListCatalog
  const wasOpenRef = useRef(false)
  const lastPackageNameRef = useRef(packageName)
  const connectionsRef = useRef(connections)
  connectionsRef.current = connections
  const runsSeqRef = useRef(0)
  const openRef = useRef(open)
  openRef.current = open

  // Initialize modal state strictly on open: false -> true or packageName change while open,
  // never wiping fetched runs on background connection list updates (P1-19).
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current
    const packageChangedWhileOpen = open && wasOpenRef.current && lastPackageNameRef.current !== packageName
    wasOpenRef.current = open
    lastPackageNameRef.current = packageName
    if (!open) {
      runsSeqRef.current += 1
      return
    }
    if (justOpened || packageChangedWhileOpen) {
      runsSeqRef.current += 1
      setPkgName(normalizePackageFileName(packageName))
      setError('')
      setRuns([])
      setRunsLoadedOnce(false)
      setSelectedExecId(null)
      if (justOpened) {
        const list = connectionsRef.current
        setConnectionId(prev => (prev && list.some(c => c.id === prev) ? prev : (list[0]?.id ?? '')))
      }
    }
  }, [open, packageName])

  // Keep selected connection valid if the connection list changes while open without clearing runs for unchanged connections.
  useEffect(() => {
    if (!open) return
    setConnectionId(prev => {
      if (prev && connections.some(c => c.id === prev)) return prev
      return connections[0]?.id ?? ''
    })
  }, [open, connections])

  useEffect(() => {
    if (!open || !connectionId) {
      setFolders([])
      return
    }
    let cancelled = false
    setCatalogLoading(true)
    setError('')
    void onListCatalogRef.current(connectionId).then(list => {
      if (cancelled) return
      setFolders(list)
      // Auto-select matching deployed project/folder when found.
      let matchedFolder = ''
      let matchedProject = ''
      if (defaultProjectName) {
        for (const f of list) {
          const hit = f.projects.find(p => p.name.toLowerCase() === defaultProjectName.toLowerCase())
          if (hit) {
            matchedFolder = f.name
            matchedProject = hit.name
            break
          }
        }
      }
      if (!matchedFolder && list.length > 0) {
        matchedFolder = list[0]!.name
        matchedProject = list[0]!.projects[0]?.name ?? defaultProjectName
      }
      setFolderName(matchedFolder)
      setProjectName(list.length > 0 ? matchedProject : defaultProjectName)
      setCatalogLoading(false)
    }).catch(err => {
      if (cancelled) return
      setFolders([])
      setFolderName('')
      setProjectName(defaultProjectName)
      setCatalogLoading(false)
      setError(err instanceof Error ? err.message : 'Could not browse SSISDB catalog folders.')
    })
    return () => { cancelled = true }
  }, [open, connectionId, defaultProjectName])

  const projectsInFolder = useMemo(() => {
    const f = folders.find(item => item.name === folderName)
    return f?.projects ?? []
  }, [folders, folderName])

  const handleLoadRuns = async () => {
    if (!connectionId || !folderName.trim() || !projectName.trim() || !pkgName.trim()) return
    const seq = ++runsSeqRef.current
    setRunsLoading(true)
    setError('')
    try {
      const res = await onListRuns({
        connectionId,
        folderName: folderName.trim(),
        projectName: projectName.trim(),
        packageName: pkgName.trim()
      })
      if (seq !== runsSeqRef.current || !openRef.current) return
      if (!res.catalogAvailable) {
        setRuns([])
        setRunsLoadedOnce(true)
        setSelectedExecId(null)
        setError(res.error || 'SSISDB catalog is unavailable on this server.')
      } else {
        setRuns(res.runs)
        setRunsTruncated(res.truncated)
        setRunsLoadedOnce(true)
        setSelectedExecId(res.runs[0]?.executionId ?? null)
      }
    } catch (err) {
      if (seq !== runsSeqRef.current || !openRef.current) return
      setRuns([])
      setRunsLoadedOnce(true)
      setSelectedExecId(null)
      setError(err instanceof Error ? err.message : 'Could not load SSISDB execution history.')
    } finally {
      if (seq === runsSeqRef.current) setRunsLoading(false)
    }
  }

  useEffect(() => {
    if (open) {
      returnFocusRef.current = focusToReturn()
      dialogRef.current?.focus()
    } else if (returnFocusRef.current) {
      const target = returnFocusRef.current
      returnFocusRef.current = null
      returnFocusTo(target)
    }
  }, [open])

  const handleImport = async (execIdOverride?: number) => {
    const targetExecId = execIdOverride ?? selectedExecId
    if (!connectionId || targetExecId === null || importing) return
    setImporting(true)
    setError('')
    const serverLabel = connections.find(c => c.id === connectionId)?.label ?? ''
    try {
      const snapshot = await onLoadRun({
        connectionId,
        executionId: targetExecId,
        packageId
      }, serverLabel)
      if (!openRef.current) return
      onImported(snapshot)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not import SSISDB execution telemetry.')
    } finally {
      setImporting(false)
    }
  }

  if (!open) return null

  const guardedClose = () => { if (!importing) onClose() }

  return <div className="modal-backdrop ssis-modal-backdrop" role="presentation" onClick={event => { if (isBackdropPress(event)) guardedClose() }}>
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="connection-modal ssis-modal ssis-perf-import-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Import SSISDB Execution Run"
      onKeyDown={event => {
        trapFocus(event)
        if (event.key === 'Escape' && !importing) {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="connection-heading">
        <div className="ssis-modal-heading-group">
          <span className="ssis-modal-heading-icon" aria-hidden="true"><Icon name="history" /></span>
          <h2>Import SSISDB Execution Run</h2>
        </div>
        <button type="button" className="ui-button icon-button" aria-label="Close Import SSISDB Run" disabled={importing} onClick={guardedClose}>
          <Icon name="close" />
        </button>
      </div>

      <div className="connection-scroll ssis-modal-body ssis-perf-import-body">
        {connections.length === 0 ? <div className="ssis-perf-empty-state" role="status">
          <Icon name="server" />
          <div>
            <strong>No connected SQL Server instances</strong>
            <span>Connect to a SQL Server hosting an SSIS Catalog (SSISDB) in SQL Workbench first, then reopen this picker to overlay historical run timings and regression baselines.</span>
          </div>
        </div> : <>
          <div className="ssis-perf-form-grid">
            <label className="ssis-perf-field">
              <span>SQL Server Connection</span>
              <select
                aria-label="SQL Server connection"
                value={connectionId}
                onChange={event => {
                  setConnectionId(event.target.value)
                  setRuns([])
                  setRunsLoadedOnce(false)
                  setSelectedExecId(null)
                }}
              >
                {connections.map(conn => <option key={conn.id} value={conn.id}>{conn.label}</option>)}
              </select>
            </label>

            <label className="ssis-perf-field">
              <span>SSISDB Folder</span>
              {folders.length > 0 ? <select
                aria-label="SSISDB folder"
                value={folderName}
                onChange={event => {
                  const nextFolder = event.target.value
                  setFolderName(nextFolder)
                  const f = folders.find(item => item.name === nextFolder)
                  if (f && f.projects.length > 0) setProjectName(f.projects[0]!.name)
                  setRuns([])
                  setRunsLoadedOnce(false)
                  setSelectedExecId(null)
                }}
              >
                {folders.map(f => <option key={f.folderId} value={f.name}>{f.name}</option>)}
              </select> : <input
                type="text"
                aria-label="SSISDB folder"
                placeholder={catalogLoading ? 'Loading folders...' : 'Folder name'}
                value={folderName}
                onChange={event => setFolderName(event.target.value)}
              />}
            </label>

            <label className="ssis-perf-field">
              <span>SSISDB Project</span>
              {projectsInFolder.length > 0 ? <select
                aria-label="SSISDB project"
                value={projectName}
                onChange={event => {
                  setProjectName(event.target.value)
                  setRuns([])
                  setRunsLoadedOnce(false)
                  setSelectedExecId(null)
                }}
              >
                {projectsInFolder.map(p => <option key={p.projectId} value={p.name}>{p.name}</option>)}
              </select> : <input
                type="text"
                aria-label="SSISDB project"
                placeholder="Project name"
                value={projectName}
                onChange={event => setProjectName(event.target.value)}
              />}
            </label>

            <label className="ssis-perf-field">
              <span>Package (.dtsx)</span>
              <input
                type="text"
                aria-label="SSISDB package name"
                value={pkgName}
                onChange={event => setPkgName(event.target.value)}
              />
            </label>
          </div>

          <div className="ssis-perf-fetch-bar">
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={runsLoading || !connectionId || !folderName.trim() || !projectName.trim() || !pkgName.trim()}
              onClick={() => { void handleLoadRuns() }}
            >
              <Icon name={runsLoading ? 'loading' : 'refresh'} spin={runsLoading} />
              <span>{runsLoading ? 'Loading Runs...' : 'Fetch Recent Runs'}</span>
            </button>
            {runsLoadedOnce && <span className="ssis-perf-count-hint">
              {runs.length} {runs.length === 1 ? 'execution' : 'executions'} found{runsTruncated ? ' (showing newest)' : ''}
            </span>}
          </div>

          {error && <div className="ssis-designer-error" role="alert">
            <Icon name="warning" />
            <span>{error}</span>
          </div>}

          <div className="ssis-perf-runs-list" role="listbox" aria-label="Recent SSISDB executions">
            {!runsLoadedOnce && !runsLoading && <div className="ssis-perf-runs-empty">
              Select a folder, project, and package, then click <strong>Fetch Recent Runs</strong> to browse historical SSISDB executions.
            </div>}
            {runsLoadedOnce && runs.length === 0 && !error && <div className="ssis-perf-runs-empty">
              No SSISDB executions found for <strong>{folderName}/{projectName}/{pkgName}</strong>.
            </div>}
            {runs.map(run => {
              const selected = selectedExecId === run.executionId
              return <button
                key={run.executionId}
                type="button"
                role="option"
                aria-selected={selected}
                className={`ssis-perf-run-item${selected ? ' is-selected' : ''}`}
                onClick={() => setSelectedExecId(run.executionId)}
                onDoubleClick={() => {
                  setSelectedExecId(run.executionId)
                  void handleImport(run.executionId)
                }}
              >
                <span className="ssis-perf-run-id">#{run.executionId}</span>
                <span className={`ssis-pill ${toneForRunStatus(run.status)}`}>{run.statusLabel}</span>
                <span className="ssis-perf-run-time">{formatRunDate(run.started ?? run.created)}</span>
                <span className="ssis-perf-run-dur">{run.durationMs !== null && run.durationMs !== undefined ? formatPerfDuration(run.durationMs) : '--'}</span>
                <span className="ssis-perf-run-counts">
                  {run.errors > 0 && <span className="ssis-sub-tab-count is-err">{run.errors} err</span>}
                  {run.warnings > 0 && <span className="ssis-sub-tab-count is-warn">{run.warnings} warn</span>}
                </span>
              </button>
            })}
          </div>
        </>}
      </div>

      <div className="connection-footer dialog-footer">
        <div className="dialog-footer-spacer" />
        <button type="button" className="ui-button" data-control-variant="secondary" disabled={importing} onClick={guardedClose}>
          Cancel
        </button>
        <button
          type="button"
          className="ui-button primary"
          disabled={importing || selectedExecId === null || connections.length === 0}
          onClick={() => { void handleImport() }}
        >
          <Icon name={importing ? 'loading' : 'graph-line'} spin={importing} />
          <span>{importing ? 'Importing...' : 'Import & Overlay Heat Map'}</span>
        </button>
      </div>
    </div>
  </div>
}
