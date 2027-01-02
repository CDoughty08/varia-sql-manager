import {
  ssisEnvMatrixLimits,
  type SsisEnvMatrixCellView,
  type SsisEnvMatrixLoadView,
  type SsisEnvMatrixRowView,
  type SsisEnvMatrixSummaryView,
  type SsisEnvSelectionInput
} from '../../../shared/ssis-studio/env-matrix'

export interface SsisEnvServerColumnSpec {
  readonly key: string
  readonly connectionId: string
  readonly serverLabel: string
  readonly serverEnvironment?: string
  readonly serverColor?: string
  /** SSISDB folder owning the environment (may differ from `projectFolderName` for Absolute `'A'` refs). */
  readonly folderName: string
  /** SSISDB folder owning the deployed project (defaults to `folderName` when omitted for Relative `'R'` refs). */
  readonly projectFolderName?: string
  readonly projectName: string
  readonly environmentName: string
}

export interface SsisEnvLoadGroup {
  readonly groupKey: string
  readonly connectionId: string
  /** SSISDB folder owning the deployed project; sent as `folderName` to `ssisStudio.envMatrix.load`. */
  readonly projectFolderName: string
  readonly projectName: string
  readonly selectedEnvironments: readonly SsisEnvSelectionInput[]
}

export interface SsisMultiServerColumnView {
  readonly key: string
  readonly connectionId: string
  readonly serverLabel: string
  readonly serverEnvironment?: string
  readonly serverColor?: string
  /** SSISDB folder owning the environment. */
  readonly folderName: string
  /** SSISDB folder owning the deployed project. */
  readonly projectFolderName: string
  readonly projectName: string
  readonly environmentName: string
  readonly catalogDatabase: string
  readonly isReferenced: boolean
  readonly referenceType?: string | null
  readonly existsInCatalog: boolean
  readonly variableCount: number
  readonly projectDeployed: boolean
  readonly windowsAuthBlocked: boolean
  readonly windowsAuthMessage?: string | null
  readonly catalogError?: string | null
}

export interface SsisMultiServerCellView extends SsisEnvMatrixCellView {
  readonly columnKey: string
  readonly connectionId: string
  readonly serverLabel: string
  /** SSISDB folder owning the deployed project (used by `bindParameterToEnvVar`). */
  readonly projectFolderName: string
  readonly projectName: string
  readonly catalogDatabase: string
  readonly projectDeployed: boolean
  readonly windowsAuthBlocked: boolean
  readonly windowsAuthMessage?: string | null
  readonly unavailableReason?: string | null
  /** This server's own answer: the same parameter can be sensitive on one server and not on another. */
  readonly parameterSensitive: boolean
  /** The local design value as this server's load gave it; the row's is masked when any server says sensitive. */
  readonly localDisplayValue?: string | null
  readonly deployedDesignDefaultValue?: string | null
}

export interface SsisMultiServerRowView extends Omit<SsisEnvMatrixRowView, 'cells' | 'deployedDesignDefaultValue'> {
  readonly cells: readonly SsisMultiServerCellView[]
}

export interface SsisMultiServerMatrixView {
  readonly columns: readonly SsisMultiServerColumnView[]
  readonly rows: readonly SsisMultiServerRowView[]
  readonly summary: SsisEnvMatrixSummaryView
  readonly warnings: readonly string[]
}

export interface SsisProjectEnvPreview {
  readonly columnKey: string
  readonly envLabel: string
  readonly overrides: Readonly<Record<string, string>>
  readonly statuses: Readonly<Record<string, { readonly status: string; readonly detail: string }>>
}

/** Whether the cell's value is write-only here: never shown, searched or used as a draft. */
export function isCellSensitive(cell: Pick<SsisMultiServerCellView, 'parameterSensitive' | 'valueMasked' | 'variableSensitive'>): boolean {
  return cell.parameterSensitive || cell.valueMasked || cell.variableSensitive === true
}

/** What a queued sync starts from. A masked placeholder must never become the value that is written. */
export function initialSyncDraft(cell: SsisMultiServerCellView): string {
  return isCellSensitive(cell) ? '' : (cell.localDisplayValue ?? cell.displayValue ?? cell.deployedDesignDefaultValue ?? '')
}

