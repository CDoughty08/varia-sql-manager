import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { environmentTag } from '../../../shared/environments'
import {
  ssisEnvMatrixLimits,
  type SsisEnvApplySyncInput,
  type SsisEnvApplySyncView,
  type SsisEnvCellStatus,
  type SsisEnvGenerateSyncScriptInput,
  type SsisEnvGenerateSyncScriptView,
  type SsisEnvMatrixLoadInput,
  type SsisEnvMatrixLoadView,
  type SsisEnvSyncOperationInput
} from '../../../shared/ssis-studio/env-matrix'
import { focusToReturn, returnFocusTo } from '../core/focus'
import type { Disposable } from '../core/types'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { isLiveConnection } from '../services/connection-availability'
import type { LiveConnection } from '../services/connections'
import Icon from '../Icon'
import DialogFooter from '../kit/DialogFooter'
import { isBackdropPress } from '../kit/backdrop'
import EmptyState from '../kit/EmptyState'
import ModalPortal from '../kit/ModalPortal'
import NoticesChip from '../kit/NoticesChip'
import SearchField from '../kit/SearchField'
import Summary from '../kit/Summary'
import ToolbarOverflow, { overflowItem } from './ToolbarOverflow'
import { trapFocus } from '../trap-focus'
import { GridReadFailureRow, useGridReadFailure } from './GridReadFailure'
import { useSsisDocumentToasts } from './use-document-toasts'
import { EnvMatrixSessionStore, type EnvMatrixQueuedCellSync } from './env-matrix/EnvMatrixSessionStore'
import UnavailableSyncs from './env-matrix/UnavailableSyncs'
import {
  buildProjectEnvPreview,
  createIncludesBind,
  defaultActionForCell,
  envMatrixRowMatches,
  groupServerColumnSpecs,
  initialSyncDraft,
  isCellSensitive,
  makeLoadGroupKey,
  makeServerColumnKey,
  makeUnavailableEnvMatrixView,
  mergeMultiServerEnvMatrices,
  refreshQueuedSyncs,
  syncVariableName,
  type SsisEnvServerColumnSpec,
  type SsisMultiServerCellView,
  type SsisMultiServerMatrixView,
  type SsisMultiServerRowView,
  type SsisProjectEnvPreview
} from './env-matrix-merge'

export interface EnvMatrixTabProps {
  readonly projectId: string
  readonly projectName: string
  readonly trusted: boolean
  readonly connections: readonly LiveConnection[]
  readonly cachedMatrix?: SsisEnvMatrixLoadView & { readonly connectionId: string }
  readonly initialColumns?: readonly SsisEnvServerColumnSpec[]
  readonly initialResultsByGroup?: Readonly<Record<string, SsisEnvMatrixLoadView>>
  readonly activePreviewColumnKey?: string
  readonly onLoadMatrix: (input: SsisEnvMatrixLoadInput) => Promise<SsisEnvMatrixLoadView>
  readonly onGenerateSyncScript: (input: SsisEnvGenerateSyncScriptInput) => Promise<SsisEnvGenerateSyncScriptView>
  readonly onApplySync: (input: SsisEnvApplySyncInput) => Promise<SsisEnvApplySyncView>
  readonly onOpenSqlScript: (script: string, title: string, connectionId: string, database: string) => void
  readonly onTrustWorkspace: (projectId: string) => void
  readonly onPinEnvPreview: (projectId: string, preview: SsisProjectEnvPreview) => void
  readonly onBeginLongRun?: (connectionId: string, server: string, onRefused: (message: string) => void) => Disposable
  readonly sessionStore?: EnvMatrixSessionStore
}

export type QueuedCellSync = EnvMatrixQueuedCellSync

const publicWarning = 'This value will be stored without Sensitive in SSISDB. Do not enter a secret.'

function catalogSensitive({ cell, actionKind }: QueuedCellSync): boolean {
  return actionKind === 'createVariable' ? cell.parameterSensitive : cell.variableSensitive === true
}

interface PlannedOperations {
  readonly operations: readonly SsisEnvSyncOperationInput[]
  readonly createsBeforeBind: ReadonlyMap<number, { index: number; item: QueuedCellSync }>
  readonly writeOnlyItems: readonly QueuedCellSync[]
  readonly problems: readonly string[]
}

interface TargetSyncPlan extends PlannedOperations {
  readonly connectionId: string
  readonly serverLabel: string
  readonly catalogDatabase: string
  readonly windowsAuthBlocked: boolean
  readonly windowsAuthMessage?: string | null
  readonly queuedItems: readonly QueuedCellSync[]
}

function statusMeta(status: SsisEnvCellStatus): {
  readonly label: string
  readonly shortLabel: string
  readonly tone: 'ok' | 'accent' | 'error' | 'warn' | 'info' | 'neutral'
  readonly icon: 'pass' | 'sync' | 'error' | 'warning' | 'info' | 'circle-outline'
} {
  switch (status) {
    case 'Matched':
      return { label: 'Matched', shortLabel: 'Matched', tone: 'ok', icon: 'pass' }
    case 'OverrideActive':
      return { label: 'Override active', shortLabel: 'Override', tone: 'accent', icon: 'sync' }
    case 'MissingRequired':
      return { label: 'Missing required', shortLabel: 'Missing req', tone: 'error', icon: 'error' }
    case 'TypeMismatch':
      return { label: 'Type mismatch', shortLabel: 'Type mismatch', tone: 'error', icon: 'error' }
    case 'SensitivityMismatch':
      return { label: 'Sensitivity mismatch', shortLabel: 'Sens. mismatch', tone: 'warn', icon: 'warning' }
    case 'UnreferencedLocalParam':
      return { label: 'Unreferenced local', shortLabel: 'Unreferenced', tone: 'neutral', icon: 'circle-outline' }
    case 'OrphanEnvVariable':
      return { label: 'Orphan variable', shortLabel: 'Orphan var', tone: 'info', icon: 'info' }
  }
}

function envTagTone(tone: string): 'error' | 'info' | 'neutral' {
  if (tone === 'critical') return 'error'
  if (tone === 'info') return 'info'
  return 'neutral'
}

function cellSyncKey(rowId: string, columnKey: string): string {
  return `${rowId}::${columnKey}`
}

function actionLabel(kind: SsisEnvSyncOperationInput['kind']): string {
  switch (kind) {
    case 'createEnvironment': return 'create_environment'
    case 'createVariable': return 'create_environment_variable'
    case 'setVariableValue': return 'set_environment_variable_value'
    case 'bindParameterToEnvVar': return 'set_object_parameter_value (R)'
    case 'setParameterLiteral': return 'set_object_parameter_value (V)'
  }
}

function serverLabelOf(conn: LiveConnection): string {
  return conn.displayName || conn.options.displayName || conn.server
}

function serverEnvOf(conn: LiveConnection): string | undefined {
  return conn.environment ?? conn.options.environment
}

/** What a list shows: its choice, or its first option while the choice is not among them. */
function shownLabel(options: readonly { readonly value: string; readonly label: string }[], value: string): string | undefined {
  return (options.find(option => option.value === value) ?? options[0])?.label
}

function syncTarget({ row, cell }: Pick<QueuedCellSync, 'row' | 'cell'>): string {
  return `${cell.serverLabel} · ${cell.folderName}/${cell.environmentName} · ${row.objectName}.${row.parameterName}`
}

function variableKey({ row, cell }: Pick<QueuedCellSync, 'row' | 'cell'>): string {
  return JSON.stringify([cell.connectionId, cell.folderName.toLowerCase(), cell.environmentName.toLowerCase(), syncVariableName(row, cell).toLowerCase()])
}

// A Bind changes the parameter for the whole deployed project, not just this environment.
function missingSiblingVariable(row: SsisMultiServerRowView, cell: SsisMultiServerCellView, covered: (other: SsisMultiServerCellView) => boolean) {
  return row.cells.find(other => other !== cell && !other.unavailableReason && other.connectionId === cell.connectionId
    && other.projectFolderName.toLowerCase() === cell.projectFolderName.toLowerCase()
    && other.projectName.toLowerCase() === cell.projectName.toLowerCase()
    && other.projectDeployed && !other.hasVariable && !covered(other))
}

function bulkCandidate(cell: SsisMultiServerCellView): boolean {
  return !cell.unavailableReason && (cell.status === 'MissingRequired' || cell.status === 'UnreferencedLocalParam' || cell.needsBinding)
}

