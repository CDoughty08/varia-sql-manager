import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  ssisProtectionLevels,
  type SsisProjectSummary,
  type SsisProtectionLevel
} from '../../../shared/ssis-studio/contracts'
import {
  findCatalogProjectInFolder,
  findCrossFolderProjectDuplicates,
  type SsisBuildIspacInput,
  type SsisBuildIspacView,
  type SsisDeployProjectInput,
  type SsisDeployProjectView,
  type SsisDiffDeployInput,
  type SsisDiffDeployView,
  type SsisListCatalogInput,
  type SsisTierBDiagnosticView
} from '../../../shared/ssis-studio/deploy'
import {
  defaultTierBDisplayName,
  formatDotNetTfmLabel
} from '../../../shared/ssis-studio/scripts'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { isLiveConnection } from '../services/connection-availability'
import type { LiveConnection } from '../services/connections'
import Icon from '../Icon'
import DialogWindow, { closesDialogWindow, DialogHeading } from '../popouts/DialogWindow'
import { trapFocus } from '../trap-focus'

export interface DeployModalProps {
  readonly projects: readonly SsisProjectSummary[]
  readonly initialProjectId?: string
  readonly connections: readonly LiveConnection[]
  readonly onTrustWorkspace: (projectId?: string) => Promise<void>
  readonly onBuild: (input: SsisBuildIspacInput) => Promise<SsisBuildIspacView>
  readonly onListCatalog: (input: SsisListCatalogInput) => Promise<SsisDiffDeployView>
  readonly onDiff: (input: SsisDiffDeployInput) => Promise<SsisDiffDeployView>
  readonly onDeploy: (input: SsisDeployProjectInput) => Promise<SsisDeployProjectView>
  readonly onCancelRequest: (requestId: string) => Promise<void>
  readonly onBeginLongRun?: (
    connectionId: string,
    server: string,
    onRefused: (message: string) => void
  ) => { dispose(): void }
  readonly onWatchOperations?: (connectionId: string) => void
  readonly onClose: () => void
}

const protectionLabels: Readonly<Record<SsisProtectionLevel, string>> = {
  DontSaveSensitive: 'DontSaveSensitive (Clean-Git default)',
  EncryptSensitiveWithPassword: 'EncryptSensitiveWithPassword (AES-256)',
  EncryptAllWithPassword: 'EncryptAllWithPassword (AES-256)',
  ServerStorage: 'ServerStorage (SSISDB / MSDB)',
  EncryptSensitiveWithUserKey: 'EncryptSensitiveWithUserKey (Windows DPAPI)',
  EncryptAllWithUserKey: 'EncryptAllWithUserKey (Windows DPAPI)'
}

function isPasswordLevel(level: SsisProtectionLevel): boolean {
  return level === 'EncryptSensitiveWithPassword' || level === 'EncryptAllWithPassword'
}

function isUserKeyLevel(level: SsisProtectionLevel): boolean {
  return level === 'EncryptSensitiveWithUserKey' || level === 'EncryptAllWithUserKey'
}

function authBadgeOf(conn: LiveConnection): { readonly label: string; readonly isSqlAuth: boolean } {
  if (conn.options.provider === 'bigquery') return { label: 'BigQuery', isSqlAuth: false }
  const auth = conn.options.authentication
  if (auth === 'sql') return { label: 'SQL Auth', isSqlAuth: true }
  if (auth === 'windows') return { label: 'Windows Auth', isSqlAuth: false }
  return { label: 'Microsoft Entra', isSqlAuth: false }
}