export type SsisEnvCellAction = 'createVariable' | 'setVariableValue' | 'bindParameterToEnvVar'

/** What syncing the cell does, or null when it cannot be synced. */
export function defaultActionForCell(
  row: SsisMultiServerRowView,
  cell: SsisMultiServerCellView
): SsisEnvCellAction | null {
  if (cell.unavailableReason) return null
  if (row.rowKind !== 'parameter' || !row.isSupportedType) return null
  if (cell.status === 'TypeMismatch' || cell.status === 'SensitivityMismatch') return null
  if (!cell.hasVariable) return typeof cell.parameterSensitive === 'boolean' ? 'createVariable' : null
  if (cell.needsBinding) return 'bindParameterToEnvVar'
  if (typeof cell.variableSensitive !== 'boolean') return null
  if (cell.status === 'OverrideActive' || cell.status === 'Matched') return 'setVariableValue'
  return null
}

/** The variable a sync of the cell writes or binds; strictly this server's, never another one's `row.referencedVariableName`. */
export function syncVariableName(row: SsisMultiServerRowView, cell: SsisMultiServerCellView): string {
  return cell.variableName || row.parameterName
}

/** A Create may include a second operation even though the queue shows a single checkbox. */
export const createIncludesBind = (cell: SsisMultiServerCellView): boolean => cell.projectDeployed && cell.needsBinding

/**
 * Gives queued syncs the reloaded matrix's rows and cells. A draft typed for a value that is masked now, or was, is dropped.
 * Only the immediate reload after a confirmed Create followed by a failed Bind can keep the Bind.
 * The confirmation is keyed by the original queue object so reselecting the same cell cannot inherit it.
 * `resetKeys` names the entries whose draft or place in the queue is gone.
 */
export function refreshQueuedSyncs<T extends {
  readonly row: SsisMultiServerRowView
  readonly cell: SsisMultiServerCellView
  readonly actionKind: SsisEnvCellAction
  readonly draftValue: string
}>(
  queued: Readonly<Record<string, T>>,
  matrix: SsisMultiServerMatrixView,
  pendingBinds?: ReadonlyMap<T, string>
): { readonly queued: Readonly<Record<string, T>>; readonly resetKeys: readonly string[] } {
  const rows = new Map(matrix.rows.map(row => [row.rowId, row]))
  const next: Record<string, T> = {}
  const resetKeys: string[] = []
  for (const [key, item] of Object.entries(queued)) {
    const row = rows.get(item.row.rowId)
    const cell = row?.cells.find(c => c.columnKey === item.cell.columnKey)
    if (!row || !cell || cell.unavailableReason) {
      const loaded = matrix.columns.find(c => c.key === item.cell.columnKey)
      resetKeys.push(key)
      // Keep an unavailable target removable, but never carry its draft through
      // an outage. A confirmed removal from an available target drops it outright.
      if (loaded && (!loaded.existsInCatalog || loaded.catalogError) && !pendingBinds?.has(item)) {
        const unavailableReason = loaded.catalogError || 'The environment is unavailable.'
        next[key] = { ...item, cell: { ...item.cell, unavailableReason }, draftValue: '' }
      }
      continue
    }
    if (item.cell.unavailableReason) {
      // Seeing the environment again does not establish that it is the same one.
      resetKeys.push(key)
      continue
    }
    const actionKind = defaultActionForCell(row, cell)
    const before = item.cell
    const sameTarget = cell.connectionId === before.connectionId && cell.catalogDatabase === before.catalogDatabase
      && cell.folderName === before.folderName && cell.environmentName === before.environmentName
      && cell.projectFolderName === before.projectFolderName && cell.projectName === before.projectName
      && row.objectType === item.row.objectType && row.objectName === item.row.objectName
      && row.parameterName === item.row.parameterName && row.dataType === item.row.dataType
      && syncVariableName(row, cell) === syncVariableName(item.row, before)
    const sameAction = actionKind === item.actionKind
      && (actionKind !== 'setVariableValue' || cell.variableSensitive === before.variableSensitive)
      && (actionKind !== 'createVariable' || (createIncludesBind(cell) === createIncludesBind(before)
        && cell.parameterSensitive === before.parameterSensitive))
      && (actionKind !== 'bindParameterToEnvVar' || cell.projectDeployed === before.projectDeployed)
    const created = pendingBinds?.get(item)
    const retryBind = created !== undefined && item.actionKind === 'createVariable' && createIncludesBind(before)
      && actionKind === 'bindParameterToEnvVar' && cell.projectDeployed
      && cell.variableDataType === row.dataType && cell.variableSensitive === before.parameterSensitive
      && cell.parameterSensitive === before.parameterSensitive && isCellSensitive(cell) === isCellSensitive(before)
      // If SQL formatted the value differently, require a new decision rather than assume equivalence.
      && (isCellSensitive(cell) || cell.displayValue === created)
    if (!actionKind || !sameTarget || (created !== undefined ? !retryBind : !sameAction)) {
      resetKeys.push(key)
      continue
    }
    const reset = retryBind || isCellSensitive(cell) !== isCellSensitive(before)
    if (reset) resetKeys.push(key)
    next[key] = { ...item, row, cell, actionKind, ...(reset ? { draftValue: retryBind ? '' : initialSyncDraft(cell), draftEdited: false } : {}) }
  }
  return { queued: next, resetKeys }
}