function planSyncOperations(
  queued: readonly QueuedCellSync[],
  localProjectName: string,
  sensitiveValues?: Readonly<Record<string, string>>
): PlannedOperations {
  const operations: SsisEnvSyncOperationInput[] = []
  const problems: string[] = []
  const createsBeforeBind = new Map<number, { index: number; item: QueuedCellSync }>()
  const writeOnlyItems: QueuedCellSync[] = []
  const writes = new Map<string, { index: number; item: QueuedCellSync }>()
  // Package parameters share environment variables. Require one unambiguous value and put
  // every write before the project-wide bindings, even across several selected environments.
  for (const item of queued) {
    const { row, cell, actionKind } = item
    if (cell.unavailableReason || actionKind === 'bindParameterToEnvVar') continue
    const writeOnly = isCellSensitive(cell)
    const sensitive = catalogSensitive(item)
    const key = variableKey(item)
    const existing = writes.get(key)?.item
    if (!writeOnly && !item.draftValue && !(row.dataType === 'String' && item.draftEdited)) {
      problems.push(`Enter a value for ${syncTarget(item)}.`)
      continue
    }
    if (existing) {
      if (actionKind !== existing.actionKind || row.dataType !== existing.row.dataType
        || sensitive !== catalogSensitive(existing) || writeOnly !== isCellSensitive(existing.cell)
        || (!writeOnly && item.draftValue !== existing.draftValue)) {
        problems.push(`Conflicting settings for the same variable on ${syncTarget(existing)} and ${syncTarget(item)}. Match the values or select just one.`)
      }
      continue
    }
    writes.set(key, { index: operations.length, item })
    if (writeOnly) writeOnlyItems.push(item)
    const value = writeOnly ? sensitiveValues?.[item.key] : item.draftValue
    operations.push({
      kind: actionKind,
      folderName: cell.folderName,
      environmentName: cell.environmentName,
      variableName: syncVariableName(row, cell),
      dataType: row.dataType,
      sensitive,
      ...(writeOnly && !sensitive ? { writeOnly: true } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(actionKind === 'createVariable' ? { description: `Synced from ${localProjectName}` } : {})
    })
  }
  const boundKeys = new Set<string>()
  for (const item of queued) {
    const { row, cell, actionKind } = item
    if (cell.unavailableReason || !cell.projectDeployed || actionKind === 'setVariableValue'
      || (actionKind === 'createVariable' && !createIncludesBind(cell))) continue
    if (item.selectedAutomatically) {
      const missing = missingSiblingVariable(row, cell, other => writes.has(variableKey({ row, cell: other })))
      if (missing) {
        problems.push(`Cannot bind ${syncTarget(item)}. Create the missing variable in ${missing.folderName}/${missing.environmentName} first.`)
        continue
      }
    }
    const varName = syncVariableName(row, cell)
    const bindKey = JSON.stringify([cell.connectionId, cell.projectFolderName, cell.projectName, row.rowId, varName])
    if (boundKeys.has(bindKey)) continue
    boundKeys.add(bindKey)
    if (actionKind === 'createVariable') {
      const create = writes.get(variableKey(item))
      if (!create) continue
      createsBeforeBind.set(operations.length, { index: create.index, item })
    }
    operations.push({
      kind: 'bindParameterToEnvVar',
      folderName: cell.projectFolderName,
      projectName: cell.projectName,
      objectType: row.objectType === 30 ? 30 : 20,
      ...(row.objectType === 30 ? { objectName: row.objectName } : {}),
      parameterName: row.parameterName,
      referencedVariableName: varName
    })
  }
  return { operations: problems.length ? [] : operations, problems, createsBeforeBind, writeOnlyItems }
}

export function buildSyncOperationsForItems(
  queued: readonly QueuedCellSync[],
  localProjectName: string,
  sensitiveValues?: Readonly<Record<string, string>>
): readonly SsisEnvSyncOperationInput[] {
  return planSyncOperations(queued, localProjectName, sensitiveValues).operations
}

function buildTargetSyncPlans(
  queuedList: readonly QueuedCellSync[],
  localProjectName: string,
  sensitiveValues?: Readonly<Record<string, string>>
): readonly TargetSyncPlan[] {
  const byConn = new Map<string, QueuedCellSync[]>()
  for (const item of queuedList) {
    const arr = byConn.get(item.cell.connectionId) ?? []
    arr.push(item)
    byConn.set(item.cell.connectionId, arr)
  }

  const plans: TargetSyncPlan[] = []
  for (const [connectionId, items] of byConn.entries()) {
    const first = items[0]!.cell
    const planned = planSyncOperations(items, localProjectName, sensitiveValues)
    if (!planned.operations.length && !planned.problems.length) continue
    plans.push({
      connectionId,
      serverLabel: first.serverLabel,
      catalogDatabase: first.catalogDatabase,
      windowsAuthBlocked: first.windowsAuthBlocked,
      windowsAuthMessage: first.windowsAuthMessage,
      queuedItems: items,
      ...planned
    })
  }
  return plans
}

/** Several packages can share a Create. Only retry the failed Bind with a confirmed Create for its cell. */
function failedBindAfterCreate(plan: TargetSyncPlan, result: SsisEnvApplySyncView): QueuedCellSync | undefined {
  const bind = result.appliedCount
  const create = plan.createsBeforeBind.get(bind)
  if (!create) return
  const created = result.steps?.[create.index], failed = result.steps?.[bind]
  if (created?.operationIndex !== create.index || !created.ok || created.kind.toLowerCase() !== 'createvariable'
    || failed?.operationIndex !== bind || failed.ok !== false || failed.kind.toLowerCase() !== 'bindparametertoenvvar') return
  return create.item
}

const DRAFT_COMMIT_DEBOUNCE_MS = 250

interface EnvDraftInputProps {
  readonly cellKey: string
  readonly committedValue: string
  readonly ariaLabel: string
  readonly onLiveChange: (key: string, value: string) => void
  readonly onCommit: (key: string, value: string) => void
}

const EnvDraftInput = memo(function EnvDraftInput({
  cellKey,
  committedValue,
  ariaLabel,
  onLiveChange,
  onCommit
}: EnvDraftInputProps) {
  const [localValue, setLocalValue] = useState(committedValue)
  const lastCommittedRef = useRef(committedValue)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (committedValue !== lastCommittedRef.current) {
      lastCommittedRef.current = committedValue
      setLocalValue(committedValue)
    }
  }, [committedValue])

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
  }, [])

  const flushCommit = (value: string) => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    lastCommittedRef.current = value
    onCommit(cellKey, value)
  }

  return <input
    type="text"
    className="ui-field ssis-env-draft-input"
    aria-label={ariaLabel}
    value={localValue}
    placeholder="Value to sync…"
    onChange={event => {
      const next = event.target.value
      setLocalValue(next)
      onLiveChange(cellKey, next)
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        lastCommittedRef.current = next
        onCommit(cellKey, next)
      }, DRAFT_COMMIT_DEBOUNCE_MS)
    }}
    onBlur={() => flushCommit(localValue)}
  />
})