function connectionLabel(conn: LiveConnection): string {
  const name = conn.displayName || conn.server
  const badge = authBadgeOf(conn).label
  return `${name} (${badge})`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

const CREATE_NEW_FOLDER_SENTINEL = '__varia_create_new_folder__'
const NEW_PROJECT_NAME_SENTINEL = '__varia_new_project_name__'
const MAX_DUPLICATE_SWITCH_BUTTONS = 3

function formatProjectCount(count: number): string {
  return `${count} ${count === 1 ? 'project' : 'projects'}`
}

function changeBadge(change: string): { readonly label: string; readonly tone: string } {
  if (change === 'added') return { label: 'ADD', tone: 'ok' }
  if (change === 'removed') return { label: 'DEL', tone: 'err' }
  if (change === 'modified') return { label: 'MOD', tone: 'warn' }
  return { label: 'SAME', tone: 'neutral' }
}

/**
 * Calm Pro Build & Deploy modal for SSIS Studio:
 * builds deterministic `.ispac` archives into `bin/` (without dirtying source `.dtsx` files),
 * exports Package Deployment bundles (`.dtsx` + `.dtsConfig` + MSDB manifest), computes a
 * Pre-Deploy Diff against live `SSISDB`, enforces Error 27123 Windows Auth preflight and
 * Workspace Trust gates, warns on Tier B `.NET` prerequisites, registers `ssis.deploy` as a
 * server-scoped `LongRun`, and provides one-click jump to SQL Workbench SSISDB Operations.
 */
export default function DeployModal({
  projects,
  initialProjectId,
  connections,
  onTrustWorkspace,
  onBuild,
  onListCatalog,
  onDiff,
  onDeploy,
  onCancelRequest,
  onBeginLongRun,
  onWatchOperations,
  onClose
}: DeployModalProps) {
  const loadedProjects = useMemo(
    () => projects.filter(p => p.state === 'loaded'),
    [projects]
  )
  const sqlConnections = useMemo(
    () => connections.filter(c => isLiveConnection(c) && c.options.provider !== 'bigquery'),
    [connections]
  )

  const defaultProject = loadedProjects.find(p => p.id === initialProjectId)
    ?? loadedProjects.find(p => p.startup)
    ?? loadedProjects[0]

  const [projectId, setProjectId] = useState(defaultProject?.id ?? '')
  const selectedProject = loadedProjects.find(p => p.id === projectId) ?? loadedProjects[0]

  const [connectionId, setConnectionId] = useState(sqlConnections[0]?.id ?? '')
  const selectedConnection = sqlConnections.find(c => c.id === connectionId) ?? sqlConnections[0]

  const [folderName, setFolderName] = useState(defaultProject?.name ?? 'SSIS')
  const [targetProjectName, setTargetProjectName] = useState(defaultProject?.name ?? '')
  const [creatingNewFolder, setCreatingNewFolder] = useState(false)
  const [customProjectMode, setCustomProjectMode] = useState(false)
  const [browseCatalogOpen, setBrowseCatalogOpen] = useState(false)
  const [catalogSearch, setCatalogSearch] = useState('')
  const [collapsedCatalogFolders, setCollapsedCatalogFolders] = useState<ReadonlySet<number>>(() => new Set())
  const [searchCollapsedFolders, setSearchCollapsedFolders] = useState<ReadonlySet<number>>(() => new Set())
  const [pendingFocus, setPendingFocus] = useState<'newFolder' | 'newProject' | null>(null)
  const [createFolderIfMissing, setCreateFolderIfMissing] = useState(true)
  const [configuration, setConfiguration] = useState('Development')
  const [protectionLevel, setProtectionLevel] = useState<SsisProtectionLevel>(
    defaultProject?.protectionLevel ?? 'DontSaveSensitive'
  )
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)

  const [catalogState, setCatalogState] = useState<SsisDiffDeployView | null>(null)
  const [buildResult, setBuildResult] = useState<SsisBuildIspacView | null>(null)
  const [exportResult, setExportResult] = useState<SsisBuildIspacView | null>(null)
  const [deployResult, setDeployResult] = useState<SsisDeployProjectView | null>(null)
  const [phase, setPhase] = useState<'idle' | 'catalog' | 'diff' | 'build' | 'export' | 'deploy'>('idle')
  const [statusMessage, setStatusMessage] = useState('')
  const [error, setError] = useState('')
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null)

  const workbench = useOptionalWorkbench()
  const platform = workbench?.platform ?? 'win32'
  const [returnFocus] = useState(focusToReturn)
  const aliveRef = useRef(true)
  const [formEl, setFormEl] = useState<HTMLFormElement | null>(null)
  const [projectSelectEl, setProjectSelectEl] = useState<HTMLSelectElement | null>(null)
  const newFolderInputRef = useRef<HTMLInputElement>(null)
  const newProjectInputRef = useRef<HTMLInputElement>(null)
  const creatingNewFolderRef = useRef(creatingNewFolder)
  creatingNewFolderRef.current = creatingNewFolder

  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  useEffect(() => {
    if (projectSelectEl && !projectSelectEl.disabled) {
      projectSelectEl.focus()
      return
    }
    if (!formEl) return
    const target = formEl.querySelector<HTMLElement>(
      '#ssis-deploy-conn:not(:disabled), .ssis-modal-body input:not(:disabled), .ssis-modal-body select:not(:disabled), .ssis-modal-body button:not(:disabled)'
    )
    ;(target ?? formEl).focus()
  }, [projectSelectEl, formEl])

  // Sync defaults when user changes selected project.
  useEffect(() => {
    if (!selectedProject) return
    setTargetProjectName(selectedProject.name)
    setCustomProjectMode(false)
    setProtectionLevel(selectedProject.protectionLevel)
    setBuildResult(null)
    setExportResult(null)
    setDeployResult(null)
    setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
  }, [selectedProject?.id])

  const onListCatalogRef = useRef(onListCatalog)
  onListCatalogRef.current = onListCatalog
  const onCancelRequestRef = useRef(onCancelRequest)
  onCancelRequestRef.current = onCancelRequest
  const selectedConnectionIdRef = useRef(selectedConnection?.id)
  selectedConnectionIdRef.current = selectedConnection?.id
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const lastCatalogConnIdRef = useRef<string | undefined>(undefined)
  const deferredCatalogReloadRef = useRef(false)
  const [deferredCatalogTick, setDeferredCatalogTick] = useState(0)

  // If a target connection change occurred during an in-flight build/export/diff/deploy, reload catalog once idle.
  useEffect(() => {
    if (phase === 'idle' && deferredCatalogReloadRef.current) {
      deferredCatalogReloadRef.current = false
      setDeferredCatalogTick(t => t + 1)
    }
  }, [phase])

  // Load SSISDB folders & auth preflight whenever target SQL connection changes (without clobbering in-flight build/diff/deploy).
  useEffect(() => {
    const nextConnId = selectedConnection?.id
    if (lastCatalogConnIdRef.current !== undefined && lastCatalogConnIdRef.current !== nextConnId) {
      setDeployResult(null)
    }
    const inFlightOperation = phaseRef.current !== 'idle' && phaseRef.current !== 'catalog'
    if (inFlightOperation) {
      deferredCatalogReloadRef.current = true
      return
    }
    deferredCatalogReloadRef.current = false
    lastCatalogConnIdRef.current = nextConnId
    setCatalogState(null)
    setCreatingNewFolder(false)
    setCustomProjectMode(false)
    setBrowseCatalogOpen(false)
    setCatalogSearch('')
    if (!selectedConnection) {
      setPhase(current => (current === 'catalog' ? 'idle' : current))
      setActiveRequestId(current => (phaseRef.current === 'catalog' ? null : current))
      setStatusMessage(current => (phaseRef.current === 'catalog' ? '' : current))
      return
    }
    const reqId = crypto.randomUUID()
    let cancelled = false
    let settled = false
    setActiveRequestId(reqId)
    setPhase('catalog')
    setStatusMessage(`Reading SSISDB catalog on ${selectedConnection.displayName || selectedConnection.server}...`)
    setError('')
    void onListCatalogRef.current({ connectionId: selectedConnection.id, requestId: reqId })
      .then(result => {
        settled = true
        if (cancelled || !aliveRef.current) return
        setCatalogState(result)
        setFolderName(current => {
          if (creatingNewFolderRef.current || result.folders.length === 0) return current
          const exactOrCaseMatch = result.folders.find(
            f => f.name.trim().toLowerCase() === current.trim().toLowerCase()
          )
          return exactOrCaseMatch ? exactOrCaseMatch.name : result.folders[0]!.name
        })
        setActiveRequestId(current => (current === reqId ? null : current))
        setPhase(current => (current === 'catalog' ? 'idle' : current))
        setStatusMessage(current => (phaseRef.current === 'catalog' ? '' : current))
      })
      .catch(err => {
        settled = true
        if (cancelled || !aliveRef.current) return
        setActiveRequestId(current => (current === reqId ? null : current))
        setPhase(current => (current === 'catalog' ? 'idle' : current))
        setStatusMessage(current => (phaseRef.current === 'catalog' ? '' : current))
        setError(err instanceof Error ? err.message : 'Could not inspect SSISDB catalog.')
      })
    return () => {
      cancelled = true
      if (!settled) {
        void onCancelRequestRef.current(reqId).catch(() => {})
      }
    }
  }, [selectedConnection?.id, deferredCatalogTick])

  const busy = phase !== 'idle'
  const localSqlAuth = selectedConnection ? authBadgeOf(selectedConnection).isSqlAuth : false
  const windowsAuthBlocked = catalogState?.windowsAuthBlocked ?? localSqlAuth
  const windowsAuthMessage = catalogState?.windowsAuthMessage
    ?? 'Error 27123 (WINDOWS_AUTH_REQUIRED): SSISDB on SQL Server requires Windows Authentication to deploy or export projects. Reconnect with Windows Authentication to deploy; local .ispac builds remain available.'

  const allTierBScripts: readonly SsisTierBDiagnosticView[] = buildResult?.tierBScripts ?? deployResult?.tierBScripts ?? []
  const frameworkDependentTierB = useMemo(
    () => allTierBScripts.filter(s => s.runtimeDeployment !== 'selfContained'),
    [allTierBScripts]
  )
  const frameworkDependentRuntimeLabel = useMemo(() => {
    const labels = [...new Set(frameworkDependentTierB.map(s => formatDotNetTfmLabel(s.targetFramework)))]
    return labels.length > 0 ? labels.join(' / ') : defaultTierBDisplayName
  }, [frameworkDependentTierB])
  const allTierBSelfContained = allTierBScripts.length > 0 && frameworkDependentTierB.length === 0
  const combinedWarnings = useMemo(() => {
    const items = new Set<string>()
    for (const w of buildResult?.warnings ?? []) items.add(w)
    for (const w of exportResult?.warnings ?? []) items.add(w)
    for (const w of catalogState?.warnings ?? []) items.add(w)
    for (const w of deployResult?.warnings ?? []) items.add(w)
    return [...items]
  }, [buildResult, exportResult, catalogState, deployResult])
  const missingProxyPathNotice = useMemo(
    () => allTierBScripts.some(s => s.deliveryMode.toLowerCase() === 'proxypath')
      && buildResult !== null
      && !buildResult.hasProxyPathParameter
      && !combinedWarnings.some(w => w.includes('$Project::ProxyPath')),
    [allTierBScripts, buildResult, combinedWarnings]
  )
  const nonRuntimeWarnings = useMemo(() => {
    const list = allTierBScripts.length > 0
      ? combinedWarnings.filter(w => !/\.NET runtime installed/i.test(w))
      : combinedWarnings
    if (missingProxyPathNotice) {
      return [...list, 'One or more Tier B scripts use ProxyPath delivery mode, but $Project::ProxyPath is not defined in Project.params.']
    }
    return list
  }, [allTierBScripts.length, combinedWarnings, missingProxyPathNotice])
  const selfContainedWarningsHeading = nonRuntimeWarnings.length > 0
    && nonRuntimeWarnings.every(w => w.includes('$Project::ProxyPath'))
    ? 'Tier B ProxyPath Configuration Notice'
    : 'Build & Deployment Warnings'

  const catalogFolders = catalogState?.catalogAvailable ? catalogState.folders : []
  const hasLiveCatalogPicker = catalogFolders.length > 0
  const matchedCatalogFolder = useMemo(
    () => catalogFolders.find(f => f.name.trim().toLowerCase() === folderName.trim().toLowerCase()),
    [catalogFolders, folderName]
  )
  const folderProjects = matchedCatalogFolder?.projects ?? []
  const matchedCatalogProject = useMemo(
    () => findCatalogProjectInFolder(catalogFolders, folderName, targetProjectName),
    [catalogFolders, folderName, targetProjectName]
  )
  const crossFolderDuplicates = useMemo(
    () => (catalogFolders.length > 0
      ? findCrossFolderProjectDuplicates(catalogFolders, folderName, targetProjectName)
      : []),
    [catalogFolders, folderName, targetProjectName]
  )
  const filteredCatalogFolders = useMemo(() => {
    const query = catalogSearch.trim().toLowerCase()
    if (!query) return catalogFolders
    return catalogFolders
      .map(folder => {
        const folderMatches = folder.name.toLowerCase().includes(query)
        const matchingProjects = folderMatches
          ? folder.projects
          : folder.projects.filter(p => p.name.toLowerCase().includes(query))
        if (!folderMatches && matchingProjects.length === 0) return null
        return { ...folder, projects: matchingProjects }
      })
      .filter((f): f is NonNullable<typeof f> => f !== null)
  }, [catalogFolders, catalogSearch])
  const totalCatalogProjects = useMemo(
    () => catalogFolders.reduce((sum, f) => sum + f.projects.length, 0),
    [catalogFolders]
  )
  const filteredCatalogProjects = useMemo(
    () => filteredCatalogFolders.reduce((sum, f) => sum + f.projects.length, 0),
    [filteredCatalogFolders]
  )

  const folderSelectValue = creatingNewFolder || !matchedCatalogFolder
    ? CREATE_NEW_FOLDER_SENTINEL
    : matchedCatalogFolder.name
  const showNewFolderInput = hasLiveCatalogPicker && (creatingNewFolder || !matchedCatalogFolder)
  const projectSelectValue = !customProjectMode && matchedCatalogProject
    ? matchedCatalogProject.name
    : NEW_PROJECT_NAME_SENTINEL
  const showNewProjectInput = hasLiveCatalogPicker && !showNewFolderInput && (customProjectMode || !matchedCatalogProject)

  useEffect(() => {
    if (pendingFocus === 'newFolder' && showNewFolderInput) {
      newFolderInputRef.current?.focus()
      setPendingFocus(null)
    } else if (pendingFocus === 'newProject' && showNewProjectInput) {
      newProjectInputRef.current?.focus()
      setPendingFocus(null)
    }
  }, [pendingFocus, showNewFolderInput, showNewProjectInput])

  const handleSelectExistingFolder = useCallback((nextFolderName: string, nextProjectName?: string) => {
    setCreatingNewFolder(false)
    setFolderName(nextFolderName)
    if (nextProjectName !== undefined) {
      setTargetProjectName(nextProjectName)
      setCustomProjectMode(false)
    } else {
      const match = findCatalogProjectInFolder(catalogFolders, nextFolderName, targetProjectName)
      if (match) {
        setTargetProjectName(match.name)
        setCustomProjectMode(false)
      }
    }
    setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
    setDeployResult(null)
    setError('')
  }, [catalogFolders, targetProjectName])

  const toggleCatalogFolderExpanded = useCallback((folderId: number) => {
    const updater = (prev: ReadonlySet<number>) => {
      const next = new Set(prev)
      if (next.has(folderId)) next.delete(folderId)
      else next.add(folderId)
      return next
    }
    if (catalogSearch.trim()) {
      setSearchCollapsedFolders(updater)
    } else {
      setCollapsedCatalogFolders(updater)
    }
  }, [catalogSearch])

  const close = useCallback(() => {
    setPassword('')
    onClose()
    returnFocusTo(returnFocus)
  }, [onClose, returnFocus])

  const cancelActive = useCallback(async () => {
    if (!activeRequestId) return
    setStatusMessage('Cancelling active operation...')
    try {
      await onCancelRequest(activeRequestId)
    } catch (err) {
      if (aliveRef.current) {
        setError(err instanceof Error ? err.message : 'Could not cancel active operation.')
      }
    }
  }, [activeRequestId, onCancelRequest])

  const runBuild = async (mode: 'ispac' | 'packageDeployment') => {
    if (!selectedProject || busy) return
    if (isPasswordLevel(protectionLevel) && !password) {
      setError(`Enter an encryption password for ${protectionLevel}.`)
      return
    }
    const reqId = crypto.randomUUID()
    setActiveRequestId(reqId)
    setPhase(mode === 'ispac' ? 'build' : 'export')
    setStatusMessage(mode === 'ispac'
      ? `Building deterministic ${selectedProject.name}.ispac into bin/...`
      : `Exporting Package Deployment bundle (.dtsx + .dtsConfig) into bin/...`)
    setError('')
    setDeployResult(null)
    try {
      const result = await onBuild({
        projectId: selectedProject.id,
        mode,
        configuration: configuration.trim() || 'Development',
        protectionLevel,
        ...(isPasswordLevel(protectionLevel) ? { password } : {}),
        cleanGitStripDesignTime: true,
        requestId: reqId
      })
      if (!aliveRef.current) return
      if (mode === 'ispac') {
        setBuildResult(result)
      } else {
        setExportResult(result)
      }
      setStatusMessage(mode === 'ispac'
        ? `Built ${result.displayOutput} (${formatBytes(result.sizeBytes)}) without modifying source .dtsx files.`
        : `Exported ${result.packageNames.length} package(s) and ${result.displayDtsConfig ?? '.dtsConfig'} to ${result.displayOutput}.`)
    } catch (err) {
      if (!aliveRef.current) return
      setError(err instanceof Error ? err.message : 'Build failed.')
      setStatusMessage('')
    } finally {
      if (aliveRef.current) {
        setPhase('idle')
        setActiveRequestId(null)
      }
    }
  }

  const runDiff = async () => {
    if (!selectedProject || !selectedConnection || busy) return
    const trimmedFolder = folderName.trim()
    const trimmedProject = targetProjectName.trim()
    if (!trimmedFolder || !trimmedProject) {
      setError('Specify an SSISDB folder and target project name before running Pre-Deploy Diff.')
      return
    }
    const reqId = crypto.randomUUID()
    setActiveRequestId(reqId)
    setPhase('diff')
    setStatusMessage(`Comparing ${selectedProject.name} against /SSISDB/${trimmedFolder}/${trimmedProject}...`)
    setError('')
    try {
      const result = await onDiff({
        connectionId: selectedConnection.id,
        projectId: selectedProject.id,
        folderName: trimmedFolder,
        projectName: trimmedProject,
        ...(buildResult?.artifactId ? { artifactId: buildResult.artifactId } : {}),
        configuration: configuration.trim() || 'Development',
        requestId: reqId
      })
      if (!aliveRef.current) return
      setCatalogState(result)
      setStatusMessage('')
    } catch (err) {
      if (!aliveRef.current) return
      setError(err instanceof Error ? err.message : 'Pre-Deploy Diff failed.')
      setStatusMessage('')
    } finally {
      if (aliveRef.current) {
        setPhase('idle')
        setActiveRequestId(null)
      }
    }
  }

  const runDeploy = async (watchAfter: boolean) => {
    if (!selectedProject || !selectedConnection || busy) return
    if (!selectedProject.trusted) {
      setError('Trust this workspace folder before deploying to SSISDB.')
      return
    }
    if (windowsAuthBlocked) {
      setError(windowsAuthMessage)
      return
    }
    if (isPasswordLevel(protectionLevel) && !password) {
      setError(`Enter an encryption password for ${protectionLevel}.`)
      return
    }
    const trimmedFolder = folderName.trim()
    const trimmedProject = targetProjectName.trim()
    if (!trimmedFolder || !trimmedProject) {
      setError('Enter a target SSISDB folder and project name.')
      return
    }

    const reqId = crypto.randomUUID()
    setActiveRequestId(reqId)
    setPhase('deploy')
    setError('')
    setDeployResult(null)
    setStatusMessage(`Streaming ${selectedProject.name}.ispac to /SSISDB/${trimmedFolder}/${trimmedProject}...`)

    const serverLabel = selectedConnection.displayName || selectedConnection.server
    const longRun = onBeginLongRun?.(selectedConnection.id, serverLabel, msg => {
      if (aliveRef.current) setError(msg)
    })

    try {
      const result = await onDeploy({
        connectionId: selectedConnection.id,
        projectId: selectedProject.id,
        folderName: trimmedFolder,
        projectName: trimmedProject,
        ...(buildResult?.artifactId ? { artifactId: buildResult.artifactId } : {}),
        configuration: configuration.trim() || 'Development',
        protectionLevel,
        ...(isPasswordLevel(protectionLevel) ? { password } : {}),
        createFolderIfMissing,
        requestId: reqId
      })
      if (!aliveRef.current) return
      setDeployResult(result)
      if (!result.ok) {
        setError(result.errorMessage || 'Deployment to SSISDB failed.')
        setStatusMessage('')
        return
      }
      setStatusMessage(
        `Deployed ${result.projectName} to /SSISDB/${result.folderName}`
        + (result.operationId ? ` (Operation #${result.operationId})` : '')
        + ` in ${result.elapsedMs} ms.`
      )
      setPassword('')
      setShowPassword(false)
      if (watchAfter && onWatchOperations) {
        close()
        onWatchOperations(selectedConnection.id)
      } else {
        setCreatingNewFolder(false)
        setCustomProjectMode(false)
        setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
        const deployedConnId = selectedConnection.id
        const refreshReqId = crypto.randomUUID()
        try {
          const refreshed = await onListCatalogRef.current({ connectionId: deployedConnId, requestId: refreshReqId })
          if (aliveRef.current && selectedConnectionIdRef.current === deployedConnId) {
            setCatalogState(refreshed)
          }
        } catch {
          // Keep the deploy success state visible even if post-deploy catalog refresh fails.
        }
      }
    } catch (err) {
      if (!aliveRef.current) return
      setError(err instanceof Error ? err.message : 'Deployment to SSISDB failed.')
      setStatusMessage('')
    } finally {
      longRun?.dispose()
      if (aliveRef.current) {
        setPhase('idle')
        setActiveRequestId(null)
      }
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    trapFocus(event)
    if ((event.key === 'Escape' || closesDialogWindow(event, platform)) && !busy) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Escape' && browseCatalogOpen) {
        setBrowseCatalogOpen(false)
      } else {
        close()
      }
    }
  }

  const canDeploy = !!selectedProject
    && selectedProject.trusted
    && !!selectedConnection
    && !windowsAuthBlocked
    && !isUserKeyLevel(protectionLevel)
    && !busy

  const diff = catalogState?.diff
  const headingTitle = selectedProject ? `Build & Deploy ${selectedProject.name}.ispac` : 'Build & Deploy to SSISDB'

  return <DialogWindow kind="ssisDeploy" title={headingTitle} onClose={() => { if (!busy) close() }}>
    <form
      ref={setFormEl}
      className="connection-modal ssis-modal ssis-deploy-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="ssis-deploy-title"
      aria-describedby="ssis-deploy-desc"
      tabIndex={-1}
      noValidate
      onSubmit={event => { event.preventDefault(); void runDeploy(true) }}
      onKeyDown={onKeyDown}
    >
      <DialogHeading
        id="ssis-deploy-title"
        title={headingTitle}
        icon="ssis-deploy"
        badges={selectedProject ? <span className="ssis-pill accent">
          {selectedProject.deploymentModel === 'Package' ? 'Package Deployment Model' : 'Project Deployment Model'}
        </span> : undefined}
        closeLabel="Close Build and Deploy"
        disabled={busy}
        onClose={close}
      />

      <div className="connection-scroll ssis-modal-body">
        <p className="field-note" id="ssis-deploy-desc">
          Build a deterministic OPC <code>.ispac</code> into <code>bin/</code> without modifying source <code>.dtsx</code> files, inspect Pre-Deploy Diff, or stream directly to <code>SSISDB.catalog.deploy_project</code>.
        </p>

        {selectedProject && !selectedProject.trusted && <div className="ssis-deploy-banner tone-warn" role="alert">
          <Icon name="warning" />
          <div className="ssis-deploy-banner-copy">
            <strong>Restricted (Untrusted) Workspace</strong>
            <span>Building and deploying to SSISDB are blocked until you trust this workspace folder.</span>
          </div>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={busy}
            onClick={() => void onTrustWorkspace(selectedProject.id)}
          >
            <Icon name="workspace-trusted" />
            <span>Trust Folder</span>
          </button>
        </div>}

        {selectedConnection && windowsAuthBlocked && <div className="ssis-deploy-banner tone-err" role="alert">
          <Icon name="shield" />
          <div className="ssis-deploy-banner-copy">
            <strong>Error 27123 — Windows Authentication Required (WINDOWS_AUTH_REQUIRED)</strong>
            <span>{windowsAuthMessage}</span>
          </div>
        </div>}

        {isUserKeyLevel(protectionLevel) && <div className="ssis-deploy-banner tone-warn" role="status">
          <Icon name="lock" />
          <div className="ssis-deploy-banner-copy">
            <strong>DPAPI UserKey Fails Closed Off-Windows / Without DPAPI</strong>
            <span>Cross-platform <code>.ispac</code> builds refuse <code>{protectionLevel}</code>. Select <code>DontSaveSensitive</code>, <code>ServerStorage</code>, or a password protection level.</span>
          </div>
        </div>}

        {frameworkDependentTierB.length > 0 && <div className="ssis-deploy-banner tone-warn" role="status">
          <Icon name="warning" />
          <div className="ssis-deploy-banner-copy">
            <strong>
              {`Tier B .NET Script Runtime Prerequisite (${frameworkDependentTierB.length} script${frameworkDependentTierB.length === 1 ? '' : 's'})`}
            </strong>
            <span>
              Framework-dependent scripts: {frameworkDependentTierB.map(s => `${s.scriptName} (${s.targetFramework})`).join(', ')}.
            </span>
            {nonRuntimeWarnings.map(w => <span key={w}>{w}</span>)}
            <span>{`Switch scripts to Self-Contained (win-x64) in Script Editor to deploy without installing ${frameworkDependentRuntimeLabel} on the SQL Server host.`}</span>
          </div>
        </div>}

        {allTierBSelfContained && <div className="ssis-deploy-banner tone-info" role="status">
          <Icon name="verified" />
          <div className="ssis-deploy-banner-copy">
            <strong>Tier B Self-Contained (win-x64) — no .NET runtime required on the target SQL Server host</strong>
            <span>
              {allTierBScripts.length} self-contained {allTierBScripts.length === 1 ? 'script' : 'scripts'}:{' '}
              {allTierBScripts.map(s => `${s.scriptName} (${s.targetFramework} · win-x64)`).join(', ')}.
            </span>
          </div>
        </div>}

        {allTierBSelfContained && nonRuntimeWarnings.length > 0 && <div className="ssis-deploy-banner tone-warn" role="status">
          <Icon name="warning" />
          <div className="ssis-deploy-banner-copy">
            <strong>{selfContainedWarningsHeading}</strong>
            {nonRuntimeWarnings.map(w => <span key={w}>{w}</span>)}
          </div>
        </div>}

        {allTierBScripts.length === 0 && nonRuntimeWarnings.length > 0 && <div className="ssis-deploy-banner tone-warn" role="status">
          <Icon name="info" />
          <div className="ssis-deploy-banner-copy">
            <strong>Build &amp; Deployment Warnings</strong>
            {nonRuntimeWarnings.map(w => <span key={w}>{w}</span>)}
          </div>
        </div>}

        {crossFolderDuplicates.length > 0 && <div className="ssis-deploy-banner tone-warn ssis-deploy-dup-banner" role="alert">
          <Icon name="warning" />
          <div className="ssis-deploy-banner-copy">
            <strong>Project Already Exists in Another SSISDB Folder</strong>
            <span>
              {crossFolderDuplicates.length === 1
                ? <>
                  Project <code>{targetProjectName.trim()}</code> is already deployed in <code>/SSISDB/{crossFolderDuplicates[0]!.folderName}</code> (LSN {crossFolderDuplicates[0]!.objectVersionLsn}). Deploying to <code>/SSISDB/{folderName.trim() || '...'}</code> will create a separate copy on this server.
                </>
                : <>
                  Project <code>{targetProjectName.trim()}</code> is already deployed in {crossFolderDuplicates.length} other folders:{' '}
                  {crossFolderDuplicates.slice(0, MAX_DUPLICATE_SWITCH_BUTTONS).map((m, i) => (
                    <span key={m.folderId}>
                      {i > 0 ? ', ' : ''}<code>/SSISDB/{m.folderName}</code> (LSN {m.objectVersionLsn})
                    </span>
                  ))}
                  {crossFolderDuplicates.length > MAX_DUPLICATE_SWITCH_BUTTONS ? ` and ${crossFolderDuplicates.length - MAX_DUPLICATE_SWITCH_BUTTONS} more` : ''}.
                  {' '}Deploying to <code>/SSISDB/{folderName.trim() || '...'}</code> will create a separate copy on this server.
                </>}
            </span>
            <div className="ssis-deploy-dup-actions">
              {crossFolderDuplicates.slice(0, MAX_DUPLICATE_SWITCH_BUTTONS).map(match => (
                <button
                  key={match.folderId}
                  type="button"
                  className="ui-button ssis-deploy-switch-btn"
                  data-control-variant="secondary"
                  disabled={busy}
                  onClick={() => handleSelectExistingFolder(match.folderName, match.projectName)}
                >
                  <Icon name="folder-opened" />
                  <span>{`Switch to /SSISDB/${match.folderName}`}</span>
                </button>
              ))}
              {crossFolderDuplicates.length > MAX_DUPLICATE_SWITCH_BUTTONS && <span className="ssis-deploy-dup-more">
                +{crossFolderDuplicates.length - MAX_DUPLICATE_SWITCH_BUTTONS} more
              </span>}
            </div>
          </div>
        </div>}

        <div className="ssis-form-grid">
          <div className="ssis-form-field">
            <label htmlFor="ssis-deploy-project">SSIS project</label>
            <select
              ref={setProjectSelectEl}
              id="ssis-deploy-project"
              value={selectedProject?.id ?? ''}
              disabled={busy || loadedProjects.length === 0}
              onChange={event => { setProjectId(event.target.value); setError('') }}
            >
              {loadedProjects.length === 0 && <option value="">No loaded .dtproj project</option>}
              {loadedProjects.map(p => <option key={p.id} value={p.id}>{p.name} ({p.packages.length} pkg)</option>)}
            </select>
          </div>

          <div className="ssis-form-field">
            <label htmlFor="ssis-deploy-conn">Target SQL Server (Varia Connections)</label>
            <select
              id="ssis-deploy-conn"
              value={selectedConnection?.id ?? ''}
              disabled={(busy && phase !== 'catalog') || sqlConnections.length === 0}
              onChange={event => { setConnectionId(event.target.value); setError('') }}
            >
              {sqlConnections.length === 0 && <option value="">Connect to SQL Server in SQL Workbench first</option>}
              {sqlConnections.map(c => <option key={c.id} value={c.id}>{connectionLabel(c)}</option>)}
            </select>
          </div>

          <div className="ssis-deploy-picker-grid ssis-form-span">
            <div className="ssis-form-field">
              <div className="ssis-deploy-label-row">
                <label htmlFor="ssis-deploy-folder">SSISDB folder</label>
                {hasLiveCatalogPicker && <button
                  type="button"
                  className={`ssis-deploy-browse-btn${browseCatalogOpen ? ' is-open' : ''}`}
                  aria-expanded={browseCatalogOpen}
                  disabled={busy}
                  onClick={() => setBrowseCatalogOpen(open => !open)}
                >
                  <Icon name="list-tree" />
                  <span>{browseCatalogOpen ? 'Hide Catalog' : 'Browse Catalog…'}</span>
                </button>}
              </div>
              {hasLiveCatalogPicker ? <>
                <select
                  id="ssis-deploy-folder"
                  value={folderSelectValue}
                  disabled={busy}
                  onChange={event => {
                    const next = event.target.value
                    if (next === CREATE_NEW_FOLDER_SENTINEL) {
                      setCreatingNewFolder(true)
                      setCreateFolderIfMissing(true)
                      if (catalogFolders.some(f => f.name.trim().toLowerCase() === folderName.trim().toLowerCase())) {
                        const fallbackNew = selectedProject?.name
                          && !catalogFolders.some(f => f.name.trim().toLowerCase() === selectedProject.name.trim().toLowerCase())
                          ? selectedProject.name
                          : ''
                        setFolderName(fallbackNew)
                      }
                      setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
                      setDeployResult(null)
                      setError('')
                      setPendingFocus('newFolder')
                    } else {
                      handleSelectExistingFolder(next)
                    }
                  }}
                >
                  {catalogFolders.map(f => (
                    <option key={f.folderId} value={f.name}>
                      {`${f.name} (${formatProjectCount(f.projects.length)})`}
                    </option>
                  ))}
                  <option value={CREATE_NEW_FOLDER_SENTINEL}>+ Create new folder…</option>
                </select>
                {showNewFolderInput && <input
                  ref={newFolderInputRef}
                  id="ssis-deploy-new-folder"
                  type="text"
                  aria-label="New SSISDB folder name"
                  placeholder="Enter new SSISDB folder name"
                  value={folderName}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={event => {
                    setFolderName(event.target.value)
                    setCreateFolderIfMissing(true)
                    setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
                    setDeployResult(null)
                    setError('')
                  }}
                />}
              </> : <input
                id="ssis-deploy-folder"
                type="text"
                value={folderName}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                placeholder="SSISDB folder name"
                onChange={event => {
                  setFolderName(event.target.value)
                  setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
                  setDeployResult(null)
                  setError('')
                }}
              />}
            </div>

            <div className="ssis-form-field">
              <div className="ssis-deploy-label-row">
                <label htmlFor="ssis-deploy-target-project">SSISDB project name</label>
                {catalogState?.catalogAvailable && (matchedCatalogProject
                  ? <span className="ssis-pill neutral ssis-deploy-target-badge">
                    {`Updates LSN ${matchedCatalogProject.objectVersionLsn}`}
                  </span>
                  : <span className="ssis-pill info ssis-deploy-target-badge">New project</span>)}
              </div>
              {hasLiveCatalogPicker && !showNewFolderInput ? <>
                <select
                  id="ssis-deploy-target-project"
                  value={projectSelectValue}
                  disabled={busy}
                  onChange={event => {
                    const next = event.target.value
                    if (next === NEW_PROJECT_NAME_SENTINEL) {
                      setCustomProjectMode(true)
                      if (folderProjects.some(p => p.name.trim().toLowerCase() === targetProjectName.trim().toLowerCase())) {
                        setTargetProjectName(selectedProject?.name ?? targetProjectName)
                      }
                      setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
                      setDeployResult(null)
                      setError('')
                      setPendingFocus('newProject')
                    } else {
                      setCustomProjectMode(false)
                      setTargetProjectName(next)
                      setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
                      setDeployResult(null)
                      setError('')
                    }
                  }}
                >
                  {folderProjects.map(p => (
                    <option key={p.projectId} value={p.name}>
                      {`${p.name} (existing · LSN ${p.objectVersionLsn})`}
                    </option>
                  ))}
                  <option value={NEW_PROJECT_NAME_SENTINEL}>+ New project name…</option>
                </select>
                {showNewProjectInput && <input
                  ref={newProjectInputRef}
                  id="ssis-deploy-new-project"
                  type="text"
                  aria-label="New SSISDB project name"
                  placeholder={selectedProject?.name || 'Enter SSISDB project name'}
                  value={targetProjectName}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={event => {
                    setTargetProjectName(event.target.value)
                    setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
                    setDeployResult(null)
                    setError('')
                  }}
                />}
              </> : <input
                id="ssis-deploy-target-project"
                type="text"
                value={targetProjectName}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                placeholder={selectedProject?.name || 'SSISDB project name'}
                onChange={event => {
                  setTargetProjectName(event.target.value)
                  setCatalogState(prev => (prev ? { ...prev, diff: null } : null))
                  setDeployResult(null)
                  setError('')
                }}
              />}
            </div>
          </div>

          {browseCatalogOpen && hasLiveCatalogPicker && <div className="ssis-deploy-catalog-panel ssis-form-span" role="region" aria-label="SSISDB Catalog Browser">
            <div className="ssis-deploy-catalog-head">
              <div className="ssis-deploy-catalog-search">
                <Icon name="search" />
                <input
                  type="text"
                  aria-label="Filter SSISDB folders and projects"
                  placeholder="Filter SSISDB folders and projects…"
                  value={catalogSearch}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={event => {
                    setCatalogSearch(event.target.value)
                    setSearchCollapsedFolders(new Set())
                  }}
                />
              </div>
              <span className="ssis-deploy-catalog-meta">
                {catalogSearch.trim()
                  ? `${filteredCatalogFolders.length} of ${catalogFolders.length} ${catalogFolders.length === 1 ? 'folder' : 'folders'} · ${filteredCatalogProjects} of ${formatProjectCount(totalCatalogProjects)}`
                  : `${catalogFolders.length} ${catalogFolders.length === 1 ? 'folder' : 'folders'} · ${formatProjectCount(totalCatalogProjects)}`}
              </span>
            </div>
            <div className="ssis-deploy-catalog-tree" role="list" aria-label="SSISDB folders and projects">
              {filteredCatalogFolders.length === 0 ? <div className="ssis-deploy-catalog-empty">
                No SSISDB folder or project matches &ldquo;{catalogSearch.trim()}&rdquo;.
              </div> : filteredCatalogFolders.map(folder => {
                const isCollapsed = catalogSearch.trim()
                  ? searchCollapsedFolders.has(folder.folderId)
                  : collapsedCatalogFolders.has(folder.folderId)
                const isSelectedFolder = !showNewFolderInput && folder.name.trim().toLowerCase() === folderName.trim().toLowerCase()
                return <div key={folder.folderId} role="listitem" className="ssis-deploy-catalog-group">
                  <div className={`ssis-deploy-catalog-folder${isSelectedFolder ? ' is-selected' : ''}`}>
                    <button
                      type="button"
                      className="ssis-deploy-catalog-toggle"
                      aria-expanded={!isCollapsed}
                      aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${folder.name}`}
                      onClick={() => toggleCatalogFolderExpanded(folder.folderId)}
                    >
                      <Icon name={isCollapsed ? 'chevron-right' : 'chevron-down'} />
                    </button>
                    <button
                      type="button"
                      className="ssis-deploy-catalog-folder-btn"
                      onClick={() => {
                        handleSelectExistingFolder(folder.name)
                        setBrowseCatalogOpen(false)
                      }}
                    >
                      <Icon name="folder-library" />
                      <span className="ssis-deploy-catalog-name">{folder.name}</span>
                      <span className="ssis-pill neutral">{formatProjectCount(folder.projects.length)}</span>
                    </button>
                  </div>
                  {!isCollapsed && folder.projects.map(proj => {
                    const isSelectedProj = isSelectedFolder && proj.name.trim().toLowerCase() === targetProjectName.trim().toLowerCase()
                    return <button
                      key={proj.projectId}
                      type="button"
                      aria-current={isSelectedProj ? 'true' : undefined}
                      className={`ssis-deploy-catalog-project${isSelectedProj ? ' is-selected' : ''}`}
                      onClick={() => {
                        handleSelectExistingFolder(folder.name, proj.name)
                        setBrowseCatalogOpen(false)
                      }}
                    >
                      <Icon name="project" />
                      <span className="ssis-deploy-catalog-name">{proj.name}</span>
                      <span className="ssis-deploy-catalog-lsn">{`LSN ${proj.objectVersionLsn} · ${proj.packageCount} pkg`}</span>
                    </button>
                  })}
                </div>
              })}
            </div>
          </div>}

          <div className="ssis-form-field">
            <label htmlFor="ssis-deploy-protection">Built .ispac protection level</label>
            <select
              id="ssis-deploy-protection"
              value={protectionLevel}
              disabled={busy}
              onChange={event => {
                const nextLevel = event.target.value as SsisProtectionLevel
                setProtectionLevel(nextLevel)
                if (!isPasswordLevel(nextLevel)) {
                  setPassword('')
                  setShowPassword(false)
                }
                setBuildResult(null)
                setExportResult(null)
                setDeployResult(null)
                setError('')
              }}
            >
              {ssisProtectionLevels.map(level => <option key={level} value={level}>{protectionLabels[level]}</option>)}
            </select>
          </div>

          <div className="ssis-form-field">
            <label htmlFor="ssis-deploy-config">Build configuration</label>
            <select
              id="ssis-deploy-config"
              value={configuration}
              disabled={busy}
              onChange={event => {
                setConfiguration(event.target.value)
                setBuildResult(null)
                setExportResult(null)
                setDeployResult(null)
              }}
            >
              <option value="Development">Development</option>
              <option value="Release">Release</option>
            </select>
          </div>

          {isPasswordLevel(protectionLevel) && <div className="ssis-form-field ssis-form-span">
            <label htmlFor="ssis-deploy-password">Archive encryption password</label>
            <div className="ssis-password-row">
              <input
                id="ssis-deploy-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                disabled={busy}
                autoComplete="new-password"
                placeholder="Required for password-encrypted .ispac"
                onChange={event => {
                  setPassword(event.target.value)
                  setBuildResult(null)
                  setExportResult(null)
                  setDeployResult(null)
                  setError('')
                }}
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
          </div>}

          <div className="ssis-form-field ssis-form-span">
            <label className="ssis-checkbox-row">
              <input
                type="checkbox"
                checked={createFolderIfMissing}
                disabled={busy}
                onChange={event => setCreateFolderIfMissing(event.target.checked)}
              />
              <span>Create SSISDB folder automatically if it does not exist</span>
            </label>
          </div>
        </div>

        <section className="ssis-diff-section" aria-label="Pre-Deploy Diff">
          <div className="ssis-diff-header">
            <div className="ssis-diff-title-row">
              <strong>Pre-Deploy Diff</strong>
              {diff && <span className={`ssis-pill ${diff.isNewProject ? 'info' : 'neutral'}`}>
                {diff.isNewProject
                  ? 'New SSISDB project'
                  : diff.remoteRevisionLsn ? `Revision LSN ${diff.remoteRevisionLsn}` : 'Existing project'}
              </span>}
              {diff && <span className="ssis-diff-counts">
                <span className="ssis-pill ok">+{diff.addedCount}</span>
                <span className="ssis-pill warn">~{diff.modifiedCount}</span>
                <span className="ssis-pill err">-{diff.removedCount}</span>
              </span>}
            </div>
            <button
              type="button"
              className="ui-button"
              data-control-variant="secondary"
              disabled={busy || !selectedProject || !selectedConnection}
              onClick={() => void runDiff()}
            >
              <Icon name="refresh" />
              <span>Compare with SSISDB</span>
            </button>
          </div>

          {diff ? <div className="ssis-diff-table-wrap">
            <table className="ssis-diff-table">
              <thead>
                <tr>
                  <th>Change</th>
                  <th>Type</th>
                  <th>Item</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {diff.items.length === 0 ? <tr>
                  <td colSpan={4} className="ssis-diff-empty">No package, parameter, or connection differences detected.</td>
                </tr> : diff.items.map(item => {
                  const badge = changeBadge(item.change)
                  return <tr key={`${item.category}:${item.name}`}>
                    <td><span className={`ssis-pill ${badge.tone}`}>{badge.label}</span></td>
                    <td className="ssis-diff-cat">{item.category}</td>
                    <td className="ssis-diff-name">{item.name}</td>
                    <td className="ssis-diff-detail">{item.detail}</td>
                  </tr>
                })}
              </tbody>
            </table>
          </div> : <div className="ssis-diff-placeholder">
            Click <strong>Compare with SSISDB</strong> to inspect added, modified, or removed packages, parameters, and connections before deploying (sensitive values stay redacted).
          </div>}
        </section>

        {buildResult && <div className="ssis-deploy-banner tone-ok" role="status">
          <Icon name="check" />
          <div className="ssis-deploy-banner-copy">
            <strong>Built {buildResult.displayOutput}</strong>
            <span>
              {formatBytes(buildResult.sizeBytes)} · {buildResult.packageNames.length} package(s) · {buildResult.projectParameterCount} param(s) · {buildResult.injectedScriptCount} injected script(s)
              {buildResult.sha256Hex ? ` · SHA-256 ${buildResult.sha256Hex.slice(0, 12)}` : ''}
            </span>
          </div>
        </div>}

        {exportResult && <div className="ssis-deploy-banner tone-info" role="status">
          <Icon name="package" />
          <div className="ssis-deploy-banner-copy">
            <strong>Package Deployment Exported to {exportResult.displayOutput}</strong>
            <span>
              {exportResult.packageNames.length} .dtsx package(s)
              {exportResult.displayDtsConfig ? ` · ${exportResult.displayDtsConfig}` : ''}
              {exportResult.displayMsdbManifest ? ` · ${exportResult.displayMsdbManifest}` : ''}
            </span>
          </div>
        </div>}

        {deployResult?.ok && <div className="ssis-deploy-banner tone-ok" role="status">
          <Icon name="check" />
          <div className="ssis-deploy-banner-copy">
            <strong>Deployed {deployResult.projectName} to /SSISDB/{deployResult.folderName}</strong>
            <span>
              Streamed {formatBytes(deployResult.ispacSizeBytes)}
              {deployResult.operationId ? ` · Operation #${deployResult.operationId}` : ''}
              {deployResult.folderCreated ? ' · Created folder' : ''}
              {` · ${deployResult.elapsedMs} ms`}
            </span>
          </div>
        </div>}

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
            <strong>Deployment Notice</strong>
            <span>{error}</span>
          </div>
        </div>}
      </div>

      <div className="ssis-deploy-footer">
        <div className="ssis-deploy-footer-left">
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={busy || !selectedProject || !selectedProject.trusted || isUserKeyLevel(protectionLevel)}
            onClick={() => void runBuild('ispac')}
          >
            <Icon name="package" />
            <span>Build .ispac</span>
          </button>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={busy || !selectedProject || !selectedProject.trusted || isUserKeyLevel(protectionLevel)}
            onClick={() => void runBuild('packageDeployment')}
          >
            <Icon name="archive" />
            <span>Export Package Model</span>
          </button>
        </div>

        <div className="ssis-deploy-footer-right">
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={busy} onClick={close}>
            Close
          </button>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={!canDeploy}
            onClick={() => void runDeploy(false)}
          >
            <Icon name="ssis-deploy" />
            <span>Deploy Only</span>
          </button>
          <button
            type="submit"
            className="ui-button primary"
            disabled={!canDeploy}
          >
            <span>Deploy &amp; Watch in SSISDB Operations</span>
            <Icon name="arrow-right" />
          </button>
        </div>
      </div>
    </form>
  </DialogWindow>
}