/** The matrix's text filter: matches only what the row shows. */
export function envMatrixRowMatches(row: SsisMultiServerRowView, search: string): boolean {
  const q = search.trim().toLowerCase()
  if (!q) return true
  const has = (text: string | null | undefined): boolean => text?.toLowerCase().includes(q) ?? false
  return has(row.parameterName)
    || has(row.objectName)
    || has(row.dataType)
    || has(row.referencedVariableName)
    || has(row.localDisplayValue)
    || row.cells.some(c =>
      has(c.serverLabel)
      || has(`${c.folderName}/${c.environmentName}`)
      || has(c.projectFolderName)
      || has(c.variableName)
      || (!isCellSensitive(c) && (has(c.displayValue) || has(c.deployedDesignDefaultValue)))
      || has(c.detail)
    )
}

/** The value `Project.params` previews for a cell, or undefined when the environment has none. */
export function envPreviewValue(cell: SsisEnvMatrixCellView, parameterSensitive: boolean): string | undefined {
  if (cell.displayValue === null || cell.displayValue === undefined) return undefined
  if (parameterSensitive || cell.variableSensitive) return '[SSISDB Sensitive]'
  return cell.valueMasked ? '[SSISDB Masked]' : cell.displayValue
}

/** Strict unique key for a multi-server environment column: (connectionId, projectFolderName, projectName, folderName, environmentName). */
export function makeServerColumnKey(
  connectionId: string,
  folderName: string,
  environmentName: string,
  projectFolderName?: string,
  projectName?: string
): string {
  const envPart = `${folderName.trim().toLowerCase()}/${environmentName.trim().toLowerCase()}`
  const projFolder = (projectFolderName?.trim() || folderName.trim()).toLowerCase()
  const projName = (projectName?.trim() || '').toLowerCase()
  return `${connectionId}::${projFolder}::${projName}::${envPart}`
}

/** Synthesizes a fallback `catalogAvailable: false` payload so a single failing server does not blank healthy servers. */
export function makeUnavailableEnvMatrixView(
  localProjectName: string,
  projectFolderName: string,
  errorMessage: string
): SsisEnvMatrixLoadView {
  return {
    catalogAvailable: false,
    catalogDatabase: 'SSISDB',
    localProjectName,
    localLocked: false,
    authMode: 'unknown',
    engineEdition: 0,
    windowsAuthBlocked: false,
    windowsAuthMessage: null,
    catalogError: errorMessage,
    catalogErrorCode: 'LOAD_FAILED',
    folderName: projectFolderName,
    projectName: localProjectName,
    projectDeployed: false,
    folders: [],
    environments: [],
    columns: [],
    rows: [],
    summary: {
      totalParameterRows: 0,
      totalOrphanRows: 0,
      matchedCells: 0,
      overrideActiveCells: 0,
      missingRequiredCells: 0,
      typeMismatchCells: 0,
      sensitivityMismatchCells: 0,
      unreferencedLocalParamCells: 0,
      orphanEnvVariableCells: 0
    },
    warnings: []
  }
}