export default function EnvMatrixTab({
  projectId,
  projectName,
  trusted,
  connections,
  cachedMatrix,
  initialColumns,
  initialResultsByGroup,
  activePreviewColumnKey,
  onLoadMatrix,
  onGenerateSyncScript,
  onApplySync,
  onOpenSqlScript,
  onTrustWorkspace,
  onPinEnvPreview,
  onBeginLongRun,
  sessionStore
}: EnvMatrixTabProps) {
  const workbench = useOptionalWorkbench()
  const applyBlockedId = useId()
  const sqlConnections = useMemo(
    () => connections.filter(c => isLiveConnection(c) && c.options.provider !== 'bigquery'),
    [connections]
  )
  const sqlConnectionsRef = useRef(sqlConnections)
  sqlConnectionsRef.current = sqlConnections
  // Apply and its follow-up reads may outlive this panel.
  const isConnected = useCallback((id: string) =>
    (workbench?.connections?.getSnapshot() ?? sqlConnectionsRef.current)
      .some(c => c.id === id && isLiveConnection(c) && c.options.provider !== 'bigquery'), [workbench])

  const durableStore = sessionStore ?? workbench?.ssisDocuments?.envMatrix
  const localStoreRef = useRef<EnvMatrixSessionStore | null>(null)
  if (!durableStore && !localStoreRef.current) {
    localStoreRef.current = new EnvMatrixSessionStore()
  }
  const activeStore = durableStore ?? localStoreRef.current!
  const isDurable = Boolean(durableStore)

  const [, setStoreTick] = useState(0)

  const computeSeed = () => {
    const conn = sqlConnections.find(c => c.id === cachedMatrix?.connectionId)
    let seedCols: readonly SsisEnvServerColumnSpec[] = []
    if (initialColumns && initialColumns.length > 0) {
      seedCols = initialColumns
    } else if (cachedMatrix?.catalogAvailable && cachedMatrix.columns.length > 0 && conn) {
      seedCols = cachedMatrix.columns.map(col => {
        const projFolder = cachedMatrix.folderName || col.folderName
        const projName = cachedMatrix.projectName || projectName
        return {
          key: makeServerColumnKey(conn.id, col.folderName, col.environmentName, projFolder, projName),
          connectionId: conn.id,
          serverLabel: serverLabelOf(conn),
          serverEnvironment: serverEnvOf(conn),
          serverColor: conn.color,
          folderName: col.folderName,
          projectFolderName: projFolder,
          projectName: projName,
          environmentName: col.environmentName
        }
      })
    }
    let seedResults: Readonly<Record<string, SsisEnvMatrixLoadView>> = {}
    if (initialResultsByGroup) {
      seedResults = initialResultsByGroup
    } else if (cachedMatrix?.catalogAvailable && conn) {
      const groupKey = makeLoadGroupKey(conn.id, cachedMatrix.folderName, cachedMatrix.projectName || projectName)
      seedResults = { [groupKey]: cachedMatrix }
    }
    const seedCatalog: Readonly<Record<string, SsisEnvMatrixLoadView>> = cachedMatrix && conn
      ? { [conn.id]: cachedMatrix }
      : {}
    return { initialColumns: seedCols, initialResultsByGroup: seedResults, initialCatalogByConn: seedCatalog }
  }

  const session = activeStore.has(projectId)
    ? activeStore.ensure(projectId, projectName)
    : activeStore.ensure(projectId, projectName, computeSeed())

  useEffect(() => {
    const unsub = activeStore.subscribe(projectId, () => setStoreTick(t => t + 1))
    return unsub
  }, [activeStore, projectId])

  const {
    columnSpecs,
    resultsByGroup,
    catalogByConn,
    includePackageParams,
    loading,
    error,
    notice,
    statusFilter,
    searchFilter,
    queuedMap,
    scripting,
    applying,
    applyModalError,
    applyResultsByConn
  } = session

  type Updater<T> = T | ((prev: T) => T)
  const applyUpdater = <T,>(next: Updater<T>, prev: T): T =>
    typeof next === 'function' ? (next as (p: T) => T)(prev) : next

  const setColumnSpecs = useCallback((next: Updater<readonly SsisEnvServerColumnSpec[]>) => {
    activeStore.update(projectId, s => { s.columnSpecs = applyUpdater(next, s.columnSpecs) })
  }, [activeStore, projectId])
  const setResultsByGroup = useCallback((next: Updater<Readonly<Record<string, SsisEnvMatrixLoadView>>>) => {
    activeStore.update(projectId, s => { s.resultsByGroup = applyUpdater(next, s.resultsByGroup) })
  }, [activeStore, projectId])
  const setCatalogByConn = useCallback((next: Updater<Readonly<Record<string, SsisEnvMatrixLoadView>>>) => {
    activeStore.update(projectId, s => { s.catalogByConn = applyUpdater(next, s.catalogByConn) })
  }, [activeStore, projectId])
  const setIncludePackageParams = useCallback((next: Updater<boolean>) => {
    activeStore.update(projectId, s => { s.includePackageParams = applyUpdater(next, s.includePackageParams) })
  }, [activeStore, projectId])
  const setLoading = useCallback((next: Updater<boolean>) => {
    activeStore.update(projectId, s => { s.loading = applyUpdater(next, s.loading) })
  }, [activeStore, projectId])
  const setError = useCallback((next: Updater<string>) => {
    activeStore.update(projectId, s => { s.error = applyUpdater(next, s.error) })
  }, [activeStore, projectId])
  const setNotice = useCallback((next: Updater<string>) => {
    activeStore.update(projectId, s => { s.notice = applyUpdater(next, s.notice) })
  }, [activeStore, projectId])
  const setStatusFilter = useCallback((next: Updater<SsisEnvCellStatus | 'all'>) => {
    activeStore.update(projectId, s => { s.statusFilter = applyUpdater(next, s.statusFilter) })
  }, [activeStore, projectId])
  const setSearchFilter = useCallback((next: Updater<string>) => {
    activeStore.update(projectId, s => { s.searchFilter = applyUpdater(next, s.searchFilter) })
  }, [activeStore, projectId])
  const setQueuedMap = useCallback((next: Updater<Readonly<Record<string, QueuedCellSync>>>) => {
    activeStore.update(projectId, s => { s.queuedMap = applyUpdater(next, s.queuedMap) })
  }, [activeStore, projectId])
  /** A change of the queue made by hand; what the last load, script or sync said may no longer hold. */
  const editQueue = useCallback((next: Updater<Readonly<Record<string, QueuedCellSync>>>) => {
    activeStore.update(projectId, s => {
      const queued = applyUpdater(next, s.queuedMap)
      if (queued === s.queuedMap) return
      s.queuedMap = queued
      s.error = ''
    })
  }, [activeStore, projectId])
  const setScripting = useCallback((next: Updater<boolean>) => {
    activeStore.update(projectId, s => { s.scripting = applyUpdater(next, s.scripting) })
  }, [activeStore, projectId])
  const setApplying = useCallback((next: Updater<boolean>) => {
    activeStore.update(projectId, s => { s.applying = applyUpdater(next, s.applying) })
  }, [activeStore, projectId])
  const setApplyModalError = useCallback((next: Updater<string>) => {
    activeStore.update(projectId, s => { s.applyModalError = applyUpdater(next, s.applyModalError) })
  }, [activeStore, projectId])
  const setApplyResultsByConn = useCallback((next: Updater<Readonly<Record<string, SsisEnvApplySyncView>>>) => {
    activeStore.update(projectId, s => { s.applyResultsByConn = applyUpdater(next, s.applyResultsByConn) })
  }, [activeStore, projectId])

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pickerConnId, setPickerConnId] = useState<string>(() => sqlConnections[0]?.id ?? '')
  const [pickerFolder, setPickerFolder] = useState<string>('')
  const [pickerProject, setPickerProject] = useState<string>(projectName)
  const [pickerEnv, setPickerEnv] = useState<string>('')
  const [pickerLoading, setPickerLoading] = useState(false)
  const [applyModalOpen, setApplyModalOpen] = useState(false)
  // SECURITY: Write-only sensitive drafts stay strictly transient in React local state and never enter EnvMatrixSessionStore.
  const [sensitiveDrafts, setSensitiveDrafts] = useState<Readonly<Record<string, string>>>({})
  const [skipped, setSkipped] = useState<readonly { key: string; reason: string }[]>([])
  const sectionRef = useRef<HTMLElement | null>(null)
  const packageToggleRef = useRef<HTMLInputElement | null>(null)
  const pickerSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const prevProjectIdRef = useRef(projectId)
  const applyModalRef = useRef<HTMLDivElement | null>(null)
  const applyReturnFocusRef = useRef<HTMLElement | null>(null)
  const onLoadMatrixRef = useRef(onLoadMatrix)
  onLoadMatrixRef.current = onLoadMatrix
  const onPinEnvPreviewRef = useRef(onPinEnvPreview)
  onPinEnvPreviewRef.current = onPinEnvPreview
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // Flush any debounced non-sensitive draft input overrides into the durable store before unmount.
      activeStore.flushDraftOverrides(projectIdRef.current)
      setSensitiveDrafts({})
      if (!isDurable && localStoreRef.current) {
        localStoreRef.current.disposeAll()
      }
    }
  }, [activeStore, isDurable])

  useEffect(() => {
    if (applyModalOpen) {
      applyReturnFocusRef.current = focusToReturn()
    } else if (applyReturnFocusRef.current) {
      const target = applyReturnFocusRef.current
      applyReturnFocusRef.current = null
      returnFocusTo(target)
    }
  }, [applyModalOpen])

  // Record live connection identities so reconnected sessions (new connectionId, same targetId/server) can be rebound cleanly.
  useEffect(() => {
    const sess = activeStore.get(projectId)
    if (!sess) return
    for (const conn of sqlConnections) {
      sess.connIdentity.set(conn.id, {
        targetId: conn.targetId,
        server: conn.server.trim().toLowerCase(),
        serverLabel: serverLabelOf(conn).trim().toLowerCase()
      })
    }
  }, [activeStore, projectId, sqlConnections])

  useEffect(() => {
    if (!pickerConnId && sqlConnections.length > 0) {
      setPickerConnId(sqlConnections[0]!.id)
    } else if (pickerConnId && sqlConnections.length > 0 && !sqlConnections.some(c => c.id === pickerConnId)) {
      setPickerConnId(sqlConnections[0]!.id)
    }
  }, [pickerConnId, sqlConnections])

  const loadColumns = useCallback(async (
    specs: readonly SsisEnvServerColumnSpec[],
    includePkg: boolean,
    options?: {
      readonly onlyGroupKeys?: ReadonlySet<string>
      readonly preserveQueued?: boolean
      readonly pendingBinds?: ReadonlyMap<QueuedCellSync, string>
    }
  ) => {
    if (specs.length === 0) return
    const allGroups = groupServerColumnSpecs(specs)
    const groups = options?.onlyGroupKeys
      ? allGroups.filter(g => options.onlyGroupKeys!.has(g.groupKey))
      : allGroups
    if (groups.length === 0) return

    const sess = activeStore.get(projectId)
    if (!sess || sess.disposed) return

    // Full reloads bump the generation so stale partial loads cannot overwrite them;
    // partial group loads (e.g. rapid concurrent column adds) track per-group seqs so they never cancel sibling groups.
    const isPartial = Boolean(options?.onlyGroupKeys)
    const gen = isPartial ? sess.loadGen : ++sess.loadGen
    const perGroupSeq = new Map<string, number>()
    for (const group of groups) {
      const nextSeq = (sess.groupLoadSeq.get(group.groupKey) ?? 0) + 1
      sess.groupLoadSeq.set(group.groupKey, nextSeq)
      perGroupSeq.set(group.groupKey, nextSeq)
    }

    sess.activeLoads += 1
    setLoading(true)
    setError('')
    try {
      const groupErrors: string[] = []
      const entries = await Promise.all(groups.map(async group => {
        try {
          const res = await onLoadMatrixRef.current({
            connectionId: group.connectionId,
            projectId,
            folderName: group.projectFolderName,
            projectName: group.projectName,
            selectedEnvironments: group.selectedEnvironments,
            includePackageParameters: includePkg
          })
          return [group.groupKey, group.connectionId, res] as const
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to load SSISDB Environment Matrix.'
          const label = specs.find(s => s.connectionId === group.connectionId)?.serverLabel || group.connectionId
          groupErrors.push(`${label}: ${msg}`)
          return [group.groupKey, group.connectionId, makeUnavailableEnvMatrixView(group.projectName, group.projectFolderName, msg)] as const
        }
      }))
      if (sess.disposed || sess.loadGen !== gen) return
      // One server can finish its read, then disconnect while the others answer.
      const freshEntries = entries.filter(([groupKey]) => sess.groupLoadSeq.get(groupKey) === perGroupSeq.get(groupKey))
        .map(([key, id, view]) => [key, id, isConnected(id) ? view
          : makeUnavailableEnvMatrixView(view.projectName, view.folderName, 'Disconnected')] as const)
      if (freshEntries.length === 0) return

      const fetchedResults: Record<string, SsisEnvMatrixLoadView> = {}
      for (const [groupKey, , res] of freshEntries) {
        fetchedResults[groupKey] = res
      }
      if (isPartial) {
        setResultsByGroup(prev => ({ ...prev, ...fetchedResults }))
      } else {
        setResultsByGroup(fetchedResults)
      }
      setCatalogByConn(prev => {
        const nextCatalog: Record<string, SsisEnvMatrixLoadView> = { ...prev }
        for (const [, connId, res] of freshEntries) {
          if (res.catalogAvailable || !nextCatalog[connId]) {
            nextCatalog[connId] = res
          }
        }
        return nextCatalog
      })
      if (groupErrors.length > 0) setError(groupErrors.join(' · '))
      if (!options?.preserveQueued) {
        sess.draftOverrides.clear()
        setSensitiveDrafts({})
        setQueuedMap({})
        setApplyResultsByConn({})
      } else {
        const queued = sess.queuedMap
        const pending = new Map(options.pendingBinds)
        for (const [item, value] of pending) {
          if ((sess.draftOverrides.get(item.key) ?? item.draftValue) !== value) pending.delete(item)
        }
        const refreshed = refreshQueuedSyncs(queued, mergeMultiServerEnvMatrices(sess.columnSpecs, sess.resultsByGroup), pending)
        for (const key of refreshed.resetKeys) sess.draftOverrides.delete(key)
        if (refreshed.resetKeys.length) setSensitiveDrafts(prev => {
          const next = { ...prev }
          for (const key of refreshed.resetKeys) delete next[key]
          return next
        })
        setQueuedMap(refreshed.queued)
        const recovered = refreshed.resetKeys.filter(key => !refreshed.queued[key] && queued[key]?.cell.unavailableReason)
        if (recovered.length) {
          setNotice('Previously unavailable syncs were cleared. Review the current values and select the cells again to sync.')
        }
        const removed = refreshed.resetKeys.filter(key => !refreshed.queued[key] && !queued[key]?.cell.unavailableReason)
        if (removed.length) {
          const { row, cell } = queued[removed[0]!]!
          const others = removed.length > 1 ? ` and ${removed.length - 1} more` : ''
          const message = `Removed ${row.parameterName} on ${cell.serverLabel} (${cell.folderName}/${cell.environmentName})${others} from the sync queue because the action or target changed. Review the updated cells and select them again to sync.`
          setError([...groupErrors, message].join(' · '))
          if (options.pendingBinds) setApplyModalError(prev => [prev, message].filter(Boolean).join(' '))
        }
        if (!includePkg) setQueuedMap(prev => {
          const next: Record<string, QueuedCellSync> = {}
          let changed = false
          for (const [k, v] of Object.entries(prev)) {
            if (v.row.objectType === 30) {
              sess.draftOverrides.delete(k)
              changed = true
            } else {
              next[k] = v
            }
          }
          return changed ? next : prev
        })
      }
    } catch (err) {
      if (sess.disposed || sess.loadGen !== gen) return
      setError(err instanceof Error ? err.message : 'Failed to load SSISDB Environment Matrix.')
    } finally {
      sess.activeLoads = Math.max(0, sess.activeLoads - 1)
      if (!sess.disposed && sess.activeLoads === 0) setLoading(false)
    }
  }, [activeStore, isConnected, projectId, setApplyModalError, setApplyResultsByConn, setCatalogByConn, setError, setLoading, setNotice, setQueuedMap, setResultsByGroup])

  // Initial discovery across open SQL Server connections when no columns have been configured yet.
  const sqlConnKey = useMemo(() => sqlConnections.map(c => c.id).join(','), [sqlConnections])
  // Rebind stale columnSpecs when a SQL Server connection reconnects with a new connectionId.
  useEffect(() => {
    const sess = activeStore.get(projectId)
    if (!sess || columnSpecs.length === 0) return
    const liveById = new Set(sqlConnections.map(c => c.id))
    const staleSpecs = columnSpecs.filter(s => !liveById.has(s.connectionId))
    if (staleSpecs.length === 0) return

    // A disconnect may never deliver a failed matrix read. Invalidate the cached
    // result before rebinding, including when the last connection goes away.
    const lost = Object.values(sess.queuedMap).filter(item => !liveById.has(item.cell.connectionId) && !item.cell.unavailableReason)
    if (lost.length) {
      const next = { ...sess.queuedMap }
      for (const item of lost) {
        sess.draftOverrides.delete(item.key)
        next[item.key] = { ...item, draftValue: '', cell: { ...item.cell, unavailableReason: 'Disconnected' } }
      }
      setQueuedMap(next)
      setSensitiveDrafts(prev => {
        const remaining = { ...prev }
        for (const item of lost) delete remaining[item.key]
        return remaining
      })
    }
    const disconnected = { ...sess.resultsByGroup }
    let changed = false
    for (const group of groupServerColumnSpecs(staleSpecs)) {
      if (!disconnected[group.groupKey]?.catalogAvailable) continue
      disconnected[group.groupKey] = makeUnavailableEnvMatrixView(group.projectName, group.projectFolderName, 'Disconnected')
      changed = true
    }
    if (changed) setResultsByGroup(disconnected)

    const rebindMap = new Map<string, LiveConnection>()
    // A second profile on the same server can own an independent queue.
    const claimed = new Set(columnSpecs.map(c => c.connectionId))
    for (const spec of staleSpecs) {
      if (rebindMap.has(spec.connectionId)) continue
      const prevIdentity = sess.connIdentity.get(spec.connectionId)
      const matches = sqlConnections.filter(c => !claimed.has(c.id) && (prevIdentity?.targetId
        ? c.targetId === prevIdentity.targetId
        : (!prevIdentity?.server || c.server.trim().toLowerCase() === prevIdentity.server)
          && serverLabelOf(c).trim().toLowerCase() === spec.serverLabel.trim().toLowerCase()))
      if (matches.length === 1) {
        rebindMap.set(spec.connectionId, matches[0]!)
        claimed.add(matches[0]!.id)
      }
    }
    if (rebindMap.size === 0) return

    const colKeyRemap = new Map<string, { readonly nextKey: string; readonly conn: LiveConnection }>()
    const groupKeyRemap = new Map<string, string>()
    const nextSpecs: SsisEnvServerColumnSpec[] = []
    const seenKeys = new Set<string>()
    for (const spec of columnSpecs) {
      const replacement = rebindMap.get(spec.connectionId)
      if (!replacement) {
        if (!seenKeys.has(spec.key)) {
          seenKeys.add(spec.key)
          nextSpecs.push(spec)
        }
        continue
      }
      const projFolder = spec.projectFolderName || spec.folderName
      const nextKey = makeServerColumnKey(replacement.id, spec.folderName, spec.environmentName, projFolder, spec.projectName)
      colKeyRemap.set(spec.key, { nextKey, conn: replacement })
      groupKeyRemap.set(
        makeLoadGroupKey(spec.connectionId, projFolder, spec.projectName),
        makeLoadGroupKey(replacement.id, projFolder, spec.projectName)
      )
      if (!seenKeys.has(nextKey)) {
        seenKeys.add(nextKey)
        nextSpecs.push({
          ...spec,
          key: nextKey,
          connectionId: replacement.id,
          serverLabel: serverLabelOf(replacement),
          serverEnvironment: serverEnvOf(replacement),
          serverColor: replacement.color
        })
      }
    }

    setColumnSpecs(nextSpecs)
    setResultsByGroup(prev => {
      const next: Record<string, SsisEnvMatrixLoadView> = {}
      for (const [gk, val] of Object.entries(prev)) {
        const mappedGk = groupKeyRemap.get(gk) ?? gk
        next[mappedGk] = val
      }
      return next
    })
    setCatalogByConn(prev => {
      const next: Record<string, SsisEnvMatrixLoadView> = { ...prev }
      for (const [oldId, conn] of rebindMap.entries()) {
        if (prev[oldId] && !next[conn.id]) next[conn.id] = prev[oldId]!
      }
      return next
    })
    setQueuedMap(prev => {
      const next: Record<string, QueuedCellSync> = {}
      for (const [k, item] of Object.entries(prev)) {
        const remapped = colKeyRemap.get(item.cell.columnKey)
        if (!remapped) {
          next[k] = item
          continue
        }
        const nextCellKey = cellSyncKey(item.row.rowId, remapped.nextKey)
        sess.draftOverrides.delete(k)
        next[nextCellKey] = {
          ...item,
          key: nextCellKey,
          cell: {
            ...item.cell,
            columnKey: remapped.nextKey,
            connectionId: remapped.conn.id,
            serverLabel: serverLabelOf(remapped.conn)
          }
        }
      }
      return next
    })
    const reboundGroupKeys = new Set(groupKeyRemap.values())
    if (reboundGroupKeys.size > 0) {
      void loadColumns(nextSpecs, includePackageParams, {
        onlyGroupKeys: reboundGroupKeys,
        preserveQueued: true
      })
    }
  }, [activeStore, columnSpecs, includePackageParams, loadColumns, projectId, setCatalogByConn, setColumnSpecs, setQueuedMap, setResultsByGroup, sqlConnections])

  // Reset transient modal/picker state when switching to a different projectId.
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) return
    prevProjectIdRef.current = projectId
    pickerSeqRef.current++
    setSensitiveDrafts({})
    setApplyModalOpen(false)
    setPickerOpen(false)
    setPickerLoading(false)
    setPickerFolder('')
    setPickerProject(projectName)
    setPickerEnv('')
  }, [projectId, projectName])

  useEffect(() => {
    const sess = activeStore.get(projectId)
    if (!sess || sess.disposed) return
    if (initialColumns && initialColumns.length > 0) return
    if (columnSpecs.length > 0 || !sqlConnKey) return
    if (sess.autoDiscoveredKey === sqlConnKey) return
    sess.autoDiscoveredKey = sqlConnKey

    const discover = async () => {
      const gen = ++sess.loadGen
      sess.activeLoads += 1
      setLoading(true)
      setError('')
      try {
        // Probe up to 8 open SQL Server connections in parallel to seed multi-server columns automatically.
        // Catch per-connection failures so one unreachable server never blanks out healthy servers.
        const probeConns = sqlConnectionsRef.current.slice(0, ssisEnvMatrixLimits.maxSelectedEnvironments)
        const probeErrors: string[] = []
        const probed = await Promise.all(probeConns.map(async conn => {
          try {
            const res = await onLoadMatrixRef.current({
              connectionId: conn.id,
              projectId,
              projectName,
              includePackageParameters: includePackageParams
            })
            return { conn, res }
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Failed to inspect SSISDB catalog.'
            probeErrors.push(`${serverLabelOf(conn)}: ${msg}`)
            return { conn, res: makeUnavailableEnvMatrixView(projectName, '', msg) }
          }
        }))
        if (sess.disposed || sess.loadGen !== gen) return

        const nextSpecs: SsisEnvServerColumnSpec[] = []
        const nextResults: Record<string, SsisEnvMatrixLoadView> = {}
        const nextCatalog: Record<string, SsisEnvMatrixLoadView> = {}
        const seenKeys = new Set<string>()
        const multiServer = probed.length > 1

        for (const { conn, res } of probed) {
          nextCatalog[conn.id] = res
          const resolvedProjectFolder = res.folderName || ''
          const groupKey = makeLoadGroupKey(conn.id, resolvedProjectFolder, res.projectName || projectName)
          nextResults[groupKey] = res
          if (!res.catalogAvailable) continue
          // When multiple servers are open, take up to 2 primary environments per server (first referenced) so all servers fit within 8 columns;
          // when a single server is open, show all returned columns (up to 8).
          const colsToTake = multiServer
            ? res.columns.slice(0, Math.max(1, Math.floor(ssisEnvMatrixLimits.maxSelectedEnvironments / probed.length)))
            : res.columns
          for (const col of colsToTake) {
            if (nextSpecs.length >= ssisEnvMatrixLimits.maxSelectedEnvironments) break
            const projFolder = res.folderName || col.folderName
            const projName = res.projectName || projectName
            const key = makeServerColumnKey(conn.id, col.folderName, col.environmentName, projFolder, projName)
            if (seenKeys.has(key)) continue
            seenKeys.add(key)
            nextSpecs.push({
              key,
              connectionId: conn.id,
              serverLabel: serverLabelOf(conn),
              serverEnvironment: serverEnvOf(conn),
              serverColor: conn.color,
              folderName: col.folderName,
              projectFolderName: projFolder,
              projectName: projName,
              environmentName: col.environmentName
            })
          }
        }

        setCatalogByConn(nextCatalog)
        setResultsByGroup(nextResults)
        setColumnSpecs(nextSpecs)
        if (probeErrors.length > 0) setError(probeErrors.join(' · '))
      } catch (err) {
        if (!sess.disposed && sess.loadGen === gen) {
          setError(err instanceof Error ? err.message : 'Failed to inspect SSISDB environments.')
        }
      } finally {
        sess.activeLoads = Math.max(0, sess.activeLoads - 1)
        if (!sess.disposed && sess.activeLoads === 0) setLoading(false)
      }
    }
    void discover()
  }, [activeStore, columnSpecs.length, includePackageParams, initialColumns, projectId, projectName, setCatalogByConn, setColumnSpecs, setError, setLoading, setResultsByGroup, sqlConnKey])

  const mergedMatrix: SsisMultiServerMatrixView | null = useMemo(() => {
    if (columnSpecs.length === 0) return null
    return mergeMultiServerEnvMatrices(columnSpecs, resultsByGroup)
  }, [columnSpecs, resultsByGroup])
  useEffect(() => { setSkipped([]) }, [mergedMatrix])

  // Auto-publish the pinned/first valid column preview to Project.params whenever matrix data refreshes.
  useEffect(() => {
    const sess = activeStore.get(projectId)
    if (!sess || !mergedMatrix || mergedMatrix.columns.length === 0) return
    const currentKey = activePreviewColumnKey && mergedMatrix.columns.some(c => c.key === activePreviewColumnKey)
      ? activePreviewColumnKey
      : mergedMatrix.columns[0]!.key
    const preview = buildProjectEnvPreview(mergedMatrix, currentKey)
    if (!preview) return
    const signature = JSON.stringify(preview)
    if (!onPinEnvPreviewRef.current) return
    if (sess.autoPinnedSignature === signature) return
    sess.autoPinnedSignature = signature
    onPinEnvPreviewRef.current(projectId, preview)
  }, [activePreviewColumnKey, activeStore, mergedMatrix, projectId])

  const inspectPickerConnection = useCallback(async (connId: string) => {
    if (!connId) return
    const cached = catalogByConn[connId]
    if (cached?.catalogAvailable) {
      const folder = cached.folderName || cached.folders[0]?.name || ''
      setPickerFolder(folder)
      setPickerProject(cached.projectName || projectName)
      const firstEnv = cached.environments.find(e => e.folderName.toLowerCase() === folder.toLowerCase()) ?? cached.environments[0]
      setPickerEnv(firstEnv ? `${firstEnv.folderName}/${firstEnv.environmentName}` : '')
      return
    }
    const seq = ++pickerSeqRef.current
    setPickerLoading(true)
    try {
      const res = await onLoadMatrixRef.current({
        connectionId: connId,
        projectId,
        projectName,
        includePackageParameters: false
      })
      if (!mountedRef.current || pickerSeqRef.current !== seq) return
      setCatalogByConn(prev => ({ ...prev, [connId]: res }))
      const folder = res.folderName || res.folders[0]?.name || ''
      setPickerFolder(folder)
      setPickerProject(res.projectName || projectName)
      const firstEnv = res.environments.find(e => e.folderName.toLowerCase() === folder.toLowerCase()) ?? res.environments[0]
      setPickerEnv(firstEnv ? `${firstEnv.folderName}/${firstEnv.environmentName}` : '')
    } catch (err) {
      if (mountedRef.current && pickerSeqRef.current === seq) {
        setError(err instanceof Error ? err.message : 'Could not inspect SQL Server SSISDB catalog.')
      }
    } finally {
      if (mountedRef.current && pickerSeqRef.current === seq) setPickerLoading(false)
    }
  }, [catalogByConn, projectId, projectName])

  const openPicker = () => {
    const nextOpen = !pickerOpen
    setPickerOpen(nextOpen)
    if (nextOpen && pickerConnId) {
      void inspectPickerConnection(pickerConnId)
    }
  }

  const handleAddServerColumn = () => {
    if (columnSpecs.length >= ssisEnvMatrixLimits.maxSelectedEnvironments) {
      setNotice(`At most ${ssisEnvMatrixLimits.maxSelectedEnvironments} columns can be compared side by side.`)
      return
    }
    const conn = sqlConnections.find(c => c.id === pickerConnId)
    if (!conn || !pickerFolder.trim() || !pickerEnv.trim()) return
    const selectedCatalogEnv = pickerEnvsForFolder.find(
      e => `${e.folderName}/${e.environmentName}` === pickerEnv
    )
    const envFolderName = (selectedCatalogEnv?.folderName ?? pickerFolder).trim()
    const envName = (selectedCatalogEnv?.environmentName ?? pickerEnv).trim()
    const projFolder = pickerFolder.trim()
    const projName = pickerProject.trim() || projectName
    const key = makeServerColumnKey(conn.id, envFolderName, envName, projFolder, projName)
    if (columnSpecs.some(c => c.key === key)) {
      setNotice(`${serverLabelOf(conn)} · ${envFolderName}/${envName} (${projFolder}/${projName}) is already in the matrix.`)
      return
    }
    const nextSpec: SsisEnvServerColumnSpec = {
      key,
      connectionId: conn.id,
      serverLabel: serverLabelOf(conn),
      serverEnvironment: serverEnvOf(conn),
      serverColor: conn.color,
      folderName: envFolderName,
      projectFolderName: projFolder,
      projectName: projName,
      environmentName: envName
    }
    const nextSpecs = [...columnSpecs, nextSpec]
    setColumnSpecs(nextSpecs)
    setPickerOpen(false)
    const addedGroupKey = makeLoadGroupKey(conn.id, projFolder, projName)
    void loadColumns(nextSpecs, includePackageParams, {
      onlyGroupKeys: new Set([addedGroupKey]),
      preserveQueued: true
    })
  }

  const removeColumn = (columnKey: string) => {
    const sess = activeStore.get(projectId)
    const nextSpecs = columnSpecs.filter(c => c.key !== columnKey)
    setColumnSpecs(nextSpecs)
    editQueue(prev => {
      const next: Record<string, QueuedCellSync> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (v.cell.columnKey !== columnKey) next[k] = v
        else sess?.draftOverrides.delete(k)
      }
      return next
    })
  }

  const toggleCellQueue = (row: SsisMultiServerRowView, cell: SsisMultiServerCellView) => {
    const actionKind = defaultActionForCell(row, cell)
    if (!actionKind) return
    const sess = activeStore.get(projectId)
    const key = cellSyncKey(row.rowId, cell.columnKey)
    editQueue(prev => {
      if (prev[key]) {
        sess?.draftOverrides.delete(key)
        const next = { ...prev }
        delete next[key]
        return next
      }
      return {
        ...prev,
        [key]: { key, row, cell, actionKind, draftValue: initialSyncDraft(cell) }
      }
    })
  }

  const handleLiveDraftChange = useCallback((key: string, value: string) => {
    activeStore.get(projectId)?.draftOverrides.set(key, value)
  }, [activeStore, projectId])

  const updateDraftValue = useCallback((key: string, value: string) => {
    // Apply or a reload may have consumed this edit before the timer or blur fires.
    const overrides = activeStore.get(projectId)?.draftOverrides
    if (overrides?.get(key) !== value) return
    overrides.delete(key)
    editQueue(prev => {
      const existing = prev[key]
      if (!existing || existing.cell.unavailableReason || (existing.draftValue === value && existing.draftEdited)) return prev
      return { ...prev, [key]: { ...existing, draftValue: value, draftEdited: true } }
    })
  }, [activeStore, projectId, editQueue])

  const resolveQueuedWithLiveDrafts = (items: readonly QueuedCellSync[]): readonly QueuedCellSync[] => {
    const overrides = activeStore.get(projectId)?.draftOverrides
    if (!overrides || overrides.size === 0) return items
    return items.map(item => {
      const live = overrides.get(item.key)
      return live !== undefined
        ? { ...item, draftValue: live, draftEdited: true }
        : item
    })
  }

  const selectAllSyncableIssues = () => {
    if (!mergedMatrix) return
    const omissions: { key: string; reason: string }[] = []
    editQueue(prev => {
      const next: Record<string, QueuedCellSync> = { ...prev }
      for (const row of filteredRows) {
        if (row.rowKind !== 'parameter' || !row.isSupportedType) continue
        for (const cell of row.cells) {
          if (!bulkCandidate(cell)) continue
          const actionKind = defaultActionForCell(row, cell)
          if (!actionKind) continue
          const key = cellSyncKey(row.rowId, cell.columnKey)
          // Preserve existing queued entries & custom draft overrides instead of wiping them.
          if (next[key]) continue
          const draftValue = initialSyncDraft(cell)
          if (actionKind !== 'bindParameterToEnvVar' && !draftValue) {
            omissions.push({ key, reason: `Skipped ${syncTarget({ row, cell })}. Select the cell and enter a value.` })
            continue
          }
          if (actionKind === 'bindParameterToEnvVar' || createIncludesBind(cell)) {
            const missing = missingSiblingVariable(row, cell, other =>
              !!prev[cellSyncKey(row.rowId, other.columnKey)]
              || (bulkCandidate(other) && defaultActionForCell(row, other) === 'createVariable' && !!initialSyncDraft(other)))
            if (missing) {
              omissions.push({ key, reason: `Skipped ${syncTarget({ row, cell })}. The binding also needs a variable in ${missing.folderName}/${missing.environmentName}.` })
              continue
            }
          }
          next[key] = { key, row, cell, actionKind, draftValue, selectedAutomatically: true }
        }
      }
      return next
    })
    setSkipped(omissions)
    if (omissions.length) setNotice(`Skipped ${omissions.length} cells. Open Matrix notices for details.`)
  }

  const { queuedList, unavailable } = useMemo(() => {
    const live = new Set(sqlConnections.map(conn => conn.id))
    const queuedList: QueuedCellSync[] = [], unavailable: QueuedCellSync[] = []
    for (const item of Object.values(queuedMap)) {
      if (item.cell.unavailableReason || !live.has(item.cell.connectionId)) unavailable.push(item)
      else queuedList.push(item)
    }
    return { queuedList, unavailable }
  }, [queuedMap, sqlConnections])
  const removeUnavailable = (key: string) => {
    session.draftOverrides.delete(key)
    setQueuedMap(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }
  const targetSyncPlans = useMemo(
    () => buildTargetSyncPlans(queuedList, projectName),
    [projectName, queuedList]
  )
  const totalQueuedOperations = useMemo(
    () => targetSyncPlans.reduce((sum, plan) => sum + plan.operations.length, 0),
    [targetSyncPlans]
  )
  const sensitiveQueuedItems = useMemo(
    () => targetSyncPlans
      .filter(p => !p.windowsAuthBlocked)
      .flatMap(p => p.writeOnlyItems),
    [targetSyncPlans]
  )

  // While an earlier server answers, a later server can disconnect or reload.
  // The cell object identifies the exact matrix reading the user reviewed.
  const scriptStillQueued = (plan: TargetSyncPlan) => !session.disposed
    && isConnected(plan.connectionId)
    && plan.queuedItems.every(item => session.queuedMap[item.key]?.cell === item.cell)

  const handleGenerateScripts = async (onlyConnectionId?: string) => {
    if (session.loading || session.applying) return
    const resolvedPlans = buildTargetSyncPlans(resolveQueuedWithLiveDrafts(queuedList), projectName)
    const plans = onlyConnectionId
      ? resolvedPlans.filter(p => p.connectionId === onlyConnectionId)
      : resolvedPlans
    if (plans.length === 0) return
    const problems = plans.flatMap(p => p.problems)
    if (problems.length) {
      setError(problems.join(' '))
      return
    }
    setScripting(true)
    setError('')
    setNotice('')
    try {
      // Generate all scripts before invoking onOpenSqlScript (which switches workspace to 'sql'),
      // so refusals or errors on server 2..N remain visible in SSIS Studio instead of rendering behind a hidden layer.
      const generated: {
        readonly script: string
        readonly title: string
        readonly connectionId: string
        readonly catalogDatabase: string
        readonly operationCount: number
        readonly sensitivePlaceholderCount: number
      }[] = []
      const scriptErrors: string[] = []
      const omissions: string[] = []
      for (const plan of plans) {
        if (!mountedRef.current) return
        if (!scriptStillQueued(plan)) continue
        try {
          const result = await onGenerateSyncScript({
            operations: plan.operations,
            catalogDatabase: plan.catalogDatabase
          })
          if (!mountedRef.current) return
          const refused = result.refusals.map(r => `${plan.serverLabel}: ${r.message}`)
          if (refused.length && result.operationCount === 0) {
            scriptErrors.push(...refused)
            continue
          }
          omissions.push(...refused)
          const safeServer = plan.serverLabel.replace(/[^A-Za-z0-9._-]+/g, '_')
          const title = `Sync_${projectName}_${safeServer}.sql`
          generated.push({
            script: result.script,
            title,
            connectionId: plan.connectionId,
            catalogDatabase: result.catalogDatabase,
            operationCount: result.operationCount,
            sensitivePlaceholderCount: result.sensitivePlaceholderCount
          })
        } catch (err) {
          scriptErrors.push(`${plan.serverLabel}: ${err instanceof Error ? err.message : 'Failed to generate sync T-SQL script.'}`)
        }
      }
      if (!mountedRef.current) return
      if (plans.some(plan => !scriptStillQueued(plan))) scriptErrors.push('The sync queue changed. Review the available targets and generate the scripts again.')
      if (scriptErrors.length > 0) {
        setError(scriptErrors.join(' · '))
        return
      }
      const openedTitles: string[] = []
      let totalOps = 0
      let totalPlaceholders = 0
      for (const item of generated) {
        onOpenSqlScript(item.script, item.title, item.connectionId, item.catalogDatabase)
        openedTitles.push(item.title)
        totalOps += item.operationCount
        totalPlaceholders += item.sensitivePlaceholderCount
      }
      const placeholderNote = totalPlaceholders > 0
        ? ` — ${totalPlaceholders} write-only TODO placeholder(s) included`
        : ''
      const omittedNote = omissions.length ? ` Skipped ${omissions.length} operations. ${omissions.join(' ')}` : ''
      setNotice(`Opened ${openedTitles.join(', ')} in SQL Workbench (${totalOps} operations${placeholderNote}).${omittedNote}`)
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : 'Failed to generate sync T-SQL script.')
      }
    } finally {
      if (!session.disposed) setScripting(false)
    }
  }

  const closeApplyModal = () => {
    setApplyModalOpen(false)
    setApplyModalError('')
    // Clear write-only sensitive drafts immediately so secrets never linger in React state.
    setSensitiveDrafts({})
  }

  const handleApplyModalKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    trapFocus(event)
    if (event.key === 'Escape' && !applying) {
      event.preventDefault()
      event.stopPropagation()
      closeApplyModal()
    }
  }

  const handleApplyPlans = async (onlyConnectionId?: string) => {
    if (!trusted || session.loading || session.applying) return
    const plansToRun = (onlyConnectionId
      ? targetSyncPlans.filter(p => p.connectionId === onlyConnectionId)
      : targetSyncPlans
    ).filter(p => !p.windowsAuthBlocked)
    if (plansToRun.length === 0) return

    const items = plansToRun.flatMap(p => p.queuedItems)
    if (items.some(item => session.queuedMap[item.key] !== item)) {
      setApplyModalError('The sync queue changed. Review the matrix before applying again.')
      return
    }
    const neededSensitive = plansToRun.flatMap(p => p.writeOnlyItems)
    const missingSensitive = neededSensitive.filter(item => !(sensitiveDrafts[item.key]?.length))
    if (missingSensitive.length > 0) {
      setApplyModalError(`Supply replacement values for ${missingSensitive.map(i => `${i.cell.serverLabel}/${i.row.parameterName}`).join(', ')} before applying.`)
      return
    }

    // Commit before dispatch so the submitted Create and its queue entry have
    // the same identity throughout Apply and reload, even when typing just ended.
    activeStore.flushDraftOverrides(projectId)
    const hydratedPlans = buildTargetSyncPlans(
      items.map(item => session.queuedMap[item.key]!),
      projectName,
      sensitiveDrafts
    )
    const problems = hydratedPlans.flatMap(p => p.problems)
    if (problems.length) {
      setApplyModalError(problems.join(' '))
      return
    }
    // Scrub only the dispatched server(s)' write-only drafts immediately before IPC dispatch.
    const dispatchedKeys = new Set(items.map(item => item.key))
    setSensitiveDrafts(prev => {
      const next: Record<string, string> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (!dispatchedKeys.has(k)) next[k] = v
      }
      return next
    })
    setApplying(true)
    setApplyModalError('')
    setError('')

    const sess = activeStore.get(projectId)
    if (!sess || sess.disposed) return

    const nextResults: Record<string, SsisEnvApplySyncView> = { ...applyResultsByConn }
    let appliedTotal = 0
    let allSucceeded = true
    const applyErrors: string[] = []
    const succeeded = new Set<QueuedCellSync>()
    const appliedConnIds = new Set<string>()
    const pendingBinds = new Map<QueuedCellSync, string>()

    // A remounted matrix can edit or reselect a cell while a server answers.
    const stillSubmitted = (item: QueuedCellSync) => sess.queuedMap[item.key] === item
      && (sess.draftOverrides.get(item.key) ?? item.draftValue) === item.draftValue

    try {
      for (const plan of hydratedPlans) {
        if (sess.disposed) return
        if (!isConnected(plan.connectionId) || !plan.queuedItems.every(stillSubmitted)) {
          allSucceeded = false
          const message = `Skipped ${plan.serverLabel} because its connection or queued cells changed. Review the matrix before applying again.`
          applyErrors.push(message)
          if (!mountedRef.current) setNotice(message)
          continue
        }
        const runHandle = onBeginLongRun?.(plan.connectionId, plan.serverLabel, msg => {
          if (!sess.disposed) setNotice(msg)
        })
        try {
          const res = await onApplySync({
            connectionId: plan.connectionId,
            projectId,
            operations: plan.operations
          })
          if (sess.disposed) return
          nextResults[plan.connectionId] = res
          if (res.appliedCount > 0) {
            appliedTotal += res.appliedCount
            appliedConnIds.add(plan.connectionId)
          }
          if (res.ok) {
            for (const item of plan.queuedItems) succeeded.add(item)
          } else {
            allSucceeded = false
            const pending = failedBindAfterCreate(plan, res)
            if (pending) pendingBinds.set(pending, pending.draftValue)
            applyErrors.push(`${plan.serverLabel}: ${res.errorMessage || 'SSISDB environment sync failed.'}`)
          }
        } catch (err) {
          allSucceeded = false
          if (!sess.disposed) {
            applyErrors.push(`${plan.serverLabel}: ${err instanceof Error ? err.message : 'Failed to apply sync.'}`)
          }
        } finally {
          runHandle?.dispose()
        }
      }

      if (sess.disposed) return
      setApplyResultsByConn(nextResults)
      if (applyErrors.length > 0) {
        setApplyModalError(applyErrors.join(' · '))
      }
      if (succeeded.size > 0) {
        const next = { ...sess.queuedMap }
        for (const item of succeeded) {
          if (!stillSubmitted(item)) continue
          sess.draftOverrides.delete(item.key)
          delete next[item.key]
        }
        setQueuedMap(next)
      }

      if (appliedTotal > 0) {
        if (allSucceeded) {
          setNotice(`Applied ${appliedTotal} SSISDB environment sync ${appliedTotal === 1 ? 'operation' : 'operations'} across ${hydratedPlans.length} ${hydratedPlans.length === 1 ? 'server' : 'servers'}.`)
          if (mountedRef.current && (!onlyConnectionId || targetSyncPlans.length === 1)) {
            setApplyModalOpen(false)
            setApplyModalError('')
          }
        }
        const refreshGroupKeys = new Set(
          groupServerColumnSpecs(sess.columnSpecs)
            .filter(g => appliedConnIds.has(g.connectionId))
            .map(g => g.groupKey)
        )
        if (refreshGroupKeys.size > 0 && !sess.disposed) {
          await loadColumns(sess.columnSpecs, sess.includePackageParams, {
            onlyGroupKeys: refreshGroupKeys,
            preserveQueued: true,
            pendingBinds
          })
        }
      }
    } finally {
      if (!sess.disposed) setApplying(false)
    }
  }

  const statusRowCounts = useMemo(() => {
    const counts: Record<SsisEnvCellStatus | 'all', number> = {
      all: 0,
      Matched: 0,
      OverrideActive: 0,
      MissingRequired: 0,
      TypeMismatch: 0,
      SensitivityMismatch: 0,
      UnreferencedLocalParam: 0,
      OrphanEnvVariable: 0
    }
    if (!mergedMatrix) return counts
    counts.all = mergedMatrix.rows.length
    for (const row of mergedMatrix.rows) {
      const seen = new Set<SsisEnvCellStatus>()
      for (const c of row.cells) {
        if (c.unavailableReason) continue
        if (row.rowKind === 'orphanEnvVariable' && !c.hasVariable) continue
        seen.add(c.status)
      }
      for (const st of seen) counts[st]++
    }
    return counts
  }, [mergedMatrix])

  const filteredRows = useMemo(() => {
    if (!mergedMatrix) return []
    return mergedMatrix.rows.filter(row => {
      if (statusFilter !== 'all' && !row.cells.some(c => !c.unavailableReason && c.status === statusFilter && (row.rowKind !== 'orphanEnvVariable' || c.hasVariable))) {
        return false
      }
      return envMatrixRowMatches(row, searchFilter)
    })
  }, [mergedMatrix, searchFilter, statusFilter])

  const pickerCatalog = pickerConnId ? catalogByConn[pickerConnId] : undefined
  const pickerFolderObj = pickerCatalog?.folders.find(f => f.name.toLowerCase() === pickerFolder.toLowerCase())
  const pickerEnvsForFolder = useMemo(() => {
    if (!pickerCatalog) return []
    const inFolder = pickerCatalog.environments.filter(e => e.folderName.toLowerCase() === pickerFolder.toLowerCase())
    const otherFolders = pickerCatalog.environments.filter(e => e.folderName.toLowerCase() !== pickerFolder.toLowerCase())
    return [...inFolder, ...otherFolders]
  }, [pickerCatalog, pickerFolder])

  const pickerConnOptions = sqlConnections.map(conn => {
    const envLabel = serverEnvOf(conn)
    return { value: conn.id, label: `${serverLabelOf(conn)}${envLabel ? ` [${envLabel}]` : ''}` }
  })
  const pickerFolderOptions = pickerCatalog?.folders.length
    ? pickerCatalog.folders.map(f => ({ value: f.name, label: f.name }))
    : [{ value: '', label: pickerLoading ? 'Loading…' : '(No folders)' }]
  const pickerEnvOptions = pickerEnvsForFolder.length === 0
    ? [{ value: '', label: '(No environments)' }]
    : pickerEnvsForFolder.map(e => {
      const crossFolder = e.folderName.toLowerCase() !== pickerFolder.toLowerCase()
      return { value: `${e.folderName}/${e.environmentName}`, label: `${crossFolder ? `${e.folderName} / ` : ''}${e.environmentName} (${e.variableCount})` }
    })
  const pickerProjectOptions = [projectName, ...(pickerFolderObj?.projects ?? []).map(p => p.name).filter(name => name.toLowerCase() !== projectName.toLowerCase())]
    .map(name => ({ value: name, label: name }))

  const distinctServerCount = useMemo(
    () => new Set(columnSpecs.map(c => c.connectionId)).size,
    [columnSpecs]
  )
  const blockedServerColumns = useMemo(
    () => (mergedMatrix?.columns ?? []).filter(c => c.windowsAuthBlocked),
    [mergedMatrix]
  )
  const readyPlansCount = useMemo(
    () => targetSyncPlans.filter(p => !p.windowsAuthBlocked && !p.problems.length).length,
    [targetSyncPlans]
  )
  const planProblems = targetSyncPlans.flatMap(plan => plan.problems)
  const omittedCells = skipped.filter(item => !queuedMap[item.key])
  const applyBlocked = applying ? undefined
    : planProblems.length ? 'Correct the queued values before applying.'
    : totalQueuedOperations === 0 ? 'No operations remain. Close this dialog and review the matrix.'
    : !trusted ? 'Trust this folder to apply SSISDB environment changes.'
    : readyPlansCount === 0 ? 'Direct sync requires Windows Authentication.' : undefined
  const summary = mergedMatrix?.summary
  const matrixNotices = [
    ...omittedCells.map(item => item.reason),
    ...planProblems,
    ...(blockedServerColumns.length > 0 ? [`Direct Apply Sync requires Windows Authentication (Error 27123) on ${[...new Set(blockedServerColumns.map(c => c.serverLabel))].join(', ')}. Generate Sync T-SQL remains available for SQL Workbench.`] : []),
    ...(mergedMatrix?.warnings ?? [])
  ]
  // With no rows to keep in place, the grid itself says what went wrong.
  const noRows = !mergedMatrix || mergedMatrix.rows.length === 0
  const failedInGrid = error !== '' && noRows && sqlConnections.length > 0
  const readFailure = useGridReadFailure(sectionRef, {
    id: projectId, failure: failedInGrid ? error : '', reading: loading && noRows,
    ...(columnSpecs.length > 0 ? { retry: () => { void loadColumns(columnSpecs, includePackageParams, { preserveQueued: true }) } } : {})
  })
  useSsisDocumentToasts({ id: `env-matrix:${projectId}`, error: failedInGrid ? '' : error, clearError: () => setError(''), notice, clearNotice: () => setNotice('') })

  return <section ref={sectionRef} className="ssis-env-matrix-tab" aria-label={`Environment Matrix — ${projectName}`}>
    <div className="ssis-studio-toolbar" role="toolbar" aria-label="Environment Matrix toolbar">
      <button
        type="button"
        className="ui-button primary"
        title="Add Server / Environment"
        disabled={loading || sqlConnections.length === 0 || columnSpecs.length >= ssisEnvMatrixLimits.maxSelectedEnvironments}
        onClick={openPicker}
      >
        <Icon name="add" />
        <span className="ssis-env-add-label">Add Server / Environment</span>
      </button>

      <span className="ssis-pill neutral ssis-env-count-pill" title="Active comparison columns (max 8 across any open SQL Server connections)">
        {columnSpecs.length}/{ssisEnvMatrixLimits.maxSelectedEnvironments} cols · {distinctServerCount} {distinctServerCount === 1 ? 'server' : 'servers'}
      </span>

      <span className="ssis-toolbar-sep" aria-hidden="true" />

      <label {...overflowItem} className="ssis-sys-toggle">
        <input
          type="checkbox"
          ref={packageToggleRef}
          checked={includePackageParams}
          disabled={loading}
          onChange={event => {
            const next = event.target.checked
            setIncludePackageParams(next)
            void loadColumns(columnSpecs, next, { preserveQueued: true })
          }}
        />
        <span>Package params</span>
      </label>

      <button
        type="button"
        {...overflowItem}
        className="ui-button icon-button"
        title="Refresh all server columns"
        aria-label="Refresh SSISDB Environment Matrix"
        disabled={loading || columnSpecs.length === 0}
        onClick={() => { void loadColumns(columnSpecs, includePackageParams) }}
      >
        <Icon name={loading ? 'loading' : 'refresh'} spin={loading} />
      </button>

      {mergedMatrix && <button type="button" {...overflowItem} className="ui-button ssis-mini-btn" data-control-variant="secondary" onClick={selectAllSyncableIssues}>
        Select Syncable
      </button>}
      {queuedList.length + unavailable.length > 0 && <button type="button" {...overflowItem} className="ui-button ssis-mini-btn" data-control-variant="secondary" onClick={() => { activeStore.get(projectId)?.draftOverrides.clear(); editQueue({}) }}>
        Clear ({queuedList.length + unavailable.length})
      </button>}

      {unavailable.length > 0 && <UnavailableSyncs items={unavailable} onRemove={removeUnavailable} onFocusLost={() => {
        const toggle = packageToggleRef.current
        const more = toggle?.closest('[role="toolbar"]')?.querySelector<HTMLButtonElement>('[data-overflow-trigger] > button')
        if (toggle?.closest('[data-overflowed]') && more) more.focus()
        else toggle?.focus()
      }} />}
      {/* Before the spacer, which gives it room: the buttons after it stay where they are when notices come. */}
      {matrixNotices.length > 0 && <NoticesChip notices={matrixNotices} about="Matrix" warning={!!(blockedServerColumns.length || omittedCells.length || planProblems.length)} foldWord={1} />}

      <div className="ssis-toolbar-grow" />

      <button
        type="button"
        {...overflowItem}
        className="ui-button"
        data-control-variant="secondary"
        disabled={loading || applying || scripting || queuedList.length === 0}
        onClick={() => { void handleGenerateScripts() }}
      >
        <Icon name="code" />
        <span>{scripting ? 'Generating…' : `Generate Sync T-SQL${queuedList.length > 0 ? ` (${queuedList.length})` : ''}`}</span>
      </button>

      <button
        type="button"
        className="ui-button primary"
        disabled={loading || applying || queuedList.length === 0 || !mergedMatrix}
        onClick={() => { activeStore.flushDraftOverrides(projectId); setApplyResultsByConn({}); setApplyModalError(''); setApplyModalOpen(true) }}
      >
        <Icon name={applying ? 'loading' : 'sync'} spin={applying} />
        <span>Apply Sync{queuedList.length > 0 ? ` (${queuedList.length})` : ''}…</span>
      </button>
      <ToolbarOverflow />
    </div>

    {pickerOpen && sqlConnections.length > 0 && <div className="ssis-env-picker-bar" role="region" aria-label="Add Server and Environment column">
      <label className="ssis-toolbar-field">
        <Icon name="server" />
        <span>Connection</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Target SQL Server Connection"
          title={shownLabel(pickerConnOptions, pickerConnId)}
          value={pickerConnId}
          disabled={pickerLoading}
          onChange={event => {
            const nextId = event.target.value
            setPickerConnId(nextId)
            void inspectPickerConnection(nextId)
          }}
        >
          {pickerConnOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>

      <label className="ssis-toolbar-field">
        <Icon name="folder" />
        <span>Folder</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Target SSISDB Folder"
          title={shownLabel(pickerFolderOptions, pickerFolder)}
          value={pickerFolder}
          disabled={pickerLoading || !pickerCatalog?.catalogAvailable}
          onChange={event => {
            const nextFolder = event.target.value
            setPickerFolder(nextFolder)
            const firstEnv = pickerCatalog?.environments.find(e => e.folderName.toLowerCase() === nextFolder.toLowerCase())
              ?? pickerCatalog?.environments[0]
            setPickerEnv(firstEnv ? `${firstEnv.folderName}/${firstEnv.environmentName}` : '')
            const nextFolderObj = pickerCatalog?.folders.find(f => f.name.toLowerCase() === nextFolder.toLowerCase())
            const nextProjects = nextFolderObj?.projects ?? []
            const projectStillValid = pickerProject.toLowerCase() === projectName.toLowerCase()
              || nextProjects.some(p => p.name.toLowerCase() === pickerProject.toLowerCase())
            if (!projectStillValid) {
              const matchedLocal = nextProjects.find(p => p.name.toLowerCase() === projectName.toLowerCase())
              setPickerProject(matchedLocal?.name ?? projectName)
            }
          }}
        >
          {pickerFolderOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>

      <label className="ssis-toolbar-field">
        <Icon name="ssis-environment" />
        <span>Environment</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Target SSISDB Environment"
          title={shownLabel(pickerEnvOptions, pickerEnv)}
          value={pickerEnv}
          disabled={pickerLoading || pickerEnvsForFolder.length === 0}
          onChange={event => setPickerEnv(event.target.value)}
        >
          {pickerEnvOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>

      <label className="ssis-toolbar-field">
        <Icon name="ssis-project" />
        <span>Project</span>
        <select
          className="ui-field ssis-compact-select"
          aria-label="Target SSISDB Project"
          title={shownLabel(pickerProjectOptions, pickerProject)}
          value={pickerProject}
          disabled={pickerLoading || !pickerCatalog?.catalogAvailable}
          onChange={event => setPickerProject(event.target.value)}
        >
          {pickerProjectOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>

      <button
        type="button"
        className="ui-button primary ssis-mini-btn"
        disabled={pickerLoading || !pickerFolder || !pickerEnv}
        onClick={handleAddServerColumn}
      >
        <Icon name="add" />
        <span>Add Column</span>
      </button>
      <button type="button" className="ui-button icon-button" aria-label="Close Add Column Picker" onClick={() => setPickerOpen(false)}>
        <Icon name="close" />
      </button>
    </div>}

    {mergedMatrix && summary && <div className="ssis-env-filter-bar" role="region" aria-label="Matrix status filters">
      <button type="button" className={`ssis-filter-pill${statusFilter === 'all' ? ' is-active' : ''}`} onClick={() => setStatusFilter('all')}>
        All {statusRowCounts.all}
      </button>
      <button type="button" className={`ssis-filter-pill tone-ok${statusFilter === 'Matched' ? ' is-active' : ''}`} onClick={() => setStatusFilter('Matched')}>
        Matched {statusRowCounts.Matched}
      </button>
      <button type="button" className={`ssis-filter-pill tone-accent${statusFilter === 'OverrideActive' ? ' is-active' : ''}`} onClick={() => setStatusFilter('OverrideActive')}>
        Override {statusRowCounts.OverrideActive}
      </button>
      <button type="button" className={`ssis-filter-pill tone-error${statusFilter === 'MissingRequired' ? ' is-active' : ''}`} onClick={() => setStatusFilter('MissingRequired')}>
        Missing Req {statusRowCounts.MissingRequired}
      </button>
      <button type="button" className={`ssis-filter-pill tone-error${statusFilter === 'TypeMismatch' ? ' is-active' : ''}`} onClick={() => setStatusFilter('TypeMismatch')}>
        Type Mismatch {statusRowCounts.TypeMismatch}
      </button>
      <button type="button" className={`ssis-filter-pill tone-warn${statusFilter === 'SensitivityMismatch' ? ' is-active' : ''}`} onClick={() => setStatusFilter('SensitivityMismatch')}>
        Sens. Mismatch {statusRowCounts.SensitivityMismatch}
      </button>
      <button type="button" className={`ssis-filter-pill tone-neutral${statusFilter === 'UnreferencedLocalParam' ? ' is-active' : ''}`} onClick={() => setStatusFilter('UnreferencedLocalParam')}>
        Unreferenced {statusRowCounts.UnreferencedLocalParam}
      </button>
      <button type="button" className={`ssis-filter-pill tone-info${statusFilter === 'OrphanEnvVariable' ? ' is-active' : ''}`} onClick={() => setStatusFilter('OrphanEnvVariable')}>
        Orphan Vars {statusRowCounts.OrphanEnvVariable}
      </button>
      <div className="ssis-toolbar-grow" />
      <SearchField className="ssis-toolbar-search" label="Filter Environment Matrix Rows" placeholder="Filter parameters" value={searchFilter} onChange={setSearchFilter} />
    </div>}

    {sqlConnections.length === 0 ? <EmptyState
      className="ssis-env-empty"
      icon="server"
      title="Connect to one or more SQL Servers with SSISDB"
      detail={`Open live SQL Server connections in SQL Workbench (e.g., SQL-DEV, SQL-QA, SQL-PROD) to compare ${projectName} across servers and environments side by side.`}
      actions={[{
        label: 'Connect to server…',
        primary: true,
        run: () => { void workbench?.commands?.execute('connection.connect', undefined, 'toolbar') }
      }]}
    /> : <div className="ssis-grid-scroll">
      <table className="ssis-studio-grid ssis-env-matrix-grid" aria-label="SSISDB Environment Matrix grid">
        <thead>
          <tr>
            <th className="ssis-env-sticky-param">Parameter</th>
            <th>Scope</th>
            <th>Type</th>
            <th>Local Design Default</th>
            {(mergedMatrix?.columns ?? []).map(col => {
              const isPinned = activePreviewColumnKey === col.key
              const tag = environmentTag(col.serverEnvironment)
              return <th key={col.key} className="ssis-env-col-header">
                <div className="ssis-env-col-header-stack">
                  <div className="ssis-env-col-header-inner">
                    <div className="ssis-env-col-title-row">
                      <Icon name="server" />
                      <span className="ssis-env-col-server" title={col.serverLabel}>{col.serverLabel}</span>
                      {tag && <span className={`ssis-pill ${envTagTone(tag.tone)}`} title={tag.description}>{tag.text}</span>}
                    </div>
                    <div className="ssis-env-col-actions">
                      <button
                        type="button"
                        className={`ui-button icon-button ssis-env-pin-btn${isPinned ? ' is-pinned' : ''}`}
                        title={isPinned ? `Previewing ${col.serverLabel} · ${col.folderName}/${col.environmentName} in Project.params` : `Preview ${col.serverLabel} · ${col.folderName}/${col.environmentName} in Project.params`}
                        aria-label={`Preview ${col.serverLabel} ${col.folderName}/${col.environmentName} in Project.params`}
                        onClick={() => {
                          if (!mergedMatrix) return
                          const preview = buildProjectEnvPreview(mergedMatrix, col.key)
                          if (preview) onPinEnvPreview(projectId, preview)
                        }}
                      >
                        <Icon name={isPinned ? 'pinned' : 'pin'} />
                      </button>
                      <button
                        type="button"
                        className="ui-button icon-button ssis-env-pin-btn"
                        title={`Remove ${col.serverLabel} · ${col.folderName}/${col.environmentName}`}
                        aria-label={`Remove Column ${col.serverLabel} ${col.folderName}/${col.environmentName}`}
                        onClick={() => removeColumn(col.key)}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </div>
                  <div className="ssis-env-col-subtitle">
                    <Icon name="ssis-environment" />
                    <span className="ssis-env-col-env-path" title={`${col.folderName}/${col.environmentName} (${col.projectName})`}>
                      {col.folderName} / {col.environmentName}
                    </span>
                    {col.isReferenced && col.referenceType && <span className="ssis-pill info" title={col.referenceType === 'A' ? `Absolute reference to ${col.folderName}` : 'Relative reference (same folder)'}>
                      {col.referenceType === 'A' ? 'Abs' : 'Rel'}
                    </span>}
                  </div>
                </div>
              </th>
            })}
          </tr>
        </thead>
        <tbody>
          {readFailure ? <GridReadFailureRow failure={readFailure} loadingText="Loading SSISDB Environment Matrix…" colSpan={4 + (mergedMatrix?.columns.length ?? 0)} /> : loading && noRows ? <tr>
            <td colSpan={4 + (mergedMatrix?.columns.length ?? 0)} className="ssis-grid-empty">Loading SSISDB Environment Matrix…</td>
          </tr> : filteredRows.length === 0 ? <tr>
            <td colSpan={4 + (mergedMatrix?.columns.length ?? 0)} className="ssis-grid-empty">
              {columnSpecs.length === 0
                ? 'Click Add Server / Environment to select SSISDB environments to compare.'
                : mergedMatrix?.rows.length === 0
                  ? 'No parameters or environment variables found for this project.'
                  : 'No rows match the current filter.'}
            </td>
          </tr> : filteredRows.map(row => <tr key={row.rowId} className={row.rowKind === 'orphanEnvVariable' ? 'is-orphan-row' : undefined}>
            <td className="ssis-cell-mono ssis-env-sticky-param">
              <div className="ssis-env-param-cell">
                <span className="ssis-env-param-name">{row.parameterName}</span>
                {row.sensitive && <span className="ssis-pill warn" title="Sensitive parameter — plaintext never leaves backend"><Icon name="lock" /><span>Sensitive</span></span>}
                {row.required && <span className="ssis-pill accent">Required</span>}
                {row.referencedVariableName && row.referencedVariableName !== row.parameterName && <span className="ssis-pill neutral" title={`Bound to SSISDB variable ${row.referencedVariableName}`}>
                  <Icon name="link" />
                  <span>{row.referencedVariableName}</span>
                </span>}
              </div>
            </td>
            <td>
              {row.rowKind === 'orphanEnvVariable'
                ? <span className="ssis-pill info">Orphan var</span>
                : row.objectType === 20
                  ? <span className="ssis-pill neutral">$Project</span>
                  : <span className="ssis-pill neutral" title={row.objectName}>{row.objectName}</span>}
            </td>
            <td className="ssis-cell-mono">
              <span className={row.isSupportedType ? undefined : 'ssis-pill error'}>{row.dataType}</span>
            </td>
            <td className="ssis-cell-mono">
              {row.rowKind === 'orphanEnvVariable'
                ? <span className="ssis-muted-cell">(Not in project)</span>
                : row.sensitive
                  ? <span className="ssis-pill warn"><Icon name="lock" /><span>{row.localDisplayValue || '[Sensitive]'}</span></span>
                  : row.hasLocalDefinition
                    ? <span className="ssis-env-value-text" title={row.localDisplayValue ?? ''}>{row.localDisplayValue || '(empty)'}</span>
                    : <span className="ssis-muted-cell">(Remote only)</span>}
            </td>
            {row.cells.map(cell => {
              if (cell.unavailableReason) {
                return <td key={cell.columnKey} className="ssis-env-cell tone-warn" title={cell.unavailableReason}>
                  <span className="ssis-pill warn"><Icon name="warning" /><span>Unavailable</span></span>
                </td>
              }
              const meta = statusMeta(cell.status)
              const key = cellSyncKey(row.rowId, cell.columnKey)
              const queued = queuedMap[key]
              const syncAction = defaultActionForCell(row, cell)
              const isAbsentOrphan = row.rowKind === 'orphanEnvVariable' && !cell.hasVariable

              return <td key={cell.columnKey} className={`ssis-env-cell tone-${isAbsentOrphan ? 'empty' : meta.tone}`} title={cell.detail}>
                {isAbsentOrphan ? <span className="ssis-muted-cell">-</span> : <div className="ssis-env-cell-inner">
                  <div className="ssis-env-cell-top">
                    <span className={`ssis-pill ${meta.tone}`}>
                      <Icon name={meta.icon} />
                      <span>{meta.shortLabel}</span>
                    </span>
                    {syncAction && <label className="ssis-env-sync-check" title={`Queue ${actionLabel(syncAction)} on ${cell.serverLabel}`}>
                      <input
                        type="checkbox"
                        aria-label={`Sync ${row.parameterName} on ${cell.serverLabel} ${cell.environmentName}`}
                        checked={!!queued}
                        onChange={() => toggleCellQueue(row, cell)}
                      />
                    </label>}
                  </div>
                  {cell.displayValue !== null && cell.displayValue !== undefined && <div className="ssis-env-cell-val">
                    {isCellSensitive(cell)
                      ? <span className="ssis-muted-cell"><Icon name="lock" /> Masked</span>
                      : <span className="ssis-env-value-text">{cell.displayValue || '(empty)'}</span>}
                  </div>}
                  {!isCellSensitive(cell) && cell.deployedDesignDefaultValue != null && <div className="ssis-env-cell-val">
                    <span className="ssis-env-value-text" title={cell.deployedDesignDefaultValue}>Deployed default · {cell.deployedDesignDefaultValue || '(empty)'}</span>
                  </div>}
                  {queued && !isCellSensitive(cell) && queued.actionKind !== 'bindParameterToEnvVar' && <EnvDraftInput
                    cellKey={key}
                    committedValue={queued.draftValue}
                    ariaLabel={`Sync Value for ${row.parameterName} on ${cell.serverLabel} ${cell.environmentName}`}
                    onLiveChange={handleLiveDraftChange}
                    onCommit={updateDraftValue}
                  />}
                </div>}
              </td>
            })}
          </tr>)}
        </tbody>
      </table>
    </div>}

    <footer className="ssis-studio-footer">
      <span>{mergedMatrix ? `${mergedMatrix.summary.totalParameterRows} parameters · ${mergedMatrix.columns.length} columns across ${distinctServerCount} ${distinctServerCount === 1 ? 'server' : 'servers'}` : 'Ready'}</span>
      {mergedMatrix && <>
        <span className="ssis-footer-dot" aria-hidden="true">|</span>
        <span>{mergedMatrix.summary.missingRequiredCells} missing required</span>
        <span className="ssis-footer-dot" aria-hidden="true">|</span>
        <span>{mergedMatrix.summary.typeMismatchCells + mergedMatrix.summary.sensitivityMismatchCells} mismatches</span>
        <span className="ssis-footer-dot" aria-hidden="true">|</span>
        <span>{mergedMatrix.summary.totalOrphanRows} orphan variables</span>
      </>}
      <div className="ssis-toolbar-grow" />
      <span>Sensitive values never leave backend in clear</span>
    </footer>

    {applyModalOpen && mergedMatrix && <ModalPortal onOpen={() => applyModalRef.current?.focus()}><div className="modal-backdrop" role="presentation" onClick={event => { if (isBackdropPress(event) && !applying) closeApplyModal() }}>
      <div
        ref={applyModalRef}
        tabIndex={-1}
        className="connection-modal ssis-modal ssis-env-apply-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Apply SSISDB Environment Sync"
        onKeyDown={handleApplyModalKeyDown}
      >
        <div className="connection-heading">
          <div className="ssis-modal-heading-group">
            <span className="ssis-modal-heading-icon" aria-hidden="true"><Icon name="sync" /></span>
            <h2>Apply SSISDB Environment Sync</h2>
          </div>
          <button type="button" className="ui-button icon-button" aria-label="Close Apply Sync Dialog" disabled={applying} onClick={closeApplyModal}>
            <Icon name="close" />
          </button>
        </div>
        <div className="connection-scroll ssis-modal-body">
          {applyModalError && <div className="ssis-inline-banner is-error" role="alert">
            <Icon name="error" />
            <span>{applyModalError}</span>
            <button type="button" className="ui-button icon-button" aria-label="Dismiss apply error" onClick={() => setApplyModalError('')}>
              <Icon name="close" />
            </button>
          </div>}

          <p className="ssis-env-apply-intro">
            Review {totalQueuedOperations} planned catalog {totalQueuedOperations === 1 ? 'operation' : 'operations'} across {targetSyncPlans.length} target {targetSyncPlans.length === 1 ? 'server' : 'servers'}:
          </p>
          {omittedCells.length > 0 && <details>
            <Summary>Skipped {omittedCells.length} {omittedCells.length === 1 ? 'cell' : 'cells'}</Summary>
            <ul>{omittedCells.map(item => <li key={item.key}>{item.reason}</li>)}</ul>
          </details>}

          {targetSyncPlans.map(plan => {
            const connRes = applyResultsByConn[plan.connectionId]
            return <div key={plan.connectionId} className="ssis-env-target-group">
              <div className="ssis-env-target-header">
                <Icon name="server" />
                <strong>{plan.serverLabel}</strong>
                <code>{plan.catalogDatabase}</code>
                <span className="ssis-pill neutral">{plan.operations.length} ops</span>
                <div className="ssis-toolbar-grow" />
                <button
                  type="button"
                  className="ui-button ssis-mini-btn"
                  data-control-variant="secondary"
                  disabled={loading || applying || scripting || plan.problems.length > 0}
                  onClick={() => { closeApplyModal(); void handleGenerateScripts(plan.connectionId) }}
                >
                  <Icon name="code" />
                  <span>Script Target</span>
                </button>
                {targetSyncPlans.length > 1 && <button
                  type="button"
                  className="ui-button primary ssis-mini-btn"
                  disabled={loading || applying || !trusted || plan.windowsAuthBlocked || plan.problems.length > 0}
                  onClick={() => { void handleApplyPlans(plan.connectionId) }}
                >
                  Apply Target
                </button>}
              </div>

              {plan.windowsAuthBlocked && plan.windowsAuthMessage && <div className="ssis-inline-banner is-warn" role="alert">
                <Icon name="warning" />
                <span>{plan.windowsAuthMessage}</span>
              </div>}

              {plan.problems.length > 0 && <div role="alert">{plan.problems.join(' ')}</div>}
              <ul className="ssis-env-op-list" aria-label={`Planned sync operations for ${plan.serverLabel}`}>
                {plan.operations.map((op, idx) => <li key={idx} className="ssis-env-op-item">
                  <span className="ssis-pill info">{actionLabel(op.kind)}</span>
                  <span className="ssis-cell-mono">
                    {op.kind === 'bindParameterToEnvVar'
                      ? `${op.folderName}/${op.projectName}${op.objectName ? '/' + op.objectName : ''} :: ${op.parameterName} = Ref(${op.referencedVariableName})`
                      : `${op.folderName}/${op.environmentName} :: ${op.variableName ?? op.parameterName} (${op.dataType ?? 'String'})${op.value === undefined ? '' : ' = ' + (op.value || '(empty string)')}`}
                  </span>
                  {op.sensitive && <span className="ssis-pill warn"><Icon name="lock" /><span>Sensitive</span></span>}
                </li>)}
              </ul>

              {connRes && !connRes.ok && <div className="ssis-inline-banner is-error" role="alert">
                <Icon name="error" />
                <span>{connRes.errorMessage || 'Apply failed.'}</span>
              </div>}
            </div>
          })}

          {sensitiveQueuedItems.length > 0 && <div className="ssis-env-sensitive-inputs">
            <strong>Replacement values (cleared immediately after send)</strong>
            {sensitiveQueuedItems.map(item => <label key={item.key} className="ssis-env-sensitive-row">
              <span>{item.cell.serverLabel} · {item.cell.folderName}/{item.cell.environmentName} / {item.row.parameterName} ({item.row.dataType})</span>
              {!catalogSensitive(item) && <strong>{publicWarning}</strong>}
              <input
                type="password"
                className="ui-field"
                autoComplete="new-password"
                aria-label={`${catalogSensitive(item) ? 'Secret' : 'Public'} Value for ${item.row.parameterName} on ${item.cell.serverLabel} ${item.cell.environmentName}`}
                aria-description={catalogSensitive(item) ? undefined : publicWarning}
                placeholder={catalogSensitive(item) ? 'Write-only secret…' : 'Public replacement…'}
                disabled={applying}
                value={sensitiveDrafts[item.key] ?? ''}
                onChange={event => {
                  setSensitiveDrafts(prev => ({ ...prev, [item.key]: event.target.value }))
                  if (applyModalError) setApplyModalError('')
                }}
              />
            </label>)}
          </div>}
        </div>
        <DialogFooter wrap>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={loading || applying || scripting || totalQueuedOperations === 0 || planProblems.length > 0}
            onClick={() => { closeApplyModal(); void handleGenerateScripts() }}
          >
            <Icon name="code" />
            <span>Open T-SQL in Workbench</span>
          </button>
          {!trusted && <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={applying}
            onClick={() => onTrustWorkspace(projectId)}
          >
            <Icon name="workspace-trusted" />
            <span>Trust folder</span>
          </button>}
          <span className="dialog-footer-spacer" />
          {applyBlocked && <span id={applyBlockedId} className="connect-unavailable-note">{applyBlocked}</span>}
          <button
            type="button"
            className="ui-button primary"
            disabled={loading || applying || !trusted || readyPlansCount === 0 || planProblems.length > 0}
            title={applyBlocked}
            aria-describedby={applyBlocked ? applyBlockedId : undefined}
            onClick={() => { void handleApplyPlans() }}
          >
            <Icon name={applying ? 'loading' : 'sync'} spin={applying} />
            <span>{applying ? 'Applying…' : `Apply Ready (${readyPlansCount} ${readyPlansCount === 1 ? 'Server' : 'Servers'})`}</span>
          </button>
          <button type="button" className="ui-button" data-control-variant="secondary" disabled={applying} onClick={closeApplyModal}>
            Cancel
          </button>
        </DialogFooter>
      </div>
    </div></ModalPortal>}
  </section>
}