/** Resolves the project's SSISDB folder for a column spec, falling back to the environment folder for Relative refs. */
export function projectFolderOf(spec: Pick<SsisEnvServerColumnSpec, 'folderName' | 'projectFolderName'>): string {
  return (spec.projectFolderName?.trim() || spec.folderName.trim())
}

/** Grouping key for batching `ssisStudio.envMatrix.load` calls per distinct (connectionId, projectFolderName, projectName). */
export function makeLoadGroupKey(connectionId: string, projectFolderName: string, projectName: string): string {
  return `${connectionId}::${projectFolderName.trim().toLowerCase()}::${projectName.trim().toLowerCase()}`
}

/** Groups up to 8 multi-server column specs into minimal per-(connectionId, projectFolderName, projectName) load requests. */
export function groupServerColumnSpecs(specs: readonly SsisEnvServerColumnSpec[]): readonly SsisEnvLoadGroup[] {
  const map = new Map<string, {
    readonly connectionId: string
    readonly projectFolderName: string
    readonly projectName: string
    readonly envs: SsisEnvSelectionInput[]
    readonly seenEnv: Set<string>
  }>()

  for (const spec of specs.slice(0, ssisEnvMatrixLimits.maxSelectedEnvironments)) {
    const projectFolderName = projectFolderOf(spec)
    const groupKey = makeLoadGroupKey(spec.connectionId, projectFolderName, spec.projectName)
    let entry = map.get(groupKey)
    if (!entry) {
      entry = {
        connectionId: spec.connectionId,
        projectFolderName,
        projectName: spec.projectName,
        envs: [],
        seenEnv: new Set<string>()
      }
      map.set(groupKey, entry)
    }
    const envKey = `${spec.folderName.toLowerCase()}/${spec.environmentName.toLowerCase()}`
    if (!entry.seenEnv.has(envKey)) {
      entry.seenEnv.add(envKey)
      entry.envs.push({ folderName: spec.folderName, environmentName: spec.environmentName })
    }
  }

  return [...map.entries()].map(([groupKey, entry]) => ({
    groupKey,
    connectionId: entry.connectionId,
    projectFolderName: entry.projectFolderName,
    projectName: entry.projectName,
    selectedEnvironments: entry.envs
  }))
}

/**
 * Merges per-server `SsisEnvMatrixLoadView` payloads into a single side-by-side multi-server matrix
 * keyed strictly by `(connectionId, folderName, environmentName)` for columns and `rowId` for parameter rows.
 */
export function mergeMultiServerEnvMatrices(
  specs: readonly SsisEnvServerColumnSpec[],
  resultsByGroupKey: Readonly<Record<string, SsisEnvMatrixLoadView>>
): SsisMultiServerMatrixView {
  const capped = specs.slice(0, ssisEnvMatrixLimits.maxSelectedEnvironments)
  const columns: SsisMultiServerColumnView[] = []
  const warningSet = new Set<string>()
  const rowOrder: string[] = []
  const rowMetaById = new Map<string, Omit<SsisEnvMatrixRowView, 'cells'>>()
  const cellByRowAndCol = new Map<string, Map<string, SsisMultiServerCellView>>()

  for (const spec of capped) {
    const projectFolder = projectFolderOf(spec)
    const groupKey = makeLoadGroupKey(spec.connectionId, projectFolder, spec.projectName)
    const view = resultsByGroupKey[groupKey]

    if (view) {
      for (const w of view.warnings) {
        warningSet.add(`${spec.serverLabel}: ${w}`)
      }
    }

    const matchedCol = view?.catalogAvailable
      ? view.columns.find(
          c => c.folderName.toLowerCase() === spec.folderName.toLowerCase()
            && c.environmentName.toLowerCase() === spec.environmentName.toLowerCase()
        )
      : undefined

    const missingEnvironmentError = view?.catalogAvailable && (!matchedCol || !matchedCol.existsInCatalog)
      ? `Environment ${spec.folderName}/${spec.environmentName} was not found in ${spec.serverLabel}.`
      : null

    const colView: SsisMultiServerColumnView = {
      key: spec.key,
      connectionId: spec.connectionId,
      serverLabel: spec.serverLabel,
      serverEnvironment: spec.serverEnvironment,
      serverColor: spec.serverColor,
      folderName: spec.folderName,
      projectFolderName: view?.folderName || projectFolder,
      projectName: view?.projectName || spec.projectName,
      environmentName: spec.environmentName,
      catalogDatabase: view?.catalogDatabase || 'SSISDB',
      isReferenced: matchedCol?.isReferenced ?? false,
      referenceType: matchedCol?.referenceType ?? null,
      existsInCatalog: matchedCol?.existsInCatalog ?? false,
      variableCount: matchedCol?.variableCount ?? 0,
      projectDeployed: view?.projectDeployed ?? false,
      windowsAuthBlocked: view?.windowsAuthBlocked ?? false,
      windowsAuthMessage: view?.windowsAuthMessage ?? null,
      catalogError: view && !view.catalogAvailable
        ? (view.catalogError || 'SSIS Catalog unavailable.')
        : missingEnvironmentError
    }
    columns.push(colView)

    if (!view?.catalogAvailable || !matchedCol || !matchedCol.existsInCatalog) continue

    for (const row of view.rows) {
      if (!rowMetaById.has(row.rowId)) {
        rowOrder.push(row.rowId)
        const { cells: _cells, deployedDesignDefaultValue: _deployed, ...meta } = row
        rowMetaById.set(row.rowId, meta)
      } else if (row.sensitive && !rowMetaById.get(row.rowId)!.sensitive) {
        rowMetaById.set(row.rowId, { ...rowMetaById.get(row.rowId)!, sensitive: true, localDisplayValue: row.localDisplayValue })
      }
      const sourceCell = row.cells.find(c => c.columnId.toLowerCase() === matchedCol.columnId.toLowerCase())
      if (!sourceCell) continue

      let rowCells = cellByRowAndCol.get(row.rowId)
      if (!rowCells) {
        rowCells = new Map()
        cellByRowAndCol.set(row.rowId, rowCells)
      }
      rowCells.set(spec.key, {
        ...sourceCell,
        columnKey: spec.key,
        connectionId: spec.connectionId,
        serverLabel: spec.serverLabel,
        projectFolderName: colView.projectFolderName,
        projectName: colView.projectName,
        catalogDatabase: colView.catalogDatabase,
        projectDeployed: colView.projectDeployed,
        windowsAuthBlocked: colView.windowsAuthBlocked,
        windowsAuthMessage: colView.windowsAuthMessage,
        parameterSensitive: row.sensitive,
        localDisplayValue: row.localDisplayValue,
        deployedDesignDefaultValue: row.deployedDesignDefaultValue
      })
    }
  }

  // Sort parameter rows before orphan rows, matching comparer ordering.
  rowOrder.sort((aId, bId) => {
    const a = rowMetaById.get(aId)!
    const b = rowMetaById.get(bId)!
    if (a.rowKind !== b.rowKind) return a.rowKind === 'parameter' ? -1 : 1
    if (a.objectType !== b.objectType) return a.objectType - b.objectType
    const objCmp = a.objectName.localeCompare(b.objectName, 'en', { sensitivity: 'base' })
    if (objCmp !== 0) return objCmp
    return a.parameterName.localeCompare(b.parameterName, 'en', { sensitivity: 'base' })
  })

  let totalParameterRows = 0
  let totalOrphanRows = 0
  let matchedCells = 0
  let overrideActiveCells = 0
  let missingRequiredCells = 0
  let typeMismatchCells = 0
  let sensitivityMismatchCells = 0
  let unreferencedLocalParamCells = 0
  let orphanEnvVariableCells = 0

  const rows: SsisMultiServerRowView[] = rowOrder.map(rowId => {
    const meta = rowMetaById.get(rowId)!
    if (meta.rowKind === 'orphanEnvVariable') totalOrphanRows++
    else totalParameterRows++

    const rowCellsMap = cellByRowAndCol.get(rowId)
    const cells: SsisMultiServerCellView[] = columns.map(col => {
      const existing = rowCellsMap?.get(col.key)
      if (existing) {
        switch (existing.status) {
          case 'Matched': matchedCells++; break
          case 'OverrideActive': overrideActiveCells++; break
          case 'MissingRequired': missingRequiredCells++; break
          case 'TypeMismatch': typeMismatchCells++; break
          case 'SensitivityMismatch': sensitivityMismatchCells++; break
          case 'UnreferencedLocalParam': unreferencedLocalParamCells++; break
          case 'OrphanEnvVariable':
            if (existing.hasVariable) orphanEnvVariableCells++
            break
        }
        return existing
      }

      if (meta.rowKind === 'orphanEnvVariable') {
        return {
          columnId: `${col.folderName}/${col.environmentName}`,
          columnKey: col.key,
          connectionId: col.connectionId,
          serverLabel: col.serverLabel,
          projectFolderName: col.projectFolderName,
          projectName: col.projectName,
          catalogDatabase: col.catalogDatabase,
          projectDeployed: col.projectDeployed,
          windowsAuthBlocked: col.windowsAuthBlocked,
          windowsAuthMessage: col.windowsAuthMessage,
          folderName: col.folderName,
          environmentName: col.environmentName,
          status: 'OrphanEnvVariable',
          variableName: null,
          variableDataType: null,
          variableSensitive: null,
          displayValue: null,
          valueMasked: false,
          parameterSensitive: meta.sensitive,
          localDisplayValue: meta.localDisplayValue,
          isBoundReference: false,
          hasVariable: false,
          needsBinding: false,
          detail: col.catalogError || `Not present in ${col.serverLabel} (${col.folderName}/${col.environmentName}).`,
          unavailableReason: col.catalogError
        }
      }

      // A row from another server cannot tell us this target’s parameter or its sensitivity.
      const unavailableReason = col.catalogError
        ?? (!col.existsInCatalog
          ? `Environment ${col.folderName}/${col.environmentName} is not available in ${col.serverLabel}.`
          : `Parameter ${meta.parameterName} is not available in ${col.serverLabel} (${col.folderName}/${col.environmentName}).`)
      return {
        columnId: `${col.folderName}/${col.environmentName}`,
        columnKey: col.key,
        connectionId: col.connectionId,
        serverLabel: col.serverLabel,
        projectFolderName: col.projectFolderName,
        projectName: col.projectName,
        catalogDatabase: col.catalogDatabase,
        projectDeployed: col.projectDeployed,
        windowsAuthBlocked: col.windowsAuthBlocked,
        windowsAuthMessage: col.windowsAuthMessage,
        folderName: col.folderName,
        environmentName: col.environmentName,
        status: 'UnreferencedLocalParam',
        variableName: null,
        variableDataType: null,
        variableSensitive: null,
        displayValue: null,
        valueMasked: false,
        parameterSensitive: meta.sensitive,
        localDisplayValue: meta.localDisplayValue,
        isBoundReference: false,
        hasVariable: false,
        needsBinding: false,
        detail: unavailableReason,
        unavailableReason
      }
    })

    return { ...meta, cells }
  })

  return {
    columns,
    rows,
    summary: {
      totalParameterRows,
      totalOrphanRows,
      matchedCells,
      overrideActiveCells,
      missingRequiredCells,
      typeMismatchCells,
      sensitivityMismatchCells,
      unreferencedLocalParamCells,
      orphanEnvVariableCells
    },
    warnings: [...warningSet]
  }
}

/** Extracts a `ProjectParamsTab`-ready live override preview for a single pinned column. */
export function buildProjectEnvPreview(
  matrix: SsisMultiServerMatrixView,
  columnKey: string
): SsisProjectEnvPreview | undefined {
  const col = matrix.columns.find(c => c.key === columnKey)
  if (!col || col.catalogError) return undefined
  const overrides: Record<string, string> = {}
  const statuses: Record<string, { readonly status: string; readonly detail: string }> = {}
  for (const row of matrix.rows) {
    if (row.rowKind !== 'parameter' || row.objectType !== 20) continue
    const cell = row.cells.find(c => c.columnKey === columnKey)
    if (!cell || cell.unavailableReason) continue
    statuses[row.parameterName] = { status: cell.status, detail: cell.detail }
    const value = envPreviewValue(cell, cell.parameterSensitive)
    if (value !== undefined) overrides[row.parameterName] = value
  }
  const hasMultipleServers = new Set(matrix.columns.map(c => c.connectionId)).size > 1
  const envLabel = hasMultipleServers
    ? `${col.serverLabel} · ${col.folderName}/${col.environmentName}`
    : `${col.folderName}/${col.environmentName}`
  return { columnKey, envLabel, overrides, statuses }
}
